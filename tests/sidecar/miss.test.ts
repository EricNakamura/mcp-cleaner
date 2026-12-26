import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const cli = join(root, "src/cli.ts");
const githubFixtures = join(root, "tests/fixtures/github/github_pr_triage");
const githubPolicy = join(root, "tests/policy/github.json");
const selftestFixtures = join(root, "tests/fixtures/_selftest");
const defaultPolicyName = "mcp-telemetry-replay.json";
const LIST_PR_ARGS = { owner: "vercel", repo: "next.js", state: "open", perPage: 3 };

type ToolResult = { content?: Array<{ type?: string; text?: string }> };
type PolicyShape = {
  prune: Array<{ tool: string; path: string; reason: string }>;
  keep: Array<{ tool: string; path: string; reason: string }>;
  evidence?: Array<{ tool: string; path: string; sessions: number; misses: number; bytes: number }>;
};

async function withSidecar(
  home: string,
  fixtures: string,
  sidecarArgs: string[],
  run: (client: Client) => Promise<void>,
): Promise<void> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      cli,
      "sidecar",
      ...sidecarArgs,
      "--",
      process.execPath,
      cli,
      "replay",
      `--fixtures=${fixtures}`,
    ],
    env: { ...process.env, HOME: home },
  });
  const client = new Client({ name: "miss-test", version: "0.0.0" });
  await client.connect(transport);
  try {
    await run(client);
  } finally {
    await client.close().catch(() => {});
  }
}

function parseListResult(result: unknown) {
  const content = (result as ToolResult).content ?? [];
  const payload = JSON.parse(content[0]?.text ?? "null") as Array<Record<string, unknown>>;
  const notice = content
    .slice(1)
    .map((item) => item.text ?? "")
    .join("\n");
  const handle = /handle=(h[0-9a-f]+)/.exec(notice)?.[1];
  return { payload, notice, handle };
}

function defaultPolicyFile(home: string): string {
  return join(home, ".mcp-cleaner", defaultPolicyName);
}

function seedGithubHome(): string {
  const home = mkdtempSync(join(tmpdir(), "mcp-cleaner-miss-home-"));
  mkdirSync(join(home, ".mcp-cleaner"), { recursive: true });
  writeFileSync(defaultPolicyFile(home), readFileSync(githubPolicy));
  return home;
}

async function firstSessionWithMiss(home: string) {
  let observed: { payload: Array<Record<string, unknown>>; notice: string; bodies: unknown[] } | undefined;
  await withSidecar(home, githubFixtures, ["--mode=shaper"], async (client) => {
    const listed = await client.callTool({ name: "list_pull_requests", arguments: LIST_PR_ARGS });
    const parsed = parseListResult(listed);
    assert.equal(parsed.payload.some((pr) => "body" in pr), false);
    assert.match(parsed.notice, /\$\[\*\]\.body/);
    assert.ok(parsed.handle);

    const expanded = await client.callTool({
      name: "expand_handle",
      arguments: { handle: parsed.handle, path: "$[*].body" },
    });
    const bodies = JSON.parse(((expanded as ToolResult).content ?? [])[0]?.text ?? "null") as unknown[];
    assert.equal(bodies.length, 3);
    assert.ok(bodies.every((body) => typeof body === "string" && body.length > 0));
    observed = { payload: parsed.payload, notice: parsed.notice, bodies };
  });
  assert.ok(observed);
  return observed;
}

async function secondSession(home: string) {
  let observed: { payload: Array<Record<string, unknown>>; notice: string; expandBodyCalls: number } | undefined;
  await withSidecar(home, githubFixtures, ["--mode=shaper"], async (client) => {
    const listed = await client.callTool({ name: "list_pull_requests", arguments: LIST_PR_ARGS });
    const parsed = parseListResult(listed);
    let expandBodyCalls = 0;
    if (parsed.payload.some((pr) => !("body" in pr))) {
      await client.callTool({
        name: "expand_handle",
        arguments: { handle: parsed.handle ?? "latest", path: "$[*].body" },
      });
      expandBodyCalls += 1;
    }
    observed = { payload: parsed.payload, notice: parsed.notice, expandBodyCalls };
  });
  assert.ok(observed);
  return observed;
}

test("github_pr_expand miss moves body to keep and the next session stops pruning it", async (t) => {
  const home = seedGithubHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const sourceBefore = readFileSync(githubPolicy, "utf8");
  const policyFile = defaultPolicyFile(home);

  const first = await firstSessionWithMiss(home);
  assert.match(first.notice, /\$\[\*\]\.body/);

  const afterFirst = JSON.parse(readFileSync(policyFile, "utf8")) as PolicyShape;
  assert.equal(
    afterFirst.prune.some((rule) => rule.tool === "list_pull_requests" && rule.path === "$[*].body"),
    false,
  );
  assert.ok(
    afterFirst.keep.some(
      (entry) =>
        entry.tool === "list_pull_requests" && entry.path === "$[*].body" && entry.reason === "handle_miss",
    ),
  );
  assert.ok(
    afterFirst.prune.some((rule) => rule.tool === "list_pull_requests" && rule.path === "$[*].created_at"),
  );
  const missed = afterFirst.evidence?.find(
    (entry) => entry.tool === "list_pull_requests" && entry.path === "$[*].body",
  );
  assert.equal(missed?.misses, 1);
  assert.equal(missed?.sessions, 0);
  assert.equal(readFileSync(githubPolicy, "utf8"), sourceBefore);
  assert.deepEqual(readdirSync(join(home, ".mcp-cleaner")).sort(), ["gain.json", defaultPolicyName].sort());

  const second = await secondSession(home);
  assert.equal(second.expandBodyCalls, 0);
  assert.equal(second.payload.length, 3);
  assert.ok(second.payload.every((pr) => typeof pr.body === "string" && pr.body.length > 0));
  assert.equal(second.notice.includes("$[*].body"), false);

  const afterSecond = JSON.parse(readFileSync(policyFile, "utf8")) as PolicyShape;
  assert.equal(
    afterSecond.prune.some((rule) => rule.tool === "list_pull_requests" && rule.path === "$[*].body"),
    false,
  );
  assert.ok(
    afterSecond.keep.some((entry) => entry.tool === "list_pull_requests" && entry.path === "$[*].body"),
  );
  assert.equal(
    afterSecond.evidence?.find((entry) => entry.tool === "list_pull_requests" && entry.path === "$[*].body")
      ?.misses,
    1,
  );
});

test("two runs of the miss session pair produce byte-identical final policy", async () => {
  const sourceBefore = readFileSync(githubPolicy);
  const runPair = async (): Promise<Buffer> => {
    const home = seedGithubHome();
    try {
      await firstSessionWithMiss(home);
      await secondSession(home);
      return readFileSync(defaultPolicyFile(home));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  };

  const first = await runPair();
  const second = await runPair();
  assert.ok(first.equals(second));
  assert.ok(readFileSync(githubPolicy).equals(sourceBefore));
});

test("miss learning with --policy writes only to default under HOME and leaves --policy untouched", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mcp-cleaner-miss-policy-home-"));
  const policyDir = mkdtempSync(join(tmpdir(), "mcp-cleaner-miss-policy-src-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  t.after(() => rmSync(policyDir, { recursive: true, force: true }));
  const policyFile = join(policyDir, "policy.json");
  writeFileSync(
    policyFile,
    `${JSON.stringify(
      {
        version: 2,
        server: "mcp-telemetry-replay",
        prune: [{ tool: "get_pr", path: "$.state", reason: "never_read" }],
        keep: [],
        views: [],
      },
      null,
      2,
    )}\n`,
  );
  const before = readFileSync(policyFile, "utf8");

  await withSidecar(home, selftestFixtures, ["--mode=shaper", `--policy=${policyFile}`], async (client) => {
    const result = await client.callTool({ name: "get_pr", arguments: { pullNumber: 1 } });
    const content = (result as ToolResult).content ?? [];
    const payload = JSON.parse(content[0]?.text ?? "null") as Record<string, unknown>;
    assert.deepEqual(payload, { number: 1, title: "Fix typo" });
    const notice = content
      .slice(1)
      .map((item) => item.text ?? "")
      .join("\n");
    assert.match(notice, /\$\.state/);
    const handle = /handle=(h[0-9a-f]+)/.exec(notice)?.[1];
    assert.ok(handle);
    const expanded = await client.callTool({
      name: "expand_handle",
      arguments: { handle, path: "$.state" },
    });
    assert.equal(JSON.parse(((expanded as ToolResult).content ?? [])[0]?.text ?? "null"), "open");
  });

  assert.equal(readFileSync(policyFile, "utf8"), before);
  assert.deepEqual(readdirSync(policyDir), ["policy.json"]);
  const defaultFile = defaultPolicyFile(home);
  assert.equal(existsSync(defaultFile), true);
  const learned = JSON.parse(readFileSync(defaultFile, "utf8")) as PolicyShape;
  assert.equal(learned.prune.some((rule) => rule.tool === "get_pr" && rule.path === "$.state"), false);
  assert.ok(
    learned.keep.some(
      (entry) => entry.tool === "get_pr" && entry.path === "$.state" && entry.reason === "handle_miss",
    ),
  );
});

test("expand_handle on a non-pruned path is not recorded as a miss", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mcp-cleaner-miss-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, ".mcp-cleaner"), { recursive: true });
  writeFileSync(
    defaultPolicyFile(home),
    `${JSON.stringify({
      version: 2,
      server: "mcp-telemetry-replay",
      prune: [{ tool: "get_pr", path: "$.state", reason: "never_read" }],
      keep: [],
      views: [],
    })}\n`,
  );

  await withSidecar(home, selftestFixtures, ["--mode=shaper"], async (client) => {
    const result = await client.callTool({ name: "get_pr", arguments: { pullNumber: 1 } });
    const parsed = parseListResult(result);
    assert.ok(parsed.handle);
    const state = await client.callTool({
      name: "expand_handle",
      arguments: { handle: parsed.handle, path: "$.state" },
    });
    assert.equal(JSON.parse(((state as ToolResult).content ?? [])[0]?.text ?? "null"), "open");
    const title = await client.callTool({
      name: "expand_handle",
      arguments: { handle: parsed.handle, path: "$.title" },
    });
    assert.equal(JSON.parse(((title as ToolResult).content ?? [])[0]?.text ?? "null"), "Fix typo");
  });

  const learned = JSON.parse(readFileSync(defaultPolicyFile(home), "utf8")) as PolicyShape;
  const state = learned.evidence?.find((entry) => entry.tool === "get_pr" && entry.path === "$.state");
  const title = learned.evidence?.find((entry) => entry.tool === "get_pr" && entry.path === "$.title");
  assert.equal(state?.misses, 1);
  assert.equal(title?.misses ?? 0, 0);
  assert.equal(
    learned.keep.some((entry) => entry.tool === "get_pr" && entry.path === "$.title"),
    false,
  );
});

function seedSelftestPolicy(home: string, prune: Array<{ tool: string; path: string }>): string {
  const file = defaultPolicyFile(home);
  mkdirSync(join(home, ".mcp-cleaner"), { recursive: true });
  writeFileSync(
    file,
    `${JSON.stringify({
      version: 2,
      server: "mcp-telemetry-replay",
      prune: prune.map((rule) => ({ ...rule, reason: "never_read" })),
      keep: [],
      views: [],
    })}\n`,
  );
  return file;
}

test("expanding root $ records misses for the pruned paths it overlaps", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mcp-cleaner-miss-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  seedSelftestPolicy(home, [
    { tool: "get_pr", path: "$.state" },
    { tool: "get_pr", path: "$.title" },
  ]);

  await withSidecar(home, selftestFixtures, ["--mode=shaper"], async (client) => {
    const result = await client.callTool({ name: "get_pr", arguments: { pullNumber: 1 } });
    const parsed = parseListResult(result);
    assert.ok(parsed.handle);
    const expanded = await client.callTool({
      name: "expand_handle",
      arguments: { handle: parsed.handle, path: "$" },
    });
    assert.deepEqual(
      JSON.parse(((expanded as ToolResult).content ?? [])[0]?.text ?? "null"),
      { number: 1, state: "open", title: "Fix typo" },
    );
  });

  const learned = JSON.parse(readFileSync(defaultPolicyFile(home), "utf8")) as PolicyShape;
  for (const path of ["$.state", "$.title"]) {
    assert.equal(learned.prune.some((rule) => rule.tool === "get_pr" && rule.path === path), false);
    assert.ok(
      learned.keep.some(
        (entry) => entry.tool === "get_pr" && entry.path === path && entry.reason === "handle_miss",
      ),
    );
    assert.equal(
      learned.evidence?.find((entry) => entry.tool === "get_pr" && entry.path === path)?.misses,
      1,
    );
  }
});

test("expanding a child records misses for both ancestor and exact pruned rules", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mcp-cleaner-miss-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  seedSelftestPolicy(home, [
    { tool: "list_prs", path: "$[*]" },
    { tool: "list_prs", path: "$[*].title" },
  ]);

  await withSidecar(home, selftestFixtures, ["--mode=shaper"], async (client) => {
    const result = await client.callTool({ name: "list_prs", arguments: {} });
    const parsed = parseListResult(result);
    assert.ok(parsed.handle);
    const expanded = await client.callTool({
      name: "expand_handle",
      arguments: { handle: parsed.handle, path: "$[0].title" },
    });
    assert.equal(JSON.parse(((expanded as ToolResult).content ?? [])[0]?.text ?? "null"), "Fix typo");
  });

  const learned = JSON.parse(readFileSync(defaultPolicyFile(home), "utf8")) as PolicyShape;
  for (const path of ["$[*]", "$[*].title"]) {
    assert.equal(learned.prune.some((rule) => rule.tool === "list_prs" && rule.path === path), false);
    assert.ok(
      learned.keep.some(
        (entry) => entry.tool === "list_prs" && entry.path === path && entry.reason === "handle_miss",
      ),
    );
    assert.equal(
      learned.evidence?.find((entry) => entry.tool === "list_prs" && entry.path === path)?.misses,
      1,
    );
  }
});

test("expanding a batch of paths records misses for each pruned path only", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mcp-cleaner-miss-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  seedSelftestPolicy(home, [
    { tool: "get_pr", path: "$.state" },
    { tool: "get_pr", path: "$.title" },
  ]);

  await withSidecar(home, selftestFixtures, ["--mode=shaper"], async (client) => {
    const result = await client.callTool({ name: "get_pr", arguments: { pullNumber: 1 } });
    const parsed = parseListResult(result);
    assert.ok(parsed.handle);
    const expanded = await client.callTool({
      name: "expand_handle",
      arguments: { handle: parsed.handle, paths: ["$.state", "$.number", "$.title"] },
    });
    assert.deepEqual(
      JSON.parse(((expanded as ToolResult).content ?? [])[0]?.text ?? "null"),
      ["open", 1, "Fix typo"],
    );
  });

  const learned = JSON.parse(readFileSync(defaultPolicyFile(home), "utf8")) as PolicyShape;
  for (const path of ["$.state", "$.title"]) {
    assert.equal(learned.prune.some((rule) => rule.tool === "get_pr" && rule.path === path), false);
    assert.ok(
      learned.keep.some(
        (entry) => entry.tool === "get_pr" && entry.path === path && entry.reason === "handle_miss",
      ),
    );
    assert.equal(
      learned.evidence?.find((entry) => entry.tool === "get_pr" && entry.path === path)?.misses,
      1,
    );
  }
  assert.equal(
    learned.evidence?.find((entry) => entry.tool === "get_pr" && entry.path === "$.number")?.misses ?? 0,
    0,
  );
  assert.equal(learned.keep.some((entry) => entry.tool === "get_pr" && entry.path === "$.number"), false);
});

test("expand_handle normalizes numeric array indices to [*] before matching prune", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mcp-cleaner-miss-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, ".mcp-cleaner"), { recursive: true });
  writeFileSync(
    defaultPolicyFile(home),
    `${JSON.stringify({
      version: 2,
      server: "mcp-telemetry-replay",
      prune: [{ tool: "list_prs", path: "$[*].title", reason: "never_read" }],
      keep: [],
      views: [],
    })}\n`,
  );

  await withSidecar(home, selftestFixtures, ["--mode=shaper"], async (client) => {
    const result = await client.callTool({ name: "list_prs", arguments: {} });
    const parsed = parseListResult(result);
    assert.ok(parsed.handle);
    const expanded = await client.callTool({
      name: "expand_handle",
      arguments: { handle: parsed.handle, path: "$[1].title" },
    });
    assert.equal(JSON.parse(((expanded as ToolResult).content ?? [])[0]?.text ?? "null"), "Add tests");
  });

  const learned = JSON.parse(readFileSync(defaultPolicyFile(home), "utf8")) as PolicyShape;
  assert.equal(learned.prune.some((rule) => rule.tool === "list_prs" && rule.path === "$[*].title"), false);
  assert.ok(
    learned.keep.some(
      (entry) => entry.tool === "list_prs" && entry.path === "$[*].title" && entry.reason === "handle_miss",
    ),
  );
  assert.equal(
    learned.evidence?.find((entry) => entry.tool === "list_prs" && entry.path === "$[*].title")?.misses,
    1,
  );
});
