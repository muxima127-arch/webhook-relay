import { describe, expect, it } from "vitest";
import { backoffDelayMs } from "../src/backoff.js";

describe("backoff", () => {
  const p = { baseMs: 1000, maxMs: 10_000 };
  it("doubles each attempt", () => {
    expect([1, 2, 3, 4].map((a) => backoffDelayMs(p, a))).toEqual([1000, 2000, 4000, 8000]);
  });
  it("is capped at maxMs", () => {
    expect(backoffDelayMs(p, 5)).toBe(10_000);
    expect(backoffDelayMs(p, 60)).toBe(10_000);
  });
  it("rejects attempt < 1", () => {
    expect(() => backoffDelayMs(p, 0)).toThrow(RangeError);
  });
});
