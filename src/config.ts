export interface Config {
  databaseUrl: string;
  destinationUrl: string;
  webhookSecret: string;
  adminToken: string;
  port: number;
  maxAttempts: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  pollIntervalMs: number;
  deliveryTimeoutMs: number;
}

/** Validate the destination once, at startup. It comes from operator config only, never from an event. */
export function parseDestination(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("DESTINATION_URL is not a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("DESTINATION_URL must use http or https");
  }
  if (url.username || url.password) {
    throw new Error("DESTINATION_URL must not embed credentials");
  }
  return url;
}

function required(env: NodeJS.ProcessEnv, key: string): string {
  const v = env[key];
  if (!v) throw new Error(`Missing required env var ${key}`);
  return v;
}

function int(env: NodeJS.ProcessEnv, key: string, def: number): number {
  const v = env[key];
  if (v === undefined || v === "") return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${key} must be a positive integer`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const destinationUrl = parseDestination(required(env, "DESTINATION_URL")).toString();
  return {
    databaseUrl: required(env, "DATABASE_URL"),
    destinationUrl,
    webhookSecret: required(env, "WEBHOOK_SECRET"),
    adminToken: required(env, "ADMIN_TOKEN"),
    port: int(env, "PORT", 3000),
    maxAttempts: int(env, "MAX_ATTEMPTS", 5),
    backoffBaseMs: int(env, "BACKOFF_BASE_MS", 1000),
    backoffMaxMs: int(env, "BACKOFF_MAX_MS", 300000),
    pollIntervalMs: int(env, "POLL_INTERVAL_MS", 500),
    deliveryTimeoutMs: int(env, "DELIVERY_TIMEOUT_MS", 10000),
  };
}
