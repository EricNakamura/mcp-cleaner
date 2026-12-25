#!/usr/bin/env node
import { startCollector } from "./collector.ts";

function intEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 1 ? value : fallback;
}

const env = process.env;
const host = env.COLLECTOR_HOST?.trim() || "0.0.0.0";
const port = intEnv(env, "COLLECTOR_PORT", 3000);
const dbPath = env.COLLECTOR_DB_PATH?.trim() || "./data/collector.sqlite";

const collector = await startCollector({
  dbPath,
  host,
  port,
  maxTokens: intEnv(env, "COLLECTOR_MAX_TOKENS", 10_000),
  retentionDays: intEnv(env, "COLLECTOR_RETENTION_DAYS", 90),
  maxBodyBytes: intEnv(env, "COLLECTOR_MAX_BODY_BYTES", 8 * 1024),
  registerLimit: intEnv(env, "COLLECTOR_REGISTER_LIMIT", 5),
  registerWindowMs: intEnv(env, "COLLECTOR_REGISTER_WINDOW_MS", 3_600_000),
  eventTokenLimit: intEnv(env, "COLLECTOR_EVENT_LIMIT_TOKEN", 60),
  eventIpLimit: intEnv(env, "COLLECTOR_EVENT_LIMIT_IP", 120),
  eventWindowMs: intEnv(env, "COLLECTOR_EVENT_WINDOW_MS", 60_000),
});

// Startup line only: no request logs, no IPs, no bodies, no tokens.
process.stdout.write(`collector: listening on ${host}:${collector.port}\n`);

let closing = false;
async function shutdown(code: number): Promise<void> {
  if (closing) return;
  closing = true;
  try {
    await collector.close();
  } catch {
    // best-effort shutdown
  }
  process.exit(code);
}

process.on("SIGINT", () => void shutdown(0));
process.on("SIGTERM", () => void shutdown(0));
