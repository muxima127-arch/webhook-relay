import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createNodePgDb } from "./db/adapters.js";
import { Deliverer } from "./deliverer.js";
import { Store } from "./store.js";

const config = loadConfig();
const db = await createNodePgDb(config.databaseUrl);
const store = new Store(db);
await store.migrate();

const deliverer = new Deliverer({
  store,
  destination: config.destinationUrl,
  maxAttempts: config.maxAttempts,
  backoff: { baseMs: config.backoffBaseMs, maxMs: config.backoffMaxMs },
  timeoutMs: config.deliveryTimeoutMs,
});

const app = buildApp({
  store,
  webhookSecret: config.webhookSecret,
  adminToken: config.adminToken,
  logger: true,
});

let busy = false;
const timer = setInterval(() => {
  if (busy) return;
  busy = true;
  deliverer
    .tick()
    .catch((err: unknown) => app.log.error({ err }, "delivery tick failed"))
    .finally(() => {
      busy = false;
    });
}, config.pollIntervalMs);

async function shutdown(): Promise<void> {
  clearInterval(timer);
  await app.close();
  await db.close();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

await app.listen({ port: config.port, host: "0.0.0.0" });
