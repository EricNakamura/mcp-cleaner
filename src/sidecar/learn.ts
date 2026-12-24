import type { SessionDigest } from "../lineage/digest.ts";
import { MIN_SESSIONS, STATIC_RULES } from "./policy.ts";
import type { Evidence, Policy, PruneRule } from "./shaper.ts";

const key = (tool: string, path: string) => `${tool}\u0000${path}`;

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
 * downstream. An `expand_handle` miss resets that counter and blocks the rule,
 * because the agent asking for a field is proof, not inference.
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
        entry.misses = 0;
        hot.set(id, { tool: call.tool, path: path.path, reason: "hot_arg" });
      } else {
        entry.sessions += 1;
      }
      evidence.set(id, entry);
    }
  });

  for (const miss of session.misses) {
    const id = key(miss.tool, miss.path);
    const entry = evidence.get(id) ?? { tool: miss.tool, path: miss.path, sessions: 0, misses: 0, bytes: 0 };
    entry.misses += 1;
    entry.sessions = 0;
    evidence.set(id, entry);
  }

  const prune: PruneRule[] = [...STATIC_RULES];
  for (const entry of evidence.values()) {
    if (entry.misses > 0 || entry.sessions < minSessions) continue;
    if (prune.some((rule) => rule.tool === entry.tool && rule.path === entry.path)) continue;
    prune.push({ tool: entry.tool, path: entry.path, reason: "never_read", bytes: entry.bytes });
  }

  const byToolPath = (a: { tool: string; path: string }, b: { tool: string; path: string }) =>
    a.tool.localeCompare(b.tool) || a.path.localeCompare(b.path);

  return {
    version: 2,
    server: policy.server || session.server,
    prune: prune.sort(byToolPath),
    keep: [...hot.values()].sort(byToolPath),
    views: policy.views ?? [],
    evidence: [...evidence.values()].sort(byToolPath),
  };
}
