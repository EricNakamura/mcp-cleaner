import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createLockOwner, releaseFileLock, tryAcquireFileLock } from "./file-lock.ts";
import type { Policy, PruneRule } from "./shaper.ts";
import { parseViews } from "./views.ts";

/** A learned rule needs this many clean sessions before it is allowed to prune. */
export const MIN_SESSIONS = 2;

/**
 * Small learned rules are high-risk/low-reward: 155/180 rules under 50B were
 * mostly noise, while >=300B kept 51.3% payload savings with zero needed fields
 * pruned (GitHub still 83.1% vs 84.6%).
 */
export const LEARN_MIN_BYTES = 300;

/**
 * Applied from the first byte, no learning needed: shape no model can use and
 * no tool can consume as an argument.
 */
export const STATIC_RULES: PruneRule[] = [
  { tool: "tools/list", path: "$..icons", reason: "static" },
  { tool: "tools/list", path: "$.._links", reason: "static" },
  { tool: "tools/list", path: "$..$schema", reason: "static" },
];

const LOCK_RETRY_MS = 25;
const LOCK_RETRIES = 200;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Serializes policy file access with a sibling `.lock`; always releases on error. */
function withPolicyLock<T>(file: string, fn: () => T): T {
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
  if (!acquired) throw new Error(`policy: timed out waiting for lock ${lockFile}`);
  try {
    return fn();
  } finally {
    releaseFileLock(lockFile, owner);
  }
}

export function emptyPolicy(server: string): Policy {
  return { version: 2, server, prune: [...STATIC_RULES], keep: [], views: [], evidence: [] };
}

/** Seeds the static rules into older policy files that predate them. */
export function loadPolicy(file: string): Policy {
  const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<Policy> & { views?: unknown };
  if (!Array.isArray(raw.prune)) throw new Error(`policy: ${file} has no "prune" array`);
  const prune = [...raw.prune];
  for (const rule of STATIC_RULES) {
    if (!prune.some((existing) => existing.tool === rule.tool && existing.path === rule.path)) prune.push(rule);
  }
  return {
    version: raw.version ?? 1,
    server: raw.server ?? "",
    prune,
    keep: raw.keep ?? [],
    views: parseViews(raw.views),
    evidence: raw.evidence ?? [],
  };
}

function writePolicy(file: string, policy: Policy): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(policy, null, 2)}\n`);
  renameSync(tmp, file);
}

/** Writes through a temp file so a crash mid-write cannot corrupt the policy. */
export function savePolicy(file: string, policy: Policy): void {
  withPolicyLock(file, () => writePolicy(file, policy));
}

/**
 * Serializes the whole read-modify-write under the file lock so a concurrent
 * session reads the latest policy instead of overwriting the other's evidence.
 */
export function updatePolicy(file: string, update: (base: Policy | undefined) => Policy): Policy {
  return withPolicyLock(file, () => {
    const next = update(policyExists(file) ? loadPolicy(file) : undefined);
    writePolicy(file, next);
    return next;
  });
}

/** `~/.mcp-cleaner/<server>.json`, keyed by the server's own name. */
export function defaultPolicyPath(server: string): string {
  const home = process.env.HOME ?? process.cwd();
  const safe = server.replace(/[^A-Za-z0-9._-]/g, "_") || "unknown";
  return join(home, ".mcp-cleaner", `${safe}.json`);
}

export function policyExists(file: string): boolean {
  return existsSync(file);
}
