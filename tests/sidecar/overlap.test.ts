import assert from "node:assert/strict";
import test from "node:test";
import { canonicalMatchPath, keepToolPath, pathsOverlap } from "../../src/sidecar/overlap.ts";

test("pathsOverlap matches equal normalized paths", () => {
  assert.equal(pathsOverlap("$[*].body", "$[0].body"), true);
  assert.equal(pathsOverlap("$", "$"), true);
});

test("pathsOverlap matches ancestors and descendants on segment boundaries", () => {
  assert.equal(pathsOverlap("$[*].body", "$[*].body.text"), true);
  assert.equal(pathsOverlap("$[*].body.text", "$[*].body"), true);
  assert.equal(pathsOverlap("$[*].items", "$[*].items[*].name"), true);
  assert.equal(pathsOverlap("$[*].items[*].name", "$[*].items"), true);
  assert.equal(pathsOverlap("$.body", "$.body2"), false);
  assert.equal(pathsOverlap("$[*].body", "$[*].body_extra"), false);
  assert.equal(pathsOverlap("$[*].body", "$[*].title"), false);
});

test("pathsOverlap treats root as overlapping everything", () => {
  assert.equal(pathsOverlap("$", "$.body"), true);
  assert.equal(pathsOverlap("$[*].body", "$"), true);
});

test("keepToolPath reads only object entries with string tool and path", () => {
  assert.deepEqual(keepToolPath({ tool: "get", path: "$.body", reason: "manual" }), {
    tool: "get",
    path: "$.body",
  });
  assert.equal(keepToolPath("manual-string"), undefined);
  assert.equal(keepToolPath(null), undefined);
  assert.equal(keepToolPath({ tool: "get" }), undefined);
  assert.equal(keepToolPath({ tool: 1, path: "$.body" }), undefined);
});

test("canonicalMatchPath converts bracket match paths to policy paths", () => {
  assert.equal(canonicalMatchPath("$['data'][0]['envs'][0]['compose']"), "$.data[*].envs[*].compose");
  assert.equal(canonicalMatchPath("$['data-key'][0]['with space']"), '$["data-key"][*]["with space"]');
  assert.equal(canonicalMatchPath("$[0]['items'][*]['name']"), "$[*].items[*].name");
  assert.equal(canonicalMatchPath("$.data[0].envs"), "$.data[*].envs");
  assert.equal(canonicalMatchPath("$"), "$");
});
