import assert from "node:assert/strict";
import test from "node:test";
import { countTokens, snowball } from "../../src/lab/metrics.ts";

test("snowball matches the hand-computed sum", () => {
  // K=2, tools=10, results [2,3] => (10+2) + (10+2+3) = 27
  assert.equal(snowball(10, [2, 3]), 27);
  assert.equal(snowball(10, []), 0);
  assert.equal(snowball(0, [1, 1, 1]), 1 + 2 + 3);
});

test("countTokens counts the JSON serialization", () => {
  assert.ok(countTokens({ a: 1 }) > 0);
  assert.ok(countTokens({ a: 1, b: 2 }) > countTokens({ a: 1 }));
});
