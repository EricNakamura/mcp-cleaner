import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { findResult, fixtureKey, loadFixtures } from "../../src/replay/server.ts";

const fixtures = loadFixtures(fileURLToPath(new URL("../../tests/fixtures/_selftest/", import.meta.url)));

test("exact (tool, canonical arguments) hits", () => {
  const result = findResult(fixtures, "get_pr", { pullNumber: 1 });
  assert.ok(result);
  assert.match((result.content[0] as { text: string }).text, /"number":1/);
});

test("a near-miss is a miss", () => {
  assert.equal(findResult(fixtures, "get_pr", { pullNumber: "1" }), undefined);
  assert.equal(findResult(fixtures, "get_pr", { pullNumber: 1, extra: true }), undefined);
  assert.equal(findResult(fixtures, "get_pr", {}), undefined);
  assert.equal(findResult(fixtures, "list_pr", {}), undefined);
});

test("argument key order does not matter", () => {
  const calls = new Map([[fixtureKey("t", { a: 1, b: 2 }), { content: [] }]]);
  assert.ok(findResult({ tools: {}, calls }, "t", { b: 2, a: 1 }));
});
