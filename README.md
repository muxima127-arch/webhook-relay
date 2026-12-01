# webhook-relay

A small relay that receives HMAC-signed webhooks, stores them in PostgreSQL, and forwards
them to one destination chosen by the operator. It keeps a delivery history, retries with
progressive backoff, and moves events that run out of retries to a dead-letter queue.

Status: prototype. It has not been run against a real PostgreSQL yet, only against PGlite
(see "What was and was not verified"). It is not production-ready.

## The problem

A partner or an internal service emits webhooks. Your consumer is sometimes down, deploys,
or answers 503. If the sender gives up after one try, you lose events and find out from a
customer. If you add retries inside the consumer, every consumer has to rebuild the same
queue, backoff and audit trail.

webhook-relay sits in front of the consumer:

- It accepts only events with a valid HMAC signature (over timestamp, event id and body) and a timestamp within 5 minutes.
- It stores each event before acknowledging it (`202`), so a consumer outage does not lose it.
- It forwards to the destination, retrying with doubling delays on 5xx, 408, 429 and network errors.
- It records every attempt (status code, duration, error) so support can answer "was it delivered?".
- Events that exhaust their attempts, or get a permanent 4xx, land in a dead-letter queue the operator can inspect and requeue.

## Delivery guarantee: at-least-once

The same event can reach the destination more than once. A timeout after the consumer
already processed the request, a crash between the HTTP reply and the database write, an
operator redelivery: each of these sends the event again. The relay does not and cannot
promise exactly-once.

What it gives the consumer is a stable `Idempotency-Key` header (the event id) on every
attempt. The consumer must deduplicate on it. The demo's example consumer does.

## Install

Requires Node 22.12 or newer (developed on Node v24.14.1, npm 11.11.0; CI uses Node 22). Node 20 is not supported because the lint and test tools in the lockfile need 22.12 or newer.

```bash
npm ci
```

## Reproducible demo (synthetic data, no external services)

```bash
npm run demo
```

This starts the relay, an example consumer and an emitter on `127.0.0.1`, with PostgreSQL
provided by PGlite in memory. All events are synthetic. This is the real output of the
command on the machine described below:

```text
== 1. destination returns 503, 503, then 200 ==
emitter -> relay: HTTP 202 {"id":"evt_order_1001","duplicate":false}
emitter re-sends same event: HTTP 200 {"id":"evt_order_1001","duplicate":true}
event evt_order_1001: status=delivered attempts=3
  attempt 1  +   0ms  http=503  retry  (HTTP 503)
  attempt 2  + 220ms  http=503  retry  (HTTP 503)
  attempt 3  + 631ms  http=200  success
consumer effects applied: 1 (requests seen: 3)
  check ok    consumer replied 503, 503, 200
  check ok    one effect at the consumer
operator redelivers the same event: HTTP 202
event evt_order_1001: status=delivered attempts=1
  attempt 1  +   0ms  http=503  retry  (HTTP 503)
  attempt 2  + 220ms  http=503  retry  (HTTP 503)
  attempt 3  + 631ms  http=200  success
  attempt 1  + 636ms  http=200  success
consumer effects applied: 1 (requests seen: 4, last reply duplicate=true)
  check ok    redelivery reached the consumer but the effect count stayed at 1

== 2. provoked failure: bad signature ==
forged event -> relay: HTTP 401 {"error":"invalid_signature","reason":"mismatch"}
events stored: evt_order_1001
  check ok    forged event answered 401 and was not stored

== 3. provoked failure: destination always 503 (max 3 attempts) ==
event evt_order_1002: status=dead attempts=3
  attempt 1  +   0ms  http=503  retry  (HTTP 503)
  attempt 2  + 217ms  http=503  retry  (HTTP 503)
  attempt 3  + 625ms  http=503  dead  (HTTP 503 (retries exhausted after 3 attempts))
dead-letter queue: evt_order_1002
  check ok    exhausted event is in the dead-letter queue
```

Environment of that run: macOS (Darwin, arm64), Apple M2, Node v24.14.1, npm 11.11.0,
@electric-sql/pglite 0.6.1. The `+NNNms` offsets are wall-clock and vary slightly between
runs; the demo uses a 200 ms base delay so it finishes in seconds (the server default is 1000 ms).

How to read it:

1. The consumer answers 503 twice, then 200. The relay waited about 200 ms, then about 400 ms (doubling) between attempts. The emitter re-sending the same event id got `200 duplicate:true` and no second row.
2. The operator redelivered the already-delivered event. The consumer received the same `Idempotency-Key` a fourth time, replied `duplicate=true`, and its effect count stayed at 1. The attempt counter restarts at 1 on requeue; earlier history is kept.
3. A request signed with the wrong secret gets `401` and nothing is stored.
4. A consumer that never recovers: after 3 attempts (`MAX_ATTEMPTS=3` in this part of the demo) the event is marked `dead` and listed in `/dead-letters`.

## Provoked failures (both are in the output above)

| Failure | Expected result | Seen |
| --- | --- | --- |
| Event signed with the wrong secret | `401 {"error":"invalid_signature","reason":"mismatch"}`, event not stored | yes, section 2 |
| Destination returns 503 on every attempt | Attempts 1 and 2 `retry`, attempt 3 `dead`, event appears in `/dead-letters` | yes, section 3 |

## Run it for real

```bash
cp .env.example .env   # then replace every placeholder; export the variables in your shell
npm run build
npm start
```

The server does not read `.env` by itself; export the variables (or use your process manager).

| Variable | Meaning | Default |
| --- | --- | --- |
| `DATABASE_URL` | PostgreSQL connection string | required |
| `DESTINATION_URL` | The one URL events are forwarded to (http or https, no embedded credentials) | required |
| `WEBHOOK_SECRET` | HMAC secret shared with the emitter | required |
| `ADMIN_TOKEN` | Bearer token for the admin API | required |
| `PORT` | Listen port | 3000 |
| `MAX_ATTEMPTS` | Attempts before dead-lettering | 5 |
| `BACKOFF_BASE_MS` / `BACKOFF_MAX_MS` | Delay after attempt n is `min(base * 2^(n-1), max)` | 1000 / 300000 |
| `POLL_INTERVAL_MS` | How often the worker looks for due events | 500 |
| `DELIVERY_TIMEOUT_MS` | Per-request timeout to the destination | 10000 |

The schema is created on startup with `CREATE TABLE IF NOT EXISTS`. There is no migration tool yet.

### Sending an event

Headers: `X-Event-Id` (1 to 128 chars of `A-Za-z0-9._:-`), `X-Timestamp` (Unix seconds),
`X-Signature: sha256=<hex>` where the hex is `HMAC-SHA256(secret, "<timestamp>.<eventId>." + rawBody)`.
The event id is part of the signed string, so a captured request cannot be replayed under another id.
Resending the identical request within the window gets `200 duplicate:true` and is not delivered twice.
Timestamps more than 5 minutes from the relay clock are rejected. `src/example/emitter.ts` is a reference signer.

### API

| Route | Auth | Purpose |
| --- | --- | --- |
| `POST /webhooks` | signature | `202` stored, `200` duplicate id, `401` bad, missing or stale signature (or missing event id), `400` bad id or non-JSON body, `415` content type other than `application/json` |
| `GET /events?status=&limit=` | admin | List events |
| `GET /events/:id` | admin | Event with its delivery history |
| `POST /events/:id/redeliver` | admin | Queue a delivered or dead event again |
| `GET /dead-letters` | admin | Dead events |
| `POST /dead-letters/:id/requeue` | admin | Retry a dead event with a fresh attempt budget |
| `GET /healthz` | none | Liveness |

Admin routes need `Authorization: Bearer <ADMIN_TOKEN>`.

## Technical decision: the destination is fixed configuration, and the store is a thin interface

Destination: it is read once from `DESTINATION_URL` at startup and passed to the deliverer.
No field of an event, header or request can change where the relay connects, so a crafted
payload cannot point it at `169.254.169.254` or an internal host. Redirects are not followed
(`redirect: "manual"`, 3xx is a permanent failure), so a destination cannot bounce the relay elsewhere.
Alternative considered: per-event or per-tenant destinations with an allowlist and an IP
blocklist. That serves multi-tenant use but needs DNS-rebinding-safe resolution and careful
parsing, which is a large attack surface for a first version. Trade-off accepted: one relay
instance serves one destination. Fan-out means running one instance per destination.

Store: all SQL lives in `src/store.ts` behind a two-method `Db` interface. The same SQL runs
on PGlite (real PostgreSQL compiled to WASM) in local tests and on node-postgres in
the server (that path has not been run yet, see below). Alternative considered: an in-memory fake store for unit tests. It would be
faster to start but would not exercise `ON CONFLICT`, `FOR UPDATE SKIP LOCKED` or timestamp
handling. Trade-off accepted: each test file pays about a second to boot PGlite, and PGlite
is single-connection, so it cannot show real lock contention between workers.

## How the delivery loop works

1. `claimDue` runs one `UPDATE ... WHERE event_id IN (SELECT ... FOR UPDATE SKIP LOCKED) RETURNING` that marks due events `in_flight` with a lease (timeout + 5 s). The design intent is that two workers do not claim the same row. Only a concurrent-claim test exists (`concurrent claimers never receive the same event`), and on PGlite it runs serialised, so real lock contention is PENDING until the integration job runs it on a PostgreSQL server. A crashed worker's row is claimed again when the lease expires (tested with a fake clock).
2. The deliverer POSTs the stored body with `Idempotency-Key` and `X-Relay-Attempt` headers.
3. 2xx: `delivered`. 5xx, 408, 429, network error, timeout: `pending` again after the backoff delay, or `dead` once `MAX_ATTEMPTS` is reached. Other 4xx and 3xx: `dead` at once.
4. Every attempt is one row in `deliveries`.

## Tests

```bash
npm run lint
npm run typecheck
npm run build
npm test
```

What exists: signature (valid, tampered body, event id swapped, wrong secret, replay window, missing headers),
backoff (doubling, cap, bad input), config (defaults, missing vars, non-http and credentialed
destinations), store contract (insert once, claim only when due, concurrent claimers, lease expiry, history,
requeue rules), deliverer (503, 503, 200 with exact backoff timing; exhausted retries; permanent 4xx; 429 and network
errors; redirects not followed; payload cannot change the destination), HTTP API (signature
rejections, replay under another event id, missing body, 415, duplicates, admin auth, dead-letter requeue) and one end-to-end test over real HTTP
on 127.0.0.1 asserting four deliveries but a single effect at the consumer. `npm run demo` also asserts its own results and exits non-zero if one fails. The demo calls `deliverer.tick()` by hand instead of the polling timer in `src/main.ts`.

## What was and was not verified

Run locally (macOS arm64, Node v24.14.1) after a clean `npm ci`:

- `npm run lint`: no output, exit 0.
- `npm run typecheck`: no errors.
- `npm run build`: emits `dist/`.
- `npm test`: 7 files passed, 1 skipped; 38 tests passed, 6 skipped.
- `npm run demo`: output above, exit 0 (the demo now asserts its checks).

Not run yet (PENDING):

- `test/store.pg.integration.test.ts` (6 tests, the store contract against a real PostgreSQL via node-postgres). It is skipped unless `DATABASE_URL` is set. No PostgreSQL or running Docker daemon was available where this was built. The CI job `integration` in `.github/workflows/ci.yml` runs it against a `postgres:16` service container, but that workflow has not run on GitHub yet.
- `src/main.ts` (the real server entry point with node-postgres and the polling timer) has not been started. Its pieces are covered by tests, the wiring is not.
- The GitHub Actions workflow itself: only checked as valid YAML.

Mocks: unit tests of the deliverer use a fake `fetch` and a fake clock. The end-to-end test and the demo use real HTTP to a local example consumer, but PostgreSQL is PGlite, not a server.

## Limitations

- One destination per instance; no per-event routing.
- At-least-once only. No exactly-once, no ordering guarantee across events.
- Replay protection is limited to the 5 minute window plus dedup by event id. An identical request is acknowledged as a duplicate, never delivered twice; there is no nonce store beyond the event table, and events are never purged.
- The relay does not sign outgoing requests, so the destination cannot verify that a request came from the relay. Protect the destination with a network rule or add an auth header.
- Backoff has no jitter, so many events failing together retry together.
- The attempt counter and retry budget reset on requeue/redeliver; history rows keep their original attempt numbers.
- Schema creation on startup only; no versioned migrations, no retention or cleanup of old events.
- No rate limiting on `/webhooks`; the body limit is 1 MiB.
- Events are not ordered per key; a failing event does not block later ones.
- No metrics endpoint. No performance measurements were taken, so none are claimed.

## License

MIT, see `LICENSE`.
