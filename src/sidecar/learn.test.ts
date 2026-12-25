import assert from "node:assert/strict";
import test from "node:test";
import type { SessionDigest } from "../lineage/digest.ts";
import { applySession } from "./learn.ts";
import type { Policy } from "./shaper.ts";

const policy = (keep: unknown[]): Policy => ({
  version: 2,
  server: "srv",
  prune: [],
  keep,
  views: [],
  evidence: [],
});

const session: SessionDigest = {
  server: "srv",
  calls: [
    {
      tool: "list",
      argKeys: [],
      paths: [
        { path: "$.body", bytes: 4, count: 1, nulls: 0, empties: 0, values: ["used"] },
        { path: "$.title", bytes: 5, count: 1, nulls: 0, empties: 0, values: ["not-used"] },
      ],
    },
    { tool: "get", argKeys: ["used"], paths: [] },
  ],
  misses: [],
};

test("preserves manual keep entries and adds new hot ones in deterministic order", () => {
  const manual = { tool: "z", path: "$.manual", reason: "manual" };
  const input = policy([manual, "manual-string", { tool: "a", path: "$.x", reason: "manual" }]);

  const result = applySession(input, session);

  assert.deepEqual(result.keep, [
    { tool: "a", path: "$.x", reason: "manual" },
    { tool: "list", path: "$.body", reason: "hot_arg" },
    { tool: "z", path: "$.manual", reason: "manual" },
    "manual-string",
  ]);
  assert.deepEqual(input.keep, [
    manual,
    "manual-string",
    { tool: "a", path: "$.x", reason: "manual" },
  ]);
});

test("does not duplicate an existing keep entry with the same tool and path", () => {
  const manual = { tool: "list", path: "$.body", reason: "manual" };

  const result = applySession(policy([manual]), session);

  assert.deepEqual(result.keep, [manual]);
});

test("is deterministic for the same policy and session", () => {
  const input = policy([{ tool: "z", path: "$.manual", reason: "manual" }, "manual-string"]);

  const first = applySession(input, session);
  const second = applySession(input, session);

  assert.equal(JSON.stringify(first), JSON.stringify(second));
});

test("a miss moves only the exact (tool, path) from prune to keep with evidence", () => {
  const input: Policy = {
    version: 2,
    server: "srv",
    prune: [
      { tool: "get", path: "$[*].body", reason: "never_read" },
      { tool: "get", path: "$[*].body.text", reason: "never_read" },
      { tool: "get", path: "$[*].body.text.deep", reason: "never_read" },
      { tool: "get", path: "$[*].body.extra", reason: "never_read" },
      { tool: "other", path: "$[*].body.text", reason: "never_read" },
    ],
    keep: [{ tool: "z", path: "$.manual", reason: "manual" }, "manual-string"],
    views: [],
    evidence: [
      { tool: "get", path: "$[*].body.text", sessions: 2, misses: 0, bytes: 10 },
      { tool: "get", path: "$[*].body.text.deep", sessions: 2, misses: 0, bytes: 4 },
    ],
  };

  const result = applySession(input, {
    server: "srv",
    calls: [],
    misses: [{ tool: "get", path: "$[0].body.text" }],
  });

  assert.deepEqual(result.prune, [
    { tool: "get", path: "$[*].body", reason: "never_read" },
    { tool: "get", path: "$[*].body.extra", reason: "never_read" },
    { tool: "get", path: "$[*].body.text.deep", reason: "never_read" },
    { tool: "other", path: "$[*].body.text", reason: "never_read" },
    { tool: "tools/list", path: "$.._links", reason: "static" },
    { tool: "tools/list", path: "$..icons", reason: "static" },
  ]);
  assert.deepEqual(result.keep, [
    { tool: "get", path: "$[*].body.text", reason: "handle_miss" },
    { tool: "z", path: "$.manual", reason: "manual" },
    "manual-string",
  ]);
  assert.deepEqual(result.evidence?.find((entry) => entry.tool === "get" && entry.path === "$[*].body.text"), {
    tool: "get",
    path: "$[*].body.text",
    sessions: 0,
    misses: 1,
    bytes: 10,
  });
});

test("a miss blocks pruning forever and never duplicates a manual keep", () => {
  const manual = { tool: "get", path: "$.body", reason: "manual" };
  const input: Policy = {
    version: 2,
    server: "srv",
    prune: [{ tool: "get", path: "$.body", reason: "never_read" }],
    keep: [manual],
    views: [],
    evidence: [{ tool: "get", path: "$.body", sessions: 2, misses: 0, bytes: 4 }],
  };

  const missed = applySession(input, { server: "srv", calls: [], misses: [{ tool: "get", path: "$.body" }] });
  assert.deepEqual(missed.keep, [manual]);
  assert.equal(missed.prune.some((rule) => rule.tool === "get" && rule.path === "$.body"), false);

  const hotLater = applySession(missed, {
    server: "srv",
    calls: [
      {
        tool: "get",
        argKeys: ["value:body"],
        paths: [
          { path: "$.body", bytes: 4, count: 1, nulls: 0, empties: 0, values: ["value:body"] },
        ],
      },
      { tool: "use", argKeys: ["value:body"], paths: [] },
    ],
    misses: [],
  });
  const hotEntry = hotLater.evidence?.find((entry) => entry.tool === "get" && entry.path === "$.body");
  assert.equal(hotEntry?.misses, 1);
  assert.equal(hotLater.prune.some((rule) => rule.tool === "get" && rule.path === "$.body"), false);

  const cleanLater = applySession(hotLater, {
    server: "srv",
    calls: [
      {
        tool: "get",
        argKeys: [],
        paths: [
          { path: "$.body", bytes: 4, count: 1, nulls: 0, empties: 0, values: ["value:other"] },
        ],
      },
    ],
    misses: [],
  });
  assert.equal(cleanLater.evidence?.find((entry) => entry.tool === "get" && entry.path === "$.body")?.misses, 1);
  assert.equal(cleanLater.prune.some((rule) => rule.tool === "get" && rule.path === "$.body"), false);
  assert.equal(cleanLater.keep.some((entry) => (entry as { reason?: string }).reason === "handle_miss"), false);
});

test("applySession preserves declared views and never synthesizes new ones", () => {
  const base: Policy = {
    ...policy([]),
    views: [
      {
        name: "prs",
        description: "prs",
        max_calls: 20,
        root: { tool: "list", arguments: {} },
        leg: {
          tool: "get",
          arguments: { id: "${pr}" },
          for_each: { from: "root", path: "$[*].number", as: "pr" },
          join: "1:1",
        },
      },
    ],
  };
  const result = applySession(base, session);
  assert.deepEqual(result.views, base.views);
});

test("tools/list misses never recalibrate or change its static rules", () => {
  const input: Policy = {
    version: 2,
    server: "srv",
    prune: [{ tool: "tools/list", path: "$..icons", reason: "static" }],
    keep: [],
    views: [],
    evidence: [{ tool: "tools/list", path: "$..icons", sessions: 2, misses: 0, bytes: 100 }],
  };

  const result = applySession(input, {
    server: "srv",
    calls: [],
    misses: [
      { tool: "tools/list", path: "$..icons" },
      { tool: "tools/list", path: "$.._links" },
    ],
  });

  assert.deepEqual(
    result.prune.filter((rule) => rule.tool === "tools/list"),
    [
      { tool: "tools/list", path: "$.._links", reason: "static" },
      { tool: "tools/list", path: "$..icons", reason: "static" },
    ],
  );
  assert.equal(result.keep.some((entry) => (entry as { tool?: string }).tool === "tools/list"), false);
  assert.deepEqual(result.evidence, [{ tool: "tools/list", path: "$..icons", sessions: 2, misses: 0, bytes: 100 }]);
});
