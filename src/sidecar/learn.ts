import type { SessionDigest } from "../lineage/digest.ts";
import { normalizePath } from "../lineage/paths.ts";
import { keepToolPath, pathsOverlap } from "./overlap.ts";
import { LEARN_MIN_BYTES, MIN_SESSIONS, STATIC_RULES } from "./policy.ts";
import type { Evidence, Policy, PruneRule } from "./shaper.ts";

const key = (tool: string, path: string) => `${tool}\u0000${path}`;
const HANDLE_MISS_REASON = "handle_miss";

const isDescendant = (child: string, parent: string): boolean => {
  const c = normalizePath(child);
  const p = normalizePath(parent);
  return c.startsWith(`${p}.`) || c.startsWith(`${p}[`);
};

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
 * downstream. An `expand_handle` miss resets that counter, blocks overlapping
 * paths from pruning forever and adds the missed path to keep, because the
 * agent asking for a field is proof, not inference.
 */
export function applySession(policy: Policy, session: SessionDigest, minSessions = MIN_SESSIONS): Policy {
  const evidence = new Map<string, Evidence>();
  for (const entry of policy.evidence ?? []) evidence.set(key(entry.tool, entry.path), { ...entry });

  const later = laterArgKeys(session.calls);
  const hot = new Map<string, { tool: string; path: string; reason: string }>();
  const allEmpty = new Map<string, boolean>();
  // `sessions` counts sessions, not calls: a view fan-out can hit the same
  // (tool, path) several times in one session without earning extra credit.
  const counted = new Set<string>();
  const hotThisSession = new Set<string>();

  session.calls.forEach((call, index) => {
    for (const path of call.paths) {
      const id = key(call.tool, path.path);
      const entry = evidence.get(id) ?? { tool: call.tool, path: path.path, sessions: 0, misses: 0, bytes: 0 };
      entry.bytes = Math.max(entry.bytes, path.bytes);
      const empty = path.count > 0 && (path.empties === path.count || path.nulls === path.count);
      const previousEmpty = allEmpty.get(id);
      allEmpty.set(id, previousEmpty === undefined ? empty : previousEmpty && empty);
      if (path.values.some((value) => (later[index] ?? new Set<string>()).has(value))) {
        entry.sessions = 0;
        hotThisSession.add(id);
        hot.set(id, { tool: call.tool, path: path.path, reason: "hot_arg" });
      } else if (!hotThisSession.has(id) && !counted.has(id)) {
        entry.sessions += 1;
        counted.add(id);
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
  const keepPaths = keep
    .map(keepToolPath)
    .filter((entry): entry is { tool: string; path: string } => entry !== undefined);
  const overlapsKeep = (tool: string, path: string) =>
    keepPaths.some((entry) => entry.tool === tool && pathsOverlap(entry.path, path));
  const hasDescendantEvidence = (tool: string, path: string) => {
    for (const entry of evidence.values()) {
      if (entry.tool === tool && isDescendant(entry.path, path)) return true;
    }
    return false;
  };

  // Keep existing schema/static rules and drop rules blocked by keep or by descendant evidence.
  const pruned = new Map<string, PruneRule>();
  for (const rule of [...policy.prune, ...STATIC_RULES]) {
    const path = normalizePath(rule.path);
    const id = key(rule.tool, path);
    if (
      rule.tool !== "tools/list" &&
      (overlapsKeep(rule.tool, path) || hasDescendantEvidence(rule.tool, path))
    ) {
      continue;
    }
    if (!pruned.has(id)) pruned.set(id, rule);
  }
  for (const entry of evidence.values()) {
    if (entry.tool === "tools/list" || entry.misses > 0 || entry.sessions < minSessions) continue;
    if (entry.bytes < LEARN_MIN_BYTES) continue;
    const id = key(entry.tool, entry.path);
    if (pruned.has(id)) continue;
    if (allEmpty.get(id) === true) continue;
    if (overlapsKeep(entry.tool, entry.path) || hasDescendantEvidence(entry.tool, entry.path)) continue;
    pruned.set(id, { tool: entry.tool, path: entry.path, reason: "never_read", bytes: entry.bytes });
  }
  const prune = [...pruned.values()];

  const byToolPath = (a: { tool: string; path: string }, b: { tool: string; path: string }) =>
    a.tool.localeCompare(b.tool) || a.path.localeCompare(b.path);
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
