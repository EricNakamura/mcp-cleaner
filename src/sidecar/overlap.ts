import { normalizePath } from "../lineage/paths.ts";

/** True when two paths are equal, one contains the other on a segment boundary, or either is the root. */
export function pathsOverlap(a: string, b: string): boolean {
  const left = normalizePath(a);
  const right = normalizePath(b);
  if (left === "$" || right === "$") return true;
  if (left === right) return true;
  return (
    left.startsWith(`${right}.`) ||
    left.startsWith(`${right}[`) ||
    right.startsWith(`${left}.`) ||
    right.startsWith(`${left}[`)
  );
}

/** Manual keep entries are `unknown`; only objects with string tool/path have a (tool,path) identity. */
export function keepToolPath(entry: unknown): { tool: string; path: string } | undefined {
  if (!entry || typeof entry !== "object") return undefined;
  const { tool, path } = entry as { tool?: unknown; path?: unknown };
  return typeof tool === "string" && typeof path === "string" ? { tool, path } : undefined;
}

function keySegment(key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`;
}

/** Converts jsonpath-plus match paths (`$['data'][0]`) to canonical policy paths (`$.data[*]`). */
export function canonicalMatchPath(raw: string): string {
  const input = raw.trim();
  if (!input.startsWith("$")) return normalizePath(input);
  let out = "$";
  let i = 1;
  while (i < input.length) {
    const ch = input[i];
    if (ch === ".") {
      if (input[i + 1] === ".") {
        out += "..";
        i += 2;
        continue;
      }
      let end = i + 1;
      while (end < input.length && input[end] !== "." && input[end] !== "[") end++;
      const key = input.slice(i + 1, end);
      if (key) out += keySegment(key);
      i = end;
      continue;
    }
    if (ch === "[") {
      let end = i + 1;
      let quote: string | undefined;
      while (end < input.length) {
        const c = input[end];
        if (quote) {
          if (c === "\\") end += 2;
          else {
            if (c === quote) quote = undefined;
            end++;
          }
        } else if (c === "'" || c === '"') {
          quote = c;
          end++;
        } else if (c === "]") {
          break;
        } else {
          end++;
        }
      }
      const inner = input.slice(i + 1, end).trim();
      if (inner === "*" || /^\d+$/.test(inner)) {
        out += "[*]";
      } else if (
        (inner.startsWith("'") && inner.endsWith("'")) ||
        (inner.startsWith('"') && inner.endsWith('"'))
      ) {
        let key: string;
        if (inner.startsWith('"')) {
          try {
            key = JSON.parse(inner) as string;
          } catch {
            key = inner.slice(1, -1);
          }
        } else {
          key = inner.slice(1, -1).replace(/\\(.)/g, "$1");
        }
        out += keySegment(key);
      } else {
        out += `[${inner}]`;
      }
      i = end < input.length ? end + 1 : end;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}
