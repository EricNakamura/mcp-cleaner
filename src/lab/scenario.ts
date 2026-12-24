import { readFileSync } from "node:fs";
import { JSONPath } from "jsonpath-plus";

export type ForEach = { from: string; path: string; as: string };

export type Step = {
  id: string;
  tool: string;
  arguments: Record<string, unknown>;
  assert_paths_exist: string[];
  for_each?: ForEach;
};

export type Scenario = { scenario_id: string; server: string; steps: Step[] };

export type Call = {
  stepId: string;
  tool: string;
  arguments: Record<string, unknown>;
  assertPaths: string[];
};

function fail(message: string): never {
  throw new Error(`scenario: ${message}`);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function loadScenario(file: string): Scenario {
  return validateScenario(JSON.parse(readFileSync(file, "utf8")));
}

export function validateScenario(input: unknown): Scenario {
  if (!isObject(input)) fail("root must be an object");
  if (typeof input.scenario_id !== "string" || !input.scenario_id) fail("scenario_id must be a non-empty string");
  if (typeof input.server !== "string" || !input.server) fail("server must be a non-empty string");
  if (!Array.isArray(input.steps) || input.steps.length === 0) fail("steps must be a non-empty array");

  const seen = new Set<string>();
  const steps = input.steps.map((raw, index): Step => {
    const where = `steps[${index}]`;
    if (!isObject(raw)) fail(`${where} must be an object`);
    if (typeof raw.id !== "string" || !raw.id) fail(`${where}.id must be a non-empty string`);
    if (seen.has(raw.id)) fail(`duplicate step id "${raw.id}"`);
    seen.add(raw.id);
    if (typeof raw.tool !== "string" || !raw.tool) fail(`${where}.tool must be a non-empty string`);
    if (!isObject(raw.arguments)) fail(`${where}.arguments must be an object`);

    const assertPaths = raw.assert_paths_exist ?? [];
    if (!Array.isArray(assertPaths) || assertPaths.some((p) => typeof p !== "string")) {
      fail(`${where}.assert_paths_exist must be an array of strings`);
    }

    let forEach: ForEach | undefined;
    if (raw.for_each !== undefined) {
      if (!isObject(raw.for_each)) fail(`${where}.for_each must be an object`);
      const { from, path, as } = raw.for_each;
      if (typeof from !== "string" || !from) fail(`${where}.for_each.from must be a non-empty string`);
      if (typeof path !== "string" || !path) fail(`${where}.for_each.path must be a non-empty string`);
      if (typeof as !== "string" || !as) fail(`${where}.for_each.as must be a non-empty string`);
      forEach = { from, path, as };
    }

    return { id: raw.id, tool: raw.tool, arguments: raw.arguments, assert_paths_exist: assertPaths, for_each: forEach };
  });

  return { scenario_id: input.scenario_id, server: input.server, steps };
}

/** Expands one step into concrete calls, in array order. */
export function expandStep(step: Step, results: Map<string, unknown>): Call[] {
  const base = { stepId: step.id, tool: step.tool, assertPaths: step.assert_paths_exist };
  if (!step.for_each) return [{ ...base, arguments: step.arguments }];

  const { from, path, as } = step.for_each;
  if (!results.has(from)) fail(`for_each.from "${from}" has no result yet`);
  const values = JSONPath({ path, json: results.get(from) as object, wrap: true }) as unknown[];

  return values.map((value) => ({
    ...base,
    arguments: bind(step.arguments, as, value) as Record<string, unknown>,
  }));
}

// shortcut: a whole-string "${name}" keeps the bound value's type; inside a longer
// string it is stringified (objects become "[object Object]"). Upgrade if a scenario
// needs object interpolation.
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
