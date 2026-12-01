import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { createPgliteDb } from "../src/db/adapters.js";
import type { Db } from "../src/db/types.js";
import { Deliverer } from "../src/deliverer.js";
import { buildConsumer } from "../src/example/consumer.js";
import { buildSignedEvent } from "../src/example/emitter.js";
import { Store } from "../src/store.js";
import { fakeClock } from "./helpers.js";

// Real HTTP between relay and consumer on 127.0.0.1 (no external network), fake clock for backoff.
describe("end to end: 503, 503, 200 and idempotent redelivery", () => {
  let db: Db;
  let closeConsumer: () => Promise<unknown>;
  beforeAll(async () => {
    db = await createPgliteDb();
  }, 60_000);
  afterAll(async () => {
    await closeConsumer?.();
    await db.close();
  });

  it("the consumer applies the effect once although the relay delivers 4 times (at-least-once)", async () => {
    const consumer = buildConsumer({ failFirst: 2 });
    await consumer.app.listen({ port: 0, host: "127.0.0.1" });
    closeConsumer = () => consumer.app.close();
    const port = (consumer.app.server.address() as AddressInfo).port;

    const store = new Store(db);
    await store.migrate();
    const clock = fakeClock();
    const relay = buildApp({ store, webhookSecret: "s", adminToken: "a", now: clock.now });
    const deliverer = new Deliverer({
      store,
      destination: `http://127.0.0.1:${port}/hook`,
      maxAttempts: 5,
      backoff: { baseMs: 1000, maxMs: 60_000 },
      timeoutMs: 2000,
      now: clock.now,
    });

    const ev = buildSignedEvent({ secret: "s", payload: { order: 42 }, eventId: "evt_order_42", timestampSec: 1_767_225_600 });
    expect((await relay.inject({ method: "POST", url: "/webhooks", headers: ev.headers, payload: ev.body })).statusCode).toBe(202);
    // Emitter retries the same event: stored once.
    expect((await relay.inject({ method: "POST", url: "/webhooks", headers: ev.headers, payload: ev.body })).statusCode).toBe(200);

    await deliverer.tick();
    clock.advance(1000);
    await deliverer.tick();
    clock.advance(2000);
    await deliverer.tick();
    expect((await store.getEvent("evt_order_42"))?.status).toBe("delivered");
    expect(consumer.effects.size).toBe(1);

    // Operator redelivers the same event (at-least-once): consumer sees the key again, does not repeat the effect.
    const admin = { authorization: "Bearer a" };
    expect((await relay.inject({ method: "POST", url: "/events/evt_order_42/redeliver", headers: admin })).statusCode).toBe(202);
    await deliverer.tick();

    expect(consumer.requests.map((r) => r.status)).toEqual([503, 503, 200, 200]);
    expect(consumer.effects.size).toBe(1);
    expect((await store.listDeliveries("evt_order_42")).map((d) => d.statusCode)).toEqual([503, 503, 200, 200]);
    await relay.close();
  });
});
