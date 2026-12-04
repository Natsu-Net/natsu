import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, SqliteAdapter, type SessionEvent } from "../index.ts";

const dirs: string[] = [];

function pair(options: { maxAnonymousPerIp?: number } = {}): [SessionManager, SessionManager] {
	const dir = mkdtempSync(join(tmpdir(), "natsu-session-cluster-"));
	dirs.push(dir);
	const path = join(dir, "sessions.sqlite");
	const make = () => new SessionManager({ adapter: new SqliteAdapter({ path }), sweepInterval: 0, ...options });
	return [make(), make()];
}

function relay(from: SessionManager, to: SessionManager): Promise<void>[] {
	const pending: Promise<void>[] = [];
	from.watch((event: SessionEvent) => {
		pending.push(to.applyRemote(event));
	});
	return pending;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("sessions shared by several processes", () => {
	test("writes to different keys from two processes both land", async () => {
		const [a, b] = pair();
		const created = a.create();
		created.Set("seed", 1);
		await a.persist(created);

		const inA = await a.get(created.id);
		const inB = await b.get(created.id);
		inA!.Set("fromA", true);
		inB!.Set("fromB", true);
		await a.persist(inA!);
		await b.persist(inB!);

		a.evict();
		const reloaded = await a.get(created.id);
		expect(reloaded?.data).toEqual({ seed: 1, fromA: true, fromB: true });
		await a.close();
		await b.close();
	});

	test("a renewal in one process does not undo a sign-in in another", async () => {
		const [a, b] = pair();
		const created = a.create();
		created.Set("cart", 1);
		await a.persist(created);
		const stale = await b.get(created.id);

		const live = await a.get(created.id);
		live!.Set("user", { id: 7 });
		await a.persist(live!);

		stale!.Renew(3600);
		await b.persist(stale!);

		b.evict();
		expect((await b.get(created.id))?.Get("user")).toEqual({ id: 7 });
		await a.close();
		await b.close();
	});

	test("a write elsewhere refreshes the live copy in place", async () => {
		const [a, b] = pair();
		const pending = relay(a, b);
		const created = a.create();
		await a.persist(created);
		const held = await b.get(created.id);

		const live = await a.get(created.id);
		live!.Set("user", { id: 9 });
		await a.persist(live!);
		await Promise.all(pending);

		expect(held!.Get("user")).toEqual({ id: 9 });
		expect(await b.get(created.id)).toBe(held!);
		await a.close();
		await b.close();
	});

	test("a refresh keeps what this process changed and has not saved", async () => {
		const [a, b] = pair();
		const pending = relay(a, b);
		const created = a.create();
		await a.persist(created);
		const held = await b.get(created.id);
		held!.Set("draft", "mine");

		const live = await a.get(created.id);
		live!.Set("user", { id: 3 });
		await a.persist(live!);
		await Promise.all(pending);

		expect(held!.Get("draft")).toBe("mine");
		expect(held!.Get("user")).toEqual({ id: 3 });
		await b.persist(held!);
		a.evict();
		expect((await a.get(created.id))?.data).toEqual({ draft: "mine", user: { id: 3 } });
		await a.close();
		await b.close();
	});

	test("a sign-out elsewhere ends the session here, and a late save does not bring it back", async () => {
		const [a, b] = pair();
		const pending = relay(a, b);
		const created = a.create();
		created.Set("user", { id: 1 });
		await a.persist(created);
		const held = await b.get(created.id);
		const late = held!;

		await a.destroy(created.id);
		await Promise.all(pending);

		expect(await b.get(created.id)).toBeUndefined();
		late.Set("touched", true);
		await late.Save();
		expect(await b.adapter.load(created.id)).toBeUndefined();
		await a.close();
		await b.close();
	});

	test("a save racing a destroy that this process has not heard of yet does not resurrect the row", async () => {
		const [a, b] = pair();
		const created = a.create();
		await a.persist(created);
		const held = await b.get(created.id);
		await a.destroy(created.id);

		held!.Renew(60);
		await b.persist(held!);
		expect(await b.adapter.load(created.id)).toBeUndefined();
		expect(held!.destroyed).toBe(true);
		await a.close();
		await b.close();
	});

	test("the anonymous cap per address counts sessions made in every process", async () => {
		const [a, b] = pair({ maxAnonymousPerIp: 2 });
		const toB = relay(a, b);
		const toA = relay(b, a);
		const first = a.create("203.0.113.9");
		await a.persist(first);
		const second = b.create("203.0.113.9");
		await b.persist(second);
		await Promise.all([...toB, ...toA]);

		const third = a.create("203.0.113.9");
		await a.persist(third);
		await Promise.all([...toB, ...toA]);

		expect(await a.adapter.load(first.id)).toBeUndefined();
		expect(await b.get(first.id)).toBeUndefined();
		expect(await b.get(second.id)).toBe(second);
		await a.close();
		await b.close();
	});

	test("sessions another worker swept stop counting here", async () => {
		const [a, b] = pair({ maxAnonymousPerIp: 100 });
		const pending = relay(a, b);
		for (let made = 0; made < 50; made++) await a.persist(a.create("203.0.113.20"));
		await Promise.all(pending);
		expect(b.heldCount()).toBe(50);
		await a.sweep(Date.now() / 1000 + 365 * 24 * 3600);
		await Promise.all(pending);
		expect(b.heldCount()).toBe(0);
		await a.close();
		await b.close();
	});

	test("a hold from another worker expires here even when no release arrives", async () => {
		const [a, b] = pair({ maxAnonymousPerIp: 100 });
		const pending = relay(a, b);
		for (let made = 0; made < 5; made++) await a.persist(a.create("203.0.113.21"));
		await Promise.all(pending);
		expect(b.heldCount("203.0.113.21")).toBe(5);
		await b.sweep(Date.now() / 1000 + 365 * 24 * 3600);
		expect(b.heldCount()).toBe(0);
		await a.close();
		await b.close();
	});
});
