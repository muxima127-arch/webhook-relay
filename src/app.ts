import Fastify, { type FastifyInstance } from "fastify";
import { timingSafeEqual } from "node:crypto";
import { EVENT_ID_HEADER, SIGNATURE_HEADER, TIMESTAMP_HEADER, verify } from "./signature.js";
import type { EventRow, EventStatus, Store } from "./store.js";

export interface AppOptions {
  store: Store;
  webhookSecret: string;
  adminToken: string;
  now?: () => Date;
  /** Max clock skew accepted on X-Timestamp. Default 5 minutes. */
  toleranceMs?: number;
  /** Enable Fastify request/error logging. Off by default (tests); the server turns it on. */
  logger?: boolean;
}

const EVENT_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const STATUSES: EventStatus[] = ["pending", "in_flight", "delivered", "dead"];

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function publicEvent(e: EventRow) {
  return {
    id: e.eventId,
    status: e.status,
    attempts: e.attempts,
    receivedAt: e.receivedAt.toISOString(),
    nextAttemptAt: e.nextAttemptAt.toISOString(),
    deliveredAt: e.deliveredAt?.toISOString() ?? null,
    deadAt: e.deadAt?.toISOString() ?? null,
    lastError: e.lastError,
  };
}

export function buildApp(opts: AppOptions): FastifyInstance {
  const now = opts.now ?? (() => new Date());
  const app = Fastify({ bodyLimit: 1_048_576, logger: opts.logger ?? false });

  // Keep the exact bytes: the signature covers the raw body, not a re-serialised object.
  // Only JSON is accepted; any other content type gets 415 from Fastify.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) => {
    done(null, body);
  });

  app.get("/healthz", async () => ({ ok: true }));

  app.post("/webhooks", async (req, reply) => {
    // No body or no content-type: treat as an empty body so the signature check answers 401.
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const eventId = req.headers[EVENT_ID_HEADER];
    const result = verify({
      secret: opts.webhookSecret,
      timestamp: req.headers[TIMESTAMP_HEADER] as string | undefined,
      eventId: typeof eventId === "string" ? eventId : undefined,
      signature: req.headers[SIGNATURE_HEADER] as string | undefined,
      rawBody: raw,
      nowMs: now().getTime(),
      toleranceMs: opts.toleranceMs ?? 300_000,
    });
    if (!result.ok) {
      return reply.code(401).send({ error: "invalid_signature", reason: result.reason });
    }
    if (typeof eventId !== "string" || !EVENT_ID_RE.test(eventId)) {
      return reply.code(400).send({ error: "invalid_event_id" });
    }
    const text = raw.toString("utf8");
    try {
      JSON.parse(text);
    } catch {
      return reply.code(400).send({ error: "invalid_json" });
    }
    const inserted = await opts.store.insertEvent(eventId, text, now());
    // Same id again: acknowledge, do not store or deliver a second time.
    return reply.code(inserted ? 202 : 200).send({ id: eventId, duplicate: !inserted });
  });

  app.register(async (admin) => {
    admin.addHook("onRequest", async (req, reply) => {
      const h = req.headers.authorization ?? "";
      const token = h.startsWith("Bearer ") ? h.slice(7) : "";
      if (!safeEqual(token, opts.adminToken)) {
        return reply.code(401).send({ error: "unauthorized" });
      }
    });

    admin.get<{ Querystring: { status?: string; limit?: string } }>("/events", async (req, reply) => {
      const { status } = req.query;
      if (status !== undefined && !STATUSES.includes(status as EventStatus)) {
        return reply.code(400).send({ error: "invalid_status" });
      }
      const limit = Math.min(Math.max(Number(req.query.limit ?? 100) || 100, 1), 500);
      const rows = await opts.store.listEvents(limit, status as EventStatus | undefined);
      return { events: rows.map(publicEvent) };
    });

    admin.get<{ Params: { id: string } }>("/events/:id", async (req, reply) => {
      const ev = await opts.store.getEvent(req.params.id);
      if (!ev) return reply.code(404).send({ error: "not_found" });
      const deliveries = await opts.store.listDeliveries(ev.eventId);
      return {
        ...publicEvent(ev),
        deliveries: deliveries.map((x) => ({
          attempt: x.attempt,
          startedAt: x.startedAt.toISOString(),
          durationMs: x.durationMs,
          outcome: x.outcome,
          statusCode: x.statusCode,
          error: x.error,
        })),
      };
    });

    admin.post<{ Params: { id: string } }>("/events/:id/redeliver", async (req, reply) => {
      const ok = await opts.store.requeue(req.params.id, now(), ["delivered", "dead"]);
      if (!ok) return reply.code(409).send({ error: "not_redeliverable" });
      return reply.code(202).send({ id: req.params.id, queued: true });
    });

    admin.get("/dead-letters", async () => {
      const rows = await opts.store.listEvents(500, "dead");
      return { events: rows.map(publicEvent) };
    });

    admin.post<{ Params: { id: string } }>("/dead-letters/:id/requeue", async (req, reply) => {
      const ok = await opts.store.requeue(req.params.id, now(), ["dead"]);
      if (!ok) return reply.code(409).send({ error: "not_dead" });
      return reply.code(202).send({ id: req.params.id, queued: true });
    });
  });

  return app;
}
