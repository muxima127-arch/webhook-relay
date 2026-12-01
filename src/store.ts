import type { Db } from "./db/types.js";
import { SCHEMA_STATEMENTS } from "./db/schema.js";

export type EventStatus = "pending" | "in_flight" | "delivered" | "dead";
export type DeliveryOutcome = "success" | "retry" | "dead";

export interface EventRow {
  eventId: string;
  body: string;
  receivedAt: Date;
  status: EventStatus;
  attempts: number;
  nextAttemptAt: Date;
  deliveredAt: Date | null;
  deadAt: Date | null;
  lastError: string | null;
}

export interface DeliveryRow {
  attempt: number;
  startedAt: Date;
  durationMs: number;
  outcome: DeliveryOutcome;
  statusCode: number | null;
  error: string | null;
}

interface RawEvent {
  event_id: string;
  body: string;
  received_at: Date | string;
  status: EventStatus;
  attempts: number;
  next_attempt_at: Date | string;
  delivered_at: Date | string | null;
  dead_at: Date | string | null;
  last_error: string | null;
}

interface RawDelivery {
  attempt: number;
  started_at: Date | string;
  duration_ms: number;
  outcome: DeliveryOutcome;
  status_code: number | null;
  error: string | null;
}

const d = (v: Date | string): Date => (v instanceof Date ? v : new Date(v));
const dn = (v: Date | string | null): Date | null => (v === null ? null : d(v));

function mapEvent(r: RawEvent): EventRow {
  return {
    eventId: r.event_id,
    body: r.body,
    receivedAt: d(r.received_at),
    status: r.status,
    attempts: r.attempts,
    nextAttemptAt: d(r.next_attempt_at),
    deliveredAt: dn(r.delivered_at),
    deadAt: dn(r.dead_at),
    lastError: r.last_error,
  };
}

const EVENT_COLS =
  "event_id, body, received_at, status, attempts, next_attempt_at, delivered_at, dead_at, last_error";

export class Store {
  constructor(private readonly db: Db) {}

  async migrate(): Promise<void> {
    for (const stmt of SCHEMA_STATEMENTS) await this.db.query(stmt);
  }

  /** Insert once per event_id. Returns false when the id was already stored (duplicate receive). */
  async insertEvent(eventId: string, body: string, now: Date): Promise<boolean> {
    const res = await this.db.query(
      `INSERT INTO events (event_id, body, received_at, next_attempt_at)
       VALUES ($1, $2, $3, $3)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [eventId, body, now.toISOString()],
    );
    return res.rows.length === 1;
  }

  /**
   * Atomically claim up to `limit` due events. Claimed rows become in_flight with a lease;
   * an expired lease (crashed worker) makes the row claimable again.
   */
  async claimDue(now: Date, limit: number, leaseMs: number): Promise<EventRow[]> {
    const res = await this.db.query<RawEvent>(
      `UPDATE events SET status = 'in_flight', locked_until = $2::timestamptz + ($3 || ' milliseconds')::interval
       WHERE event_id IN (
         SELECT event_id FROM events
         WHERE (status = 'pending' AND next_attempt_at <= $1)
            OR (status = 'in_flight' AND locked_until <= $1)
         ORDER BY next_attempt_at, received_at
         LIMIT $4
         FOR UPDATE SKIP LOCKED
       )
       RETURNING ${EVENT_COLS}`,
      [now.toISOString(), now.toISOString(), String(leaseMs), limit],
    );
    return res.rows.map(mapEvent);
  }

  async recordDelivery(
    eventId: string,
    delivery: DeliveryRow,
    next: { status: "delivered" | "dead" | "pending"; nextAttemptAt: Date; now: Date },
  ): Promise<void> {
    await this.db.query(
      `INSERT INTO deliveries (event_id, attempt, started_at, duration_ms, outcome, status_code, error)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        eventId,
        delivery.attempt,
        delivery.startedAt.toISOString(),
        delivery.durationMs,
        delivery.outcome,
        delivery.statusCode,
        delivery.error,
      ],
    );
    await this.db.query(
      `UPDATE events SET
         status = $2, attempts = $3, next_attempt_at = $4, locked_until = NULL, last_error = $5,
         delivered_at = CASE WHEN $2 = 'delivered' THEN $6::timestamptz ELSE delivered_at END,
         dead_at = CASE WHEN $2 = 'dead' THEN $6::timestamptz ELSE dead_at END
       WHERE event_id = $1`,
      [
        eventId,
        next.status,
        delivery.attempt,
        next.nextAttemptAt.toISOString(),
        delivery.error,
        next.now.toISOString(),
      ],
    );
  }

  async getEvent(eventId: string): Promise<EventRow | null> {
    const res = await this.db.query<RawEvent>(
      `SELECT ${EVENT_COLS} FROM events WHERE event_id = $1`,
      [eventId],
    );
    const row = res.rows[0];
    return row ? mapEvent(row) : null;
  }

  async listEvents(limit: number, status?: EventStatus): Promise<EventRow[]> {
    const res = status
      ? await this.db.query<RawEvent>(
          `SELECT ${EVENT_COLS} FROM events WHERE status = $1 ORDER BY received_at, event_id LIMIT $2`,
          [status, limit],
        )
      : await this.db.query<RawEvent>(
          `SELECT ${EVENT_COLS} FROM events ORDER BY received_at, event_id LIMIT $1`,
          [limit],
        );
    return res.rows.map(mapEvent);
  }

  async listDeliveries(eventId: string): Promise<DeliveryRow[]> {
    const res = await this.db.query<RawDelivery>(
      `SELECT attempt, started_at, duration_ms, outcome, status_code, error
       FROM deliveries WHERE event_id = $1 ORDER BY id`,
      [eventId],
    );
    return res.rows.map((r) => ({
      attempt: r.attempt,
      startedAt: d(r.started_at),
      durationMs: r.duration_ms,
      outcome: r.outcome,
      statusCode: r.status_code,
      error: r.error,
    }));
  }

  /**
   * Put an event back in the queue (dead-letter requeue, or manual redelivery of a delivered event).
   * Resets the attempt counter; history is kept. Returns false if the event does not exist or is mid-flight.
   */
  async requeue(eventId: string, now: Date, from: EventStatus[]): Promise<boolean> {
    const res = await this.db.query(
      `UPDATE events SET status = 'pending', attempts = 0, next_attempt_at = $2, locked_until = NULL,
         dead_at = NULL
       WHERE event_id = $1 AND status = ANY($3::text[])
       RETURNING event_id`,
      [eventId, now.toISOString(), from],
    );
    return res.rows.length === 1;
  }
}
