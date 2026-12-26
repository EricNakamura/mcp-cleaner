import assert from "node:assert/strict";
import { test } from "node:test";
import { STATIC_RULES } from "../../src/sidecar/policy.ts";
import { rulesFor, shapeResult, shapeToolsList } from "../../src/sidecar/shaper.ts";
import type { Policy, PruneRule } from "../../src/sidecar/shaper.ts";

const rule = (path: string): PruneRule => ({ tool: "t", path, reason: "test" });

const wrap = (value: unknown) => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
});

const read = (result: { content?: Array<{ text?: string }> }) =>
  JSON.parse(result.content?.[0]?.text ?? "null");

test("prunes a field from every array element without shifting indices", () => {
  const items = [
    { number: 1, body: "aaa" },
    { number: 2, body: "bbbb" },
    { number: 3, body: "ccccc" },
  ];
  const shaped = shapeResult(wrap(items), [rule("$[*].body")]);

  assert.equal(shaped.changed, true);
  assert.deepEqual(read(shaped.result), [{ number: 1 }, { number: 2 }, { number: 3 }]);
  assert.equal(shaped.removed.length, 3);
});

test("prunes a nested path and leaves siblings intact", () => {
  const items = [{ head: { ref: "x", repo: { full_name: "o/r", id: 9 } } }];
  const shaped = shapeResult(wrap(items), [rule("$[*].head.repo.full_name")]);

  assert.deepEqual(read(shaped.result), [{ head: { ref: "x", repo: { id: 9 } } }]);
});

test("leaves non-JSON text untouched", () => {
  const result = { content: [{ type: "text", text: "not json at all" }] };
  const shaped = shapeResult(result, [rule("$[*].body")]);

  assert.equal(shaped.changed, false);
  assert.equal(shaped.result, result);
});

test("no rules means no change and the same object", () => {
  const result = wrap([{ body: "x" }]);
  const shaped = shapeResult(result, []);

  assert.equal(shaped.changed, false);
  assert.equal(shaped.result, result);
});

test("a path that matches nothing reports no change", () => {
  const shaped = shapeResult(wrap([{ number: 1 }]), [rule("$[*].body")]);

  assert.equal(shaped.changed, false);
  assert.deepEqual(shaped.removed, []);
});

test("reports the bytes removed", () => {
  const shaped = shapeResult(wrap([{ body: "0123456789" }]), [rule("$[*].body")]);

  assert.equal(shaped.removed[0]?.bytes, JSON.stringify("0123456789").length);
});

test("tools/list drops recursive icons and keeps the schemas", () => {
  const result = {
    tools: [
      { name: "a", icons: [{ src: "data:image/png;base64,AAA" }], inputSchema: { type: "object" } },
      { name: "b", icons: [{ src: "data:image/png;base64,BBB" }], inputSchema: { type: "object" } },
    ],
  };
  const shaped = shapeToolsList(result, [{ tool: "tools/list", path: "$..icons", reason: "test" }]);

  assert.equal(shaped.changed, true);
  assert.deepEqual(shaped.result, {
    tools: [
      { name: "a", inputSchema: { type: "object" } },
      { name: "b", inputSchema: { type: "object" } },
    ],
  });
  assert.equal(shaped.removed.length, 2);
});

test("tools/list static rules drop recursive $schema", () => {
  const result = {
    tools: [
      {
        name: "a",
        inputSchema: {
          $schema: "https://json-schema.org/draft/2020-12/schema",
          type: "object",
          properties: { x: { $schema: "noise" } },
        },
      },
    ],
  };
  const shaped = shapeToolsList(
    result,
    STATIC_RULES.filter((entry) => entry.tool === "tools/list"),
  );

  assert.equal(shaped.changed, true);
  assert.deepEqual(shaped.result, {
    tools: [{ name: "a", inputSchema: { type: "object", properties: { x: {} } } }],
  });
  assert.equal(shaped.removed.length, 2);
});

const policyWith = (prune: PruneRule[], keep: unknown[]): Policy => ({
  version: 2,
  server: "srv",
  prune,
  keep,
  views: [],
  evidence: [],
});

test("rulesFor filters out a child rule blocked by an ancestor keep", () => {
  const policy = policyWith(
    [
      { tool: "t", path: "$[*].body.text", reason: "never_read" },
      { tool: "t", path: "$[*].title", reason: "never_read" },
      { tool: "other", path: "$[*].body.text", reason: "never_read" },
    ],
    [{ tool: "t", path: "$[*].body", reason: "manual" }],
  );

  assert.deepEqual(rulesFor(policy, "t"), [{ tool: "t", path: "$[*].title", reason: "never_read" }]);
  assert.deepEqual(rulesFor(policy, "other"), [
    { tool: "other", path: "$[*].body.text", reason: "never_read" },
  ]);
});

test("rulesFor filters out an ancestor rule blocked by a child keep", () => {
  const policy = policyWith(
    [{ tool: "t", path: "$[*].body", reason: "never_read" }],
    [{ tool: "t", path: "$[*].body.text", reason: "manual" }],
  );

  assert.deepEqual(rulesFor(policy, "t"), []);
});

test("rulesFor treats a root keep as blocking every rule for that tool", () => {
  const policy = policyWith(
    [
      { tool: "t", path: "$[*].body", reason: "never_read" },
      { tool: "t", path: "$.title", reason: "never_read" },
      { tool: "other", path: "$.title", reason: "never_read" },
    ],
    [{ tool: "t", path: "$", reason: "manual" }],
  );

  assert.deepEqual(rulesFor(policy, "t"), []);
  assert.deepEqual(rulesFor(policy, "other"), [{ tool: "other", path: "$.title", reason: "never_read" }]);
});

test("rulesFor ignores unknown or string keep entries gracefully", () => {
  const policy = policyWith(
    [{ tool: "t", path: "$[*].body", reason: "never_read" }],
    ["manual-string", null, { tool: "t" }, { tool: "t", path: "$[*].title", reason: "manual" }],
  );

  assert.deepEqual(rulesFor(policy, "t"), [{ tool: "t", path: "$[*].body", reason: "never_read" }]);
});

test("shaping with filtered rules preserves the kept field", () => {
  const policy = policyWith(
    [
      { tool: "t", path: "$[*].body", reason: "never_read" },
      { tool: "t", path: "$[*].title", reason: "never_read" },
    ],
    [{ tool: "t", path: "$[*].body.text", reason: "manual" }],
  );
  const shaped = shapeResult(wrap([{ title: "drop", body: { text: "keep", extra: "drop" } }]), rulesFor(policy, "t"));

  assert.equal(shaped.changed, true);
  assert.deepEqual(read(shaped.result), [{ body: { text: "keep", extra: "drop" } }]);
});
