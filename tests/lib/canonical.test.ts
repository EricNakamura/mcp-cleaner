import assert from "node:assert/strict";
import test from "node:test";
import { canonicalJSON } from "../../src/lib/canonical.ts";

test("sorts keys recursively", () => {
  assert.equal(
    canonicalJSON({ b: 1, a: { d: 2, c: [{ f: 3, e: 4 }] } }),
    '{"a":{"c":[{"e":4,"f":3}],"d":2},"b":1}',
  );
});

test("is stable across insertion order and emits no whitespace", () => {
  const one = canonicalJSON({ z: 1, a: 2, m: { y: 3, b: 4 } });
  const two = canonicalJSON({ m: { b: 4, y: 3 }, a: 2, z: 1 });
  assert.equal(one, two);
  assert.equal(one, '{"a":2,"m":{"b":4,"y":3},"z":1}');
  assert.ok(!one.includes(" "));
});

test("preserves array order", () => {
  assert.equal(canonicalJSON([3, 1, 2]), "[3,1,2]");
});
