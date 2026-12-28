import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const cli = join(root, "src/cli.ts");

test("passthrough forwards bytes verbatim and the tap proves it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-telemetry-sidecar-"));
  const echo = join(dir, "echo.mjs");
  writeFileSync(echo, 'process.stdin.on("data", (chunk) => process.stdout.write(chunk));\n');
  const tap = join(dir, "tap.jsonl");

  const child = spawn(
    process.execPath,
    [cli, "sidecar", "--mode=passthrough", `--tap=${tap}`, "--", process.execPath, echo],
    { stdio: ["pipe", "pipe", "inherit"] },
  );

  const line = '{"jsonrpc":"2.0","id":1,"method":"ping"}\n';
  const echoed = await new Promise<string>((resolve, reject) => {
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes("\n")) resolve(out);
    });
    child.on("error", reject);
    child.stdin.write(line);
  });

  child.stdin.end();
  await new Promise((resolve) => child.on("close", resolve));

  assert.equal(echoed, line);

  const entries = readFileSync(tap, "utf8")
    .trim()
    .split("\n")
    .map((raw) => JSON.parse(raw) as { dir: string; sha256: string });
  assert.deepEqual(entries.map((entry) => entry.dir), ["in", "out"]);
  const expected = createHash("sha256").update(line).digest("hex");
  assert.equal(entries[0]!.sha256, expected);
  assert.equal(entries[1]!.sha256, expected);
});

test("passthrough proxies a real MCP handshake", async () => {
  const fixtures = join(root, "tests/fixtures/_selftest");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      cli,
      "sidecar",
      "--mode=passthrough",
      "--",
      process.execPath,
      cli,
      "replay",
      `--fixtures=${fixtures}`,
    ],
  });
  const client = new Client({ name: "sidecar-test", version: "0.0.0" });
  await client.connect(transport);

  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map((tool) => tool.name), ["list_prs", "get_pr"]);

  const result = await client.callTool({ name: "get_pr", arguments: { pullNumber: 2 } });
  const content = result.content as Array<{ text: string }>;
  assert.match(content[0]!.text, /"state":"closed"/);

  await client.close();
});

const fixtures = join(root, "tests/fixtures/_selftest");
const defaultPolicyName = "mcp-telemetry-replay.json";

function writePolicy(file: string): string {
  writeFileSync(
    file,
    `${JSON.stringify(
      {
        version: 2,
        server: "mcp-telemetry-replay",
        prune: [{ tool: "get_pr", path: "$.state", reason: "never_read" }],
        keep: [{ tool: "get_pr", path: "$.title", reason: "manual" }],
        views: [],
      },
      null,
      2,
    )}\n`,
  );
  return readFileSync(file, "utf8");
}

async function withReplayClient(
  home: string,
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
  const client = new Client({ name: "policy-test", version: "0.0.0" });
  await client.connect(transport);
  try {
    await run(client);
  } finally {
    await client.close();
  }
}

test("--policy is read-only and learning writes to the default policy under HOME", async () => {
  const home = mkdtempSync(join(tmpdir(), "mcp-telemetry-home-"));
  const policyDir = mkdtempSync(join(tmpdir(), "mcp-telemetry-policy-"));
  const policyFile = join(policyDir, "policy.json");
  const before = writePolicy(policyFile);

  await withReplayClient(home, ["--mode=shaper", `--policy=${policyFile}`], async (client) => {
    const result = await client.callTool({ name: "get_pr", arguments: { pullNumber: 1 } });
    const content = result.content as Array<{ text: string }>;
    assert.doesNotMatch(content[0]!.text, /"state"/);
  });

  assert.equal(readFileSync(policyFile, "utf8"), before);
  assert.deepEqual(readdirSync(policyDir), ["policy.json"]);

  const defaultFile = join(home, ".mcp-cleaner", defaultPolicyName);
  assert.equal(existsSync(defaultFile), true);
  const learned = JSON.parse(readFileSync(defaultFile, "utf8")) as {
    keep: Array<{ tool: string; path: string; reason: string }>;
    evidence?: Array<{ tool: string; path: string }>;
  };
  assert.deepEqual(learned.keep, [{ tool: "get_pr", path: "$.title", reason: "manual" }]);
  assert.ok(learned.evidence?.some((entry) => entry.tool === "get_pr" && entry.path === "$.number"));
});

test("learning with --policy merges into an existing default policy", async () => {
  const home = mkdtempSync(join(tmpdir(), "mcp-telemetry-home-"));
  const policyDir = mkdtempSync(join(tmpdir(), "mcp-telemetry-policy-"));
  const policyFile = join(policyDir, "policy.json");
  const before = writePolicy(policyFile);
  const defaultFile = join(home, ".mcp-cleaner", defaultPolicyName);
  mkdirSync(join(home, ".mcp-cleaner"), { recursive: true });
  writeFileSync(
    defaultFile,
    JSON.stringify({
      version: 2,
      server: "mcp-telemetry-replay",
      prune: [],
      keep: [{ tool: "other", path: "$.kept", reason: "manual" }],
      views: [],
      evidence: [{ tool: "other", path: "$.old", sessions: 1, misses: 0, bytes: 4 }],
    }),
  );

  await withReplayClient(home, ["--mode=shaper", `--policy=${policyFile}`], async (client) => {
    await client.callTool({ name: "get_pr", arguments: { pullNumber: 1 } });
  });

  assert.equal(readFileSync(policyFile, "utf8"), before);
  const learned = JSON.parse(readFileSync(defaultFile, "utf8")) as {
    keep: Array<{ tool: string; path: string; reason: string }>;
    evidence?: Array<{ tool: string; path: string; sessions: number }>;
  };
  assert.deepEqual(learned.keep, [{ tool: "other", path: "$.kept", reason: "manual" }]);
  assert.ok(
    learned.evidence?.some(
      (entry) => entry.tool === "other" && entry.path === "$.old" && entry.sessions === 1,
    ),
  );
  assert.ok(learned.evidence?.some((entry) => entry.tool === "get_pr" && entry.path === "$.number"));
});

test("--no-learn disables all policy writes", async () => {
  const home = mkdtempSync(join(tmpdir(), "mcp-telemetry-home-"));
  const policyDir = mkdtempSync(join(tmpdir(), "mcp-telemetry-policy-"));
  const policyFile = join(policyDir, "policy.json");
  const before = writePolicy(policyFile);

  await withReplayClient(home, ["--mode=shaper", "--no-learn", `--policy=${policyFile}`], async (client) => {
    const result = await client.callTool({ name: "get_pr", arguments: { pullNumber: 1 } });
    const content = result.content as Array<{ text: string }>;
    assert.doesNotMatch(content[0]!.text, /"state"/);
  });

  assert.equal(readFileSync(policyFile, "utf8"), before);
  assert.equal(existsSync(join(home, ".mcp-cleaner")), false);
});

test("without --policy, the default policy is still loaded and updated", async () => {
  const home = mkdtempSync(join(tmpdir(), "mcp-telemetry-home-"));
  const defaultFile = join(home, ".mcp-cleaner", defaultPolicyName);
  mkdirSync(join(home, ".mcp-cleaner"), { recursive: true });
  writeFileSync(
    defaultFile,
    JSON.stringify({
      version: 2,
      server: "mcp-telemetry-replay",
      prune: [{ tool: "get_pr", path: "$.state", reason: "never_read" }],
      keep: [{ tool: "get_pr", path: "$.title", reason: "manual" }],
      views: [],
    }),
  );

  await withReplayClient(home, ["--mode=shaper"], async (client) => {
    const result = await client.callTool({ name: "get_pr", arguments: { pullNumber: 1 } });
    const content = result.content as Array<{ text: string }>;
    assert.doesNotMatch(content[0]!.text, /"state"/);
  });

  const learned = JSON.parse(readFileSync(defaultFile, "utf8")) as {
    keep: Array<{ tool: string; path: string; reason: string }>;
    evidence?: Array<{ tool: string; path: string }>;
  };
  assert.deepEqual(learned.keep, [{ tool: "get_pr", path: "$.title", reason: "manual" }]);
  assert.ok(learned.evidence?.some((entry) => entry.tool === "get_pr" && entry.path === "$.number"));
});

test("shaper lists expand_handle only when the policy has active payload pruning or views", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mcp-telemetry-expand-home-"));
  const policyDir = mkdtempSync(join(tmpdir(), "mcp-telemetry-expand-policy-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  t.after(() => rmSync(policyDir, { recursive: true, force: true }));

  const write = (name: string, policy: object) => {
    const file = join(policyDir, name);
    writeFileSync(file, `${JSON.stringify(policy)}\n`);
    return file;
  };
  const listNames = async (policy: string) => {
    let names: string[] = [];
    await withReplayClient(home, ["--mode=shaper", "--no-learn", `--policy=${policy}`], async (client) => {
      const listed = await client.listTools();
      names = listed.tools.map((tool) => tool.name);
    });
    return names;
  };

  const staticOnly = write("static.json", {
    version: 2,
    server: "mcp-telemetry-replay",
    prune: [],
    keep: [],
    views: [],
  });
  assert.deepEqual(await listNames(staticOnly), ["list_prs", "get_pr"]);

  const blockedRule = write("blocked.json", {
    version: 2,
    server: "mcp-telemetry-replay",
    prune: [{ tool: "get_pr", path: "$.state", reason: "never_read" }],
    keep: [{ tool: "get_pr", path: "$.state", reason: "manual" }],
    views: [],
  });
  assert.deepEqual(await listNames(blockedRule), ["list_prs", "get_pr"]);

  const payloadRule = write("payload.json", {
    version: 2,
    server: "mcp-telemetry-replay",
    prune: [{ tool: "get_pr", path: "$.state", reason: "never_read" }],
    keep: [],
    views: [],
  });
  assert.deepEqual(await listNames(payloadRule), ["list_prs", "get_pr", "expand_handle"]);
});
