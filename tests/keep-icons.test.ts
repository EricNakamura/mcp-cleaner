import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const cli = join(root, "src/cli.ts");
const githubFixtures = join(root, "tests/fixtures/github/github_pr_triage");
const githubPolicy = join(root, "tests/policy/github.json");
const run = promisify(execFile);

async function listTools(fixtures: string, extraArgs: string[]) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      cli,
      "sidecar",
      "--mode=shaper",
      "--no-learn",
      ...extraArgs,
      "--",
      process.execPath,
      cli,
      "replay",
      `--fixtures=${fixtures}`,
    ],
  });
  const client = new Client({ name: "keep-icons-test", version: "0.0.0" });
  await client.connect(transport);
  try {
    return await client.listTools();
  } finally {
    await client.close();
  }
}

test("--keep-icons preserves every github tools/list icon and default still prunes", async () => {
  const original = (JSON.parse(readFileSync(join(githubFixtures, "tools.json"), "utf8")) as {
    tools: Array<{ name: string; icons?: unknown[] }>;
  }).tools;
  const withIcons = await listTools(githubFixtures, [`--policy=${githubPolicy}`, "--keep-icons"]);

  for (const source of original) {
    if (!source.icons) continue;
    const tool = withIcons.tools.find((candidate) => candidate.name === source.name);
    assert.deepEqual(tool?.icons, source.icons, source.name);
  }

  const withoutIcons = await listTools(githubFixtures, [`--policy=${githubPolicy}`]);
  assert.ok(withoutIcons.tools.every((tool) => !("icons" in tool)));
});

test("--keep-icons leaves _links and payload pruning unchanged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-keep-icons-"));
  const fixtures = join(dir, "fixtures");
  mkdirSync(fixtures, { recursive: true });
  const tools = [
    {
      name: "get_pr",
      inputSchema: { type: "object" },
      icons: [{ src: "data:image/png;base64,AAAA" }],
      _links: { self: { href: "https://example.com/pr/1" } },
    },
  ];
  writeFileSync(join(fixtures, "tools.json"), `${JSON.stringify({ tools })}\n`);
  writeFileSync(
    join(fixtures, "calls.json"),
    `${JSON.stringify([
      {
        request: { tool: "get_pr", arguments: { pullNumber: 1 } },
        result: { content: [{ type: "text", text: JSON.stringify({ title: "Fix", body: "long body" }) }] },
      },
    ])}\n`,
  );
  const policy = join(dir, "policy.json");
  writeFileSync(
    policy,
    `${JSON.stringify({
      version: 2,
      server: "fixture",
      prune: [{ tool: "get_pr", path: "$.body", reason: "never_read" }],
      keep: [],
      views: [],
    })}\n`,
  );

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      cli,
      "sidecar",
      "--mode=shaper",
      "--no-learn",
      `--policy=${policy}`,
      "--keep-icons",
      "--",
      process.execPath,
      cli,
      "replay",
      `--fixtures=${fixtures}`,
    ],
  });
  const client = new Client({ name: "keep-icons-test", version: "0.0.0" });
  await client.connect(transport);
  try {
    const listed = await client.listTools();
    const getPr = listed.tools.find((tool) => tool.name === "get_pr");
    assert.deepEqual(getPr?.icons, tools[0]!.icons);
    assert.equal("_links" in (getPr ?? {}), false);
    assert.equal(getPr?.inputSchema.type, "object");

    const result = await client.callTool({ name: "get_pr", arguments: { pullNumber: 1 } });
    const content = result.content as Array<{ type?: string; text?: string }>;
    const payload = JSON.parse(content[0]!.text ?? "null");
    assert.deepEqual(payload, { title: "Fix" });
    assert.match(content[1]?.text ?? "", /omitted \$\.body/);
  } finally {
    await client.close();
  }
});

test("lab run --keep-icons keeps integrity green and default tokens stay unchanged", () => {
  const base = mkdtempSync(join(tmpdir(), "mcp-cleaner-lab-icons-"));
  const output = (args: string[]) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          cli,
          "lab",
          "run",
          "--scenario=tests/scenarios/github_pr_triage.json",
          `--replay=${githubFixtures}`,
          `--policy=${githubPolicy}`,
          ...args,
        ],
        { cwd: root, encoding: "utf8" },
      ),
    ) as {
      integrity: { passed: boolean };
      tokens_snowball: number;
      tokens_tools: number;
    };

  const baseline = output([`--out=${join(base, "default")}`]);
  assert.deepEqual(baseline.integrity, { failed: [], passed: true });
  assert.equal(baseline.tokens_tools, 7124);
  assert.equal(baseline.tokens_snowball, 35453);

  const kept = output([`--out=${join(base, "icons")}`, "--keep-icons"]);
  assert.deepEqual(kept.integrity, { failed: [], passed: true });
  assert.ok(kept.tokens_tools > baseline.tokens_tools);
});

test("--keep-icons propagates through wrap, install, new and existing install", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-cli-icons-"));
  const commandOf = (stdout: string, name: string) =>
    (JSON.parse(stdout).mcp[name].command as string[]);

  const wrapLocal = commandOf(
    (await run(process.execPath, [cli, "wrap", "svc", "--keep-icons", "--", "./bin/server"])).stdout,
    "svc",
  );
  assert.ok(wrapLocal.indexOf("--keep-icons") > 0);
  assert.ok(wrapLocal.indexOf("--keep-icons") < wrapLocal.indexOf("--"));

  const wrapRemote = commandOf(
    (await run(process.execPath, [cli, "wrap", "remote", "--url", "https://example.com/mcp", "--keep-icons"])).stdout,
    "remote",
  );
  assert.ok(wrapRemote.includes("--keep-icons"));

  const installFile = join(dir, "install-opencode.json");
  writeFileSync(installFile, "{}\n");
  await run(process.execPath, [
    cli,
    "install",
    "local",
    "--config",
    installFile,
    "--keep-icons",
    "--",
    "npx",
    "-y",
    "server-github",
  ]);
  const installed = commandOf(readFileSync(installFile, "utf8"), "local");
  assert.ok(installed.indexOf("--keep-icons") > 0);
  assert.ok(installed.indexOf("--keep-icons") < installed.indexOf("--"));

  const installHttpFile = join(dir, "install-http-opencode.json");
  writeFileSync(installHttpFile, "{}\n");
  await run(process.execPath, [
    cli,
    "install",
    "remote",
    "--config",
    installHttpFile,
    "--url",
    "https://example.com/mcp",
    "--keep-icons",
  ]);
  assert.ok(commandOf(readFileSync(installHttpFile, "utf8"), "remote").includes("--keep-icons"));

  const existingFile = join(dir, "existing-opencode.json");
  writeFileSync(
    existingFile,
    `${JSON.stringify({ mcp: { dokploy: { type: "local", command: ["/opt/bin/dokploy-mcp"] } } })}\n`,
  );
  await run(process.execPath, [cli, "install", "dokploy", "--config", existingFile, "--keep-icons"]);
  const wrapped = commandOf(readFileSync(existingFile, "utf8"), "dokploy");
  assert.ok(wrapped.includes("--keep-icons"));
  assert.equal(wrapped.at(-1), "/opt/bin/dokploy-mcp");

  const newFile = join(dir, "new-opencode.json");
  writeFileSync(newFile, "{}\n");
  await run(process.execPath, [
    cli,
    "new",
    "novo",
    "--config",
    newFile,
    "--url",
    "https://example.com/mcp",
    "--no-auth",
    "--keep-icons",
  ]);
  assert.ok(commandOf(readFileSync(newFile, "utf8"), "novo").includes("--keep-icons"));
});
