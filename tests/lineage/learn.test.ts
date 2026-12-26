import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { learnPolicy, policyJSON } from "../../src/lineage/learn.ts";
import { leafPaths } from "../../src/lineage/paths.ts";

/** The static seed rules are not what these tests are about. */
const learned = (policy: ReturnType<typeof learnPolicy>) =>
  policy.prune.filter((rule) => rule.tool !== "tools/list");

function result(json: unknown): unknown {
  return { content: [{ type: "text", text: JSON.stringify(json) }] };
}

function trace(calls: Array<{ tool: string; arguments: unknown; result: unknown }>, meta?: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "mcp-telemetry-learn-"));
  const rows = calls.map((call, seq) => ({ trace_id: "t", seq, ...call }));
  writeFileSync(join(dir, "calls.jsonl"), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  writeFileSync(join(dir, "spans.jsonl"), "");
  if (meta) writeFileSync(join(dir, "meta.json"), JSON.stringify(meta));
  return dir;
}

test("leaf paths collapse array indices to [*]", () => {
  const paths = leafPaths([
    { body: "x", head: { repo: { full_name: "a/b" } } },
    { body: "y", head: { repo: { full_name: "c/d" } } },
  ]).map((leaf) => leaf.path);

  assert.deepEqual(paths, [
    "$[*].body",
    "$[*].head.repo.full_name",
    "$[*].body",
    "$[*].head.repo.full_name",
  ]);
});

test("a value reused as a later argument is hot, a value never reused is not", () => {
  const dir = trace([
    {
      tool: "list",
      arguments: {},
      result: result([
        { number: 1, state: "open" },
        { number: 2, state: "closed" },
      ]),
    },
    { tool: "get", arguments: { pullNumber: 1 }, result: result({ number: 1, state: "open" }) },
  ]);

  const policy = learnPolicy(dir);
  assert.deepEqual(policy.keep, [{ tool: "list", path: "$[*].number", reason: "hot_arg" }]);
  assert.deepEqual(
    learned(policy).map((rule) => [rule.tool, rule.path, rule.reason]),
    [
      ["get", "$.number", "never_read"],
      ["get", "$.state", "never_read"],
      ["list", "$[*].state", "never_read"],
    ],
  );
});

test("always null and always empty paths are pruned with their reason", () => {
  const dir = trace([
    { tool: "list", arguments: {}, result: result([{ labels: [], user: null, title: "Fix typo" }]) },
  ]);

  const policy = learnPolicy(dir);
  assert.deepEqual(learned(policy), [
    { tool: "list", path: "$[*].labels", reason: "always_empty", bytes: 2 },
    { tool: "list", path: "$[*].title", reason: "never_read", bytes: 10 },
    { tool: "list", path: "$[*].user", reason: "always_null", bytes: 4 },
  ]);
});

test("an asserted path that is never hot lands in keep, not prune", () => {
  const dir = trace(
    [{ tool: "list", arguments: {}, result: result([{ number: 1, title: "Fix typo" }]) }],
    { assert_paths: [{ path: "$[*].title", tool: "list" }], server: "x" },
  );

  const policy = learnPolicy(dir);
  assert.deepEqual(policy.keep, [{ tool: "list", path: "$[*].title", reason: "asserted" }]);
  assert.deepEqual(learned(policy), [{ tool: "list", path: "$[*].number", reason: "never_read", bytes: 1 }]);
});

test("learn twice over the same traces is byte-identical", () => {
  const dir = trace(
    [
      { tool: "list", arguments: {}, result: result([{ number: 1, title: "Fix typo" }]) },
      { tool: "get", arguments: { pullNumber: 1 }, result: result({ number: 1, state: "open" }) },
    ],
    { assert_paths: [{ path: "$.state", tool: "get" }], server: "x" },
  );

  assert.equal(policyJSON(learnPolicy(dir)), policyJSON(learnPolicy(dir)));
});
