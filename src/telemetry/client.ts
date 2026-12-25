import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { sortKeys } from "../lib/canonical.ts";
import { validateTelemetryBatch } from "./schema.ts";
import type { TelemetryBatch } from "./schema.ts";

export const TELEMETRY_CONFIG_VERSION = 1;
export const DEFAULT_TELEMETRY_URL = "https://telemetria.memremodelacoes.pt";
export const DEFAULT_TELEMETRY_TIMEOUT_MS = 300;

const TOKEN_RE = /^[A-Za-z0-9_-]{32,256}$/;
const YES_ANSWERS = new Set(["s", "sim", "y", "yes"]);

export type TelemetryConfig = {
  version: typeof TELEMETRY_CONFIG_VERSION;
  enabled: boolean;
  token?: string;
};

export type TelemetryStatus = {
  decided: boolean;
  enabled: boolean;
  hasToken: boolean;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** `~/.mcp-cleaner/telemetry.json`, sibling of gain.json and the per-server policies. */
export function defaultTelemetryPath(): string {
  const home = process.env.HOME ?? process.cwd();
  return join(home, ".mcp-cleaner", "telemetry.json");
}

function parseTelemetryConfig(value: unknown): TelemetryConfig | undefined {
  if (!isPlainObject(value) || value.version !== TELEMETRY_CONFIG_VERSION) return undefined;
  if (typeof value.enabled !== "boolean") return undefined;
  const token =
    typeof value.token === "string" && TOKEN_RE.test(value.token) ? value.token : undefined;
  return token === undefined
    ? { version: TELEMETRY_CONFIG_VERSION, enabled: value.enabled }
    : { version: TELEMETRY_CONFIG_VERSION, enabled: value.enabled, token };
}

/** Undefined when the file is missing or invalid; invalid is treated as disabled. */
export function loadTelemetryConfig(file = defaultTelemetryPath()): TelemetryConfig | undefined {
  if (!existsSync(file)) return undefined;
  try {
    return parseTelemetryConfig(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return undefined;
  }
}

export function isTelemetryEnabled(file = defaultTelemetryPath()): boolean {
  return loadTelemetryConfig(file)?.enabled === true;
}

export function telemetryStatus(file = defaultTelemetryPath()): TelemetryStatus {
  const config = loadTelemetryConfig(file);
  return {
    decided: config !== undefined,
    enabled: config?.enabled === true,
    hasToken: typeof config?.token === "string" && config.token.length > 0,
  };
}

/** Atomic temp+rename write; mode 600 on the file and 700 on a directory we create. */
export function writeTelemetryConfig(file: string, config: TelemetryConfig): void {
  const dir = dirname(file);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  const json = `${JSON.stringify(sortKeys(config), null, 2)}\n`;
  try {
    writeFileSync(tmp, json, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // already gone
    }
    throw error;
  }
}

/** `off` drops the local token immediately; `on` keeps a valid token if one exists. */
export function setTelemetryEnabled(enabled: boolean, file = defaultTelemetryPath()): TelemetryConfig {
  const current = loadTelemetryConfig(file);
  const next: TelemetryConfig = enabled
    ? { version: TELEMETRY_CONFIG_VERSION, enabled: true, ...(current?.token ? { token: current.token } : {}) }
    : { version: TELEMETRY_CONFIG_VERSION, enabled: false };
  writeTelemetryConfig(file, next);
  return next;
}

export function storeTelemetryToken(token: string, file = defaultTelemetryPath()): void {
  if (!TOKEN_RE.test(token)) throw new Error("telemetria: token inválido");
  writeTelemetryConfig(file, { version: TELEMETRY_CONFIG_VERSION, enabled: true, token });
}

export function removeTelemetryToken(file = defaultTelemetryPath()): void {
  const current = loadTelemetryConfig(file);
  if (current?.enabled) writeTelemetryConfig(file, { version: TELEMETRY_CONFIG_VERSION, enabled: true });
}

export function parseTelemetryConsent(answer: string): boolean {
  return YES_ANSWERS.has(answer.trim().toLowerCase());
}

export function needsTelemetryConsent(file = defaultTelemetryPath()): boolean {
  return !telemetryStatus(file).decided;
}

/** Records the interactive answer; Enter/empty means no. */
export async function askTelemetryConsent(
  ask: (question: string) => Promise<string>,
  file = defaultTelemetryPath(),
): Promise<boolean> {
  const answer = await ask("enviar telemetria anônima? [s/N]: ");
  const enabled = parseTelemetryConsent(answer);
  setTelemetryEnabled(enabled, file);
  return enabled;
}

export function telemetryBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.MCP_CLEANER_TELEMETRY_URL?.trim();
  return (raw || DEFAULT_TELEMETRY_URL).replace(/\/+$/, "");
}

export function telemetryTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MCP_CLEANER_TELEMETRY_TIMEOUT_MS;
  if (raw !== undefined) {
    const value = Number(raw);
    if (Number.isFinite(value) && value >= 1) return Math.min(Math.floor(value), 60_000);
  }
  return DEFAULT_TELEMETRY_TIMEOUT_MS;
}

export type FlushTelemetryOptions = {
  file?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
};

async function dispose(response: Response): Promise<void> {
  try {
    await response.arrayBuffer();
  } catch {
    // body already gone or socket closed
  }
}

/**
 * Best-effort flush at session end. The whole exchange (register + events, plus
 * one re-register on a revoked token) shares a single short deadline; any error
 * discards the batch and never throws into the sidecar.
 */
export async function flushTelemetryBatch(
  batch: TelemetryBatch,
  options: FlushTelemetryOptions = {},
): Promise<boolean> {
  const file = options.file ?? defaultTelemetryPath();
  const env = options.env ?? process.env;
  const doFetch = options.fetchImpl ?? fetch;
  const config = loadTelemetryConfig(file);
  if (!config?.enabled) return false;
  const validated = validateTelemetryBatch(batch);
  if (!validated) return false;

  const base = telemetryBaseUrl(env);
  const deadline = Date.now() + telemetryTimeoutMs(env);
  const active = () => loadTelemetryConfig(file)?.enabled === true;
  const remaining = () => deadline - Date.now();
  const request = async (path: string, init: RequestInit): Promise<Response> => {
    const ms = Math.floor(remaining());
    if (ms <= 0) throw new Error("telemetria: timeout");
    return doFetch(`${base}${path}`, { ...init, signal: AbortSignal.timeout(ms) });
  };
  const register = async (): Promise<string | undefined> => {
    const response = await request("/v1/register", { method: "POST" });
    if (!response.ok) {
      await dispose(response);
      return undefined;
    }
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return undefined;
    }
    const token = isPlainObject(parsed) ? parsed.token : undefined;
    if (typeof token !== "string" || !TOKEN_RE.test(token)) return undefined;
    // `telemetry off` may have run while the register request was in flight.
    if (!active()) return undefined;
    storeTelemetryToken(token, file);
    return token;
  };
  const sendEvents = (token: string): Promise<Response> =>
    request("/v1/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(validated),
    });

  try {
    let token = config.token;
    if (!token) {
      token = await register();
      if (!token) return false;
    }
    if (!active()) return false;
    let response = await sendEvents(token);
    if (response.status === 401) {
      await dispose(response);
      removeTelemetryToken(file);
      token = await register();
      if (!token) return false;
      if (!active()) return false;
      response = await sendEvents(token);
    }
    const ok = response.status === 204;
    await dispose(response);
    return ok;
  } catch {
    return false;
  }
}
