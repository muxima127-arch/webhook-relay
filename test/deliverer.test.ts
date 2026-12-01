import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPgliteDb } from "../src/db/adapters.js";
import type { Db } from "../src/db/types.js";
import { Deliverer } from "../src/deliverer.js";
import { Store } from "../src/store.js";
import { fakeClock, resetTables } from "./helpers.js";

const DEST = "https://destination.example.test/hook";

describe("Deliverer", () => {
  let db: Db;
  let store: Store;
  beforeAll(async () => {
    db = await createPgliteDb();
    store = new Store(db);
    await store.migrate();
  }, 60_000);
  afterAll(async () => {
    await db.close();
  });
  beforeEach(async () => {
    await resetTables(db);
  });

  function setup(statuses: (number | Error)[], maxAttempts = 5) {
    const clock = fakeClock();
    const calls: { url: string; init: RequestInit }[] = [];
    let i = 0;
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      const s = statuses[Math.min(i++, statuses.length - 1)]!;
      if (s instanceof Error) throw s;
      return new Response("", { status: s });
    }) as typeof fetch;
    const deliverer = new Deliverer({
      store,
      destination: DEST,
      maxAttempts,
      backoff: { baseMs: 1000, maxMs: 60_000 },
      timeoutMs: 1000,
      fetchImpl,
      now: clock.now,
    });
    return { clock, calls, deliverer };
  }

  it("retries 503 twice with backoff, then succeeds on the third attempt", async () => {
    const { clock, calls, deliverer } = setup([503, 503, 200]);
    await store.insertEvent("evt_1", '{"n":1}', clock.now());

    expect(await deliverer.tick()).toBe(1);
    expect(await deliverer.tick()).toBe(0); // backoff not elapsed
    clock.advance(1000);
    expect(await deliverer.tick()).toBe(1);
    clock.advance(1999);
    expect(await deliverer.tick()).toBe(0); // second delay is 2000ms
    clock.advance(1);
    expect(await deliverer.tick()).toBe(1);

    const ev = await store.getEvent("evt_1");
    expect(ev).toMatchObject({ status: "delivered", attempts: 3 });
    const hist = await store.listDeliveries("evt_1");
    expect(hist.map((h) => [h.attempt, h.statusCode, h.outcome])).toEqual([
      [1, 503, "retry"],
      [2, 503, "retry"],
      [3, 200, "success"],
    ]);
    expect(calls).toHaveLength(3);
    const h = calls[2]!.init.headers as Record<string, string>;
    expect(h["idempotency-key"]).toBe("evt_1");
    expect(h["x-relay-attempt"]).toBe("3");
    expect(calls[2]!.init.body).toBe('{"n":1}');
  });

  it("dead-letters an event after maxAttempts retryable failures", async () => {
    const { clock, deliverer } = setup([503], 3);
    await store.insertEvent("evt_1", "{}", clock.now());
    for (let i = 0; i < 3; i++) {
      await deliverer.tick();
      clock.advance(60_000);
    }
    const ev = await store.getEvent("evt_1");
    expect(ev?.status).toBe("dead");
    expect(ev?.attempts).toBe(3);
    expect(ev?.lastError).toMatch(/retries exhausted after 3 attempts/);
    expect(await deliverer.tick()).toBe(0); // dead events are not retried
    expect((await store.listDeliveries("evt_1")).map((h) => h.outcome)).toEqual(["retry", "retry", "dead"]);
  });

  it("treats 4xx (except 408/429) as permanent and dead-letters on the first attempt", async () => {
    const { clock, deliverer } = setup([400]);
    await store.insertEvent("evt_1", "{}", clock.now());
    await deliverer.tick();
    expect(await store.getEvent("evt_1")).toMatchObject({ status: "dead", attempts: 1 });
  });

  it("retries 429 and network errors", async () => {
    const { clock, deliverer } = setup([429, new TypeError("fetch failed"), 200]);
    await store.insertEvent("evt_1", "{}", clock.now());
    await deliverer.tick();
    clock.advance(1000);
    await deliverer.tick();
    clock.advance(2000);
    await deliverer.tick();
    const hist = await store.listDeliveries("evt_1");
    expect(hist.map((h) => h.outcome)).toEqual(["retry", "retry", "success"]);
    expect(hist[1]?.error).toMatch(/fetch failed/);
    expect(hist[1]?.statusCode).toBeNull();
  });

  it("does not follow redirects (3xx is a permanent failure)", async () => {
    const { clock, calls, deliverer } = setup([302]);
    await store.insertEvent("evt_1", "{}", clock.now());
    await deliverer.tick();
    expect(calls[0]!.init.redirect).toBe("manual");
    expect(await store.getEvent("evt_1")).toMatchObject({ status: "dead" });
  });

  it("only ever posts to the configured destination, whatever the payload says (no SSRF)", async () => {
    const { clock, calls, deliverer } = setup([200]);
    const evil = JSON.stringify({ url: "http://169.254.169.254/latest/meta-data", destination: "http://localhost:22" });
    await store.insertEvent("evt_1", evil, clock.now());
    await deliverer.tick();
    expect(calls.map((c) => c.url)).toEqual([DEST]);
  });
});
