import { backoffDelayMs, type BackoffPolicy } from "./backoff.js";
import type { DeliveryOutcome, EventRow, Store } from "./store.js";

export interface DelivererOptions {
  store: Store;
  /** Operator-configured destination. Never derived from an event. */
  destination: string;
  maxAttempts: number;
  backoff: BackoffPolicy;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  batchSize?: number;
}

type Classification = { kind: "success" } | { kind: "retryable" | "permanent"; reason: string };

export function classifyStatus(status: number): Classification {
  if (status >= 200 && status < 300) return { kind: "success" };
  if (status === 408 || status === 429 || status >= 500) {
    return { kind: "retryable", reason: `HTTP ${status}` };
  }
  if (status >= 300 && status < 400) {
    return { kind: "permanent", reason: `HTTP ${status} (redirects are not followed)` };
  }
  return { kind: "permanent", reason: `HTTP ${status}` };
}

export class Deliverer {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;

  constructor(private readonly opts: DelivererOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? (() => new Date());
  }

  /** Claim every due event and attempt one delivery for each. Returns how many were attempted. */
  async tick(): Promise<number> {
    const lease = this.opts.timeoutMs + 5000;
    const due = await this.opts.store.claimDue(this.now(), this.opts.batchSize ?? 10, lease);
    await Promise.all(due.map((ev) => this.deliver(ev)));
    return due.length;
  }

  private async deliver(ev: EventRow): Promise<void> {
    const attempt = ev.attempts + 1;
    const startedAt = this.now();
    let statusCode: number | null = null;
    let error: string | null = null;
    let kind: Classification["kind"];

    try {
      const res = await this.fetchImpl(this.opts.destination, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(this.opts.timeoutMs),
        headers: {
          "content-type": "application/json",
          "idempotency-key": ev.eventId,
          "x-relay-attempt": String(attempt),
        },
        body: ev.body,
      });
      statusCode = res.status;
      await res.body?.cancel();
      const c = classifyStatus(res.status);
      kind = c.kind;
      if (c.kind !== "success") error = c.reason;
    } catch (e) {
      kind = "retryable";
      error = e instanceof Error ? `${e.name}: ${e.message}` : "network error";
    }

    const finishedAt = this.now();
    const durationMs = Math.max(0, finishedAt.getTime() - startedAt.getTime());
    let outcome: DeliveryOutcome;
    let status: "delivered" | "dead" | "pending";
    let nextAttemptAt = finishedAt;

    if (kind === "success") {
      outcome = "success";
      status = "delivered";
    } else if (kind === "permanent" || attempt >= this.opts.maxAttempts) {
      outcome = "dead";
      status = "dead";
      if (kind === "retryable") error = `${error} (retries exhausted after ${attempt} attempts)`;
    } else {
      outcome = "retry";
      status = "pending";
      nextAttemptAt = new Date(finishedAt.getTime() + backoffDelayMs(this.opts.backoff, attempt));
    }

    await this.opts.store.recordDelivery(
      ev.eventId,
      { attempt, startedAt, durationMs, outcome, statusCode, error },
      { status, nextAttemptAt, now: finishedAt },
    );
  }
}
