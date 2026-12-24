import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));

type Run = { out: string; err: string; code: number | null };

function run(upstreamScript: string, input: string, extra: string[] = []): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, "sidecar", ...extra, "--", process.execPath, "-e", upstreamScript], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString()));
    child.stdin.write(input);
    child.stdin.end();
    child.on("close", (code) => resolve({ out, err, code }));
  });
}

const request = (id: number, method: string, params: unknown) =>
  `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;

test("answers in-flight requests instead of leaving the host waiting", async () => {
  const { out } = await run("process.exit(0)", request(7, "tools/call", { name: "x", arguments: {} }));

  const messages = out
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const answer = messages.find((message) => message.id === 7);

  assert.ok(answer, "the host must receive a response for id 7");
  assert.match(answer.error.message, /upstream closed before responding/);
});

test("never forwards expand_handle upstream", async () => {
  const dir = mkdtempSync(join(tmpdir(), "policy-"));
  const policy = join(dir, "p.json");
  writeFileSync(policy, JSON.stringify({ version: 1, server: "t", prune: [], keep: [], views: [] }));

  const upstream = `
    process.stdin.on("data", (chunk) => process.stderr.write("UPSTREAM_SAW " + chunk.toString()));
    setTimeout(() => {}, 400);
  `;
  const { out, err } = await run(upstream, request(3, "tools/call", { name: "expand_handle", arguments: { handle: "h0", path: "$" } }), [
    "--mode=shaper",
    `--policy=${policy}`,
  ]);

  assert.doesNotMatch(err, /expand_handle/);
  assert.match(out, /"id":3/);
  assert.match(out, /not found or expired/);
});

test("keeps the exit code of the upstream", async () => {
  const { code } = await run("process.exit(3)", "");

  assert.equal(code, 3);
});
