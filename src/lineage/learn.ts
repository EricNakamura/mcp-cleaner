import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { argumentValueKeys, isEmptyValue, leafPaths, normalizePath, valueKey } from "./paths.ts";

export type PruneRule = { tool: string; path: string; reason: string; bytes?: number };
export type KeepRule = { tool: string; path: string; reason: string };

export type Policy = {
  version: number;
  server: string;
  generated_from: { runs: number; spans_sha256: string };
  prune: PruneRule[];
  keep: KeepRule[];
  views: unknown[];
};

type TraceCall = {
  trace_id: string;
  seq: number;
  tool: string;
  arguments: Record<string, unknown>;
  result: unknown;
};

type TraceMeta = { assert_paths?: Array<{ path: string; tool: string }>; server?: string };

type PathStat = {
  tool: string;
  path: string;
  bytes: number;
  count: number;
  null_count: number;
  empty_count: number;
  hot: boolean;
};

/** Pure function of the traces under `tracesDir`: same bytes in, same policy out. */
export function learnPolicy(tracesDir: string): Policy {
  const files = readdirSync(tracesDir, { recursive: true, encoding: "utf8" })
    .filter((file) => basename(file) === "calls.jsonl")
    .sort();
  if (files.length === 0) throw new Error(`learn: no calls.jsonl under ${tracesDir}`);

  const assertPaths = new Map<string, Set<string>>();
  let server = "unknown";
  for (const file of files) {
    const meta = readMeta(join(tracesDir, dirname(file)));
    if (meta?.server && server === "unknown") server = meta.server;
    for (const rule of meta?.assert_paths ?? []) {
      const paths = assertPaths.get(rule.tool) ?? new Set<string>();
      paths.add(normalizePath(rule.path));
      assertPaths.set(rule.tool, paths);
    }
  }

  const spans = files.map((file) => {
    const path = join(tracesDir, dirname(file), "spans.jsonl");
    return existsSync(path) ? readFileSync(path) : Buffer.alloc(0);
  });

  const stats = new Map<string, PathStat>();
  for (const file of files) {
    const calls = readJsonl<TraceCall>(join(tracesDir, file));
    const later = laterArgumentKeys(calls);
    calls.forEach((call, index) => {
      const parsed = parseResult(call.result);
      if (parsed === undefined) return;
      for (const leaf of leafPaths(parsed)) {
        const key = `${call.tool}\u0000${leaf.path}`;
        const stat = stats.get(key) ?? {
          tool: call.tool,
          path: leaf.path,
          bytes: 0,
          count: 0,
          null_count: 0,
          empty_count: 0,
          hot: false,
        };
        stat.bytes += Buffer.byteLength(JSON.stringify(leaf.value));
        stat.count += 1;
        if (leaf.value === null) stat.null_count += 1;
        if (isEmptyValue(leaf.value)) stat.empty_count += 1;
        if (later[index]!.has(valueKey(leaf.value))) stat.hot = true;
        stats.set(key, stat);
      }
    });
  }

  const prune: PruneRule[] = [];
  const keep: KeepRule[] = [];
  for (const stat of [...stats.values()].sort(compareRules)) {    if (stat.hot) keep.push({ tool: stat.tool, path: stat.path, reason: "hot_arg" });
    else if (isAsserted(assertPaths.get(stat.tool), stat.path)) {
      keep.push({ tool: stat.tool, path: stat.path, reason: "asserted" });
    } else if (stat.null_count === stat.count) {
      prune.push({ tool: stat.tool, path: stat.path, reason: "always_null", bytes: stat.bytes });
    } else if (stat.empty_count === stat.count) {
      prune.push({ tool: stat.tool, path: stat.path, reason: "always_empty", bytes: stat.bytes });
    } else {
      prune.push({ tool: stat.tool, path: stat.path, reason: "never_read", bytes: stat.bytes });
    }
  }

  // Static rules: shape no model can use, regardless of what the traces show.
  // Seeded here so the policy file stays a single source of truth.
  const STATIC: PruneRule[] = [{ tool: "tools/list", path: "$..icons", reason: "never_read" }];
  const byToolPath = (a: PruneRule, b: PruneRule) =>
    a.tool.localeCompare(b.tool) || a.path.localeCompare(b.path);

  return {
    version: 1,
    server,
    generated_from: {
      runs: files.length,
      spans_sha256: createHash("sha256").update(Buffer.concat(spans)).digest("hex"),
    },
    prune: [...STATIC, ...prune].sort(byToolPath),
    keep,
    views: [],
  };
}

export function policyJSON(policy: Policy): string {
  return `${JSON.stringify(policy, null, 2)}\n`;
}

/** Argument values of every call after `index`, per call. */
function laterArgumentKeys(calls: TraceCall[]): Set<string>[] {
  const later: Set<string>[] = new Array(calls.length);
  let acc = new Set<string>();
  for (let index = calls.length - 1; index >= 0; index -= 1) {
    later[index] = new Set(acc);
    for (const key of argumentValueKeys(calls[index]!.arguments)) acc.add(key);
  }
  return later;
}

function parseResult(result: unknown): unknown {
  const content = (result as { content?: unknown } | null | undefined)?.content;
  const first = Array.isArray(content) ? (content[0] as { text?: unknown } | undefined) : undefined;
  if (typeof first?.text !== "string") return undefined;
  try {
    return JSON.parse(first.text);
  } catch {
    return undefined;
  }
}

function readMeta(dir: string): TraceMeta | undefined {
  const file = join(dir, "meta.json");
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as TraceMeta) : undefined;
}

function readJsonl<T>(file: string): T[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as T);
}

/** An asserted path also covers its descendants. */
function isAsserted(paths: Set<string> | undefined, path: string): boolean {
  if (!paths) return false;
  for (const asserted of paths) {
    if (path === asserted || path.startsWith(`${asserted}.`) || path.startsWith(`${asserted}[`)) return true;
  }
  return false;
}

function compareRules(a: { tool: string; path: string }, b: { tool: string; path: string }): number {
  if (a.tool !== b.tool) return a.tool < b.tool ? -1 : 1;
  if (a.path !== b.path) return a.path < b.path ? -1 : 1;
  return 0;
}
