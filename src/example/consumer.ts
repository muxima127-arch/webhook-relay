import Fastify, { type FastifyInstance } from "fastify";

export interface Consumer {
  app: FastifyInstance;
  /** Effects applied, keyed by idempotency key. One entry per distinct event. */
  effects: Map<string, unknown>;
  /** Every request received, including retries and duplicates. */
  requests: { key: string; attempt: string; status: number; duplicate?: boolean }[];
}

/**
 * Example destination. Fails with 503 the first `failFirst` requests, then accepts.
 * It deduplicates on the Idempotency-Key header, so a redelivery does not repeat the effect.
 */
export function buildConsumer(opts: { failFirst: number; alwaysFail?: boolean }): Consumer {
  const app = Fastify();
  const effects = new Map<string, unknown>();
  const requests: Consumer["requests"] = [];
  let seen = 0;

  app.post("/hook", async (req, reply) => {
    const key = String(req.headers["idempotency-key"] ?? "");
    const attempt = String(req.headers["x-relay-attempt"] ?? "");
    seen += 1;
    if (opts.alwaysFail || seen <= opts.failFirst) {
      requests.push({ key, attempt, status: 503 });
      return reply.code(503).send({ error: "unavailable" });
    }
    if (!key) {
      requests.push({ key, attempt, status: 400 });
      return reply.code(400).send({ error: "missing_idempotency_key" });
    }
    if (effects.has(key)) {
      requests.push({ key, attempt, status: 200, duplicate: true });
      return { ok: true, duplicate: true };
    }
    effects.set(key, req.body);
    requests.push({ key, attempt, status: 200, duplicate: false });
    return { ok: true, duplicate: false };
  });

  return { app, effects, requests };
}
