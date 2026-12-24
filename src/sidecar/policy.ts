import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Policy, PruneRule } from "./shaper.ts";

/** A learned rule needs this many clean sessions before it is allowed to prune. */
export const MIN_SESSIONS = 2;

/**
 * Applied from the first byte, no learning needed: shape no model can use and
 * no tool can consume as an argument.
 */
export const STATIC_RULES: PruneRule[] = [
  { tool: "tools/list", path: "$..icons", reason: "static" },
  { tool: "tools/list", path: "$.._links", reason: "static" },
];

export function emptyPolicy(server: string): Policy {
  return { version: 2, server, prune: [...STATIC_RULES], keep: [], views: [], evidence: [] };
}

/** Seeds the static rules into older policy files that predate them. */
export function loadPolicy(file: string): Policy {
  const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<Policy>;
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
    views: raw.views ?? [],
    evidence: raw.evidence ?? [],
  };
}

/** Writes through a temp file so a crash mid-write cannot corrupt the policy. */
export function savePolicy(file: string, policy: Policy): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(policy, null, 2)}\n`);
  renameSync(tmp, file);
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
