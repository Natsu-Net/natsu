/**
 * The per-request object. Every field here is paid for on every request, so
 * anything that can be derived on demand is a getter with a memo behind it:
 * a request that never looks at the query string never allocates a `URL`.
 *
 * Shape is v1's (`ctx.request`, `ctx.response.body/status/headers`,
 * `ctx.params`, `ctx.query`, `ctx.session`, `ctx.cache`) so controllers port
 * across unchanged.
 */

import type { Server } from "bun";
import { isIP } from "node:net";
import { Cache, defaultCache } from "./cache.ts";
import { type Nav, inertNav } from "./navigate.ts";
import { type LocaleRouting, localizeTarget } from "./locale.ts";
import type { SpanTimings } from "./telemetry.ts";
import type { Session, SessionManager } from "./session/session.ts";
import { type StateClass, grantRoom, resolveState, revokeRoom } from "./state.ts";

/**
 * `Bun.serve`'s Server type is generic over the data attached to websockets.
 * natsu's core opens none yet, so it is parameterised as `undefined` in one
 * place rather than spelled out at every use.
 */
/**
 * The running server.
 *
 * Socket data is `unknown` rather than `undefined` because natsu serves a
 * WebSocket of its own now (`src/live.ts`) and an app may add another on the
 * same port. `Server<undefined>` would refuse both.
 */
/**
 * What a WebSocket on a natsu server carries.
 *
 * natsu serves a live-state socket of its own (`src/live.ts`) and an app may
 * add another on the same port, so the data is open rather than a single
 * closed shape. `live` is how natsu tells its own sockets from an app's.
 */
export interface NatsuSocketData {
	live?: boolean;
	[key: string]: unknown;
}

export type NatsuServer = Server<NatsuSocketData>;

export type ResponseBody = Response | BodyInit | Record<string, unknown> | unknown[] | number | boolean | null | undefined;

const EMPTY_PARAMS: Readonly<Record<string, string>> = Object.freeze({});

export interface CookieOptions {
	path?: string;
	domain?: string;
	maxAge?: number;
	expires?: Date;
	httpOnly?: boolean;
	secure?: boolean;
	sameSite?: "strict" | "lax" | "none";
}

const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const COOKIE_PATH = /^\/[\x20-\x3a\x3c-\x7e]*$/;
const COOKIE_DOMAIN = /^\.?[0-9A-Za-z](?:[0-9A-Za-z.-]*[0-9A-Za-z])?$/;

/** Serialise one `Set-Cookie` value. Exported because the session store needs it. */
export function serializeCookie(name: string, value: string, options: CookieOptions = {}): string {
	if (!COOKIE_NAME.test(name)) throw new TypeError(`natsu: ${JSON.stringify(name)} is not a cookie name`);
	const path = options.path ?? "/";
	if (!COOKIE_PATH.test(path)) throw new TypeError(`natsu: ${JSON.stringify(path)} is not a cookie path`);
	if (options.domain && !COOKIE_DOMAIN.test(options.domain)) throw new TypeError(`natsu: ${JSON.stringify(options.domain)} is not a cookie domain`);
	if (options.maxAge !== undefined && !Number.isFinite(options.maxAge)) throw new TypeError("natsu: a cookie's maxAge is a finite number");
	if (options.expires && Number.isNaN(options.expires.getTime())) throw new TypeError("natsu: a cookie's expires is a valid date");
	const sameSite = options.sameSite ?? "lax";
	const prefixed = name.startsWith("__Host-") || name.startsWith("__Secure-");
	if (name.startsWith("__Host-") && (options.domain || path !== "/")) {
		throw new TypeError(`natsu: ${name} is a __Host- cookie: no domain, and path /`);
	}
	const parts = [`${name}=${encodeURIComponent(value)}`];
	if (options.maxAge !== undefined) parts.push(`Max-Age=${Math.floor(options.maxAge)}`);
	if (options.domain) parts.push(`Domain=${options.domain}`);
	parts.push(`Path=${path}`);
	if (options.expires) parts.push(`Expires=${options.expires.toUTCString()}`);
	if (options.httpOnly !== false) parts.push("HttpOnly");
	if (options.secure || prefixed || sameSite === "none") parts.push("Secure");
	parts.push(`SameSite=${capitalise(sameSite)}`);
	return parts.join("; ");
}

function capitalise(value: string): string {
	return value.charAt(0).toUpperCase() + value.slice(1);
}

/** Parse a `Cookie:` header. Malformed pairs are skipped, never thrown on. */
export function parseCookies(header: string | null): Map<string, string> {
	const out = new Map<string, string>();
	if (!header) return out;
	for (const pair of header.split(";")) {
		const eq = pair.indexOf("=");
		if (eq < 1) continue;
		const key = pair.slice(0, eq).trim();
		if (!key) continue;
		if (out.has(key)) continue;
		const raw = pair.slice(eq + 1).trim();
		try {
			out.set(key, decodeURIComponent(raw));
		} catch {
			// A cookie with a stray '%' is the client's problem, not a 500.
			out.set(key, raw);
		}
	}
	return out;
}

function keepCookiesPrivate(headers: Headers, session = false): void {
	if (!session && !headers.has("set-cookie")) return;
	const control = headers.get("cache-control");
	if (control === null) {
		headers.set("cache-control", "private");
		return;
	}
	const kept = control
		.split(",")
		.map((directive) => directive.trim())
		.filter((directive) => !/^s-maxage\b/i.test(directive))
		.map((directive) => (/^public$/i.test(directive) ? "private" : directive));
	const next = kept.join(", ");
	if (next !== control) headers.set("cache-control", next);
}

export class NatsuResponse {
	public body: ResponseBody = undefined;

	private _status: number | undefined;
	private _headers: Headers | undefined;

	/** Lazily created: most responses set a body and no headers at all. */
	public get headers(): Headers {
		return (this._headers ??= new Headers());
	}

	public get headersInitialized(): boolean {
		return this._headers !== undefined;
	}

	public get status(): number {
		// Nothing set at all is a 404, matching Oak — a handler that falls
		// through without touching the response has not answered the request.
		if (this._status !== undefined) return this._status;
		return this.body === undefined || this.body === null ? 404 : 200;
	}

	public set status(value: number) {
		this._status = value;
	}

	public get statusSet(): boolean {
		return this._status !== undefined;
	}

	public redirect(url: string, status = 302): void {
		this._status = status;
		this.headers.set("Location", url);
		this.body = "";
	}

	/** Shorthand for `headers.set("Content-Type", …)`. */
	public set type(value: string) {
		this.headers.set("Content-Type", value);
	}
}

const ADDRESS_WITH_PORT = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/;
const BRACKETED_ADDRESS = /^\[([0-9a-fA-F:.]+)\](?::\d{1,5})?$/;

function cleanAddress(raw: string | undefined): string {
	if (raw === undefined) return "";
	let candidate = raw.trim();
	candidate = ADDRESS_WITH_PORT.exec(candidate)?.[1] ?? BRACKETED_ADDRESS.exec(candidate)?.[1] ?? candidate;
	return isIP(candidate) === 0 ? "" : candidate;
}

export class Context {
	public readonly request: Request;
	public readonly server: NatsuServer | undefined;
	public readonly response = new NatsuResponse();
	public params: Record<string, string>;
	/** Per-request scratch space for middleware. */
	public readonly locals: Record<string, unknown> = {};
	public cache: Cache<unknown> = defaultCache;
	/**
	 * The page navigation this request is, if the client runtime sent it
	 * (see `src/navigate.ts`). Set by `Assets.middleware()` before any route
	 * runs; on every other request an inert object whose `skip`, `reload` and
	 * `stale` do nothing and whose `shown` runs its callback at once, so a
	 * handler can call it whether or not navigation is on.
	 */
	public nav: Nav = inertNav;
	/** The route pattern answering this request, set when the terminal runs. */
	public route: string | undefined;
	/** Phase wall-times, filled in by the built-ins; see `src/telemetry.ts`. */
	public readonly timings: SpanTimings = {};
	/**
	 * The language prefix this request came in under (`fr` for `/fr/servers`),
	 * or undefined for a bare URL. The request itself, `url` and `path` are
	 * already without it; see `app.localePrefixes()`.
	 */
	public locale: string | undefined;
	/** Set with `locale`: what `localize` needs to know which paths stay bare. */
	public localeRouting: LocaleRouting | undefined;

	/** Set by the session middleware; `session` creates one on demand. */
	public sessions: SessionManager | undefined;
	public trustProxy = false;
	public proxyHops = 1;

	private _session: Session | undefined;
	private _url: URL | undefined;
	private _path: string | undefined;
	private _search: string | undefined;
	private _query: Record<string, string> | undefined;
	private _cookies: Map<string, string> | undefined;

	constructor(request: Request, server?: NatsuServer, params?: Record<string, string>) {
		this.request = request;
		this.server = server;
		this.params = params ?? (EMPTY_PARAMS as Record<string, string>);
	}

	/**
	 * `target` as a link for this visitor: a same-site path gets this
	 * request's language prefix (`/servers` becomes `/fr/servers`), anything
	 * else is returned as it is. Links in HTML answers and redirects are
	 * rewritten anyway; this is for URLs built elsewhere (JSON, scripts, mail).
	 */
	public localize(target: string): string {
		return this.locale && this.localeRouting ? localizeTarget(this.localeRouting, this.locale, target) : target;
	}

	public get method(): string {
		return this.request.method;
	}

	public get headers(): Headers {
		return this.request.headers;
	}

	/** Full `URL`, parsed once and only if something asks for it. */
	public get url(): URL {
		return (this._url ??= new URL(this.request.url));
	}

	/**
	 * Pathname without building a `URL`. Request URLs from Bun are absolute and
	 * already normalised, so scanning past the authority is enough — and it is
	 * roughly an order of magnitude cheaper than `new URL()` on the hot path.
	 */
	public get path(): string {
		if (this._path === undefined) this.splitUrl();
		return this._path!;
	}

	/** Query string including the leading `?`, or `""`. */
	public get search(): string {
		if (this._search === undefined) this.splitUrl();
		return this._search!;
	}

	private splitUrl(): void {
		const raw = this.request.url;
		const schemeEnd = raw.indexOf("://");
		const start = schemeEnd === -1 ? 0 : raw.indexOf("/", schemeEnd + 3);
		if (start === -1) {
			this._path = "/";
			this._search = "";
			return;
		}
		const query = raw.indexOf("?", start);
		const hash = raw.indexOf("#", start);
		const end = query === -1 ? (hash === -1 ? raw.length : hash) : query;
		this._path = raw.slice(start, end);
		this._search = query === -1 ? "" : raw.slice(query, hash === -1 ? raw.length : hash);
	}

	public get searchParams(): URLSearchParams {
		return this.url.searchParams;
	}

	/** Flat view of the query string; last value wins for repeated keys. */
	public get query(): Record<string, string> {
		if (this._query) return this._query;
		const query: Record<string, string> = {};
		const search = this.search;
		if (search.length > 1) {
			for (const [key, value] of new URLSearchParams(search)) query[key] = value;
		}
		return (this._query = query);
	}

	public get cookies(): Map<string, string> {
		return (this._cookies ??= parseCookies(this.request.headers.get("cookie")));
	}

	public setCookie(name: string, value: string, options?: CookieOptions): void {
		this.response.headers.append("Set-Cookie", serializeCookie(name, value, options));
	}

	public deleteCookie(name: string, options: CookieOptions = {}): void {
		this.setCookie(name, "", { ...options, maxAge: 0, expires: new Date(0) });
		this._cookies?.delete(name);
	}

	/**
	 * Client address. Behind a proxy the socket address is the proxy's, so the
	 * forwarded header wins — but only when the operator opted in, because
	 * anyone can send that header.
	 */
	public get ip(): string {
		if (this.trustProxy) {
			const forwarded = this.request.headers.get("x-forwarded-for");
			if (forwarded) {
				const entries = forwarded.split(",");
				const trusted = cleanAddress(entries[entries.length - this.proxyHops]);
				if (trusted) return trusted;
			}
		}
		return this.server?.requestIP(this.request)?.address ?? "";
	}

	public get host(): string {
		return this.request.headers.get("host") ?? "";
	}

	/**
	 * The session for this request. Created on first touch, so a request for a
	 * PNG never mints a row — v1 created one for every request that arrived.
	 */
	public get session(): Session {
		this.sessionTouched = true;
		if (this._session) return this._session;
		if (!this.sessions) {
			throw new Error("natsu: ctx.session is unavailable — Session support is disabled in config");
		}
		this._session = this.sessions.create(this.ip);
		this.sessions.attachCookie(this, this._session);
		return this._session;
	}

	public set session(session: Session) {
		this._session = session;
	}

	public sessionTouched = false;

	public get currentSession(): Session | undefined {
		return this._session;
	}

	/** Whether a session was loaded or created — used to skip cookie work. */
	public get sessionLoaded(): boolean {
		return this._session !== undefined;
	}

	/**
	 * The networkable state instance for this request.
	 *
	 * Which instance depends on the class's scope: a `global` one is shared by
	 * everybody, a `session` one is this visitor's, and a `request` one is
	 * fresh and never reaches the wire. Writing to what comes back is what
	 * pushes a patch — see `src/state.ts`.
	 *
	 *   const room = ctx.state(Room);
	 *   room.online++;
	 *
	 * Touching a session-scoped class creates the session if there is not one
	 * already, because the state has to belong to somebody.
	 */
	public state<T extends object>(Class: StateClass<T>, roomId?: string): T {
		if (Class.scope === "room") {
			if (!roomId) throw new Error(`natsu/state: ${Class.stateKey} is room-scoped — pass a room id`);
			return resolveState(Class, roomId);
		}
		const scopeId = Class.scope === "session" ? this.session.id : "";
		return resolveState(Class, scopeId);
	}

	/**
	 * Let this visitor's sockets address a room, and hand back its state.
	 *
	 * A room id comes off the client — it is in the URL of the watch party you
	 * were sent — so the socket refuses any room the session was not granted.
	 * This is where a handler says "yes, this person belongs in that party",
	 * having checked whatever it is that makes that true.
	 *
	 *   const party = ctx.joinRoom(Party, ctx.params.code);
	 *   party.watching++;
	 */
	public joinRoom<T extends object>(Class: StateClass<T>, roomId: string): T {
		if (Class.scope !== "room") throw new Error(`natsu/state: ${Class.stateKey} is not room-scoped`);
		if (!roomId) throw new Error(`natsu/state: ${Class.stateKey} needs a room id`);
		if (!grantRoom(this.session.id, Class as unknown as StateClass, roomId)) {
			throw new Error(`natsu/state: this session holds too many rooms to join ${Class.stateKey}`);
		}
		return resolveState(Class, roomId);
	}

	/** Take the grant away again — leaving a party, or being removed from one. */
	public leaveRoom(Class: StateClass, roomId: string): void {
		if (!this.sessionLoaded) return;
		revokeRoom(this.session.id, Class, roomId);
	}

	/** Build the outgoing `Response`. Called once, by the server. */
	public toResponse(): Response {
		const { response } = this;
		if (this.sessionTouched) {
			const { headers } = response;
			if (!headers.has("Cache-Control")) headers.set("Cache-Control", "private, no-store");
			if (!headers.has("X-Content-Type-Options")) headers.set("X-Content-Type-Options", "nosniff");
		}
		const body = response.body;

		// A handler that builds its own Response owns it completely; we only
		// graft on cookies and friends that middleware may have queued.
		if (body instanceof Response) {
			if (response.headersInitialized || this.sessionLoaded) {
				for (const [key, value] of response.headers) {
					if (key === "set-cookie") body.headers.append(key, value);
					else if (!body.headers.has(key)) body.headers.set(key, value);
				}
				try {
					keepCookiesPrivate(body.headers, this.sessionLoaded);
				} catch {}
			}
			return body;
		}
		if (response.headersInitialized || this.sessionLoaded) keepCookiesPrivate(response.headers, this.sessionLoaded);

		const status = response.status;
		const headers = response.headersInitialized ? response.headers : undefined;

		if (body === undefined || body === null) {
			return new Response(null, { status, headers });
		}

		if (typeof body === "string") {
			if (!headers?.has("Content-Type")) {
				// v1 leaned on Oak's sniffing; controllers return bare HTML
				// strings and expect a browser to render them.
				const type = body.startsWith("<") ? "text/html; charset=utf-8" : "text/plain; charset=utf-8";
				(headers ?? response.headers).set("Content-Type", type);
			}
			return new Response(body, { status, headers: response.headers });
		}

		if (
			body instanceof Blob ||
			body instanceof ArrayBuffer ||
			ArrayBuffer.isView(body) ||
			body instanceof ReadableStream ||
			body instanceof FormData ||
			body instanceof URLSearchParams
		) {
			// Bun.file() lands here and is handed straight to the kernel.
			return new Response(body as BodyInit, { status, headers });
		}

		const json = JSON.stringify(body);
		const out = headers ?? response.headers;
		if (!out.has("Content-Type")) out.set("Content-Type", "application/json; charset=utf-8");
		return new Response(json, { status, headers: out });
	}
}

export type Middleware = (ctx: Context, next: () => Promise<void>) => void | Promise<void>;
export type Handler = (ctx: Context) => unknown | Promise<unknown>;
