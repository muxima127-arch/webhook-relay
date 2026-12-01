export interface BackoffPolicy {
  baseMs: number;
  maxMs: number;
}

/**
 * Delay before retry number `attempt` (1 = delay after the first failed attempt).
 * Doubles each time, capped at maxMs. Deterministic: no jitter.
 */
export function backoffDelayMs(policy: BackoffPolicy, attempt: number): number {
  if (attempt < 1) throw new RangeError("attempt must be >= 1");
  const raw = policy.baseMs * 2 ** (attempt - 1);
  return Math.min(raw, policy.maxMs);
}
