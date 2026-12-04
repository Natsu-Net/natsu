import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Application, INTERNAL_PEER_HEADER, INTERNAL_SECRET_HEADER, UPGRADED } from "../src/server.ts";
import { Router } from "../src/router.ts";
import { invalidate, signTags } from "../src/invalidate.ts";
import { resetLive } from "../src/live.ts";
import { reset } from "./helpers.ts";

const SECRET = "internal-secret-for-tests";

let app: Application;

beforeEach(() => {
	reset({ General: { logFormat: "", logLevel: "silent", socketRequireOrigin: false } });
	resetLive();
	const routes = new Router();
	routes.get("/who", (ctx) => {
		ctx.response.body = { ip: ctx.ip, secret: ctx.request.headers.get(INTERNAL_SECRET_HEADER), peer: ctx.request.headers.get(INTERNAL_PEER_HEADER) };
	});
	routes.get("/plain", (ctx) => {
		ctx.response.body = "plain";
	});
	app = new Application({ sessions: false });
});

afterEach(async () => {
	await app.close(true);
});

function nextFrame(ws: WebSocket): Promise<string> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("no frame")), 2000);
		ws.addEventListener("message", (event) => {
			clearTimeout(timer);
			resolve(String(event.data));
		}, { once: true });
	});
}

function opened(ws: WebSocket): Promise<void> {
	return new Promise((resolve, reject) => {
		ws.addEventListener("open", () => resolve(), { once: true });
		ws.addEventListener("error", () => reject(new Error("socket failed")), { once: true });
	});
}

describe("intercept", () => {
	test("answers before the route when it returns a response", async () => {
		const server = await app.start({
			port: 0,
			hostname: "127.0.0.1",
			quiet: true,
			intercept: (request) => (new URL(request.url).pathname === "/who" ? new Response("elsewhere") : undefined),
		});
		expect(await (await fetch(`${server.url.origin}/who`)).text()).toBe("elsewhere");
		expect(await (await fetch(`${server.url.origin}/plain`)).text()).toBe("plain");
	});

	test("an upgraded socket is left to the websocket handler", async () => {
		const server = await app.start({
			port: 0,
			hostname: "127.0.0.1",
			quiet: true,
			intercept: (request, srv) => (srv.upgrade(request, { data: { mine: true } as never }) ? UPGRADED : undefined),
			websocket: {
				open(ws) {
					(ws as unknown as { send(text: string): void }).send("hello from the app");
				},
			},
		});
		const ws = new WebSocket(`ws://127.0.0.1:${server.port}/anything`);
		const frame = nextFrame(ws);
		await opened(ws);
		expect(await frame).toBe("hello from the app");
		ws.close();
	});
});

describe("listenInternal", () => {
	test("refuses a request without the secret", async () => {
		await app.start({ port: 0, hostname: "127.0.0.1", quiet: true });
		const internal = app.listenInternal({ secret: SECRET });
		expect((await fetch(`${internal.url.origin}/who`)).status).toBe(403);
		expect((await fetch(`${internal.url.origin}/who`, { headers: { [INTERNAL_SECRET_HEADER]: "wrong-secret-of-same-len" } })).status).toBe(403);
	});

	test("serves as the peer the forwarding process names, without showing the secret to the app", async () => {
		await app.start({ port: 0, hostname: "127.0.0.1", quiet: true });
		const internal = app.listenInternal({ secret: SECRET });
		const answer = await fetch(`${internal.url.origin}/who`, { headers: { [INTERNAL_SECRET_HEADER]: SECRET, [INTERNAL_PEER_HEADER]: "203.0.113.7" } });
		expect(answer.status).toBe(200);
		expect(await answer.json()).toEqual({ ip: "203.0.113.7", secret: null, peer: null });
	});

	test("live data reaches sockets on the internal listener as well as the public one", async () => {
		const server = await app.start({ port: 0, hostname: "127.0.0.1", quiet: true });
		const internal = app.listenInternal({ secret: SECRET });
		const signed = signTags(["thing:1"]);
		const viaPublic = new WebSocket(`ws://127.0.0.1:${server.port}/_uwu/socket`);
		const viaInternal = new WebSocket(`ws://127.0.0.1:${internal.port}/_uwu/socket`, { headers: { [INTERNAL_SECRET_HEADER]: SECRET, [INTERNAL_PEER_HEADER]: "198.51.100.2" } } as never);
		await Promise.all([opened(viaPublic), opened(viaInternal)]);
		for (const ws of [viaPublic, viaInternal]) ws.send(JSON.stringify({ t: "watch", tags: signed }));
		await Bun.sleep(50);
		const frames = Promise.all([nextFrame(viaPublic), nextFrame(viaInternal)]);
		invalidate("thing:1");
		expect((await frames).map((frame) => JSON.parse(frame))).toEqual([
			{ t: "invalidate", tag: "thing:1" },
			{ t: "invalidate", tag: "thing:1" },
		]);
		viaPublic.close();
		viaInternal.close();
	});

	test("stop closes the internal listener too", async () => {
		await app.start({ port: 0, hostname: "127.0.0.1", quiet: true });
		const internal = app.listenInternal({ secret: SECRET });
		const origin = internal.url.origin;
		await app.stop(true);
		expect(app.internalServer).toBeUndefined();
		await expect(fetch(`${origin}/who`)).rejects.toThrow();
	});

	test("a reload keeps the intercept and gives the internal listener the new routes", async () => {
		const server = await app.start({
			port: 0,
			hostname: "127.0.0.1",
			quiet: true,
			intercept: (request) => (new URL(request.url).pathname === "/who" ? new Response("elsewhere") : undefined),
		});
		const internal = app.listenInternal({ secret: SECRET });
		new Router().get("/late", (ctx) => {
			ctx.response.body = "late route";
		});
		app.reload();
		expect(await (await fetch(`${server.url.origin}/who`)).text()).toBe("elsewhere");
		expect(await (await fetch(`${server.url.origin}/late`)).text()).toBe("late route");
		const late = await fetch(`${internal.url.origin}/late`, { headers: { [INTERNAL_SECRET_HEADER]: SECRET, [INTERNAL_PEER_HEADER]: "203.0.113.8" } });
		expect(await late.text()).toBe("late route");
	});
});
