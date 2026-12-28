import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { SessionDigest } from "../../src/lineage/digest.ts";
import { applySession } from "../../src/sidecar/learn.ts";
import { loadPolicy } from "../../src/sidecar/policy.ts";
import type { Policy } from "../../src/sidecar/shaper.ts";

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

test("a miss blocks overlapping ancestor, exact and descendant rules but not siblings or other tools", () => {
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
    { tool: "get", path: "$[*].body.extra", reason: "never_read" },
    { tool: "other", path: "$[*].body.text", reason: "never_read" },
    { tool: "tools/list", path: "$.._links", reason: "static" },
    { tool: "tools/list", path: "$..$schema", reason: "static" },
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
      { tool: "tools/list", path: "$..$schema", reason: "static" },
      { tool: "tools/list", path: "$..icons", reason: "static" },
    ],
  );
  assert.equal(result.keep.some((entry) => (entry as { tool?: string }).tool === "tools/list"), false);
  assert.deepEqual(result.evidence, [{ tool: "tools/list", path: "$..icons", sessions: 2, misses: 0, bytes: 100 }]);
});

const onePathSession = (path: string, bytes: number): SessionDigest => ({
  server: "srv",
  calls: [
    {
      tool: "get",
      argKeys: [],
      paths: [{ path, bytes, count: 1, nulls: 0, empties: 0, values: ["v"] }],
    },
  ],
  misses: [],
});

test("counts a path once per session even when it repeats across calls", () => {
  const repeated: SessionDigest = {
    server: "srv",
    calls: [1, 2, 3].map(() => ({
      tool: "get",
      argKeys: [],
      paths: [{ path: "$.body", bytes: 400, count: 1, nulls: 0, empties: 0, values: ["v"] }],
    })),
    misses: [],
  };

  const first = applySession(policy([]), repeated);
  assert.equal(first.evidence?.find((entry) => entry.tool === "get" && entry.path === "$.body")?.sessions, 1);
  assert.equal(first.prune.some((rule) => rule.tool === "get" && rule.path === "$.body"), false);

  const second = applySession(first, repeated);
  assert.equal(second.evidence?.find((entry) => entry.tool === "get" && entry.path === "$.body")?.sessions, 2);
  assert.deepEqual(
    second.prune.find((rule) => rule.tool === "get" && rule.path === "$.body"),
    { tool: "get", path: "$.body", reason: "never_read", bytes: 400 },
  );
});

test("a hot occurrence in any call keeps the path and resets its session count", () => {
  for (const [firstValues, secondValues] of [
    [["v"], ["value:body"]],
    [["value:body"], ["v"]],
  ] as const) {
    const result = applySession(
      {
        ...policy([]),
        evidence: [{ tool: "get", path: "$.body", sessions: 1, misses: 0, bytes: 400 }],
      },
      {
        server: "srv",
        calls: [
          {
            tool: "get",
            argKeys: [],
            paths: [{ path: "$.body", bytes: 400, count: 1, nulls: 0, empties: 0, values: [...firstValues] }],
          },
          {
            tool: "get",
            argKeys: [],
            paths: [{ path: "$.body", bytes: 400, count: 1, nulls: 0, empties: 0, values: [...secondValues] }],
          },
          { tool: "use", argKeys: ["value:body"], paths: [] },
        ],
        misses: [],
      },
    );

    assert.equal(result.evidence?.find((entry) => entry.tool === "get" && entry.path === "$.body")?.sessions, 0);
    assert.equal(
      result.keep.some(
        (entry) =>
          (entry as { tool?: string; path?: string; reason?: string }).tool === "get" &&
          (entry as { path?: string }).path === "$.body" &&
          (entry as { reason?: string }).reason === "hot_arg",
      ),
      true,
    );
    assert.equal(result.prune.some((rule) => rule.tool === "get" && rule.path === "$.body"), false);
  }
});

test("learned rules require at least 300 bytes of evidence", () => {
  const small = applySession(
    applySession(policy([]), onePathSession("$.small", 299)),
    onePathSession("$.small", 299),
  );
  assert.equal(small.prune.some((rule) => rule.tool === "get" && rule.path === "$.small"), false);

  const large = applySession(
    applySession(policy([]), onePathSession("$.large", 300)),
    onePathSession("$.large", 300),
  );
  assert.deepEqual(
    large.prune.find((rule) => rule.tool === "get" && rule.path === "$.large"),
    { tool: "get", path: "$.large", reason: "never_read", bytes: 300 },
  );
});

test("evidence bytes keep the max across sessions", () => {
  const first = applySession(policy([]), onePathSession("$.x", 400));
  const second = applySession(first, onePathSession("$.x", 10));
  assert.equal(second.evidence?.find((entry) => entry.tool === "get" && entry.path === "$.x")?.bytes, 400);
  assert.deepEqual(
    second.prune.find((rule) => rule.tool === "get" && rule.path === "$.x"),
    { tool: "get", path: "$.x", reason: "never_read", bytes: 400 },
  );

  const third = applySession(second, onePathSession("$.x", 500));
  assert.equal(third.evidence?.find((entry) => entry.tool === "get" && entry.path === "$.x")?.bytes, 500);
});

test("all-empty or all-null paths are not learned as new rules", () => {
  const session: SessionDigest = {
    server: "srv",
    calls: [
      {
        tool: "get",
        argKeys: [],
        paths: [
          {
            path: "$.data[*].environments[*].compose",
            bytes: 400,
            count: 3,
            nulls: 0,
            empties: 3,
            values: ["v1"],
          },
          {
            path: "$.data[*].environments[*].labels",
            bytes: 400,
            count: 2,
            nulls: 2,
            empties: 0,
            values: ["v2"],
          },
          {
            path: "$.data[*].environments[*].name",
            bytes: 400,
            count: 2,
            nulls: 0,
            empties: 0,
            values: ["v3"],
          },
        ],
      },
    ],
    misses: [],
  };

  const result = applySession(applySession(policy([]), session), session);

  assert.equal(
    result.prune.some((rule) => rule.tool === "get" && rule.path === "$.data[*].environments[*].compose"),
    false,
  );
  assert.equal(
    result.prune.some((rule) => rule.tool === "get" && rule.path === "$.data[*].environments[*].labels"),
    false,
  );
  assert.equal(
    result.prune.some((rule) => rule.tool === "get" && rule.path === "$.data[*].environments[*].name"),
    true,
  );
});

test("a container path with descendant evidence is never added as a new rule", () => {
  const session: SessionDigest = {
    server: "srv",
    calls: [
      {
        tool: "get",
        argKeys: [],
        paths: [
          { path: "$.data", bytes: 400, count: 1, nulls: 0, empties: 0, values: ["v1"] },
          { path: "$.data.compose", bytes: 400, count: 1, nulls: 0, empties: 0, values: ["v2"] },
        ],
      },
    ],
    misses: [],
  };

  const result = applySession(applySession(policy([]), session), session);

  assert.equal(result.prune.some((rule) => rule.tool === "get" && rule.path === "$.data"), false);
  assert.equal(result.prune.some((rule) => rule.tool === "get" && rule.path === "$.data.compose"), true);
});

test("descendant evidence drops an existing container prune rule", () => {
  const input: Policy = {
    ...policy([]),
    prune: [{ tool: "get", path: "$.data", reason: "never_read" }],
    evidence: [
      { tool: "get", path: "$.data", sessions: 2, misses: 0, bytes: 400 },
      { tool: "get", path: "$.data.compose", sessions: 2, misses: 0, bytes: 400 },
    ],
  };

  const result = applySession(input, { server: "srv", calls: [], misses: [] });

  assert.equal(result.prune.some((rule) => rule.tool === "get" && rule.path === "$.data"), false);
  assert.deepEqual(
    result.prune.find((rule) => rule.tool === "get" && rule.path === "$.data.compose"),
    { tool: "get", path: "$.data.compose", reason: "never_read", bytes: 400 },
  );
});

test("a keep child blocks an existing ancestor rule and prevents a new ancestor rule", () => {
  const manual = { tool: "get", path: "$[*].body.text", reason: "manual" };

  const existing = applySession(
    {
      ...policy([manual]),
      prune: [{ tool: "get", path: "$[*].body", reason: "never_read" }],
    },
    { server: "srv", calls: [], misses: [] },
  );
  assert.equal(existing.prune.some((rule) => rule.tool === "get" && rule.path === "$[*].body"), false);

  const session = onePathSession("$[*].body", 400);
  const learned = applySession(applySession(policy([manual]), session), session);
  assert.equal(learned.prune.some((rule) => rule.tool === "get" && rule.path === "$[*].body"), false);
  assert.ok(learned.keep.some((entry) => (entry as { path?: string }).path === "$[*].body.text"));
});

test("github policy expectations survive an empty session", () => {
  const github = loadPolicy(fileURLToPath(new URL("../../tests/policy/github.json", import.meta.url)));
  const before = github.prune.filter((rule) => rule.tool !== "tools/list");
  const result = applySession(github, { server: "github", calls: [], misses: [] });

  assert.deepEqual(
    result.prune.filter((rule) => rule.tool !== "tools/list"),
    before,
  );
  assert.deepEqual(result.keep, github.keep);
});
