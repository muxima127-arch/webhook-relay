import { describe, expect, it } from "vitest";
import { sign, verify } from "../src/signature.js";

const secret = "test_secret_value";
const nowMs = 1_800_000_000_000;
const ts = String(nowMs / 1000);
const body = '{"order":1}';
const id = "evt_1";
const base = { secret, timestamp: ts, eventId: id, rawBody: body, nowMs, toleranceMs: 300_000 };

describe("signature", () => {
  it("accepts a correct signature", () => {
    expect(verify({ ...base, signature: sign(secret, ts, id, body) })).toEqual({ ok: true });
  });
  it("rejects a tampered body", () => {
    const signature = sign(secret, ts, id, body);
    expect(verify({ ...base, rawBody: '{"order":2}', signature })).toEqual({ ok: false, reason: "mismatch" });
  });
  it("rejects the same signature presented with a different event id", () => {
    const signature = sign(secret, ts, id, body);
    expect(verify({ ...base, eventId: "evt_2", signature })).toEqual({ ok: false, reason: "mismatch" });
    expect(verify({ ...base, eventId: undefined, signature })).toEqual({ ok: false, reason: "missing" });
  });
  it("rejects a wrong secret", () => {
    expect(verify({ ...base, signature: sign("other", ts, id, body) })).toEqual({ ok: false, reason: "mismatch" });
  });
  it("rejects a stale timestamp (replay window)", () => {
    const old = String(nowMs / 1000 - 3600);
    expect(verify({ ...base, timestamp: old, signature: sign(secret, old, id, body) })).toEqual({
      ok: false,
      reason: "stale",
    });
  });
  it("rejects missing headers and garbage lengths", () => {
    expect(verify({ ...base, signature: undefined })).toEqual({ ok: false, reason: "missing" });
    expect(verify({ ...base, signature: "sha256=abc" })).toEqual({ ok: false, reason: "mismatch" });
    expect(verify({ ...base, timestamp: "abc", signature: "x" })).toEqual({ ok: false, reason: "stale" });
  });
});
