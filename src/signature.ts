import { createHmac, timingSafeEqual } from "node:crypto";

export const SIGNATURE_HEADER = "x-signature";
export const TIMESTAMP_HEADER = "x-timestamp";
export const EVENT_ID_HEADER = "x-event-id";

/**
 * Signature scheme: hex(HMAC-SHA256(secret, `${timestamp}.${eventId}.${rawBody}`)), sent as `sha256=<hex>`.
 * The event id is signed so a captured request cannot be replayed under a different id.
 */
export function sign(secret: string, timestamp: string, eventId: string, rawBody: string | Buffer): string {
  const mac = createHmac("sha256", secret);
  mac.update(`${timestamp}.${eventId}.`);
  mac.update(rawBody);
  return `sha256=${mac.digest("hex")}`;
}

export type VerifyResult = { ok: true } | { ok: false; reason: "missing" | "stale" | "mismatch" };

export function verify(opts: {
  secret: string;
  timestamp: string | undefined;
  eventId: string | undefined;
  signature: string | undefined;
  rawBody: string | Buffer;
  nowMs: number;
  toleranceMs: number;
}): VerifyResult {
  const { secret, timestamp, eventId, signature, rawBody, nowMs, toleranceMs } = opts;
  if (!timestamp || !eventId || !signature) return { ok: false, reason: "missing" };
  const tsMs = Number(timestamp) * 1000;
  if (!Number.isFinite(tsMs) || Math.abs(nowMs - tsMs) > toleranceMs) {
    return { ok: false, reason: "stale" };
  }
  const expected = Buffer.from(sign(secret, timestamp, eventId, rawBody));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    return { ok: false, reason: "mismatch" };
  }
  return { ok: true };
}
