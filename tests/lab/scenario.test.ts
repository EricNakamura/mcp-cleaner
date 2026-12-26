import assert from "node:assert/strict";
import test from "node:test";
import { expandStep, validateScenario } from "../../src/lab/scenario.ts";

const scenario = validateScenario({
  scenario_id: "s",
  server: "x",
  steps: [
    { id: "list", tool: "list", arguments: {}, assert_paths_exist: ["$[*].number"] },
    {
      id: "get",
      for_each: { from: "list", path: "$[*].number", as: "pr" },
      tool: "get",
      arguments: { pullNumber: "${pr}", note: "pr ${pr}" },
      assert_paths_exist: [],
    },
  ],
});

test("for_each expands in array order and binds ${name}", () => {
  const results = new Map<string, unknown>([["list", [{ number: 3 }, { number: 1 }, { number: 2 }]]]);
  const calls = expandStep(scenario.steps[1]!, results);
  assert.deepEqual(
    calls.map((call) => call.arguments),
    [
      { pullNumber: 3, note: "pr 3" },
      { pullNumber: 1, note: "pr 1" },
      { pullNumber: 2, note: "pr 2" },
    ],
  );
  assert.deepEqual(calls.map((call) => call.stepId), ["get", "get", "get"]);
});

test("a step without for_each expands to one call", () => {
  const calls = expandStep(scenario.steps[0]!, new Map());
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.arguments, {});
});

test("for_each before its source result throws", () => {
  assert.throws(() => expandStep(scenario.steps[1]!, new Map()), /no result yet/);
});

test("validation rejects duplicate ids and incomplete for_each", () => {
  assert.throws(
    () =>
      validateScenario({
        scenario_id: "s",
        server: "x",
        steps: [
          { id: "a", tool: "t", arguments: {} },
          { id: "a", tool: "t", arguments: {} },
        ],
      }),
    /duplicate step id/,
  );
  assert.throws(
    () =>
      validateScenario({
        scenario_id: "s",
        server: "x",
        steps: [{ id: "a", tool: "t", arguments: {}, for_each: { from: "b" } }],
      }),
    /for_each.path/,
  );
});
