/**
 * Idempotent schema. status: pending | in_flight | delivered | dead.
 * event_id is the emitter-supplied id and doubles as the idempotency key
 * sent to the destination.
 */
export const SCHEMA_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS events (
  event_id        TEXT PRIMARY KEY,
  body            TEXT NOT NULL,
  received_at     TIMESTAMPTZ NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending',
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL,
  locked_until    TIMESTAMPTZ,
  delivered_at    TIMESTAMPTZ,
  dead_at         TIMESTAMPTZ,
  last_error      TEXT
);`,
  `CREATE INDEX IF NOT EXISTS events_due_idx ON events (status, next_attempt_at);`,
  `CREATE TABLE IF NOT EXISTS deliveries (
  id           BIGSERIAL PRIMARY KEY,
  event_id     TEXT NOT NULL REFERENCES events(event_id),
  attempt      INTEGER NOT NULL,
  started_at   TIMESTAMPTZ NOT NULL,
  duration_ms  INTEGER NOT NULL,
  outcome      TEXT NOT NULL,
  status_code  INTEGER,
  error        TEXT
);`,
  `CREATE INDEX IF NOT EXISTS deliveries_event_idx ON deliveries (event_id, id);`,
];
