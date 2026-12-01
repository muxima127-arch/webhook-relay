import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { createPgliteDb } from "../src/db/adapters.js";
import type { Db } from "../src/db/types.js";
import { buildSignedEvent } from "../src/example/emitter.js";
import { Store } from "../src/store.js";
import { fakeClock, resetTables } from "./helpers.js";

const SECRET = "test_webhook_secret";
const ADMIN = "test_admin_token";

describe("HTTP API", () => {
  let db: Db;
  let store: Store;
  let app: FastifyInstance;
  const clock = fakeClock("2026-01-01T00:00:00.000Z");
  const tsNow = () => Math.floor(clock.now().getTime() / 1000);

  beforeAll(async () => {
    db = await createPgliteDb();
    store = new Store(db);
    await store.migrate();
    app = buildApp({ store, webhookSecret: SECRET, adminToken: ADMIN, now: clock.now });
  }, 60_000);
  afterAll(async () => {
    await app.close();
    await db.close();
  });
  beforeEach(async () => {
    await resetTables(db);
  });

  const post = (req: { headers: Record<string, string>; body: string }) =>
    app.inject({ method: "POST", url: "/webhooks", headers: req.headers, payload: req.body });
  const admin = { authorization: `Bearer ${ADMIN}` };

  it("accepts a validly signed event and stores it", async () => {
    const r = await post(buildSignedEvent({ secret: SECRET, payload: { a: 1 }, eventId: "evt_1", timestampSec: tsNow() }));
    expect(r.statusCode).toBe(202);
    expect(r.json()).toEqual({ id: "evt_1", duplicate: false });
    expect((await store.getEvent("evt_1"))?.status).toBe("pending");
  });

  it("rejects a bad signature with 401 and stores nothing", async () => {
    const req = buildSignedEvent({ secret: "wrong_secret", payload: { a: 1 }, eventId: "evt_1", timestampSec: tsNow() });
    const r = await post(req);
    expect(r.statusCode).toBe(401);
    expect(r.json()).toEqual({ error: "invalid_signature", reason: "mismatch" });
    expect(await store.listEvents(10)).toHaveLength(0);
  });

  it("rejects a body modified after signing", async () => {
    const req = buildSignedEvent({ secret: SECRET, payload: { amount: 10 }, eventId: "evt_1", timestampSec: tsNow() });
    const r = await post({ ...req, body: '{"amount":9999}' });
    expect(r.statusCode).toBe(401);
  });

  it("rejects a replayed old timestamp and a missing signature", async () => {
    const old = buildSignedEvent({ secret: SECRET, payload: {}, eventId: "evt_1", timestampSec: tsNow() - 3600 });
    expect((await post(old)).json()).toMatchObject({ reason: "stale" });
    const r = await app.inject({ method: "POST", url: "/webhooks", headers: { "content-type": "application/json" }, payload: "{}" });
    expect(r.statusCode).toBe(401);
  });

  it("acknowledges a re-sent event without storing it twice", async () => {
    const req = buildSignedEvent({ secret: SECRET, payload: { a: 1 }, eventId: "evt_1", timestampSec: tsNow() });
    expect((await post(req)).statusCode).toBe(202);
    const again = await post(req);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ id: "evt_1", duplicate: true });
    expect(await store.listEvents(10)).toHaveLength(1);
  });

  it("rejects invalid event ids and non-JSON bodies (after signature check)", async () => {
    const badId = buildSignedEvent({ secret: SECRET, payload: {}, eventId: "bad id/../x", timestampSec: tsNow() });
    expect((await post(badId)).statusCode).toBe(400);
    const good = buildSignedEvent({ secret: SECRET, payload: {}, eventId: "evt_2", timestampSec: tsNow() });
    // re-sign a non-JSON body
    const { sign } = await import("../src/signature.js");
    const ts = String(tsNow());
    const r = await post({
      body: "not json",
      headers: { ...good.headers, "x-timestamp": ts, "x-signature": sign(SECRET, ts, "evt_2", "not json") },
    });
    expect(r.statusCode).toBe(400);
    expect(r.json()).toEqual({ error: "invalid_json" });
  });

  it("does not accept a captured signed request replayed under a different event id", async () => {
    const req = buildSignedEvent({ secret: SECRET, payload: { a: 1 }, eventId: "evt_A", timestampSec: tsNow() });
    expect((await post(req)).statusCode).toBe(202);
    for (const id of ["evt_B", "evt_C"]) {
      const r = await post({ ...req, headers: { ...req.headers, "x-event-id": id } });
      expect(r.statusCode).toBe(401);
      expect(r.json()).toEqual({ error: "invalid_signature", reason: "mismatch" });
    }
    expect((await store.listEvents(10)).map((e) => e.eventId)).toEqual(["evt_A"]);
  });

  it("answers 401, not 500, when the body and content-type are missing", async () => {
    const r = await app.inject({
      method: "POST",
      url: "/webhooks",
      headers: { "x-timestamp": String(tsNow()), "x-signature": "sha256=abc", "x-event-id": "evt_1" },
    });
    expect(r.statusCode).toBe(401);
    expect(r.json()).toEqual({ error: "invalid_signature", reason: "mismatch" });
  });

  it("rejects non-JSON content types with 415 and stores nothing", async () => {
    const req = buildSignedEvent({ secret: SECRET, payload: { a: 1 }, eventId: "evt_1", timestampSec: tsNow() });
    const r = await post({ ...req, headers: { ...req.headers, "content-type": "text/plain" } });
    expect(r.statusCode).toBe(415);
    expect(await store.listEvents(10)).toHaveLength(0);
  });

  it("protects admin routes with the bearer token", async () => {
    expect((await app.inject({ method: "GET", url: "/events" })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/events", headers: { authorization: "Bearer nope" } })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/events", headers: admin })).statusCode).toBe(200);
  });

  it("lists dead letters and requeues them; refuses to requeue non-dead events", async () => {
    await store.insertEvent("evt_1", "{}", clock.now());
    const bad = await app.inject({ method: "POST", url: "/dead-letters/evt_1/requeue", headers: admin });
    expect(bad.statusCode).toBe(409);
    await store.recordDelivery(
      "evt_1",
      { attempt: 5, startedAt: clock.now(), durationMs: 1, outcome: "dead", statusCode: 503, error: "boom" },
      { status: "dead", nextAttemptAt: clock.now(), now: clock.now() },
    );
    const list = await app.inject({ method: "GET", url: "/dead-letters", headers: admin });
    expect(list.json().events.map((e: { id: string }) => e.id)).toEqual(["evt_1"]);
    const ok = await app.inject({ method: "POST", url: "/dead-letters/evt_1/requeue", headers: admin });
    expect(ok.statusCode).toBe(202);
    expect((await store.getEvent("evt_1"))?.status).toBe("pending");
  });

  it("returns 404 for unknown events and 400 for a bad status filter", async () => {
    expect((await app.inject({ method: "GET", url: "/events/nope", headers: admin })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/events?status=zzz", headers: admin })).statusCode).toBe(400);
  });
});
