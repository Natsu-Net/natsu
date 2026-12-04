/**
 * The application: `Bun.serve` plus a middleware chain.
 *
 * Route *matching* is Bun's — the compiled router hands `Bun.serve` a `routes`
 * object, so `/users/:id` is resolved natively before any JavaScript runs. What
 * this file owns is everything around the handler: the middleware chain, the
 * context, error handling, and start/stop/restart.
 */

import type { BunRequest, ServeOptions } from "bun";
import { timingSafeEqual } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { Context, type Handler, type Middleware, type NatsuServer, type NatsuSocketData, type ResponseBody } from "./context.ts";
import { config as globalConfig, type NatsuConfig } from "./config.ts";
import { CLog, formatLine, log, setLogLevel } from "./logger.ts";
import { Router, type RouteEntry } from "./router.ts";
import { type Session, SessionManager, sessionMiddleware } from "./session/session.ts";
import { StaticFiles } from "./static.ts";
import { isIslandRequest, refuseBeforeHandler, refuseWithoutRoute } from "./navigate.ts";
import { type LocalePrefixOptions, type LocaleRouting, isExcluded, localeRouting, localizeHtml, localizeTarget, splitLocale, strippedRequest } from "./locale.ts";
import { SOCKET_PATH, type LiveHooks, addLiveServer, configureLive, liveWebSocketHandler, sameOriginSocket, setLiveHooks, setLiveServer, socketCountFor, upgradeLive } from "./live.ts";

export type ErrorHandler = (error: Error, ctx: Context) => void | Promise<void>;

export interface ApplicationOptions {
	config?: NatsuConfig;
	/** Document root override; defaults to the config's. */
	cwd?: string;
	/** Pass a manager to share one store between apps, or false to disable. */
	sessions?: SessionManager | false;
}

export interface StartOptions {
	port?: number;
	hostname?: string;
	development?: boolean;
	/** Bind the same port from several processes. */
	reusePort?: boolean;
	/** Suppress the boot banner. */
	quiet?: boolean;
	/**
	 * The app's own WebSocket handler.
	 *
	 * natsu serves its live-state socket on the same port and hands this
	 * anything it does not recognise, so an app with its own protocol no longer
	 * has to bypass `start()` and call `Bun.serve` itself — which is what every
	 * app that wanted a socket used to do.
	 */
	websocket?: Partial<Bun.WebSocketHandler<never>>;
	/**
	 * Serve the live-state socket at `/_uwu/socket`. On by default; turn it off
	 * for an app that uses no `@State` classes and wants the path free.
	 */
	live?: boolean;
	/**
	 * Called when a live socket opens and closes.
	 *
	 * The socket is natsu's, so only natsu sees it come and go; an app that
	 * wants a presence list has no other way to know.
	 */
	liveHooks?: LiveHooks;
	/**
	 * Called to upgrade a request the app's own handler wants. Return a
	 * Response to refuse, or undefined once upgraded.
	 */
	upgrade?: (request: Request, server: NatsuServer) => Response | undefined;
	intercept?: Interceptor;
}

export const UPGRADED: unique symbol = Symbol("natsu.upgraded");

export type Interception = Response | typeof UPGRADED | undefined;

export type Interceptor = (request: Request, server: NatsuServer) => Interception | Promise<Interception>;

export const INTERNAL_SECRET_HEADER = "x-natsu-internal-secret";
export const INTERNAL_PEER_HEADER = "x-natsu-peer";

export interface InternalListenOptions {
	secret: string;
	hostname?: string;
	port?: number;
	start?: StartOptions;
}

type ServeHandler = (request: BunRequest, server: NatsuServer) => Response | Promise<Response | undefined> | undefined;

function intercepted(handler: ServeHandler, intercept: Interceptor): ServeHandler {
	return async (request, server) => {
		const answer = await intercept(request, server);
		if (answer === UPGRADED) return undefined;
		if (answer) return answer;
		return handler(request, server);
	};
}

function sameSecret(given: string | null, secret: string): boolean {
	if (!given) return false;
	const a = Buffer.from(given);
	const b = Buffer.from(secret);
	return a.length === b.length && timingSafeEqual(a, b);
}

function peerServer(server: NatsuServer, peer: string): NatsuServer {
	const address = peer ? { address: peer, family: peer.includes(":") ? "IPv6" : "IPv4", port: 0 } : null;
	return new Proxy(server, {
		get(target, property) {
			if (property === "requestIP") return () => address;
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

function fromPeer(handler: ServeHandler, secret: string): ServeHandler {
	return (request, server) => {
		if (!sameSecret(request.headers.get(INTERNAL_SECRET_HEADER), secret)) return new Response("Forbidden", { status: 403 });
		const peer = request.headers.get(INTERNAL_PEER_HEADER) ?? "";
		request.headers.delete(INTERNAL_SECRET_HEADER);
		request.headers.delete(INTERNAL_PEER_HEADER);
		return handler(request, peerServer(server, peer));
	};
}

function wrapServe<T extends { routes?: unknown; fetch?: unknown }>(options: T, wrap: (handler: ServeHandler) => ServeHandler): T {
	const routes = options.routes as Record<string, ServeHandler> | undefined;
	return {
		...options,
		routes: routes ? Object.fromEntries(Object.entries(routes).map(([path, handler]) => [path, wrap(handler)])) : routes,
		fetch: wrap(options.fetch as ServeHandler),
	};
}

function ownLimits(handler: Partial<Bun.WebSocketHandler<never>> | undefined): Partial<Bun.WebSocketHandler<never>> {
	const limits: Partial<Bun.WebSocketHandler<never>> = {};
	if (handler?.maxPayloadLength !== undefined) limits.maxPayloadLength = handler.maxPayloadLength;
	if (handler?.idleTimeout !== undefined) limits.idleTimeout = handler.idleTimeout;
	return limits;
}

export type UpgradeGuard = (ctx: Context) => boolean | Response | Promise<boolean | Response>;

type Terminal = (ctx: Context) => Promise<void>;

export class Application {
	public readonly config: NatsuConfig;
	public sessions: SessionManager | undefined;
	public statics: StaticFiles | undefined;

	private readonly userMiddleware: Middleware[] = [];
	private chain: ((ctx: Context, terminal: Terminal) => Promise<void>) | undefined;
	private serverRef: NatsuServer | undefined;
	private internalRef: NatsuServer | undefined;
	private dropInternal: (() => void) | undefined;
	private startOptions: StartOptions = {};
	private internalOptions: InternalListenOptions | undefined;
	private errorHandler: ErrorHandler | undefined;
	private upgradeGuardHandler: UpgradeGuard | undefined;
	private notFoundHandler: Handler | undefined;
	private locales: LocaleRouting | undefined;
	private readonly cwd: string;

	constructor(options: ApplicationOptions = {}) {
		this.config = options.config ?? globalConfig;
		this.cwd = options.cwd ?? process.cwd();
		setLogLevel(this.config.General.logLevel);

		if (options.sessions instanceof SessionManager) this.sessions = options.sessions;
		else if (options.sessions !== false && this.config.Session.enabled && this.config.Session.driver !== "none") {
			this.sessions = SessionManager.fromConfig(this.config);
		}

		if (this.config.Static.enabled) this.statics = StaticFiles.fromConfig(this.config, this.cwd);
	}

	public get server(): NatsuServer | undefined {
		return this.serverRef;
	}

	public get running(): boolean {
		return this.serverRef !== undefined;
	}

	/** Append application middleware. Runs after the built-ins, in call order. */
	public use(middleware: Middleware): this {
		this.userMiddleware.push(middleware);
		this.chain = undefined;
		return this;
	}

	public upgradeGuard(guard: UpgradeGuard | undefined): this {
		this.upgradeGuardHandler = guard;
		return this;
	}

	public onError(handler: ErrorHandler): this {
		this.errorHandler = handler;
		return this;
	}

	/**
	 * What answers a request nothing else did: no route, no static file, or a
	 * route that wrote nothing. Runs after both, inside the middleware (the
	 * session, the access log and Assets see its answer). `mountPages` sets it
	 * to draw `pages/_error.uwu` with a 404. Pass undefined to remove it.
	 */
	public notFound(handler: Handler | undefined): this {
		this.notFoundHandler = handler;
		return this;
	}

	/**
	 * Serve every route again under each language prefix: `/fr/servers` runs
	 * the `/servers` route with `ctx.locale = "fr"` and a request that no
	 * longer carries the prefix, and links and redirects in its answer keep the
	 * prefix (see `src/locale.ts`). Call it before `start()`; pass undefined to
	 * turn it off.
	 */
	public localePrefixes(options: LocalePrefixOptions | undefined): this {
		this.locales = options ? localeRouting(options) : undefined;
		return this;
	}

	public get localeRouting(): LocaleRouting | undefined {
		return this.locales;
	}

	// --- request path ------------------------------------------------------

	/**
	 * Run the whole pipeline for one request, without binding a socket.
	 *
	 * Pattern matching belongs to `Bun.serve`, so this looks the path up
	 * literally: `/u/:id` is found, `/u/7` is not. Pass `params` for what the
	 * pattern would have captured.
	 */
	public async handle(request: Request, server?: NatsuServer, params?: Record<string, string>): Promise<Response> {
		const localized = this.localizedRequest(request);
		if (localized) return this.run(localized.request, server, this.terminalFor(this.lookup(localized.request)), params, localized.locale);
		return this.run(request, server, this.terminalFor(this.lookup(request)), params);
	}

	/** The request without its language prefix, when it has one this app serves. */
	private localizedRequest(request: Request): { request: Request; locale: string } | null {
		if (!this.locales) return null;
		let pathname: string;
		try {
			pathname = new URL(request.url).pathname;
		} catch {
			return null;
		}
		const split = splitLocale(this.locales, pathname);
		return split ? { request: strippedRequest(request, split.path), locale: split.locale } : null;
	}

	private lookup(request: Request): RouteEntry | undefined {
		const { entries } = Router.routes();
		const url = request.url;
		const schemeEnd = url.indexOf("://");
		const start = schemeEnd === -1 ? 0 : url.indexOf("/", schemeEnd + 3);
		if (start === -1) return entries.get("/");
		const query = url.indexOf("?", start);
		const hash = url.indexOf("#", start);
		const end = query === -1 ? (hash === -1 ? url.length : hash) : query;
		return entries.get(url.slice(start, end));
	}

	/**
	 * Build the terminal for a route, once per route rather than per request.
	 *
	 * The try/catch sits *inside* the chain on purpose: a handler that throws
	 * must still come back through the middleware as an ordinary response, so
	 * the access log records the 500 and the session is still written out.
	 * Middleware that throws is caught further out, in `run`.
	 */
	private terminalFor(entry: RouteEntry | undefined): Terminal {
		const inner: Terminal = entry ? (ctx) => this.routeTerminal(ctx, entry) : (ctx) => this.fallbackTerminal(ctx);
		return async (ctx: Context) => {
			try {
				await inner(ctx);
			} catch (error) {
				await this.handleError(error, ctx);
			}
			// Inside the chain, so the links are rewritten before a middleware
			// such as compression turns the page into bytes.
			if (ctx.locale) localizeBody(ctx);
		};
	}

	private async run(
		request: Request,
		server: NatsuServer | undefined,
		terminal: Terminal,
		params?: Record<string, string>,
		locale?: string,
	): Promise<Response> {
		const ctx = new Context(request, server, params);
		ctx.trustProxy = this.config.General.proxy;
		ctx.proxyHops = this.config.General.proxyHops;
		if (locale && this.locales) {
			ctx.locale = locale;
			ctx.localeRouting = this.locales;
		}

		try {
			this.chain ??= compose([...this.builtins(), ...this.userMiddleware]);
			await this.chain(ctx, terminal);
		} catch (error) {
			await this.handleError(error, ctx);
		}
		// Again outside every middleware: a redirect or a page one of them
		// answered by itself (a body still text) keeps the language too.
		if (ctx.locale) localizeAnswer(ctx);

		return ctx.toResponse();
	}

	private async routeTerminal(ctx: Context, entry: RouteEntry): Promise<void> {
		ctx.route = entry.path;
		// v1 served `public/` ahead of the router; apps that relied on a file
		// shadowing a route can turn that back on.
		if (this.config.Static.beforeRoutes && this.statics && (await this.statics.serve(ctx))) return;

		const handler = entry.select(ctx.method, ctx.host);
		if (!handler) {
			const known =
				entry.catchAll || entry.allow.includes(ctx.method) || (ctx.method === "HEAD" && entry.allow.includes("GET"));
			// The path exists but not for this method: that is a 405, and the
			// Allow header is required with it. A *host* mismatch is not —
			// as far as this host is concerned the path does not exist.
			if (!known) {
				ctx.response.status = 405;
				ctx.response.headers.set("Allow", entry.allow.filter((m) => m !== "*").join(", "));
				ctx.response.body = "Method Not Allowed";
				return;
			}
			return this.fallbackTerminal(ctx);
		}

		// A page navigation runs only a route that opted in (navigable()), and
		// is refused here, before the handler, otherwise: a GET that does
		// something must not run once for the soft visit and again for the
		// real load that follows the refusal. An island fetch, likewise, runs
		// only an island() route.
		if ((ctx.nav.requested || isIslandRequest(ctx)) && refuseBeforeHandler(ctx, handler)) return;

		const started = Bun.nanoseconds();
		await this.invoke(handler, ctx);
		ctx.timings.controllerMs = (Bun.nanoseconds() - started) / 1e6;

		// A guard that refused, or a handler that wrote nothing, still owes the
		// client an answer.
		if (ctx.response.body === undefined && !ctx.response.statusSet) await this.answerNotFound(ctx);
	}

	private async answerNotFound(ctx: Context): Promise<void> {
		if (this.notFoundHandler) await this.invoke(this.notFoundHandler, ctx);
		if (ctx.response.body === undefined && !ctx.response.statusSet) {
			ctx.response.status = 404;
			ctx.response.body = "Not Found";
		}
	}

	private async invoke(handler: Handler, ctx: Context): Promise<void> {
		const result = await handler(ctx);
		// Returning a value is an alternative to assigning `ctx.response.body`;
		// an explicit assignment always wins.
		if (result !== undefined && ctx.response.body === undefined) ctx.response.body = result as ResponseBody;
	}

	private async fallbackTerminal(ctx: Context): Promise<void> {
		// No route: a static file or the 404 is never a page in the visitor's shell.
		if ((ctx.nav.requested || isIslandRequest(ctx)) && refuseWithoutRoute(ctx)) return;
		// With `beforeRoutes` the files are tried ahead of a matched route; a
		// path no route matches has not been tried yet, so it is tried here
		// either way.
		if (this.statics && (await this.statics.serve(ctx))) return;
		if (ctx.response.body === undefined && !ctx.response.statusSet) await this.answerNotFound(ctx);
	}

	private async handleError(error: unknown, ctx: Context): Promise<void> {
		const err = error instanceof Error ? error : new Error(String(error));
		if (this.errorHandler) {
			await this.errorHandler(err, ctx);
			if (ctx.response.body !== undefined || ctx.response.statusSet) return;
		}
		log.error(`${ctx.method} ${ctx.path} <red>${err.message}</red>\n${err.stack ?? ""}`);
		ctx.response.status = 500;
		ctx.response.body = this.config.General.development
			? `500 Internal Server Error\n\n${err.stack ?? err.message}`
			: "Internal Server Error";
	}

	// --- built-in middleware ----------------------------------------------

	private builtins(): Middleware[] {
		const middleware: Middleware[] = [];
		if (this.config.General.logFormat) middleware.push(this.requestLogger());
		if (this.sessions) middleware.push(sessionMiddleware(this.sessions));
		return middleware;
	}

	private requestLogger(): Middleware {
		const format = this.config.General.logFormat;
		const ignore = this.config.General.logIgnore;
		return async (ctx, next) => {
			const path = ctx.path;
			for (const prefix of ignore) {
				if (path === prefix || path.startsWith(prefix)) return next();
			}
			// nanoseconds() is monotonic; Date.now() can step backwards and
			// report a negative duration.
			const started = Bun.nanoseconds();
			await next();
			const ms = (Bun.nanoseconds() - started) / 1e6;
			const colour = ms > 1000 ? "red" : ms > 500 ? "yellow" : "green";
			CLog(
				formatLine(format, {
					method: ctx.method,
					path,
					status: ctx.response.status,
					ms: ms.toFixed(2),
					color: colour,
					ip: ctx.ip,
					host: ctx.host,
				}),
			);
		};
	}

	// --- lifecycle ---------------------------------------------------------

	/** Compile the route table into the shape `Bun.serve` wants. */
	public buildRoutes(): Record<string, (request: BunRequest, server: NatsuServer) => Promise<Response>> {
		const routes: Record<string, (request: BunRequest, server: NatsuServer) => Promise<Response>> = {};
		const locales = this.locales;
		for (const [path, entry] of Router.routes().entries) {
			const terminal = this.terminalFor(entry);
			routes[path] = (request, server) => this.run(request, server, terminal, request.params as Record<string, string>);
			if (!locales || isExcluded(locales, path)) continue;
			for (const locale of locales.prefixes) {
				const serve = (request: BunRequest, server: NatsuServer) =>
					this.run(strippedRequest(request, path === "/" ? "/" : stripPrefix(request.url, locale)), server, terminal, request.params as Record<string, string>, locale);
				if (path === "/") {
					routes[`/${locale}`] = serve;
					routes[`/${locale}/`] = serve;
				} else routes[`/${locale}${path}`] = serve;
			}
		}
		return routes;
	}

	/**
	 * Put the live socket in the route table, not only in `fetch`.
	 *
	 * Bun matches `routes` before it ever calls `fetch`, so an app with a
	 * catch-all — which every app that renders its own 404 page has — was
	 * answering the handshake itself with a 404. The socket has to be a route
	 * to win, and an exact path beats a wildcard.
	 */
	private socketRoute(
		live: boolean,
		routes: Record<string, (request: BunRequest, server: NatsuServer) => Promise<Response>>,
	): Record<string, (request: BunRequest, server: NatsuServer) => Promise<Response>> {
		if (!live) return routes;
		return {
			...routes,
			[SOCKET_PATH]: (request: BunRequest, server: NatsuServer) => this.upgradeSocket(request, server),
		};
	}

	private serveOptions(options: StartOptions): ServeOptions<NatsuSocketData> {
		const live = options.live !== false;
		const { General } = this.config;
		configureLive({
			messageRate: General.socketMessageRate,
			messageBurst: General.socketMessageBurst,
			silenceSeconds: General.socketSilenceTimeout,
		});
		const terminal = this.terminalFor(undefined);
		const serve = this.baseServeOptions(options, live, General, terminal);
		return options.intercept ? wrapServe(serve, (handler) => intercepted(handler, options.intercept!)) : serve;
	}

	private baseServeOptions(
		options: StartOptions,
		live: boolean,
		General: NatsuConfig["General"],
		terminal: Terminal,
	): ServeOptions<NatsuSocketData> {
		return {
			port: options.port ?? this.config.General.port,
			hostname: options.hostname ?? this.config.General.listenOn,
			development: options.development ?? this.config.General.development,
			reusePort: options.reusePort ?? false,
			maxRequestBodySize: General.maxRequestBodySize,
			routes: this.socketRoute(live, this.buildRoutes()),
			websocket:
				options.websocket || live
					? {
							maxPayloadLength: this.config.General.socketMaxPayload,
							idleTimeout: this.config.General.socketIdleTimeout,
							...liveWebSocketHandler(options.websocket),
							...ownLimits(options.websocket),
						}
					: undefined,
			fetch: async (request: Request, server: NatsuServer) => {
				// The upgrade has to happen before the middleware chain: a
				// handshake that went through the chain would get a body, and a
				// request with a body cannot be upgraded.
				let pathname: string;
				try {
					pathname = new URL(request.url).pathname;
				} catch {
					return new Response("Bad Request", { status: 400 });
				}
				if (live && pathname === SOCKET_PATH) {
					// The session decides which state this connection can see,
					// so it is resolved here and nowhere else — a frame never
					// names a scope.
					return this.upgradeSocket(request, server);
				}
				if (options.upgrade) {
					const refused = options.upgrade(request, server);
					if (refused !== undefined) return refused;
					if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
						return undefined as unknown as Response;
					}
				}
				const localized = this.localizedRequest(request);
				if (localized) return this.run(localized.request, server, terminal, undefined, localized.locale);
				return this.run(request, server, terminal);
			},
			error: (error: Error) => {
				// Only reached if the pipeline itself failed to produce a
				// Response, which means something is wrong with natsu.
				log.error(`<red>unhandled</red> ${error.stack ?? error.message}`);
				return new Response("Internal Server Error", { status: 500 });
			},
		} as unknown as ServeOptions<NatsuSocketData>;
	}

	private async upgradeSocket(request: Request, server: NatsuServer): Promise<Response> {
		const { General } = this.config;
		if (!sameOriginSocket(request, General.url, { allowed: General.socketAllowedOrigins, requireOrigin: General.socketRequireOrigin })) return new Response("Forbidden", { status: 403 });

		const probe = new Context(request, server);
		probe.trustProxy = General.proxy;
		probe.proxyHops = General.proxyHops;
		const verdict = await this.guardUpgrade(probe);
		if (verdict) return verdict;
		const ip = probe.ip;

		const resolved = await this.socketScope(request);
		const session = resolved && !resolved.destroyed ? resolved : undefined;
		if (General.socketMaxPerIp > 0 && ip && socketCountFor(ip) >= General.socketMaxPerIp) {
			return new Response("Too Many Connections", { status: 429 });
		}
		return upgradeLive(request, server, session?.id ?? "", session, ip) ?? (undefined as unknown as Response);
	}

	private async guardUpgrade(probe: Context): Promise<Response | undefined> {
		if (!this.upgradeGuardHandler) return undefined;
		try {
			const verdict = await this.upgradeGuardHandler(probe);
			if (verdict === true) return undefined;
			return verdict instanceof Response ? verdict : new Response("Forbidden", { status: 403 });
		} catch {
			return new Response("Forbidden", { status: 403 });
		}
	}

	/**
	 * The session id a live socket belongs to, or "" when there is none.
	 *
	 * A handshake carries cookies like any other request, so the session is
	 * read the same way — but it is never *created* here: an unauthenticated
	 * socket gets no session rather than minting one, so a global store still
	 * works and a session store simply has nothing to resolve against.
	 */
	private async socketScope(request: Request): Promise<Session | undefined> {
		if (!this.sessions) return undefined;
		try {
			const ctx = new Context(request);
			const id = ctx.cookies.get(this.sessions.cookieName);
			if (!id) return undefined;
			const session = await this.sessions.get(id);
			return session && !session.destroyed && !session.IsExpired() ? session : undefined;
		} catch {
			return undefined;
		}
	}

	/** Bind and start serving. Starting an already-running app reloads it instead. */
	public async start(options: StartOptions = {}): Promise<NatsuServer> {
		if (this.serverRef) return this.reload(options);

		this.chain = compose([...this.builtins(), ...this.userMiddleware]);
		this.startOptions = options;
		this.serverRef = Bun.serve(this.serveOptions(options));
		setLiveServer(this.serverRef);
		if (options.liveHooks) setLiveHooks(options.liveHooks);

		if (!options.quiet) {
			CLog(`[<green>natsu</green>] listening on <cyan>${this.serverRef.url.href}</cyan>`);
			CLog(`[<green>natsu</green>] public url <cyan>${this.config.General.url}</cyan>`);
			CLog(`[<green>natsu</green>] <yellow>${Router.records().length}</yellow> routes registered`);
		}
		return this.serverRef;
	}

	public listenInternal(options: InternalListenOptions): NatsuServer {
		if (this.internalRef) return this.internalRef;
		if (options.secret.length < 16) throw new TypeError("natsu: an internal listener secret is at least 16 characters");
		this.internalOptions = options;
		const server = Bun.serve(this.internalServeOptions(options)) as unknown as NatsuServer;
		this.internalRef = server;
		this.dropInternal = addLiveServer(server);
		return server;
	}

	private internalServeOptions(options: InternalListenOptions): ServeOptions<NatsuSocketData> {
		const { intercept: _ignored, ...start } = options.start ?? {};
		const base = this.serveOptions({ ...start, port: options.port ?? 0, hostname: options.hostname ?? "127.0.0.1", reusePort: false });
		return wrapServe(base, (handler) => fromPeer(handler, options.secret));
	}

	public get internalServer(): NatsuServer | undefined {
		return this.internalRef;
	}

	/**
	 * Swap in the current route table without dropping connections — this is
	 * what makes `restart()` graceful.
	 */
	public reload(options: StartOptions = {}): NatsuServer {
		if (!this.serverRef) throw new Error("natsu: reload() before start()");
		this.chain = compose([...this.builtins(), ...this.userMiddleware]);
		this.startOptions = { ...this.startOptions, ...options };
		this.serverRef.reload(this.serveOptions(this.startOptions));
		if (this.internalRef && this.internalOptions) this.internalRef.reload(this.internalServeOptions(this.internalOptions));
		return this.serverRef;
	}

	/**
	 * Stop serving. By default in-flight requests are allowed to finish; pass
	 * true to cut active connections immediately.
	 */
	public async stop(force = false): Promise<void> {
		const internal = this.internalRef;
		this.internalRef = undefined;
		this.dropInternal?.();
		this.dropInternal = undefined;
		const server = this.serverRef;
		this.serverRef = undefined;
		await Promise.all([server?.stop(force), internal?.stop(force)]);
	}

	public async restart(options: StartOptions = {}): Promise<NatsuServer> {
		if (this.serverRef) return this.reload(options);
		return this.start(options);
	}

	/** Stop and release the session store. The app is not restartable after this. */
	public async close(force = false): Promise<void> {
		await this.stop(force);
		await this.sessions?.close();
		this.sessions = undefined;
	}
}

/** The path of `url` without its leading `/<locale>`. */
function stripPrefix(url: string, locale: string): string {
	const path = new URL(url).pathname;
	const rest = path.slice(locale.length + 1);
	return rest === "" ? "/" : rest;
}

function isHtml(ctx: Context): boolean {
	if (typeof ctx.response.body !== "string") return false;
	const type = ctx.response.headersInitialized ? ctx.response.headers.get("content-type") : null;
	if (type) return /^text\/html\b/i.test(type);
	return /^\s*</.test(ctx.response.body);
}

function localizeBody(ctx: Context): void {
	if (!ctx.locale || !ctx.localeRouting || !isHtml(ctx)) return;
	ctx.response.body = localizeHtml(ctx.localeRouting, ctx.locale, ctx.response.body as string);
}

function localizeAnswer(ctx: Context): void {
	if (!ctx.locale || !ctx.localeRouting) return;
	localizeBody(ctx);
	if (!ctx.response.headersInitialized) return;
	for (const name of ["location", "natsu-location"]) {
		const target = ctx.response.headers.get(name);
		if (target) ctx.response.headers.set(name, localizeTarget(ctx.localeRouting, ctx.locale, target));
	}
}

/**
 * koa-style composition. One closure per middleware per request is the price of
 * the `(ctx, next)` signature; the double-`next()` guard is worth the branch,
 * because that bug otherwise surfaces as a response that is silently wrong.
 */
export function compose(middleware: readonly Middleware[]): (ctx: Context, terminal: Terminal) => Promise<void> {
	return function run(ctx: Context, terminal: Terminal): Promise<void> {
		let last = -1;
		const dispatch = async (index: number): Promise<void> => {
			if (index <= last) throw new Error("natsu: next() called more than once in one middleware");
			last = index;
			if (index === middleware.length) return terminal(ctx);
			const fn = middleware[index];
			if (!fn) return;
			await fn(ctx, () => dispatch(index + 1));
		};
		return dispatch(0);
	};
}

/**
 * Import every `.ts`/`.js` file under a directory, deepest last, so route and
 * controller files register themselves by being loaded — v1's convention.
 */
export async function loadDirectory(dir: string): Promise<string[]> {
	const loaded: string[] = [];

	const walk = async (current: string): Promise<void> => {
		let entries;
		try {
			entries = readdirSync(current, { withFileTypes: true });
		} catch {
			return; // A missing routes/ or controller/ directory is not an error.
		}
		for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
			const full = join(current, entry.name);
			if (entry.isDirectory()) await walk(full);
			else if (/\.(ts|js|mjs)$/.test(entry.name)) {
				await import(full);
				loaded.push(full);
			}
		}
	};

	await walk(dir);
	return loaded;
}

/**
 * The process-wide application behind the v1-compatible `start`/`stop`/`restart`.
 *
 * Built on first use, not at import: constructing an Application opens the
 * session store, and importing a module should not create files.
 */
let defaultApp: Application | undefined;

export function getApp(options?: ApplicationOptions): Application {
	return (defaultApp ??= new Application(options));
}

/** Drop the default application (after closing it). Tests need this. */
export async function resetApp(): Promise<void> {
	await defaultApp?.close(true);
	defaultApp = undefined;
}

export const start = (options: StartOptions = {}): Promise<NatsuServer> => getApp().start(options);
export const stop = (force = false): Promise<void> => getApp().stop(force);
export const restart = (options: StartOptions = {}): Promise<NatsuServer> => getApp().restart(options);
