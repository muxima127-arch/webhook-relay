import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db/types.js";
import { Store } from "../src/store.js";
import { resetTables } from "./helpers.js";

/** Same assertions run against pglite (always) and a real PostgreSQL (when DATABASE_URL is set). */
export function storeContract(name: string, makeDb: () => Promise<Db>, skip = false): void {
  describe.skipIf(skip)(`Store on ${name}`, () => {
    let db: Db;
    let store: Store;
    const t0 = new Date("2026-01-01T00:00:00.000Z");

    beforeAll(async () => {
      db = await makeDb();
      store = new Store(db);
      await store.migrate();
      await store.migrate(); // idempotent
    }, 60_000);
    afterAll(async () => {
      await db.close();
    });
    beforeEach(async () => {
      await resetTables(db);
    });

    it("inserts once per event id", async () => {
      expect(await store.insertEvent("evt_1", '{"a":1}', t0)).toBe(true);
      expect(await store.insertEvent("evt_1", '{"a":2}', t0)).toBe(false);
      const ev = await store.getEvent("evt_1");
      expect(ev?.body).toBe('{"a":1}');
      expect(await store.listEvents(10)).toHaveLength(1);
    });

    it("claims only due events and never claims the same one twice", async () => {
      await store.insertEvent("evt_1", "{}", t0);
      expect(await store.claimDue(new Date(t0.getTime() - 1), 10, 5000)).toHaveLength(0);
      const first = await store.claimDue(t0, 10, 5000);
      expect(first.map((e) => e.eventId)).toEqual(["evt_1"]);
      expect(await store.claimDue(t0, 10, 5000)).toHaveLength(0);
    });

    it("concurrent claimers never receive the same event", async () => {
      for (let i = 0; i < 30; i++) await store.insertEvent(`evt_${i}`, "{}", t0);
      // Separate Store instances, claims issued at the same time. On a real pool these run on
      // different connections (FOR UPDATE SKIP LOCKED); on PGlite they are serialised.
      const workers = [new Store(db), new Store(db), new Store(db), new Store(db)];
      const results = await Promise.all(workers.map((w) => w.claimDue(t0, 10, 5000)));
      const ids = results.flat().map((e) => e.eventId);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toHaveLength(30);
    });

    it("re-claims an event whose lease expired (crashed worker)", async () => {
      await store.insertEvent("evt_1", "{}", t0);
      await store.claimDue(t0, 10, 5000);
      expect(await store.claimDue(new Date(t0.getTime() + 4999), 10, 5000)).toHaveLength(0);
      expect(await store.claimDue(new Date(t0.getTime() + 5000), 10, 5000)).toHaveLength(1);
    });

    it("records a delivery and updates the event", async () => {
      await store.insertEvent("evt_1", "{}", t0);
      await store.claimDue(t0, 10, 5000);
      const later = new Date(t0.getTime() + 2000);
      await store.recordDelivery(
        "evt_1",
        { attempt: 1, startedAt: t0, durationMs: 12, outcome: "retry", statusCode: 503, error: "HTTP 503" },
        { status: "pending", nextAttemptAt: later, now: t0 },
      );
      let ev = await store.getEvent("evt_1");
      expect(ev).toMatchObject({ status: "pending", attempts: 1, lastError: "HTTP 503" });
      expect(ev?.nextAttemptAt.getTime()).toBe(later.getTime());
      await store.recordDelivery(
        "evt_1",
        { attempt: 2, startedAt: later, durationMs: 5, outcome: "success", statusCode: 200, error: null },
        { status: "delivered", nextAttemptAt: later, now: later },
      );
      ev = await store.getEvent("evt_1");
      expect(ev?.status).toBe("delivered");
      expect(ev?.deliveredAt?.getTime()).toBe(later.getTime());
      const hist = await store.listDeliveries("evt_1");
      expect(hist.map((h) => [h.attempt, h.statusCode, h.outcome])).toEqual([
        [1, 503, "retry"],
        [2, 200, "success"],
      ]);
    });

    it("requeues only from allowed states and resets attempts", async () => {
      await store.insertEvent("evt_1", "{}", t0);
      expect(await store.requeue("evt_1", t0, ["dead"])).toBe(false); // pending
      expect(await store.requeue("missing", t0, ["dead"])).toBe(false);
      await store.claimDue(t0, 10, 5000);
      await store.recordDelivery(
        "evt_1",
        { attempt: 5, startedAt: t0, durationMs: 1, outcome: "dead", statusCode: 503, error: "x" },
        { status: "dead", nextAttemptAt: t0, now: t0 },
      );
      expect((await store.listEvents(10, "dead")).map((e) => e.eventId)).toEqual(["evt_1"]);
      expect(await store.requeue("evt_1", t0, ["dead"])).toBe(true);
      const ev = await store.getEvent("evt_1");
      expect(ev).toMatchObject({ status: "pending", attempts: 0, deadAt: null });
      expect(await store.listDeliveries("evt_1")).toHaveLength(1); // history kept
    });
  });
}
