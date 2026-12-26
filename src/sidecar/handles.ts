import { createHash } from "node:crypto";
import { JSONPath } from "jsonpath-plus";
import type { Removed } from "./shaper.ts";

/**
 * Holds the pre-prune payload so a pruned field can be recovered. Memory only:
 * a handle that outlives the process is a leak, not a feature.
 *
 * The id is derived from the payload, not a counter. A counter resets when the
 * sidecar restarts, so a notice kept in the host's history would point at a
 * *different* payload and silently return wrong data. Content ids cannot collide
 * that way, and identical payloads share one entry.
 */
export class HandleStore {
  private entries = new Map<string, { payload: unknown; bytes: number; usedAt: number; tool: string }>();
  private bytes = 0;
  private maxBytes: number;
  private ttlMs: number;
  private lastId: string | undefined;

  constructor(maxBytes: number, ttlMs: number) {
    this.maxBytes = maxBytes;
    this.ttlMs = ttlMs;
  }

  put(payload: unknown, tool: string): string {
    const json = JSON.stringify(payload) ?? "";
    const id = `h${createHash("sha256").update(json).digest("hex").slice(0, 8)}`;
    const size = json.length;
    const existing = this.entries.get(id);
    if (existing) {
      this.bytes -= existing.bytes;
      this.entries.delete(id);
    }
    this.entries.set(id, { payload, bytes: size, usedAt: Date.now(), tool });
    this.bytes += size;
    this.lastId = id;
    this.evict();
    return id;
  }

  /** Which tool produced this handle: a miss is evidence about that tool's path. */
  toolOf(id: string): string | undefined {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    if (Date.now() - entry.usedAt > this.ttlMs) {
      this.drop(id);
      return undefined;
    }
    return entry.tool;
  }

  /** Escape hatch for debugging and tests: the most recent payload, whatever its id. */
  latest(): string | undefined {
    return this.lastId;
  }

  get(id: string): unknown | undefined {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    if (Date.now() - entry.usedAt > this.ttlMs) {
      this.drop(id);
      return undefined;
    }
    entry.usedAt = Date.now();
    return entry.payload;
  }

  private evict(): void {
    while (this.bytes > this.maxBytes && this.entries.size > 0) {
      const oldest = [...this.entries.entries()].sort((a, b) => a[1].usedAt - b[1].usedAt)[0];
      if (!oldest) return;
      this.drop(oldest[0]);
    }
  }

  private drop(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.bytes -= entry.bytes;
    this.entries.delete(id);
  }
}

export const EXPAND_TOOL = {
  name: "expand_handle",
  description:
    "Read a field that mcp-cleaner omitted from an earlier tool result. Use the handle id and path shown in the omission notice, or pass paths to read several fields in one call.",
  inputSchema: {
    type: "object",
    properties: {
      handle: { type: "string", description: "Handle id from the omission notice, e.g. h1a2b3c4d" },
      path: { type: "string", description: "JSONPath shown in the omission notice, e.g. $[*].body" },
      paths: {
        type: "array",
        items: { type: "string" },
        description: "Batch of JSONPaths; returns a JSON array of values in the same order",
      },
    },
    required: ["handle"],
    anyOf: [{ required: ["path"] }, { required: ["paths"] }],
  },
};

/** One short line, so the recovery path costs a few tokens instead of hiding silently. */
export function omissionNotice(handle: string, removed: Removed[]): string {
  const byPath = new Map<string, number>();
  for (const item of removed) byPath.set(item.path, (byPath.get(item.path) ?? 0) + item.bytes);
  const top = [...byPath.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3)
    .map(([path, bytes]) => `${path} (${bytes}B)`);
  const more = byPath.size > top.length ? ` +${byPath.size - top.length} more` : "";
  return `[mcp-cleaner] omitted ${top.join(", ")}${more}. handle=${handle}; call expand_handle(handle="${handle}", path="<path>") to read.`;
}

/**
 * `payloads` is one tree per JSON content item, because the shaper prunes every
 * item. Storing only the first would make the rest unrecoverable.
 */
export function expand(store: HandleStore, handle: unknown, path: unknown, paths?: unknown): unknown {
  if (typeof handle !== "string") {
    return { isError: true, content: [{ type: "text", text: "expand_handle: handle and path are required" }] };
  }
  if (paths !== undefined) {
    if (!Array.isArray(paths) || paths.length === 0 || paths.some((item) => typeof item !== "string")) {
      return {
        isError: true,
        content: [{ type: "text", text: "expand_handle: paths must be a non-empty array of strings" }],
      };
    }
  } else if (typeof path !== "string") {
    return { isError: true, content: [{ type: "text", text: "expand_handle: handle and path are required" }] };
  }
  const payloads = store.get(handle === "latest" ? (store.latest() ?? handle) : handle);
  if (!Array.isArray(payloads)) {
    return { isError: true, content: [{ type: "text", text: `expand_handle: ${handle} not found or expired` }] };
  }
  const read = (jsonPath: string): unknown[] =>
    payloads.flatMap(
      (payload) => JSONPath({ path: jsonPath, json: payload as object, wrap: true }) as unknown[],
    );
  if (paths !== undefined) {
    const values: unknown[] = [];
    for (const item of paths as string[]) {
      const matches = read(item);
      if (matches.length === 0) {
        return { isError: true, content: [{ type: "text", text: `expand_handle: no match for ${item}` }] };
      }
      values.push(matches.length === 1 ? matches[0] : matches);
    }
    return { content: [{ type: "text", text: JSON.stringify(values) }] };
  }
  const matches = read(path as string);
  if (matches.length === 0) {
    return { isError: true, content: [{ type: "text", text: `expand_handle: no match for ${path}` }] };
  }
  return {
    content: [{ type: "text", text: JSON.stringify(matches.length === 1 ? matches[0] : matches) }],
  };
}
