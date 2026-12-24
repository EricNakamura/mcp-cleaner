import { createHash } from "node:crypto";
import { argumentValueKeys, isEmptyValue, leafPaths, normalizePath, valueKey } from "./paths.ts";

/**
 * What the sidecar remembers about a response, without the response itself.
 * Values are hashed, so "did the agent use this later?" is answerable and the
 * payload never touches disk.
 */
export type PathDigest = {
  path: string;
  bytes: number;
  count: number;
  nulls: number;
  empties: number;
  values: string[];
};

export type CallDigest = { tool: string; argKeys: string[]; paths: PathDigest[] };

export type SessionDigest = {
  server: string;
  calls: CallDigest[];
  misses: Array<{ tool: string; path: string }>;
};

const hash = (key: string): string => createHash("sha256").update(key).digest("hex").slice(0, 16);

export function digestPaths(tree: unknown): PathDigest[] {
  const byPath = new Map<string, PathDigest>();
  for (const leaf of leafPaths(tree)) {
    const path = normalizePath(leaf.path);
    const entry = byPath.get(path) ?? { path, bytes: 0, count: 0, nulls: 0, empties: 0, values: [] };
    entry.bytes += JSON.stringify(leaf.value)?.length ?? 0;
    entry.count += 1;
    if (leaf.value === null) entry.nulls += 1;
    if (isEmptyValue(leaf.value)) entry.empties += 1;
    entry.values.push(hash(valueKey(leaf.value)));
    byPath.set(path, entry);
  }
  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}

export function digestCall(tool: string, args: unknown, tree: unknown): CallDigest {
  return {
    tool,
    argKeys: [...argumentValueKeys(args)].map(hash).sort(),
    paths: digestPaths(tree),
  };
}
