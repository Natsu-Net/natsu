/**
 * Sessions.
 *
 * The instance API is v1's (`Set`/`Get`/`delete`/`Save`/`Renew`/`IsExpired`),
 * because controllers call it directly. What changed is underneath:
 *
 *   - one live instance per id, so two in-flight requests carrying the same
 *     cookie mutate the same object instead of racing two copies (v1 loaded a
 *     second copy from the database and the later write won outright);
 *   - a save that arrives while one is in flight is queued, not dropped — v1's
 *     `if (this.saving) return` silently lost writes;
 *   - persistence happens once, after the response is built, instead of on
 *     every `Set`.
 */

import type { Context, Middleware } from "../context.ts";
import type { NatsuConfig, SessionCookieConfig } from "../config.ts";
import { endSession, ipKey, socketSessionIds } from "../live.ts";
import { log } from "../logger.ts";
import { MemoryAdapter, type SessionAdapter, type SessionPatch, type SessionRecord } from "./adapter.ts";
import { SqliteAdapter } from "./sqlite.ts";

export class Session {
	public readonly id: string;
	/** Unix seconds the session was created. */
	public readonly date: number;
	public expire: number;
	public data: Record<string, unknown>;

	/** Set by any mutation; cleared once the store has the current value. */
	public dirty = false;

	public destroyed = false;

	/** @internal */
	public holder: string | undefined;

	private manager: SessionManager | undefined;
	private saving: Promise<void> | undefined;
	private queued = false;
	private limited = false;
	private stored = false;
	private readonly baseline = new Map<string, string>();

	constructor(id: string, expire: number, data: Record<string, unknown> = {}, manager?: SessionManager, stored = false) {
		this.id = id;
		this.date = Math.floor(Date.now() / 1000);
		this.expire = expire;
		this.data = data;
		this.manager = manager;
		this.stored = stored;
		if (stored) for (const [key, value] of Object.entries(data)) this.remember(key, value);
		this.limited = manager !== undefined && manager.anonymousTtl < manager.ttl && Object.keys(data).length === 0;
	}

	private remember(key: string, value: unknown): void {
		const text = encoded(value);
		if (text === undefined) this.baseline.delete(key);
		else this.baseline.set(key, text);
	}

	private changes(): SessionPatch {
		const set: Record<string, unknown> = {};
		const unset: string[] = [];
		for (const [key, value] of Object.entries(this.data)) {
			const text = encoded(value);
			if (text === undefined) continue;
			if (this.baseline.get(key) !== text) set[key] = value;
		}
		for (const key of this.baseline.keys()) {
			if (encoded(this.data[key]) === undefined) unset.push(key);
		}
		return { set, unset, expires: this.expire, create: !this.stored };
	}

	private adopt(stored: Record<string, unknown>, keepLocal: boolean): void {
		const keys = new Set([...Object.keys(this.data), ...this.baseline.keys(), ...Object.keys(stored)]);
		for (const key of keys) {
			if (keepLocal && encoded(this.data[key]) !== this.baseline.get(key)) continue;
			if (Object.hasOwn(stored, key) && stored[key] !== undefined) this.data[key] = stored[key];
			else delete this.data[key];
			this.remember(key, this.data[key]);
		}
	}

	/** @internal */
	public refresh(record: SessionRecord): void {
		this.adopt(record.data, true);
		this.stored = true;
		if (!this.dirty) this.expire = record.expires;
	}

	private async write(manager: SessionManager): Promise<void> {
		const { adapter } = manager;
		if (!adapter.patch) {
			await adapter.save(this.toRecord());
			this.dirty = false;
			manager.announce({ kind: "write", id: this.id, expires: this.expire });
			return;
		}
		const change = this.changes();
		const before = new Map(this.baseline);
		for (const [key, value] of Object.entries(change.set)) this.remember(key, value);
		for (const key of change.unset) this.baseline.delete(key);
		let merged: SessionRecord | undefined;
		try {
			merged = await adapter.patch(this.id, change);
		} catch (error) {
			this.baseline.clear();
			for (const [key, text] of before) this.baseline.set(key, text);
			throw error;
		}
		this.dirty = false;
		if (!merged) {
			this.destroyed = true;
			return;
		}
		this.stored = true;
		this.adopt(merged.data, true);
		manager.announce({ kind: "write", id: this.id, expires: this.expire });
	}

	private promote(): void {
		if (!this.limited) return;
		this.limited = false;
		this.manager?.release(this);
		this.expire = Math.floor(Date.now() / 1000) + (this.manager?.ttl ?? 60 * 60 * 24 * 7);
	}

	/** Write without scheduling a save — for values that live and die with the request. */
	public iSet(key: string, value: unknown): void {
		this.data[key] = value;
	}

	public Set(key: string, value: unknown): void {
		this.data[key] = value;
		this.dirty = true;
		this.promote();
	}

	/** v1 returns `false`, not `undefined`, for an absent key. Kept as-is. */
	public Get<T = unknown>(key: string): T | false {
		const value = Object.hasOwn(this.data, key) ? this.data[key] : undefined;
		return value === undefined ? false : (value as T);
	}

	public Has(key: string): boolean {
		return Object.hasOwn(this.data, key) && this.data[key] !== undefined;
	}

	public delete(key: string): void {
		delete this.data[key];
		this.dirty = true;
	}

	public clear(): void {
		this.data = {};
		this.dirty = true;
	}

	public SetExpires(seconds: number): number {
		this.expire = Math.floor(Date.now() / 1000) + seconds;
		this.dirty = true;
		return this.expire;
	}

	public Renew(ttl?: number): void {
		const fallback = this.limited ? this.manager?.anonymousTtl : this.manager?.ttl;
		this.SetExpires(ttl ?? fallback ?? 60 * 60 * 24 * 7);
	}

	public RenewIfDue(step: number): boolean {
		const lifetime = (this.limited ? this.manager?.anonymousTtl : this.manager?.ttl) ?? 60 * 60 * 24 * 7;
		const next = Math.floor(Date.now() / 1000) + lifetime;
		if (next - this.expire < step) return false;
		this.expire = next;
		this.dirty = true;
		return true;
	}

	public IsExpired(now: number = Date.now() / 1000): boolean {
		return this.expire <= now;
	}

	public toRecord(): SessionRecord {
		return { id: this.id, data: this.data, expires: this.expire };
	}

	/**
	 * Persist now. Concurrent callers coalesce: at most one write is in flight
	 * and at most one more is queued, and the queued one sees the newest data
	 * because it re-reads `this.data` when it runs.
	 */
	public async Save(): Promise<void> {
		const manager = this.manager;
		if (!manager || this.destroyed) return;
		if (this.saving) {
			if (this.queued) return this.saving;
			this.queued = true;
			const previous = this.saving;
			this.saving = (async () => {
				await previous.catch(() => undefined);
				this.queued = false;
				if (this.destroyed) return;
				await this.write(manager);
			})();
			return this.saving;
		}

		this.saving = (async () => {
			await this.write(manager);
		})();
		try {
			await this.saving;
		} finally {
			if (!this.queued) this.saving = undefined;
		}
	}

	/** @internal */
	public bind(manager: SessionManager): void {
		this.manager = manager;
	}
}

export interface SessionManagerOptions {
	adapter?: SessionAdapter;
	/** Lifetime in seconds. */
	ttl?: number;
	anonymousTtl?: number;
	cookieName?: string;
	cookie?: Partial<SessionCookieConfig>;
	/** Push expiry forward on every request that loads the session. */
	rolling?: boolean;
	renewStep?: number;
	/** Seconds between expiry sweeps; 0 disables. */
	sweepInterval?: number;
	/** Sessions without data one address may hold; 0 means unlimited. */
	maxAnonymousPerIp?: number;
}

function encoded(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	try {
		return JSON.stringify(value);
	} catch {
		return undefined;
	}
}

export type SessionEvent =
	| { kind: "write"; id: string; expires?: number }
	| { kind: "destroy"; id: string }
	| { kind: "hold"; key: string; id: string; expires?: number }
	| { kind: "release"; key: string; id: string };

export type SessionWatcher = (event: SessionEvent) => void;

/** Hooks that run right after a session is attached to a request (v1's session middleware registry). */
export type SessionHook = (ctx: Context) => void | Promise<void>;

export class SessionManager {
	public readonly adapter: SessionAdapter;
	public readonly ttl: number;
	public readonly anonymousTtl: number;
	public readonly cookieName: string;
	public readonly cookie: SessionCookieConfig;
	public readonly rolling: boolean;
	public readonly renewStep: number;
	public readonly maxAnonymousPerIp: number;

	private readonly anonymous = new Map<string, Set<string>>();
	private readonly heldBy = new Map<string, { key: string; expires: number }>();
	private readonly watchers = new Set<SessionWatcher>();

	/** id -> live instance. The identity map is what makes concurrent requests safe. */
	private readonly live = new Map<string, Session>();
	private readonly hooks = new Map<string, SessionHook>();
	private timer: ReturnType<typeof setInterval> | undefined;

	constructor(options: SessionManagerOptions = {}) {
		this.adapter = options.adapter ?? new MemoryAdapter();
		this.ttl = options.ttl ?? 60 * 60 * 24 * 7;
		this.anonymousTtl = Math.min(options.anonymousTtl ?? this.ttl, this.ttl);
		this.cookieName = options.cookieName ?? "NATSU_SESSION";
		this.cookie = {
			path: options.cookie?.path ?? "/",
			sameSite: options.cookie?.sameSite ?? "lax",
			secure: options.cookie?.secure ?? false,
			httpOnly: options.cookie?.httpOnly ?? true,
			...(options.cookie?.domain ? { domain: options.cookie.domain } : {}),
		};
		this.rolling = options.rolling ?? true;
		this.renewStep = options.renewStep ?? Math.min(60, Math.floor(this.ttl / 100));
		this.maxAnonymousPerIp = options.maxAnonymousPerIp ?? 0;

		const interval = options.sweepInterval ?? 300;
		if (interval > 0) {
			this.timer = setInterval(() => {
				this.sweep().catch((error: Error) => log.warn(`[<yellow>SESSION</yellow>] sweep failed: ${error.message}`));
			}, interval * 1000);
			// A background sweep must never be the reason a process stays up.
			this.timer.unref?.();
		}
	}

	static fromConfig(config: NatsuConfig): SessionManager {
		const adapter: SessionAdapter =
			config.Session.driver === "sqlite" ? new SqliteAdapter({ path: config.Session.path }) : new MemoryAdapter();
		const https = config.General.url.startsWith("https:");
		const cookie = { ...config.Session.cookie, secure: config.Session.cookie.secure || https };
		const name = config.Session.CookieName;
		const hostBound = https && cookie.path === "/" && !cookie.domain && !/^__(Host|Secure)-/.test(name);
		return new SessionManager({
			adapter,
			ttl: config.Session.ttl,
			anonymousTtl: config.Session.anonymousTtl,
			cookieName: hostBound ? `__Host-${name}` : name,
			cookie,
			sweepInterval: config.Session.sweepInterval,
			maxAnonymousPerIp: config.Session.maxAnonymousPerIp,
		});
	}

	public create(ip?: string): Session {
		const session = new Session(crypto.randomUUID(), Math.floor(Date.now() / 1000) + this.anonymousTtl, {}, this);
		session.dirty = true;
		this.live.set(session.id, session);
		if (ip && this.maxAnonymousPerIp > 0) this.hold(session, ipKey(ip));
		return session;
	}

	private hold(session: Session, key: string): void {
		session.holder = key;
		const held = this.track(key, session.id, session.expire);
		this.announce({ kind: "hold", key, id: session.id, expires: session.expire });
		for (const oldest of held) {
			if (held.size <= this.maxAnonymousPerIp) break;
			this.destroy(oldest).catch((error: Error) => log.warn(`[<yellow>SESSION</yellow>] dropping an anonymous session failed: ${error.message}`));
		}
	}

	private track(key: string, id: string, expires: number): Set<string> {
		const held = this.anonymous.get(key) ?? new Set<string>();
		this.anonymous.set(key, held);
		held.add(id);
		this.heldBy.set(id, { key, expires });
		return held;
	}

	private unhold(id: string): void {
		const key = this.heldBy.get(id)?.key;
		if (key === undefined) return;
		this.heldBy.delete(id);
		const held = this.anonymous.get(key);
		if (held?.delete(id) && held.size === 0) this.anonymous.delete(key);
	}

	/** @internal */
	public release(session: Session): void {
		const key = session.holder;
		if (key === undefined) return;
		session.holder = undefined;
		this.unhold(session.id);
		this.announce({ kind: "release", key, id: session.id });
	}

	public watch(watcher: SessionWatcher): () => void {
		this.watchers.add(watcher);
		return () => this.watchers.delete(watcher);
	}

	/** @internal */
	public announce(event: SessionEvent): void {
		for (const watcher of [...this.watchers]) {
			try {
				watcher(event);
			} catch (error) {
				log.warn(`[<yellow>SESSION</yellow>] a session watcher threw: ${(error as Error).message}`);
			}
		}
	}

	public async applyRemote(event: SessionEvent): Promise<void> {
		if (event.kind === "hold") {
			if (!this.heldBy.has(event.id)) this.track(event.key, event.id, event.expires ?? Math.floor(Date.now() / 1000) + this.anonymousTtl);
			return;
		}
		if (event.kind === "release") {
			this.unhold(event.id);
			return;
		}
		if (event.kind === "destroy") {
			this.forget(event.id);
			return;
		}
		const held = this.heldBy.get(event.id);
		if (held && event.expires !== undefined) held.expires = event.expires;
		const live = this.live.get(event.id);
		if (!live) return;
		const record = await this.adapter.load(event.id);
		if (record) live.refresh(record);
		else this.forget(event.id);
	}

	private forget(id: string): void {
		const session = this.live.get(id);
		if (session) {
			session.destroyed = true;
			session.holder = undefined;
		}
		this.live.delete(id);
		this.unhold(id);
		endSession(id);
	}

	/**
	 * Fetch a session by id, from memory first. Returns undefined for an id
	 * that is unknown or expired — never a half-initialised session.
	 */
	public async get(id: string): Promise<Session | undefined> {
		const live = this.live.get(id);
		if (live) {
			if (!live.IsExpired()) return live;
			await this.destroy(id);
			return undefined;
		}

		const record = await this.adapter.load(id);
		if (!record) return undefined;

		// Another request may have loaded the same id while this await was
		// pending; the first instance to land wins so both requests share one.
		const raced = this.live.get(id);
		if (raced) return raced;

		const session = new Session(record.id, record.expires, record.data, this, true);
		if (session.IsExpired()) {
			await this.destroy(id);
			return undefined;
		}
		this.live.set(id, session);
		return session;
	}

	public async destroy(id: string): Promise<void> {
		const session = this.live.get(id);
		if (session) {
			session.destroyed = true;
			session.holder = undefined;
		}
		this.live.delete(id);
		this.unhold(id);
		// Networkable state is keyed by session id, so a session that goes away
		// takes its stores, its room grants and its socket fan-out with it.
		endSession(id);
		await this.adapter.destroy(id);
		this.announce({ kind: "destroy", id });
	}

	public async rotate(ctx: Context, options: { keepData?: boolean } = {}): Promise<Session> {
		const old = ctx.sessionLoaded ? ctx.session : undefined;
		const next = this.create();
		if (old && options.keepData !== false) for (const [key, value] of Object.entries(old.data)) next.Set(key, value);
		ctx.session = next;
		this.attachCookie(ctx, next);
		if (old) await this.destroy(old.id);
		return next;
	}

	/** Write the session out if anything changed. */
	public async persist(session: Session): Promise<void> {
		if (!session.dirty) return;
		await session.Save();
	}

	public async sweep(now: number = Date.now() / 1000): Promise<number> {
		for (const [id, session] of this.live) {
			if (!session.IsExpired(now)) continue;
			session.destroyed = true;
			const key = session.holder;
			session.holder = undefined;
			this.unhold(id);
			if (key !== undefined) this.announce({ kind: "release", key, id });
			this.live.delete(id);
			endSession(id);
		}
		for (const [id, held] of [...this.heldBy]) if (held.expires <= now) this.unhold(id);
		const removed = await this.adapter.sweep(now);
		for (const id of socketSessionIds()) {
			if (!this.live.has(id) && !(await this.adapter.load(id))) endSession(id);
		}
		if (removed > 0) log.debug(`[<yellow>SESSION</yellow>] swept <cyan>${removed}</cyan> expired`);
		return removed;
	}

	/** Attach the session cookie to the response. */
	public attachCookie(ctx: Context, session: Session): void {
		ctx.setCookie(this.cookieName, session.id, {
			...this.cookie,
			maxAge: Math.max(0, Math.floor(session.expire - Date.now() / 1000)),
		});
	}

	/** v1's `SessionRegisterMiddleware`: runs after the session is attached. */
	public registerMiddleware(name: string, hook: SessionHook): void {
		this.hooks.set(name, hook);
	}

	public getAllMiddleware(): ReadonlyMap<string, SessionHook> {
		return this.hooks;
	}

	public heldCount(key?: string): number {
		return key === undefined ? this.heldBy.size : (this.anonymous.get(key)?.size ?? 0);
	}

	public liveCount(): number {
		return this.live.size;
	}

	/** Forget in-memory instances without touching the store. */
	public evict(id?: string): void {
		if (id) this.live.delete(id);
		else {
			this.live.clear();
			this.anonymous.clear();
			this.heldBy.clear();
		}
	}

	public async close(): Promise<void> {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		this.live.clear();
		this.anonymous.clear();
		this.heldBy.clear();
		this.watchers.clear();
		await this.adapter.close();
	}
}

/**
 * Load the session named by the cookie, and hand the request the means to mint
 * one if it asks. A request that never touches `ctx.session` costs one cookie
 * lookup and nothing else — v1 created and stored a session for every request
 * that arrived, including every image.
 */
export function sessionMiddleware(manager: SessionManager): Middleware {
	const { cookieName } = manager;
	return async (ctx, next) => {
		ctx.sessions = manager;
		const id = ctx.cookies.get(cookieName);
		if (id) {
			const started = Bun.nanoseconds();
			const session = await manager.get(id);
			if (session) {
				ctx.session = session;
				if (manager.rolling && session.RenewIfDue(manager.renewStep)) manager.attachCookie(ctx, session);
				for (const hook of manager.getAllMiddleware().values()) await hook(ctx);
			}
			ctx.timings.sessionMs = (Bun.nanoseconds() - started) / 1e6;
		}

		await next();

		// Persist after the handler, so N writes in one request are one write
		// to the store.
		const current = ctx.currentSession;
		if (current) await manager.persist(current);
	};
}
