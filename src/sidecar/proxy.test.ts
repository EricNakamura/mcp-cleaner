import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
  const fixtures = join(root, "fixtures/_selftest");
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
