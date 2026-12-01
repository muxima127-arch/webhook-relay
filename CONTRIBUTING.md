# Contributing

Issues and pull requests are welcome.

## Setup

```bash
npm ci
npm run lint && npm run typecheck && npm test
```

Node 22.12 or newer (the lint and test tools in the lockfile need it). No database is needed for the default test run: the store tests run
against PGlite (PostgreSQL compiled to WASM).

## Running the PostgreSQL integration tests

They are skipped unless `DATABASE_URL` is set:

```bash
DATABASE_URL=postgres://your_user:your_password@localhost:5432/your_db npm test
```

The tests delete all rows in `events` and `deliveries`. Use a throwaway database.

## Guidelines

- Keep database access behind `src/store.ts`; add a case to `test/store.contract.ts` for any new query.
- The destination URL must stay operator-only configuration. Nothing from an event payload may influence where a request is sent.
- Tests must not use the network beyond `127.0.0.1` and must not need real credentials.
- Never commit secrets. Fixtures and examples use plain placeholders such as `your_value_here`.
- One logical change per commit, with a message that says why.
