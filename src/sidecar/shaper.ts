import { JSONPath } from "jsonpath-plus";
import { keepToolPath, pathsOverlap } from "./overlap.ts";
import type { View } from "./views.ts";

/** Rule shapes come from AGENTS.md; `bytes` is informational and may be absent. */
export type PruneRule = { tool: string; path: string; reason: string; bytes?: number };

/** Per-path counters that decide whether a learned rule is allowed to apply. */
export type Evidence = { tool: string; path: string; sessions: number; misses: number; bytes: number };

export type Policy = {
  version: number;
  server: string;
  prune: PruneRule[];
  keep: unknown[];
  views: View[];
  evidence?: Evidence[];
};

type ContentItem = { type?: string; text?: string };
type CallToolResult = { content?: ContentItem[]; [key: string]: unknown };

type Match = { path: string; value: unknown; parent: unknown; parentProperty: string | number };

export type Removed = { path: string; bytes: number };

export type Shaped = { result: CallToolResult; removed: Removed[]; changed: boolean };

/**
 * Deletes every matched path. Array indices are spliced high-to-low: jsonpath-plus
 * resolves all matches against the original tree, so ascending splices would shift
 * the remaining indices and delete the wrong elements.
 */
function deleteMatches(matches: Match[]): void {
  const arrays = new Map<unknown[], number[]>();
  for (const match of matches) {
    if (Array.isArray(match.parent) && typeof match.parentProperty === "number") {
      const indices = arrays.get(match.parent) ?? [];
      indices.push(match.parentProperty);
      arrays.set(match.parent, indices);
    } else if (match.parent && typeof match.parent === "object") {
      delete (match.parent as Record<string, unknown>)[String(match.parentProperty)];
    }
  }
  for (const [array, indices] of arrays) {
    for (const index of indices.sort((a, b) => b - a)) array.splice(index, 1);
  }
}

export function pruneTree(tree: unknown, rules: PruneRule[]): { removed: Removed[]; changed: boolean } {
  const removed: Removed[] = [];
  let changed = false;
  for (const rule of rules) {
    const matches = JSONPath({
      path: rule.path,
      json: tree as object,
      resultType: "all",
    }) as unknown as Match[];
    if (matches.length === 0) continue;
    for (const match of matches) {
      removed.push({ path: rule.path, bytes: JSON.stringify(match.value)?.length ?? 0 });
    }
    deleteMatches(matches);
    changed = true;
  }
  return { removed, changed };
}

/**
 * Applies prune rules to a CallToolResult. Only `content[].text` that parses as JSON
 * is touched: opaque text is left alone because we cannot prune what we cannot read.
 */
export function shapeResult(result: CallToolResult, rules: PruneRule[]): Shaped {
  if (rules.length === 0 || !Array.isArray(result.content)) {
    return { result, removed: [], changed: false };
  }

  const removed: Removed[] = [];
  let changed = false;
  const content = result.content.map((item) => {
    if (item.type !== "text" || typeof item.text !== "string") return item;
    let tree: unknown;
    try {
      tree = JSON.parse(item.text);
    } catch {
      return item;
    }
    const pruned = pruneTree(tree, rules);
    if (!pruned.changed) return item;
    removed.push(...pruned.removed);
    changed = true;
    return { ...item, text: JSON.stringify(tree) };
  });

  if (!changed) return { result, removed: [], changed: false };
  return { result: { ...result, content }, removed, changed };
}

export function rulesFor(policy: Policy, tool: string): PruneRule[] {
  const kept = (policy.keep ?? [])
    .map(keepToolPath)
    .filter((entry): entry is { tool: string; path: string } => entry !== undefined && entry.tool === tool);
  return policy.prune.filter(
    (rule) => rule.tool === tool && !kept.some((entry) => pathsOverlap(entry.path, rule.path)),
  );
}

/**
 * Every JSON tree the prune paths are relative to. The shaper prunes all content
 * items, so the handle must keep all of them or the later ones are unrecoverable.
 */
export function payloadOf(result: { content?: ContentItem[] }): unknown[] {
  const trees: unknown[] = [];
  for (const item of result.content ?? []) {
    if (item.type !== "text" || typeof item.text !== "string") continue;
    try {
      trees.push(JSON.parse(item.text));
    } catch {
      continue;
    }
  }
  return trees;
}

/**
 * `tools/list` is addressed as a pseudo-tool named "tools/list" so it reuses the same
 * rule shape. Its result is a plain object, not `content[].text`.
 */
export function shapeToolsList(
  result: { tools?: unknown[]; [key: string]: unknown },
  rules: PruneRule[],
): { result: { tools?: unknown[]; [key: string]: unknown }; removed: Removed[]; changed: boolean } {
  if (rules.length === 0) return { result, removed: [], changed: false };
  const pruned = pruneTree(result, rules);
  if (!pruned.changed) return { result, removed: [], changed: false };
  return { result, removed: pruned.removed, changed: true };
}
