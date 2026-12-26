import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { updateGain } from "../../src/sidecar/gain.ts";

const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
const root = fileURLToPath(new URL("../../", import.meta.url));
const githubFixtures = join(root, "tests/fixtures/github/github_pr_triage");
const githubPolicy = join(root, "tests/policy/github.json");
const selftestFixtures = join(root, "tests/fixtures/_selftest");
const LIST_PR_ARGS = { owner: "vercel", repo: "next.js", state: "open", perPage: 3 };
const COUNTER_KEYS = [
  "calls",
  "expand_calls",
  "pruned_bytes",
  "pruned_fields",
  "sessions",
  "tokens_after",
  "tokens_before",
];
const execFileAsync = promisify(execFile);

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function gainFileOf(home: string): string {
  return join(home, ".mcp-cleaner", "gain.json");
}

function cliRun(args: string[], home: string): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], {
      env: { ...process.env, HOME: home },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("close", (code) => resolve({ stdout, stderr, code }));
  });
}

async function withSidecar(
  home: string,
  fixtures: string,
  sidecarArgs: string[],
  run: (client: Client) => Promise<void>,
): Promise<string> {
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
    stderr: "pipe",
    env: { ...process.env, HOME: home },
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const client = new Client({ name: "gain-test", version: "0.0.0" });
  await client.connect(transport);
  try {
    await run(client);
  } finally {
    await client.close().catch(() => {});
  }
  return stderr;
}

async function runTriage(client: Client): Promise<void> {
  await client.listTools();
  const listed = await client.callTool({ name: "list_pull_requests", arguments: LIST_PR_ARGS });
  const content = listed.content as Array<{ text?: string }>;
  const rows = JSON.parse(content[0]?.text ?? "null") as Array<{ number: number }>;
  assert.equal(rows.length, 3);
  for (const pr of rows) {
    await client.callTool({
      name: "pull_request_read",
      arguments: { owner: "vercel", repo: "next.js", pullNumber: pr.number, method: "get_files" },
    });
  }
}

function assertGainFileWhitelist(file: string): void {
  const raw = JSON.parse(readFileSync(file, "utf8")) as {
    version: number;
    servers: Record<string, Record<string, unknown>>;
  };
  assert.deepEqual(Object.keys(raw).sort(), ["servers", "version"]);
  assert.equal(raw.version, 1);
  for (const [server, counters] of Object.entries(raw.servers)) {
    assert.ok(server.length > 0);
    assert.deepEqual(Object.keys(counters).sort(), COUNTER_KEYS);
    for (const key of COUNTER_KEYS) {
      const value = counters[key];
      assert.equal(typeof value, "number", `${server}.${key}`);
      assert.ok(Number.isFinite(value) && (value as number) >= 0, `${server}.${key}`);
    }
  }
  const text = readFileSync(file, "utf8");
  for (const needle of ["vercel", "next.js", "Turbopack", "list_pull_requests", "pull_request_read"]) {
    assert.equal(text.includes(needle), false, `gain.json leaked ${needle}`);
  }
}

test("controlled shaper triage session matches the lab baseline and gain labels estimate", async (t) => {
  const home = tempDir("mcp-cleaner-gain-home-");
  t.after(() => rmSync(home, { recursive: true, force: true }));

  await withSidecar(home, githubFixtures, ["--mode=shaper", `--policy=${githubPolicy}`], runTriage);

  const file = gainFileOf(home);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assertGainFileWhitelist(file);

  const first = await cliRun(["gain", "--json"], home);
  const second = await cliRun(["gain", "--json"], home);
  assert.equal(first.code, 0);
  assert.equal(first.stdout, second.stdout);
  const json = JSON.parse(first.stdout) as {
    calls: number;
    expand_calls: number;
    pruned_bytes: number;
    pruned_fields: number;
    saved_pct: number;
    saved_tokens: number;
    servers: Array<{ server: string }>;
    sessions: number;
    tokens_after: number;
    tokens_before: number;
  };
  assert.equal(json.tokens_before, 230860);
  assert.equal(json.tokens_after, 35453);
  assert.equal(json.saved_tokens, 195407);
  assert.equal(json.saved_pct, 84.64);
  assert.equal(json.calls, 4);
  assert.equal(json.expand_calls, 0);
  assert.equal(json.sessions, 1);
  assert.ok(json.pruned_fields > 0);
  assert.ok(json.pruned_bytes > 0);
  assert.deepEqual(json.servers.map((entry) => entry.server), ["mcp-telemetry-replay"]);
  assert.deepEqual(Object.keys(json).sort(), Object.keys(json));

  const human = await cliRun(["gain"], home);
  assert.equal(human.code, 0);
  assert.match(human.stdout, /estimativa/);
  assert.match(human.stdout, /não é o tokenizer do Claude/);
  assert.match(human.stdout, /230\.860/);
  assert.match(human.stdout, /35\.453/);
  assert.match(human.stdout, /84,6%/);

  const filtered = await cliRun(["gain", "--server", "mcp-telemetry-replay", "--json"], home);
  assert.equal(filtered.code, 0);
  assert.equal(JSON.parse(filtered.stdout).tokens_before, 230860);
  assert.equal(JSON.parse(filtered.stdout).tokens_after, 35453);

  const unknown = await cliRun(["gain", "--server", "nao-existe"], home);
  assert.equal(unknown.code, 0);
  assert.match(unknown.stdout, /nenhuma sessão shaper registrada ainda/);
  assert.doesNotMatch(unknown.stdout, /230\.860/);
  const unknownJson = await cliRun(["gain", "--server", "nao-existe", "--json"], home);
  assert.equal(unknownJson.code, 0);
  const parsedUnknown = JSON.parse(unknownJson.stdout);
  assert.equal(parsedUnknown.sessions, 0);
  assert.deepEqual(parsedUnknown.servers, []);
});

test("non-tools/call responses (ping/resources) do not inflate gain", async (t) => {
  const rootDir = tempDir("mcp-cleaner-gain-methods-");
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const upstream = join(rootDir, "upstream.mjs");
  writeFileSync(
    upstream,
    `process.stdin.on("data", (chunk) => {
      for (const line of chunk.toString().split("\\n")) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.id === undefined) continue;
        let result;
        if (msg.method === "initialize") {
          result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mock-server", version: "0" } };
        } else if (msg.method === "tools/list") {
          result = { tools: [{ name: "echo", description: "echo", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] };
        } else if (msg.method === "tools/call") {
          result = { content: [{ type: "text", text: JSON.stringify({ ok: 1 }) }] };
        } else if (msg.method === "ping") {
          result = {};
        } else if (msg.method === "resources/list") {
          result = { resources: [] };
        } else {
          result = {};
        }
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
      }
    });
`,
  );
  const base = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "echo", arguments: {} } },
  ];
  const extra = [
    { jsonrpc: "2.0", id: 4, method: "ping" },
    { jsonrpc: "2.0", id: 5, method: "resources/list" },
  ];
  const runSession = async (home: string, messages: unknown[]) => {
    mkdirSync(join(home, ".mcp-cleaner"), { recursive: true });
    const result = await new Promise<{ out: string; code: number | null }>((resolve) => {
      const child = spawn(process.execPath, [cli, "sidecar", "--mode=shaper", "--", process.execPath, upstream], {
        env: { ...process.env, HOME: home },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
      child.stdin.write(messages.map((message) => `${JSON.stringify(message)}\n`).join(""));
      child.stdin.end();
      child.on("close", (code) => resolve({ out, code }));
    });
    const gain = JSON.parse((await cliRun(["gain", "--json"], home)).stdout) as {
      servers: Array<{ calls: number; server: string }>;
    };
    return { ...result, gain };
  };

  const homeA = tempDir("mcp-cleaner-gain-methods-a-");
  const homeB = tempDir("mcp-cleaner-gain-methods-b-");
  t.after(() => rmSync(homeA, { recursive: true, force: true }));
  t.after(() => rmSync(homeB, { recursive: true, force: true }));
  const withExtra = await runSession(homeA, [...base, ...extra]);
  const control = await runSession(homeB, base);

  assert.equal(withExtra.code, 0);
  assert.match(withExtra.out, /"id":4/);
  assert.match(withExtra.out, /"id":5/);
  assert.equal(withExtra.gain.servers.find((entry) => entry.server === "mock-server")?.calls, 1);
  assert.deepEqual(withExtra.gain.servers, control.gain.servers);
});

test("gain tokens_after follows the policy baseline without the view (35.249)", async (t) => {
  const home = tempDir("mcp-cleaner-gain-noview-");
  const policyDir = tempDir("mcp-cleaner-gain-policy-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  t.after(() => rmSync(policyDir, { recursive: true, force: true }));
  const policy = JSON.parse(readFileSync(githubPolicy, "utf8")) as Record<string, unknown>;
  policy.views = [];
  const policyFile = join(policyDir, "github.json");
  writeFileSync(policyFile, `${JSON.stringify(policy, null, 2)}\n`);

  await withSidecar(home, githubFixtures, ["--mode=shaper", `--policy=${policyFile}`], runTriage);

  const json = JSON.parse((await cliRun(["gain", "--json"], home)).stdout);
  assert.equal(json.tokens_before, 230860);
  assert.equal(json.tokens_after, 35249);
  assert.equal(json.saved_pct, 84.73);
  assert.equal(json.calls, 4);
});

test("gain empty state, --server filter and --reset are honest and exit 0", async (t) => {
  const home = tempDir("mcp-cleaner-gain-empty-");
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const empty = await cliRun(["gain"], home);
  assert.equal(empty.code, 0);
  assert.match(empty.stdout, /nenhuma sessão shaper registrada ainda/);
  const emptyJson = await cliRun(["gain", "--json"], home);
  assert.equal(emptyJson.code, 0);
  const summary = JSON.parse(emptyJson.stdout);
  assert.equal(summary.sessions, 0);
  assert.equal(summary.tokens_before, 0);
  assert.equal(summary.tokens_after, 0);
  assert.deepEqual(summary.servers, []);
  assert.equal(existsSync(gainFileOf(home)), false);

  await withSidecar(home, selftestFixtures, ["--mode=shaper"], async (client) => {
    await client.listTools();
    await client.callTool({ name: "list_prs", arguments: {} });
  });
  const recorded = JSON.parse((await cliRun(["gain", "--json"], home)).stdout);
  assert.equal(recorded.sessions, 1);
  assert.ok(recorded.tokens_after > 0);

  const reset = await cliRun(["gain", "--reset"], home);
  assert.equal(reset.code, 0);
  assert.match(reset.stdout, /contadores zerados/);
  assert.equal(existsSync(gainFileOf(home)), false);

  const afterReset = await cliRun(["gain"], home);
  assert.equal(afterReset.code, 0);
  assert.match(afterReset.stdout, /nenhuma sessão shaper registrada ainda/);
  const afterResetJson = JSON.parse((await cliRun(["gain", "--json"], home)).stdout);
  assert.equal(afterResetJson.sessions, 0);
  assert.deepEqual(afterResetJson.servers, []);

  const resetAgain = await cliRun(["gain", "--reset"], home);
  assert.equal(resetAgain.code, 0);
  assert.match(resetAgain.stdout, /já estavam zerados/);
});

test("passthrough, --no-learn and lab runs never alter gain.json", async (t) => {
  const home = tempDir("mcp-cleaner-gain-lab-");
  const outDir = tempDir("mcp-cleaner-gain-out-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  const file = gainFileOf(home);
  mkdirSync(join(home, ".mcp-cleaner"), { recursive: true });
  writeFileSync(
    file,
    `${JSON.stringify(
      {
        version: 1,
        servers: {
          seed: {
            calls: 1,
            expand_calls: 0,
            pruned_bytes: 2,
            pruned_fields: 1,
            sessions: 3,
            tokens_after: 10,
            tokens_before: 20,
          },
        },
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  const before = readFileSync(file);

  await withSidecar(home, selftestFixtures, ["--mode=passthrough"], async (client) => {
    await client.listTools();
    await client.callTool({ name: "list_prs", arguments: {} });
  });
  assert.deepEqual(readFileSync(file), before);

  const env = { ...process.env, HOME: home };
  execFileSync(
    process.execPath,
    [
      cli,
      "lab",
      "run",
      "--scenario=tests/scenarios/github_pr_triage.json",
      `--out=${join(outDir, "base")}`,
      `--replay=${githubFixtures}`,
    ],
    { cwd: root, env, encoding: "utf8" },
  );
  execFileSync(
    process.execPath,
    [
      cli,
      "lab",
      "run",
      "--scenario=tests/scenarios/github_pr_triage.json",
      `--out=${join(outDir, "shaped")}`,
      `--replay=${githubFixtures}`,
      `--policy=${githubPolicy}`,
    ],
    { cwd: root, env, encoding: "utf8" },
  );
  assert.deepEqual(readFileSync(file), before);

  await withSidecar(home, selftestFixtures, ["--mode=shaper", "--no-learn"], async (client) => {
    await client.listTools();
    await client.callTool({ name: "list_prs", arguments: {} });
  });
  assert.deepEqual(readFileSync(file), before);
});

test("local view and expand_handle calls count coherently in gain", async (t) => {
  const viewHome = tempDir("mcp-cleaner-gain-view-");
  const expandHome = tempDir("mcp-cleaner-gain-expand-");
  t.after(() => rmSync(viewHome, { recursive: true, force: true }));
  t.after(() => rmSync(expandHome, { recursive: true, force: true }));

  await withSidecar(viewHome, githubFixtures, ["--mode=shaper", `--policy=${githubPolicy}`], async (client) => {
    await client.listTools();
    const result = await client.callTool({ name: "view_github_pr_triage", arguments: {} });
    assert.equal(result.isError, undefined);
  });
  const view = JSON.parse((await cliRun(["gain", "--json"], viewHome)).stdout);
  assert.equal(view.calls, 1);
  assert.equal(view.expand_calls, 0);
  assert.equal(view.tokens_after, 12608);
  assert.ok(view.tokens_before > view.tokens_after);

  await withSidecar(expandHome, githubFixtures, ["--mode=shaper", `--policy=${githubPolicy}`], async (client) => {
    await client.listTools();
    const listed = await client.callTool({ name: "list_pull_requests", arguments: LIST_PR_ARGS });
    const content = listed.content as Array<{ text?: string }>;
    const handle = /handle=(h[0-9a-f]+)/.exec(content[1]?.text ?? "")?.[1];
    assert.ok(handle);
    const expanded = await client.callTool({ name: "expand_handle", arguments: { handle, path: "$[*].body" } });
    assert.equal(expanded.isError, undefined);
  });
  const expanded = JSON.parse((await cliRun(["gain", "--json"], expandHome)).stdout);
  assert.equal(expanded.calls, 2);
  assert.equal(expanded.expand_calls, 1);
  assert.ok(expanded.tokens_after > 0);
});

test("recordGainSession merges concurrent sessions under lock and keeps writes atomic", async (t) => {
  const dir = tempDir("mcp-cleaner-gain-concurrent-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "gain.json");
  const gainModule = new URL("../../src/sidecar/gain.ts", import.meta.url).href;
  const rounds = 20;
  const child = `
    import { recordGainSession } from ${JSON.stringify(gainModule)};
    const counters = { calls: 2, expand_calls: 1, pruned_bytes: 10, pruned_fields: 3, sessions: 1, tokens_after: 100, tokens_before: 300 };
    for (let i = 0; i < Number(process.env.ROUNDS); i++) {
      recordGainSession(process.env.GAIN_FILE, "srv", counters);
    }
  `;
  const run = () =>
    execFileAsync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", child], {
      env: { ...process.env, GAIN_FILE: file, ROUNDS: String(rounds) },
    });

  await Promise.all([run(), run()]);

  assert.equal(statSync(file).mode & 0o777, 0o600);
  assertGainFileWhitelist(file);
  assert.deepEqual(readdirSync(dir), ["gain.json"]);
  const final = JSON.parse(readFileSync(file, "utf8")) as {
    servers: { srv: Record<string, number> };
  };
  assert.deepEqual(final.servers.srv, {
    calls: 80,
    expand_calls: 40,
    pruned_bytes: 400,
    pruned_fields: 120,
    sessions: 40,
    tokens_after: 4000,
    tokens_before: 12000,
  });

  const before = readFileSync(file);
  assert.throws(
    () =>
      updateGain(file, () => {
        throw new Error("boom");
      }),
    /boom/,
  );
  assert.deepEqual(readFileSync(file), before);
  assert.equal(existsSync(`${file}.lock`), false);
});

test("gain write failure is fail-open with a warning and untouched traffic", async (t) => {
  const home = tempDir("mcp-cleaner-gain-failopen-");
  const dir = tempDir("mcp-cleaner-gain-upstream-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(gainFileOf(home), { recursive: true });

  const upstream = join(dir, "upstream.mjs");
  writeFileSync(
    upstream,
    `process.stdin.on("data", (chunk) => {
      for (const line of chunk.toString().split("\\n")) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.id === undefined) continue;
        let result;
        if (msg.method === "initialize") {
          result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mock-server", version: "0" } };
        } else if (msg.method === "tools/list") {
          result = { tools: [{ name: "echo", description: "echo", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] };
        } else if (msg.method === "tools/call") {
          result = { content: [{ type: "text", text: JSON.stringify({ ok: 1 }) }] };
        } else {
          result = {};
        }
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
      }
    });
`,
  );
  const input = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "echo", arguments: {} } },
  ]
    .map((message) => `${JSON.stringify(message)}\n`)
    .join("");

  const result = await new Promise<{ out: string; err: string; code: number | null }>((resolve) => {
    const child = spawn(process.execPath, [cli, "sidecar", "--mode=shaper", "--", process.execPath, upstream], {
      env: { ...process.env, HOME: home },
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

  assert.equal(result.code, 0);
  assert.match(result.err, /could not save gain/);
  assert.match(result.out, /"id":3/);
  assert.match(result.out, /\\"ok\\":1/);
});

test("server/discover (2026-07-28) loads policy and records gain", async (t) => {
  const home = tempDir("mcp-cleaner-gain-discover-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, ".mcp-cleaner"), { recursive: true });
  writeFileSync(
    join(home, ".mcp-cleaner", "discover-srv.json"),
    JSON.stringify({
      version: 2,
      server: "discover-srv",
      prune: [{ tool: "echo", path: "$.secret", reason: "test" }],
      keep: [],
      views: [],
      evidence: [],
    }),
  );
  const upstream = join(home, "upstream.mjs");
  writeFileSync(
    upstream,
    `process.stdin.on("data", (chunk) => {
      for (const line of chunk.toString().split("\\n")) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.id === undefined) continue;
        let result;
        if (msg.method === "server/discover") {
          result = { supportedVersions: ["2026-07-28"], capabilities: { tools: {} }, _meta: { "io.modelcontextprotocol/serverInfo": { name: "discover-srv" } } };
        } else if (msg.method === "tools/list") {
          result = { tools: [{ name: "echo", description: "echo", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] };
        } else if (msg.method === "tools/call") {
          result = { content: [{ type: "text", text: JSON.stringify({ ok: 1, secret: "hidden" }) }] };
        } else {
          result = {};
        }
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
      }
    });
`,
  );
  const input = [
    { jsonrpc: "2.0", id: "server-discover-probe-1", method: "server/discover", params: {} },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "echo", arguments: {} } },
  ]
    .map((message) => `${JSON.stringify(message)}\n`)
    .join("");

  const result = await new Promise<{ out: string; err: string; code: number | null }>((resolve) => {
    const child = spawn(process.execPath, [cli, "sidecar", "--mode=shaper", "--", process.execPath, upstream], {
      env: { ...process.env, HOME: home },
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

  assert.equal(result.code, 0);
  assert.equal(result.err, "");
  assert.equal(result.out.includes("hidden"), false);
  const gain = JSON.parse((await cliRun(["gain", "--json"], home)).stdout) as {
    calls: number;
    pruned_fields: number;
    servers: Array<{ server: string; calls: number }>;
    sessions: number;
  };
  assert.equal(gain.sessions, 1);
  assert.equal(gain.calls, 1);
  assert.equal(gain.pruned_fields, 1);
  assert.deepEqual(gain.servers.map((entry) => entry.server), ["discover-srv"]);
});

test("CLI help and gain --help document the command", async () => {
  const home = tempDir("mcp-cleaner-gain-help-");
  try {
    const help = await cliRun(["--help"], home);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /gain/);
    const gainHelp = await cliRun(["gain", "--help"], home);
    assert.equal(gainHelp.code, 0);
    assert.match(gainHelp.stdout, /mcp-cleaner gain/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
