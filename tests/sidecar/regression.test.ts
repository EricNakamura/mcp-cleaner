import assert from "node:assert/strict";
import test from "node:test";
import { digestCall } from "../../src/lineage/digest.ts";
import { applySession } from "../../src/sidecar/learn.ts";
import { emptyPolicy } from "../../src/sidecar/policy.ts";
import { rulesFor, shapeResult } from "../../src/sidecar/shaper.ts";

const composeId = "c1";
const projectAll = {
  data: [
    {
      name: "MM App",
      environments: [
        {
          name: "production",
          compose: [{ name: "mkt-guy", composeId, composeStatus: "done" }],
        },
      ],
    },
    {
      name: "MM website",
      environments: [
        {
          name: "production",
          compose: [{ name: "app", composeId: "c2", composeStatus: "done" }],
        },
        { name: "dev", compose: [] },
      ],
    },
  ],
};
const composeOne = {
  data: {
    composeId,
    name: "mkt-guy",
    repository: "mm-ecosystem",
    branch: "main",
    title: "t".repeat(1000),
    description: "d".repeat(600),
    logPath: `/var/log/${"l".repeat(400)}`,
    deployments: [
      {
        composeId,
        deploymentId: "d1",
        status: "done",
        title: "x".repeat(500),
        description: "y".repeat(600),
        logPath: `/tmp/${"z".repeat(400)}`,
      },
    ],
  },
};

const wrap = (value: unknown) => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
});
const read = (result: { content?: Array<{ text?: string }> }) =>
  JSON.parse(result.content?.[0]?.text ?? "null");

function session() {
  return {
    server: "dokploy",
    calls: [
      digestCall("project-all", {}, projectAll),
      digestCall("compose-one", { composeId }, composeOne),
    ],
    misses: [],
  };
}

test("runtime learning keeps big fields only and never prunes a container array", () => {
  let policy = emptyPolicy("dokploy");
  policy = applySession(policy, session());
  policy = applySession(policy, session());

  const paths = (tool: string) =>
    policy.prune.filter((rule) => rule.tool === tool).map((rule) => rule.path);

  assert.equal(paths("project-all").includes("$.data[*].environments[*].compose"), false);
  assert.equal(paths("compose-one").includes("$.data.repository"), false);
  assert.equal(paths("compose-one").includes("$.data.branch"), false);
  assert.ok(paths("compose-one").includes("$.data.title"));
  assert.ok(paths("compose-one").includes("$.data.description"));
  assert.ok(paths("compose-one").includes("$.data.logPath"));

  const shapedProject = shapeResult(wrap(projectAll), rulesFor(policy, "project-all"));
  assert.deepEqual(read(shapedProject.result), projectAll);

  const shapedCompose = read(shapeResult(wrap(composeOne), rulesFor(policy, "compose-one")).result) as {
    data: Record<string, unknown>;
  };
  assert.equal("title" in shapedCompose.data, false);
  assert.equal("description" in shapedCompose.data, false);
  assert.equal("logPath" in shapedCompose.data, false);
  assert.equal(shapedCompose.data.repository, "mm-ecosystem");
  assert.equal(shapedCompose.data.branch, "main");
});

test("keep blocks an ancestor prune rule at shaping time", () => {
  const policy = {
    ...emptyPolicy("dokploy"),
    prune: [{ tool: "compose-one", path: "$.data", reason: "never_read", bytes: 9999 }],
    keep: [{ tool: "compose-one", path: "$.data.repository", reason: "manual" }],
  };

  assert.deepEqual(rulesFor(policy, "compose-one"), []);
  const shaped = shapeResult(wrap(composeOne), rulesFor(policy, "compose-one"));
  assert.equal(shaped.changed, false);
  assert.deepEqual(read(shaped.result), composeOne);
});
