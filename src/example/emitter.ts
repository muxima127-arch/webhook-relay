import { randomUUID } from "node:crypto";
import { EVENT_ID_HEADER, SIGNATURE_HEADER, TIMESTAMP_HEADER, sign } from "../signature.js";

export interface SignedRequest {
  headers: Record<string, string>;
  body: string;
}

/** Build a signed webhook request, as a test emitter would. */
export function buildSignedEvent(opts: {
  secret: string;
  payload: unknown;
  eventId?: string;
  timestampSec?: number;
}): SignedRequest {
  const body = JSON.stringify(opts.payload);
  const eventId = opts.eventId ?? randomUUID();
  const timestamp = String(opts.timestampSec ?? Math.floor(Date.now() / 1000));
  return {
    body,
    headers: {
      "content-type": "application/json",
      [EVENT_ID_HEADER]: eventId,
      [TIMESTAMP_HEADER]: timestamp,
      [SIGNATURE_HEADER]: sign(opts.secret, timestamp, eventId, body),
    },
  };
}
