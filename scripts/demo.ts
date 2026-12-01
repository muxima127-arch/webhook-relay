/**
 * Self-contained demo: emitter -> relay -> example consumer, all on 127.0.0.1, PostgreSQL via pglite.
 * Run with `npm run demo`. Uses real HTTP and the real clock (short backoff so it finishes in seconds).
 */
import type { AddressInfo } from "node:net";
import { buildApp } from "../src/app.js";
import { createPgliteDb } from "../src/db/adapters.js";
import { Deliverer } from "../src/deliverer.js";
import { buildConsumer } from "../src/example/consumer.js";
import { buildSignedEvent } from "../src/example/emitter.js";
import { Store } from "../src/store.js";

const SECRET = "demo_webhook_secret";
const ADMIN = "demo_admin_token";
const BACKOFF = { baseMs: 200, maxMs: 2000 };

interface History {
  id: string;
  status: string;
  attempts: number;
  lastError: string | null;
  deliveries: { attempt: number; startedAt: string; statusCode: number | null; outcome: string; error: string | null }[];
}

let failures = 0;
/** Print and count a check; the demo exits non-zero if any check fails. */
function check(label: string, ok: boolean): void {
  console.log(`  check ${ok ? "ok  " : "FAIL"}  ${label}`);
  if (!ok) failures++;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  const db = await createPgliteDb();
  const store = new Store(db);
  await store.migrate();
  const relay = buildApp({ store, webhookSecret: SECRET, adminToken: ADMIN });
  await relay.listen({ port: 0, host: "127.0.0.1" });
  const relayUrl = `http://127.0.0.1:${(relay.server.address() as AddressInfo).port}`;
  const admin = { authorization: `Bearer ${ADMIN}` };

  async function startConsumer(opts: { failFirst: number; alwaysFail?: boolean }) {
    const c = buildConsumer(opts);
    await c.app.listen({ port: 0, host: "127.0.0.1" });
    return { ...c, url: `http://127.0.0.1:${(c.app.server.address() as AddressInfo).port}/hook` };
  }

  async function runUntilSettled(deliverer: Deliverer, id: string): Promise<void> {
    for (let i = 0; i < 400; i++) {
      await deliverer.tick();
      const ev = await store.getEvent(id);
      if (ev && (ev.status === "delivered" || ev.status === "dead")) return;
      await sleep(25);
    }
    throw new Error("timed out waiting for event to settle");
  }

  async function printHistory(id: string): Promise<void> {
    const res = await fetch(`${relayUrl}/events/${id}`, { headers: admin });
    const h = (await res.json()) as History;
    const t0 = new Date(h.deliveries[0]!.startedAt).getTime();
    console.log(`event ${h.id}: status=${h.status} attempts=${h.attempts}`);
    for (const d of h.deliveries) {
      const off = new Date(d.startedAt).getTime() - t0;
      console.log(
        `  attempt ${d.attempt}  +${String(off).padStart(4)}ms  http=${d.statusCode ?? "none"}  ${d.outcome}${d.error ? `  (${d.error})` : ""}`,
      );
    }
  }

  const post = (req: { headers: Record<string, string>; body: string }) =>
    fetch(`${relayUrl}/webhooks`, { method: "POST", headers: req.headers, body: req.body });

  // 1. Destination answers 503 twice, then accepts. Re-sending the same event does not duplicate the effect.
  console.log("== 1. destination returns 503, 503, then 200 ==");
  const c1 = await startConsumer({ failFirst: 2 });
  const d1 = new Deliverer({ store, destination: c1.url, maxAttempts: 5, backoff: BACKOFF, timeoutMs: 2000 });
  const ev = buildSignedEvent({ secret: SECRET, payload: { order: 1001, total: "19.90" }, eventId: "evt_order_1001" });
  let r = await post(ev);
  console.log(`emitter -> relay: HTTP ${r.status} ${JSON.stringify(await r.json())}`);
  r = await post(ev);
  console.log(`emitter re-sends same event: HTTP ${r.status} ${JSON.stringify(await r.json())}`);
  await runUntilSettled(d1, "evt_order_1001");
  await printHistory("evt_order_1001");
  console.log(`consumer effects applied: ${c1.effects.size} (requests seen: ${c1.requests.length})`);
  check("consumer replied 503, 503, 200", c1.requests.map((q) => q.status).join(",") === "503,503,200");
  check("one effect at the consumer", c1.effects.size === 1);

  r = await fetch(`${relayUrl}/events/evt_order_1001/redeliver`, { method: "POST", headers: admin });
  console.log(`operator redelivers the same event: HTTP ${r.status}`);
  await d1.tick();
  await printHistory("evt_order_1001");
  console.log(`consumer effects applied: ${c1.effects.size} (requests seen: ${c1.requests.length}, last reply duplicate=${c1.requests.at(-1)?.duplicate})`);
  check("redelivery reached the consumer but the effect count stayed at 1", c1.requests.length === 4 && c1.effects.size === 1);

  // 2. Provoked failure: bad signature.
  console.log("\n== 2. provoked failure: bad signature ==");
  const forged = buildSignedEvent({ secret: "not_the_real_secret", payload: { order: 666 }, eventId: "evt_forged" });
  r = await post(forged);
  console.log(`forged event -> relay: HTTP ${r.status} ${JSON.stringify(await r.json())}`);
  const all = (await (await fetch(`${relayUrl}/events`, { headers: admin })).json()) as { events: { id: string }[] };
  console.log(`events stored: ${all.events.map((e) => e.id).join(", ")}`);
  check("forged event answered 401 and was not stored", r.status === 401 && !all.events.some((e) => e.id === "evt_forged"));

  // 3. Provoked failure: destination never recovers -> dead-letter queue.
  console.log("\n== 3. provoked failure: destination always 503 (max 3 attempts) ==");
  const c3 = await startConsumer({ failFirst: 0, alwaysFail: true });
  const d3 = new Deliverer({ store, destination: c3.url, maxAttempts: 3, backoff: BACKOFF, timeoutMs: 2000 });
  await post(buildSignedEvent({ secret: SECRET, payload: { order: 1002 }, eventId: "evt_order_1002" }));
  await runUntilSettled(d3, "evt_order_1002");
  await printHistory("evt_order_1002");
  const dead = (await (await fetch(`${relayUrl}/dead-letters`, { headers: admin })).json()) as { events: { id: string }[] };
  console.log(`dead-letter queue: ${dead.events.map((e) => e.id).join(", ")}`);
  check("exhausted event is in the dead-letter queue", dead.events.some((e) => e.id === "evt_order_1002"));

  await c1.app.close();
  await c3.app.close();
  await relay.close();
  await db.close();
}

await main();
if (failures > 0) {
  console.error(`demo: ${failures} check(s) failed`);
  process.exit(1);
}
