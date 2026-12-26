import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const cli = join(root, "src/cli.ts");
const fixtures = join(root, "tests/fixtures/_selftest");
const policyName = "mcp-telemetry-replay.json";

type ToolResult = { content?: Array<{ type?: string; text?: string }> };
type PolicyShape = {
  prune: Array<{ tool: string; path: string }>;
  keep: Array<{ tool: string; path: string; reason: string }>;
  evidence?: Array<{ tool: string; path: string; misses: number }>;
};

function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), "mcp-cleaner-expand-regression-"));
  mkdirSync(join(home, ".mcp-cleaner"), { recursive: true });
  return home;
}

function seedPolicy(home: string, prune: Array<{ tool: string; path: string }>): string {
  const file = join(home, ".mcp-cleaner", policyName);
  writeFileSync(
    file,
    JSON.stringify({ version: 2, server: "mcp-telemetry-replay", prune, keep: [], views: [] }),
  );
  return file;
}

async function withSidecar(home: string, run: (client: Client) => Promise<void>): Promise<void> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      cli,
      "sidecar",
      "--mode=shaper",
      "--",
      process.execPath,
      cli,
      "replay",
      `--fixtures=${fixtures}`,
    ],
    env: { ...process.env, HOME: home },
  });
  const client = new Client({ name: "expand-regression", version: "0.0.0" });
  await client.connect(transport);
  try {
    await run(client);
  } finally {
    await client.close().catch(() => {});
  }
}

function handleOf(result: unknown): string {
  const content = (result as ToolResult).content ?? [];
  const notice = content
    .slice(1)
    .map((item) => item.text ?? "")
    .join("\n");
  const handle = /handle=(h[0-9a-f]+)/.exec(notice)?.[1];
  assert.ok(handle);
  return handle;
}

test("expand_handle accepts a batch of paths in order and records overlap misses", async (t) => {
  const home = tempHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const policyFile = seedPolicy(home, [
    { tool: "get_pr", path: "$.state" },
    { tool: "get_pr", path: "$.title" },
  ]);

  await withSidecar(home, async (client) => {
    const result = await client.callTool({ name: "get_pr", arguments: { pullNumber: 1 } });
    const handle = handleOf(result);
    const expanded = await client.callTool({
      name: "expand_handle",
      arguments: { handle, paths: ["$.state", "$.title"] },
    });
    const content = (expanded as ToolResult).content ?? [];
    assert.deepEqual(JSON.parse(content[0]?.text ?? "null"), ["open", "Fix typo"]);
  });

  const policy = JSON.parse(readFileSync(policyFile, "utf8")) as PolicyShape;
  assert.equal(policy.prune.some((rule) => rule.tool === "get_pr" && rule.path === "$.state"), false);
  assert.equal(policy.prune.some((rule) => rule.tool === "get_pr" && rule.path === "$.title"), false);
  assert.ok(policy.keep.some((entry) => entry.tool === "get_pr" && entry.path === "$.state"));
  assert.ok(policy.keep.some((entry) => entry.tool === "get_pr" && entry.path === "$.title"));
});

test("expanding the root or a parent records misses for the pruned fields it overlaps", async (t) => {
  const home = tempHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const policyFile = seedPolicy(home, [
    { tool: "list_prs", path: "$[*]" },
    { tool: "list_prs", path: "$[*].title" },
  ]);

  await withSidecar(home, async (client) => {
    const result = await client.callTool({ name: "list_prs", arguments: {} });
    const handle = handleOf(result);
    const expanded = await client.callTool({
      name: "expand_handle",
      arguments: { handle, path: "$[0].title" },
    });
    assert.equal(JSON.parse(((expanded as ToolResult).content ?? [])[0]?.text ?? "null"), "Fix typo");
  });

  const policy = JSON.parse(readFileSync(policyFile, "utf8")) as PolicyShape;
  assert.equal(policy.prune.some((rule) => rule.tool === "list_prs" && rule.path === "$[*]"), false);
  assert.equal(policy.prune.some((rule) => rule.tool === "list_prs" && rule.path === "$[*].title"), false);
  assert.ok(policy.keep.some((entry) => entry.tool === "list_prs" && entry.path === "$[*]"));
  assert.ok(policy.keep.some((entry) => entry.tool === "list_prs" && entry.path === "$[*].title"));
});
