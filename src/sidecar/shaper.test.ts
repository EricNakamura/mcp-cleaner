import assert from "node:assert/strict";
import { test } from "node:test";
import { shapeResult, shapeToolsList } from "./shaper.ts";
import type { PruneRule } from "./shaper.ts";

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
