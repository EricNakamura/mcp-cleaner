export type Leaf = { path: string; value: unknown };

/** Leaf paths of a JSON value; array indices collapse to [*]. */
export function leafPaths(value: unknown, path = "$"): Leaf[] {
  if (Array.isArray(value)) {
    return value.length === 0
      ? [{ path, value }]
      : value.flatMap((item) => leafPaths(item, `${path}[*]`));
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    return entries.length === 0
      ? [{ path, value }]
      : entries.flatMap(([key, child]) => leafPaths(child, `${path}${keySegment(key)}`));
  }
  return [{ path, value }];
}

/** Numeric indices become [*] so one path covers every array element. */
export function normalizePath(path: string): string {
  return path.replace(/\[\d+\]/g, "[*]");
}

export function isEmptyValue(value: unknown): boolean {
  if (value === "") return true;
  if (Array.isArray(value)) return value.length === 0;
  return typeof value === "object" && value !== null && Object.keys(value).length === 0;
}

/** Type-tagged so the string "1" and the number 1 do not collide. */
export function valueKey(value: unknown): string {
  return `${typeof value}:${typeof value === "object" ? JSON.stringify(value) : String(value)}`;
}

/** Every leaf value of a call's arguments, type-tagged. */
export function argumentValueKeys(value: unknown): Set<string> {
  return new Set(leafPaths(value).map((leaf) => valueKey(leaf.value)));
}

function keySegment(key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`;
}
