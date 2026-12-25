import { JSONPath } from "jsonpath-plus";
import { EXPAND_TOOL } from "./handles.ts";

export const VIEW_PREFIX = "view_";
export const DEFAULT_MAX_CALLS = 20;

export type ViewJoin = "1:1" | "1:N";

export type ViewForEach = { from: "root"; path: string; as: string };

export type ViewLeg = {
  tool: string;
  arguments: Record<string, unknown>;
  for_each: ViewForEach;
  join: ViewJoin;
};

export type ViewRoot = { tool: string; arguments: Record<string, unknown> };

export type View = {
  name: string;
  description: string;
  max_calls: number;
  root: ViewRoot;
  leg: ViewLeg;
};

export type UpstreamTool = {
  name?: string;
  description?: string;
  inputSchema?: { required?: unknown; [key: string]: unknown };
  annotations?: { readOnlyHint?: unknown; [key: string]: unknown };
  [key: string]: unknown;
};

export type Catalogue = Map<string, UpstreamTool>;

type JsonPathMatch = { value?: unknown; path?: string };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(message: string): never {
  throw new Error(`policy: ${message}`);
}

export function viewToolName(view: View): string {
  return `${VIEW_PREFIX}${view.name}`;
}

function parseToolArgs(raw: unknown, where: string): Record<string, unknown> {
  if (raw === undefined) return {};
  if (!isObject(raw)) fail(`${where}.arguments must be an object`);
  return raw;
}

function parseView(raw: unknown, where: string, seen: Map<string, string>): View {
  if (!isObject(raw)) fail(`${where} must be an object`);
  if (typeof raw.name !== "string" || !raw.name) fail(`${where}.name must be a non-empty string`);
  if (!/^[A-Za-z0-9._-]+$/.test(raw.name)) fail(`${where}.name "${raw.name}" has invalid characters`);
  const exposed = `${VIEW_PREFIX}${raw.name}`;
  if (exposed === EXPAND_TOOL.name || raw.name === EXPAND_TOOL.name) {
    fail(`view "${exposed}" collides with ${EXPAND_TOOL.name}`);
  }
  if (seen.has(exposed)) fail(`duplicate view "${exposed}"`);
  seen.set(exposed, raw.name);

  const description = raw.description === undefined ? `Read-only view ${raw.name}` : raw.description;
  if (typeof description !== "string") fail(`${where}.description must be a string`);

  let maxCalls = DEFAULT_MAX_CALLS;
  if (raw.max_calls !== undefined) {
    if (typeof raw.max_calls !== "number" || !Number.isInteger(raw.max_calls) || raw.max_calls < 1) {
      fail(`${where}.max_calls must be a positive integer`);
    }
    maxCalls = raw.max_calls;
  }

  if (!isObject(raw.root)) fail(`${where}.root must be an object`);
  if (typeof raw.root.tool !== "string" || !raw.root.tool) fail(`${where}.root.tool must be a non-empty string`);
  const root: ViewRoot = {
    tool: raw.root.tool,
    arguments: parseToolArgs(raw.root.arguments, `${where}.root`),
  };

  if (!isObject(raw.leg)) fail(`${where}.leg must be an object`);
  if (typeof raw.leg.tool !== "string" || !raw.leg.tool) fail(`${where}.leg.tool must be a non-empty string`);
  if (!isObject(raw.leg.for_each)) fail(`${where}.leg.for_each must be an object`);
  const from = raw.leg.for_each.from ?? "root";
  if (from !== "root") fail(`${where}.leg.for_each.from must be "root"`);
  const { path, as } = raw.leg.for_each;
  if (typeof path !== "string" || !path) fail(`${where}.leg.for_each.path must be a non-empty string`);
  if (typeof as !== "string" || !as) fail(`${where}.leg.for_each.as must be a non-empty string`);
  try {
    JSONPath({ path, json: {} as object, wrap: true });
  } catch (error) {
    fail(`${where}.leg.for_each.path is invalid: ${(error as Error).message}`);
  }
  if (raw.leg.join !== "1:1" && raw.leg.join !== "1:N") {
    fail(`${where}.leg.join must be "1:1" or "1:N"`);
  }
  const leg: ViewLeg = {
    tool: raw.leg.tool,
    arguments: parseToolArgs(raw.leg.arguments, `${where}.leg`),
    for_each: { from: "root", path, as },
    join: raw.leg.join,
  };

  return { name: raw.name, description, max_calls: maxCalls, root, leg };
}

export function parseViews(raw: unknown): View[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) fail('"views" must be an array');
  const seen = new Map<string, string>();
  return raw.map((item, index) => parseView(item, `views[${index}]`, seen));
}

export function buildCatalogue(tools: unknown[]): Catalogue {
  const catalogue: Catalogue = new Map();
  for (const raw of tools) {
    if (isObject(raw) && typeof raw.name === "string") catalogue.set(raw.name, raw as UpstreamTool);
  }
  return catalogue;
}

/** Catalogue-dependent checks; the load-time parser handles view/expand collisions. */
export function validateViewsAgainstCatalog(views: View[], tools: unknown[]): Catalogue {
  const catalogue = buildCatalogue(tools);
  const seen = new Map<string, string>();
  for (const view of views) {
    const exposed = viewToolName(view);
    if (exposed === EXPAND_TOOL.name || view.name === EXPAND_TOOL.name) {
      fail(`view "${exposed}" collides with ${EXPAND_TOOL.name}`);
    }
    if (seen.has(exposed)) fail(`duplicate view "${exposed}"`);
    seen.set(exposed, view.name);
    if (catalogue.has(exposed)) fail(`view "${exposed}" collides with upstream tool "${exposed}"`);
    for (const tool of [view.root.tool, view.leg.tool]) {
      const entry = catalogue.get(tool);
      if (!entry) fail(`view "${exposed}" references unknown upstream tool "${tool}"`);
      if (entry.annotations?.readOnlyHint !== true) {
        fail(`view "${exposed}" tool "${tool}" is not annotated readOnlyHint=true`);
      }
    }
  }
  return catalogue;
}

export function viewToolDefinition(view: View): Record<string, unknown> {
  return {
    name: viewToolName(view),
    description: view.description,
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: true },
  };
}

function requiredKeys(tool: UpstreamTool): string[] {
  const required = tool.inputSchema?.required;
  return Array.isArray(required) ? required.filter((key): key is string => typeof key === "string") : [];
}

function validateArguments(viewName: string, toolName: string, tool: UpstreamTool, args: Record<string, unknown>): void {
  for (const key of requiredKeys(tool)) {
    if (args[key] === undefined) {
      throw new Error(`view "${viewName}": missing required argument "${key}" for tool "${toolName}"`);
    }
  }
}

function bind(value: unknown, name: string, bound: unknown): unknown {
  if (typeof value === "string") {
    if (value === `\${${name}}`) return bound;
    return value.replaceAll(`\${${name}}`, String(bound));
  }
  if (Array.isArray(value)) return value.map((item) => bind(item, name, bound));
  if (isObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) out[key] = bind(value[key], name, bound);
    return out;
  }
  return value;
}

function checkTemplatePlaceholders(value: unknown, allowed: string, where: string): void {
  if (typeof value === "string") {
    for (const match of value.matchAll(/\$\{([^}]+)\}/g)) {
      if (match[1] !== allowed) {
        throw new Error(`${where}: unresolved placeholder "${match[0]}" (only "\${${allowed}}" is bound)`);
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) checkTemplatePlaceholders(item, allowed, where);
    return;
  }
  if (isObject(value)) {
    for (const key of Object.keys(value)) checkTemplatePlaceholders(value[key], allowed, where);
  }
}

/** One leg binding per root item, in root order; missing or ambiguous matches fail loudly. */
export function extractForEach(rootPayload: unknown, forEach: ViewForEach): unknown[] {
  const rootItems = Array.isArray(rootPayload) ? rootPayload : [rootPayload];
  let matches: JsonPathMatch[];
  try {
    matches = JSONPath({ path: forEach.path, json: rootPayload as object, resultType: "all" }) as JsonPathMatch[];
  } catch (error) {
    throw new Error(`invalid for_each path "${forEach.path}": ${(error as Error).message}`);
  }
  const byIndex = new Map<number, unknown>();
  const rootIsArray = Array.isArray(rootPayload);
  for (const match of matches) {
    let index = 0;
    if (rootIsArray) {
      const found = /^\$\[(\d+)\]/.exec(match.path ?? "");
      if (!found) throw new Error(`for_each path "${forEach.path}" must select from root array items`);
      index = Number(found[1]);
    }
    if (index < 0 || index >= rootItems.length) {
      throw new Error(`for_each path "${forEach.path}" selected an index outside the root result`);
    }
    if (byIndex.has(index)) {
      throw new Error(`for_each path "${forEach.path}" matched root item ${index} more than once; N:M join is not supported`);
    }
    byIndex.set(index, match.value);
  }
  if (byIndex.size !== rootItems.length) {
    throw new Error(
      `for_each path "${forEach.path}" must match exactly one value per root item (matched ${byIndex.size} of ${rootItems.length})`,
    );
  }
  return rootItems.map((_, index) => byIndex.get(index));
}

export function rootArguments(view: View, callArgs: Record<string, unknown>): Record<string, unknown> {
  if (!isObject(callArgs)) throw new Error(`view "${viewToolName(view)}": arguments must be an object`);
  return { ...view.root.arguments, ...callArgs };
}

function parseToolPayload(tool: string, result: unknown): unknown {
  if (!isObject(result)) throw new Error(`tool "${tool}" returned no result`);
  const content = Array.isArray(result.content) ? (result.content as Array<{ type?: unknown; text?: unknown }>) : [];
  if (result.isError === true) {
    const text = content
      .map((item) => (typeof item?.text === "string" ? item.text : ""))
      .filter(Boolean)
      .join(" ");
    throw new Error(`tool "${tool}" failed${text ? `: ${text}` : ""}`);
  }
  const trees: unknown[] = [];
  for (const item of content) {
    if (item?.type !== "text" || typeof item.text !== "string") continue;
    try {
      trees.push(JSON.parse(item.text));
    } catch {
      throw new Error(`tool "${tool}" returned non-JSON content`);
    }
  }
  if (trees.length === 0) throw new Error(`tool "${tool}" returned no JSON content`);
  if (trees.length > 1) throw new Error(`tool "${tool}" returned multiple JSON content items`);
  return trees[0];
}

export function joinViewResults(view: View, rootPayload: unknown, legPayloads: unknown[]): unknown {
  const name = viewToolName(view);
  const rootItems = Array.isArray(rootPayload) ? rootPayload : [rootPayload];
  if (legPayloads.length !== rootItems.length) {
    throw new Error(`view "${name}": join received ${legPayloads.length} leg results for ${rootItems.length} root items`);
  }
  const rows: Record<string, unknown>[] = [];
  for (let index = 0; index < rootItems.length; index++) {
    const rootItem = rootItems[index];
    if (!isObject(rootItem)) throw new Error(`view "${name}": root item ${index} is not an object`);
    const legPayload = legPayloads[index];
    if (view.leg.join === "1:1") {
      if (!isObject(legPayload)) {
        throw new Error(`view "${name}": 1:1 leg for root item ${index} must return an object`);
      }
      rows.push({ ...rootItem, ...legPayload });
    } else {
      if (!Array.isArray(legPayload)) {
        throw new Error(`view "${name}": 1:N leg for root item ${index} must return an array`);
      }
      for (let itemIndex = 0; itemIndex < legPayload.length; itemIndex++) {
        const legItem = legPayload[itemIndex];
        if (!isObject(legItem)) {
          throw new Error(`view "${name}": 1:N leg item ${itemIndex} for root item ${index} is not an object`);
        }
        rows.push({ ...rootItem, ...legItem });
      }
    }
  }
  if (Array.isArray(rootPayload)) return rows;
  if (view.leg.join === "1:N") return rows;
  return rows[0];
}

export async function executeView(
  view: View,
  callArgs: Record<string, unknown>,
  catalogue: Catalogue,
  callTool: (tool: string, args: Record<string, unknown>) => Promise<unknown>,
): Promise<unknown> {
  const name = viewToolName(view);
  const requireReadOnly = (toolName: string): UpstreamTool => {
    const tool = catalogue.get(toolName);
    if (!tool) throw new Error(`view "${name}": unknown upstream tool "${toolName}"`);
    if (tool.annotations?.readOnlyHint !== true) {
      throw new Error(`view "${name}": tool "${toolName}" is not annotated readOnlyHint=true`);
    }
    return tool;
  };

  const rootTool = requireReadOnly(view.root.tool);
  const rootArgs = rootArguments(view, callArgs);
  validateArguments(name, view.root.tool, rootTool, rootArgs);
  const rootPayload = parseToolPayload(view.root.tool, await callTool(view.root.tool, rootArgs));

  const bindings = extractForEach(rootPayload, view.leg.for_each);
  const maxCalls = view.max_calls ?? DEFAULT_MAX_CALLS;
  if (bindings.length > maxCalls) {
    throw new Error(`view "${name}": fan-out needs ${bindings.length} calls, above max_calls ${maxCalls}`);
  }

  const legTool = requireReadOnly(view.leg.tool);
  checkTemplatePlaceholders(view.leg.arguments, view.leg.for_each.as, `view "${name}"`);
  const legArgs = bindings.map((value) => {
    const args = bind(view.leg.arguments, view.leg.for_each.as, value);
    if (!isObject(args)) throw new Error(`view "${name}": leg arguments must be an object`);
    validateArguments(name, view.leg.tool, legTool, args);
    return args;
  });

  const legPayloads = await Promise.all(
    legArgs.map(async (args) => parseToolPayload(view.leg.tool, await callTool(view.leg.tool, args))),
  );
  return joinViewResults(view, rootPayload, legPayloads);
}
