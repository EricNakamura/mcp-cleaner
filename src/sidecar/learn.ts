import type { SessionDigest } from "../lineage/digest.ts";
import { normalizePath } from "../lineage/paths.ts";
import { MIN_SESSIONS, STATIC_RULES } from "./policy.ts";
import type { Evidence, Policy, PruneRule } from "./shaper.ts";

const key = (tool: string, path: string) => `${tool}\u0000${path}`;
const HANDLE_MISS_REASON = "handle_miss";

/** Manual keep entries are `unknown`; only objects with string tool/path have a (tool,path) identity. */
function keepToolPath(entry: unknown): { tool: string; path: string } | undefined {
  if (!entry || typeof entry !== "object") return undefined;
  const { tool, path } = entry as { tool?: unknown; path?: unknown };
  return typeof tool === "string" && typeof path === "string" ? { tool, path } : undefined;
}

/** Argument keys of every call after index i, so hotness is "used later". */
function laterArgKeys(calls: SessionDigest["calls"]): Set<string>[] {
  const later: Set<string>[] = new Array(calls.length);
  let acc = new Set<string>();
  for (let i = calls.length - 1; i >= 0; i--) {
    later[i] = new Set(acc);
    const call = calls[i];
    if (!call) continue;
    for (const argKey of call.argKeys) acc.add(argKey);
  }
  return later;
}

/**
 * Folds one session into the policy. Pure: same policy + same session, same output.
 *
 * A path is pruned only after `minSessions` sessions where it was never used
 * downstream. An `expand_handle` miss resets that counter, blocks the exact
 * `(tool, path)` from pruning forever and adds it to keep, because the agent
 * asking for a field is proof, not inference.
 */
export function applySession(policy: Policy, session: SessionDigest, minSessions = MIN_SESSIONS): Policy {
  const evidence = new Map<string, Evidence>();
  for (const entry of policy.evidence ?? []) evidence.set(key(entry.tool, entry.path), { ...entry });

  const later = laterArgKeys(session.calls);
  const hot = new Map<string, { tool: string; path: string; reason: string }>();

  session.calls.forEach((call, index) => {
    for (const path of call.paths) {
      const id = key(call.tool, path.path);
      const entry = evidence.get(id) ?? { tool: call.tool, path: path.path, sessions: 0, misses: 0, bytes: 0 };
      entry.bytes = path.bytes;
      if (path.values.some((value) => (later[index] ?? new Set<string>()).has(value))) {
        entry.sessions = 0;
        hot.set(id, { tool: call.tool, path: path.path, reason: "hot_arg" });
      } else {
        entry.sessions += 1;
      }
      evidence.set(id, entry);
    }
  });

  for (const miss of session.misses) {
    if (miss.tool === "tools/list") continue;
    const path = normalizePath(miss.path);
    const id = key(miss.tool, path);
    const entry = evidence.get(id) ?? { tool: miss.tool, path, sessions: 0, misses: 0, bytes: 0 };
    entry.misses += 1;
    entry.sessions = 0;
    evidence.set(id, entry);
  }

  // Keep existing schema/static rules and drop only the exact paths blocked by a miss or hot use.
  const pruned = new Map<string, PruneRule>();
  for (const rule of [...policy.prune, ...STATIC_RULES]) {
    const path = normalizePath(rule.path);
    const id = key(rule.tool, path);
    const blocked =
      rule.tool !== "tools/list" && (hot.has(id) || (evidence.get(id)?.misses ?? 0) > 0);
    if (blocked) continue;
    if (!pruned.has(id)) pruned.set(id, rule);
  }
  for (const entry of evidence.values()) {
    if (entry.tool === "tools/list" || entry.misses > 0 || entry.sessions < minSessions) continue;
    const id = key(entry.tool, entry.path);
    if (pruned.has(id)) continue;
    pruned.set(id, { tool: entry.tool, path: entry.path, reason: "never_read", bytes: entry.bytes });
  }
  const prune = [...pruned.values()];

  const byToolPath = (a: { tool: string; path: string }, b: { tool: string; path: string }) =>
    a.tool.localeCompare(b.tool) || a.path.localeCompare(b.path);

  const keep = [...policy.keep];
  const kept = new Set<string>();
  for (const entry of keep) {
    const tp = keepToolPath(entry);
    if (tp) kept.add(key(tp.tool, tp.path));
  }
  for (const [id, entry] of hot) {
    if (kept.has(id)) continue;
    kept.add(id);
    keep.push(entry);
  }
  for (const entry of evidence.values()) {
    if (entry.tool === "tools/list" || entry.misses <= 0) continue;
    const id = key(entry.tool, entry.path);
    if (kept.has(id)) continue;
    kept.add(id);
    keep.push({ tool: entry.tool, path: entry.path, reason: HANDLE_MISS_REASON });
  }
  const keyed: Array<{ tool: string; path: string; entry: unknown }> = [];
  const other: unknown[] = [];
  for (const entry of keep) {
    const tp = keepToolPath(entry);
    if (tp) keyed.push({ ...tp, entry });
    else other.push(entry);
  }
  keyed.sort(byToolPath);

  return {
    version: 2,
    server: policy.server || session.server,
    prune: prune.sort(byToolPath),
    keep: [...keyed.map((item) => item.entry), ...other],
    views: policy.views ?? [],
    evidence: [...evidence.values()].sort(byToolPath),
  };
}
