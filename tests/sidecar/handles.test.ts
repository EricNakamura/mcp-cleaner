import assert from "node:assert/strict";
import { test } from "node:test";
import { HandleStore, expand, omissionNotice } from "../../src/sidecar/handles.ts";

test("derives a stable id from the payload, not from a counter", () => {
  const store = new HandleStore(1024, 60_000);
  const first = store.put([{ body: "x" }], "t");
  const same = store.put([{ body: "x" }], "t");
  const other = store.put([{ body: "y" }], "t");

  assert.match(first, /^h[0-9a-f]{8}$/);
  assert.equal(same, first);
  assert.notEqual(other, first);
  assert.deepEqual(store.get(first), [{ body: "x" }]);
});

test("expires a handle past its ttl", () => {
  const store = new HandleStore(1024, -1);
  const id = store.put([{ a: 1 }], "t");

  assert.equal(store.get(id), undefined);
});

test("toolOf ignores expired and evicted handles", () => {
  const expired = new HandleStore(1024, -1);
  const expiredId = expired.put([{ a: 1 }], "t");
  assert.equal(expired.toolOf(expiredId), undefined);

  const evicted = new HandleStore(30, 60_000);
  const first = evicted.put([{ a: "0123456789" }], "t");
  evicted.put([{ b: "0123456789" }], "u");
  assert.equal(evicted.toolOf(first), undefined);
});

test("evicts the oldest handle when the byte budget is exceeded", () => {
  const store = new HandleStore(30, 60_000);
  const first = store.put([{ a: "0123456789" }], "t");
  const second = store.put([{ b: "0123456789" }], "t");

  assert.equal(store.get(first), undefined);
  assert.deepEqual(store.get(second), [{ b: "0123456789" }]);
});

test("the notice aggregates paths, sorts by bytes and caps the list", () => {
  const notice = omissionNotice("h7", [
    { path: "$[*].body", bytes: 100 },
    { path: "$[*].body", bytes: 200 },
    { path: "$[*].sha", bytes: 5 },
    { path: "$[*].url", bytes: 4 },
    { path: "$[*].id", bytes: 3 },
  ]);

  assert.match(notice, /handle=h7/);
  assert.match(notice, /\$\[\*\]\.body \(300B\)/);
  assert.match(notice, /\+1 more/);
  assert.ok(notice.indexOf("$[*].body") < notice.indexOf("$[*].sha"));
});

test("expand returns the pruned values", () => {
  const store = new HandleStore(1024, 60_000);
  const id = store.put([[{ body: "one" }, { body: "two" }]], "t");
  const result = expand(store, id, "$[*].body") as { content: Array<{ text: string }> };

  assert.deepEqual(JSON.parse(result.content[0]?.text ?? "null"), ["one", "two"]);
});

test("expand fails loudly on an unknown handle or path", () => {
  const store = new HandleStore(1024, 60_000);
  const id = store.put([[{ body: "one" }]], "t");

  const missing = expand(store, "h99", "$[*].body") as { isError?: boolean };
  const noMatch = expand(store, id, "$[*].nope") as { isError?: boolean };

  assert.equal(missing.isError, true);
  assert.equal(noMatch.isError, true);
});

test("expand accepts a batch of paths and returns values in order", () => {
  const store = new HandleStore(1024, 60_000);
  const id = store.put([[{ title: "one", state: "open" }, { title: "two", state: "closed" }]], "t");
  const result = expand(store, id, undefined, ["$[*].state", "$[0].title"]) as {
    content: Array<{ text: string }>;
  };

  assert.deepEqual(JSON.parse(result.content[0]?.text ?? "null"), [["open", "closed"], "one"]);
});

test("expand batch fails loudly on a missing path and invalid paths", () => {
  const store = new HandleStore(1024, 60_000);
  const id = store.put([[{ title: "one" }]], "t");

  const missing = expand(store, id, undefined, ["$[*].title", "$.nope"]) as {
    isError?: boolean;
    content?: Array<{ text: string }>;
  };
  assert.equal(missing.isError, true);
  assert.match(missing.content?.[0]?.text ?? "", /\$\.nope/);

  for (const bad of [[], "not-an-array", ["$[*].title", 5]]) {
    const invalid = expand(store, id, undefined, bad) as { isError?: boolean };
    assert.equal(invalid.isError, true);
  }
});
