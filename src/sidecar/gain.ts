import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { countTokens, snowball } from "../lab/metrics.ts";
import { sortKeys } from "../lib/canonical.ts";
import { createLockOwner, releaseFileLock, tryAcquireFileLock } from "./file-lock.ts";
import type { Removed } from "./shaper.ts";

export const GAIN_VERSION = 1;

export const GAIN_COUNTER_KEYS = [
  "calls",
  "expand_calls",
  "pruned_bytes",
  "pruned_fields",
  "sessions",
  "tokens_after",
  "tokens_before",
] as const;

export type GainCounters = {
  calls: number;
  expand_calls: number;
  pruned_bytes: number;
  pruned_fields: number;
  sessions: number;
  tokens_after: number;
  tokens_before: number;
};

export type GainFile = {
  version: number;
  servers: Record<string, GainCounters>;
};

export type GainSummaryEntry = GainCounters & {
  server: string;
  saved_tokens: number;
  saved_pct: number;
};

export type GainSummary = GainCounters & {
  saved_tokens: number;
  saved_pct: number;
  servers: GainSummaryEntry[];
};

export type GainTracker = {
  toolsBefore: number;
  toolsAfter: number;
  steps: Array<{ before: number; after: number }>;
  calls: number;
  expandCalls: number;
  prunedFields: number;
  prunedBytes: number;
};

const LOCK_RETRY_MS = 25;
const LOCK_RETRIES = 200;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Serializes gain file access with a sibling `.lock`; always releases on error. */
function withGainLock<T>(file: string, fn: () => T): T {
  const lockFile = `${file}.lock`;
  const owner = createLockOwner();
  let acquired = false;
  for (let attempt = 0; attempt <= LOCK_RETRIES; attempt++) {
    if (tryAcquireFileLock(lockFile, owner)) {
      acquired = true;
      break;
    }
    if (attempt < LOCK_RETRIES) sleepSync(LOCK_RETRY_MS);
  }
  if (!acquired) throw new Error(`gain: timed out waiting for lock ${lockFile}`);
  try {
    return fn();
  } finally {
    releaseFileLock(lockFile, owner);
  }
}

function zeroCounters(): GainCounters {
  return {
    calls: 0,
    expand_calls: 0,
    pruned_bytes: 0,
    pruned_fields: 0,
    sessions: 0,
    tokens_after: 0,
    tokens_before: 0,
  };
}

function addCounters(a: GainCounters, b: GainCounters): GainCounters {
  return {
    calls: a.calls + b.calls,
    expand_calls: a.expand_calls + b.expand_calls,
    pruned_bytes: a.pruned_bytes + b.pruned_bytes,
    pruned_fields: a.pruned_fields + b.pruned_fields,
    sessions: a.sessions + b.sessions,
    tokens_after: a.tokens_after + b.tokens_after,
    tokens_before: a.tokens_before + b.tokens_before,
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseCounters(value: unknown): GainCounters | undefined {
  if (!isObject(value)) return undefined;
  const counters = zeroCounters();
  for (const key of GAIN_COUNTER_KEYS) {
    const raw = value[key];
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return undefined;
    counters[key] = raw;
  }
  return counters;
}

export function emptyGain(): GainFile {
  return { version: GAIN_VERSION, servers: {} };
}

/** `~/.mcp-cleaner/gain.json`, sibling of the per-server policy files. */
export function defaultGainPath(): string {
  const home = process.env.HOME ?? process.cwd();
  return join(home, ".mcp-cleaner", "gain.json");
}

export function loadGain(file: string): GainFile {
  if (!existsSync(file)) return emptyGain();
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`gain: ${file} inválido: ${(error as Error).message}`);
  }
  if (!isObject(raw) || raw.version !== GAIN_VERSION || !isObject(raw.servers)) {
    throw new Error(`gain: ${file} inválido`);
  }
  const servers: Record<string, GainCounters> = {};
  for (const [server, value] of Object.entries(raw.servers)) {
    const counters = parseCounters(value);
    if (!counters) throw new Error(`gain: ${file} inválido (servidor ${server})`);
    servers[server] = counters;
  }
  return { version: GAIN_VERSION, servers };
}

/** Writes sorted JSON through a temp file (mode 600) so a crash cannot corrupt the file. */
function writeGainFile(file: string, gain: GainFile): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  const json = `${JSON.stringify(sortKeys(gain), null, 2)}\n`;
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

/**
 * Serializes the whole read-modify-write under the file lock so two concurrent
 * shaper sessions add their counters instead of overwriting each other.
 */
export function updateGain(file: string, update: (current: GainFile) => GainFile): GainFile {
  return withGainLock(file, () => {
    const next = update(loadGain(file));
    writeGainFile(file, next);
    return next;
  });
}

export function recordGainSession(file: string, server: string, counters: GainCounters): void {
  updateGain(file, (current) => {
    const existing = current.servers[server] ?? zeroCounters();
    return {
      version: GAIN_VERSION,
      servers: { ...current.servers, [server]: addCounters(existing, counters) },
    };
  });
}

export function resetGain(file: string): boolean {
  return withGainLock(file, () => {
    if (!existsSync(file)) return false;
    unlinkSync(file);
    return true;
  });
}

export function createGainTracker(): GainTracker {
  return {
    toolsBefore: 0,
    toolsAfter: 0,
    steps: [],
    calls: 0,
    expandCalls: 0,
    prunedFields: 0,
    prunedBytes: 0,
  };
}

function addRemoved(tracker: GainTracker, removed: Removed[]): void {
  tracker.prunedFields += removed.length;
  for (const item of removed) tracker.prunedBytes += item.bytes;
}

/**
 * `raw` must be the upstream tools/list result before shaping: shapeToolsList
 * mutates it in place.
 */
export function setGainToolsRaw(tracker: GainTracker, raw: unknown): void {
  tracker.toolsBefore = countTokens(raw);
}

export function setGainToolsShaped(tracker: GainTracker, shaped: unknown, removed: Removed[]): void {
  tracker.toolsAfter = countTokens(shaped);
  addRemoved(tracker, removed);
}

/** One downstream tools/call result; local view/expand calls use the same step slot. */
export function addGainCall(
  tracker: GainTracker,
  before: unknown,
  after: unknown,
  options: { expand?: boolean } = {},
): void {
  tracker.calls += 1;
  if (options.expand) tracker.expandCalls += 1;
  tracker.steps.push({ before: countTokens(before), after: countTokens(after) });
}

export function addGainRemoved(tracker: GainTracker, removed: Removed[]): void {
  addRemoved(tracker, removed);
}

export function finalizeGain(tracker: GainTracker): GainCounters {
  return {
    calls: tracker.calls,
    expand_calls: tracker.expandCalls,
    pruned_bytes: tracker.prunedBytes,
    pruned_fields: tracker.prunedFields,
    sessions: 1,
    tokens_after: snowball(tracker.toolsAfter, tracker.steps.map((step) => step.after)),
    tokens_before: snowball(tracker.toolsBefore, tracker.steps.map((step) => step.before)),
  };
}

function savedPct(before: number, after: number): number {
  if (before <= 0) return 0;
  return Math.round(((before - after) / before) * 10000) / 100;
}

function summaryEntry(server: string, counters: GainCounters): GainSummaryEntry {
  return {
    ...counters,
    server,
    saved_tokens: counters.tokens_before - counters.tokens_after,
    saved_pct: savedPct(counters.tokens_before, counters.tokens_after),
  };
}

export function summarizeGain(gain: GainFile, serverFilter?: string): GainSummary {
  const entries =
    serverFilter !== undefined
      ? gain.servers[serverFilter]
        ? [summaryEntry(serverFilter, gain.servers[serverFilter])]
        : []
      : Object.keys(gain.servers)
          .sort()
          .map((server) => summaryEntry(server, gain.servers[server]!));
  const totals = entries.reduce((sum, entry) => addCounters(sum, entry), zeroCounters());
  return {
    ...totals,
    saved_tokens: totals.tokens_before - totals.tokens_after,
    saved_pct: savedPct(totals.tokens_before, totals.tokens_after),
    servers: entries,
  };
}
