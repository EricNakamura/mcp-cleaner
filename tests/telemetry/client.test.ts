import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingHttpHeaders, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { runScenario } from "../../src/lab/runner.ts";
import { loadScenario } from "../../src/lab/scenario.ts";
import { buildReport, writeReport } from "../../src/lab/report.ts";
import { writeTrace } from "../../src/lab/trace.ts";
import { packageVersion } from "../../src/setup.ts";
import {
  askTelemetryConsent,
  flushTelemetryBatch,
  needsTelemetryConsent,
  parseTelemetryConsent,
  setTelemetryEnabled,
  storeTelemetryToken,
  telemetryStatus,
  writeTelemetryConfig,
} from "../../src/telemetry/client.ts";
import { TELEMETRY_BATCH_KEYS } from "../../src/telemetry/schema.ts";
import type { TelemetryBatch } from "../../src/telemetry/schema.ts";

const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
const root = fileURLToPath(new URL("../../", import.meta.url));
const githubFixtures = join(root, "tests/fixtures/github/github_pr_triage");
const githubPolicy = join(root, "tests/policy/github.json");
const selftestFixtures = join(root, "tests/fixtures/_selftest");
const LIST_PR_ARGS = { owner: "vercel", repo: "next.js", state: "open", perPage: 3 };
const MOCK_TOKEN = Buffer.alloc(32, 7).toString("base64url");

type RecordedRequest = {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
};

type MockCollector = {
  url: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
};

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function telemetryFileOf(home: string): string {
  return join(home, ".mcp-cleaner", "telemetry.json");
}

function enableHome(home: string, token?: string): void {
  writeTelemetryConfig(telemetryFileOf(home), {
    version: 1,
    enabled: true,
    ...(token ? { token } : {}),
  });
}

async function startMock(
  handler: (request: RecordedRequest, res: ServerResponse) => void | Promise<void>,
): Promise<MockCollector> {
  const requests: RecordedRequest[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      const request: RecordedRequest = {
        method: req.method ?? "",
        path: new URL(req.url ?? "/", "http://mock").pathname,
        headers: req.headers,
        body,
      };
      requests.push(request);
      Promise.resolve(handler(request, res)).catch(() => {});
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function respondRegister(res: ServerResponse): void {
  res.writeHead(201, { "content-type": "application/json" });
  res.end(JSON.stringify({ token: MOCK_TOKEN }));
}

function respondEvents(res: ServerResponse): void {
  res.writeHead(204);
  res.end();
}

function cliRun(
  args: string[],
  home: string,
  env: NodeJS.ProcessEnv = {},
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: root,
      env: { ...process.env, HOME: home, ...env },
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
  env: NodeJS.ProcessEnv,
  run: (client: Client) => Promise<void>,
): Promise<void> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, "sidecar", ...sidecarArgs, "--", process.execPath, cli, "replay", `--fixtures=${fixtures}`],
    stderr: "pipe",
    env: { ...process.env, HOME: home, ...env },
  });
  const client = new Client({ name: "telemetry-test", version: "0.0.0" });
  await client.connect(transport);
  try {
    await run(client);
  } finally {
    await client.close().catch(() => {});
  }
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

async function runSelftest(client: Client): Promise<void> {
  await client.listTools();
  await client.callTool({ name: "list_prs", arguments: {} });
}

function runRawSidecar(
  args: string[],
  upstreamScript: string,
  input: string,
  env: NodeJS.ProcessEnv,
): Promise<{ out: string; err: string; code: number | null; elapsedMs: number }> {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(
      process.execPath,
      [cli, "sidecar", ...args, "--", process.execPath, "-e", upstreamScript],
      { env, stdio: ["pipe", "pipe", "pipe"] },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString()));
    child.stdin.write(input);
    child.stdin.end();
    child.on("close", (code) => resolve({ out, err, code, elapsedMs: Date.now() - started }));
  });
}

const RAW_UPSTREAM = `
process.stdin.on("data", (chunk) => {
  for (const line of chunk.toString().split("\\n")) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined) continue;
    let result;
    if (msg.method === "initialize") {
      result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "raw-mock", version: "0" } };
    } else if (msg.method === "tools/list") {
      result = { tools: [] };
    } else if (msg.method === "tools/call") {
      result = { content: [{ type: "text", text: JSON.stringify({ value: "42" }) }] };
    } else {
      result = {};
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
  }
});
process.stdin.on("end", () => process.exit(0));
`;

const RAW_INPUT = [
  { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } },
  { jsonrpc: "2.0", method: "notifications/initialized" },
  { jsonrpc: "2.0", id: 2, method: "tools/list" },
  { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_pr", arguments: { x: 1 } } },
]
  .map((message) => `${JSON.stringify(message)}\n`)
  .join("");

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

test("telemetry consent defaults to no, records the answer and keeps files mode 600/700", async (t) => {
  const home = tempDir("mcp-cleaner-tel-consent-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = telemetryFileOf(home);

  assert.equal(telemetryStatus(file).decided, false);
  assert.equal(telemetryStatus(file).enabled, false);
  assert.equal(telemetryStatus(file).hasToken, false);
  assert.equal(needsTelemetryConsent(file), true);

  for (const answer of ["", " ", "n", "N", "nao", "no"]) assert.equal(parseTelemetryConsent(answer), false);
  for (const answer of ["s", "S", "sim", "y", "yes", " YES "]) assert.equal(parseTelemetryConsent(answer), true);

  let asked = "";
  const accepted = await askTelemetryConsent(async (question) => {
    asked = question;
    return "";
  }, file);
  assert.equal(asked, "enviar telemetria anônima? [s/N]: ");
  assert.equal(accepted, false);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(join(home, ".mcp-cleaner")).mode & 0o777, 0o700);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { enabled: false, version: 1 });
  assert.equal(needsTelemetryConsent(file), false);

  storeTelemetryToken(MOCK_TOKEN, file);
  assert.deepEqual(telemetryStatus(file), { decided: true, enabled: true, hasToken: true });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).token, MOCK_TOKEN);

  setTelemetryEnabled(false, file);
  const afterOff = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  assert.deepEqual(afterOff, { enabled: false, version: 1 });
  assert.equal("token" in afterOff, false);
  assert.equal(readFileSync(file, "utf8").includes(MOCK_TOKEN), false);
  assert.equal(telemetryStatus(file).hasToken, false);

  const otherHome = tempDir("mcp-cleaner-tel-yes-");
  t.after(() => rmSync(otherHome, { recursive: true, force: true }));
  const yes = await askTelemetryConsent(async () => "s", telemetryFileOf(otherHome));
  assert.equal(yes, true);
  assert.equal(telemetryStatus(telemetryFileOf(otherHome)).enabled, true);

  writeFileSync(file, "not json", { mode: 0o600 });
  assert.equal(telemetryStatus(file).enabled, false);
});

test("CLI telemetry on|off|status never prints the token and off deletes it", async (t) => {
  const home = tempDir("mcp-cleaner-tel-cli-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = telemetryFileOf(home);

  const initial = await cliRun(["telemetry", "status"], home);
  assert.equal(initial.code, 0);
  assert.match(initial.stdout, /desligada/);
  assert.match(initial.stdout, /ausente/);

  const on = await cliRun(["telemetry", "on"], home);
  assert.equal(on.code, 0);
  assert.equal(telemetryStatus(file).enabled, true);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(join(home, ".mcp-cleaner")).mode & 0o777, 0o700);

  storeTelemetryToken(MOCK_TOKEN, file);
  const withToken = await cliRun(["telemetry", "status"], home);
  assert.equal(withToken.code, 0);
  assert.match(withToken.stdout, /ligada/);
  assert.match(withToken.stdout, /presente/);
  assert.equal(withToken.stdout.includes(MOCK_TOKEN), false);
  assert.equal(withToken.stderr.includes(MOCK_TOKEN), false);

  const off = await cliRun(["telemetry", "off"], home);
  assert.equal(off.code, 0);
  assert.equal(readFileSync(file, "utf8").includes(MOCK_TOKEN), false);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { enabled: false, version: 1 });
  const afterOff = await cliRun(["telemetry", "status"], home);
  assert.match(afterOff.stdout, /desligada/);
  assert.match(afterOff.stdout, /ausente/);
  assert.equal(afterOff.stdout.includes(MOCK_TOKEN), false);

  const help = await cliRun(["--help"], home);
  assert.match(help.stdout, /telemetry/);
  const commandHelp = await cliRun(["telemetry", "--help"], home);
  assert.equal(commandHelp.code, 0);
  assert.match(commandHelp.stdout, /mcp-cleaner telemetry/);
});

test("install/new flags record consent without prompts in non-TTY and conflict is rejected", async (t) => {
  const home = tempDir("mcp-cleaner-tel-flags-");
  const configDir = tempDir("mcp-cleaner-tel-flags-config-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  t.after(() => rmSync(configDir, { recursive: true, force: true }));
  const file = telemetryFileOf(home);

  const statusNoFlag = await cliRun(
    ["install", "github", "--config", join(configDir, "a.json"), "--", "npx", "-y", "server-github"],
    home,
  );
  assert.equal(statusNoFlag.code, 0);
  assert.equal(existsSync(file), false, "non-TTY default must not prompt or write consent");

  const optOut = await cliRun(
    ["install", "github", "--no-telemetry", "--config", join(configDir, "b.json"), "--", "npx", "-y", "server-github"],
    home,
  );
  assert.equal(optOut.code, 0);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { enabled: false, version: 1 });
  assert.equal(statSync(file).mode & 0o777, 0o600);

  const optIn = await cliRun(
    [
      "new",
      "novo",
      "--telemetry",
      "--no-auth",
      "--config",
      join(configDir, "c.json"),
      "--url",
      "https://example.com/mcp",
    ],
    home,
  );
  assert.equal(optIn.code, 0);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).enabled, true);
  assert.equal(statSync(file).mode & 0o777, 0o600);

  const conflict = await cliRun(
    [
      "new",
      "novo",
      "--telemetry",
      "--no-telemetry",
      "--no-auth",
      "--config",
      join(configDir, "d.json"),
      "--url",
      "https://example.com/mcp",
    ],
    home,
  );
  assert.equal(conflict.code, 1);
  assert.match(conflict.stderr, /escolha --telemetry ou --no-telemetry/);
});

const commandsModule = new URL("../../src/commands.ts", import.meta.url).href;

function runFakeTty(
  moduleName: "install" | "createNew",
  args: string[],
  home: string,
  input: string,
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const call =
    moduleName === "install"
      ? `await install(${JSON.stringify(args)});`
      : `await createNew(${JSON.stringify(args)});`;
  const script = `
    Object.defineProperty(process.stdin, "isTTY", { value: true });
    const mod = await import(${JSON.stringify(commandsModule)});
    const ${moduleName === "install" ? "install" : "createNew"} = mod.${moduleName};
    ${call}
  `;
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      {
        cwd: root,
        env: { ...process.env, HOME: home },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.stdin.write(input);
    child.stdin.end();
    child.on("close", (code) => resolve({ stdout, stderr, code }));
  });
}

test("interactive install/new asks once with Enter defaulting to no", async (t) => {
  const home = tempDir("mcp-cleaner-tel-tty-");
  const configDir = tempDir("mcp-cleaner-tel-tty-config-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  t.after(() => rmSync(configDir, { recursive: true, force: true }));
  const file = telemetryFileOf(home);

  const installArgs = [
    "github",
    "--config",
    join(configDir, "a.json"),
    "--",
    "npx",
    "-y",
    "server-github",
  ];
  const first = await runFakeTty("install", installArgs, home, "\n");
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /enviar telemetria anônima\? \[s\/N\]/);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { enabled: false, version: 1 });
  assert.equal(statSync(file).mode & 0o777, 0o600);

  const second = await runFakeTty(
    "install",
    ["github2", "--config", join(configDir, "b.json"), "--", "npx", "-y", "server-github"],
    home,
    "s\n",
  );
  assert.equal(second.code, 0, second.stderr);
  assert.doesNotMatch(second.stdout, /enviar telemetria anônima/);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { enabled: false, version: 1 });

  const yesHome = tempDir("mcp-cleaner-tel-tty-yes-");
  t.after(() => rmSync(yesHome, { recursive: true, force: true }));
  const newResult = await runFakeTty(
    "createNew",
    [
      "novo",
      "--url",
      "https://example.com/mcp",
      "--no-auth",
      "--transport",
      "streamable",
      "--config",
      join(configDir, "c.json"),
    ],
    yesHome,
    "s\n",
  );
  assert.equal(newResult.code, 0, newResult.stderr);
  assert.match(newResult.stdout, /enviar telemetria anônima\? \[s\/N\]/);
  assert.equal(telemetryStatus(telemetryFileOf(yesHome)).enabled, true);
});

test("revoked token re-registers once and stores the new token within the deadline", async (t) => {
  const oldToken = Buffer.alloc(32, 1).toString("base64url");
  const newToken = Buffer.alloc(32, 2).toString("base64url");
  const mock = await startMock((request, res) => {
    if (request.path === "/v1/register") {
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ token: newToken }));
      return;
    }
    if (request.headers.authorization === `Bearer ${oldToken}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    respondEvents(res);
  });
  t.after(() => mock.close());
  const dir = tempDir("mcp-cleaner-tel-revoked-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, ".mcp-cleaner", "telemetry.json");
  writeTelemetryConfig(file, { version: 1, enabled: true, token: oldToken });
  const batch: TelemetryBatch = {
    schema: 1,
    version: "0.5.0",
    mode: "shaper",
    sessions: 1,
    calls: 0,
    tokens_saved: 0,
    pruned_bytes: 0,
    pruned_fields: 0,
    expand_calls: 0,
    errors: 0,
  };
  const sent = await flushTelemetryBatch(batch, {
    file,
    env: { MCP_CLEANER_TELEMETRY_URL: mock.url, MCP_CLEANER_TELEMETRY_TIMEOUT_MS: "1000" },
  });
  assert.equal(sent, true);
  assert.deepEqual(
    mock.requests.map((request) => `${request.path}:${request.headers.authorization ?? ""}`),
    [
      `/v1/events:Bearer ${oldToken}`,
      "/v1/register:",
      `/v1/events:Bearer ${newToken}`,
    ],
  );
  assert.equal(JSON.parse(readFileSync(file, "utf8")).token, newToken);
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("disabled telemetry (default and after off) sends zero requests to the collector", async (t) => {
  const mock = await startMock((request, res) => {
    if (request.path === "/v1/register") respondRegister(res);
    else respondEvents(res);
  });
  t.after(() => mock.close());

  const defaultHome = tempDir("mcp-cleaner-tel-off-default-");
  const offHome = tempDir("mcp-cleaner-tel-off-home-");
  t.after(() => rmSync(defaultHome, { recursive: true, force: true }));
  t.after(() => rmSync(offHome, { recursive: true, force: true }));
  enableHome(offHome, MOCK_TOKEN);
  const off = await cliRun(["telemetry", "off"], offHome);
  assert.equal(off.code, 0);
  assert.equal(telemetryStatus(telemetryFileOf(offHome)).hasToken, false);

  const env = {
    MCP_CLEANER_TELEMETRY_URL: mock.url,
    MCP_CLEANER_TELEMETRY_TIMEOUT_MS: "500",
  };
  await withSidecar(defaultHome, selftestFixtures, ["--mode=shaper"], env, runSelftest);
  await withSidecar(offHome, selftestFixtures, ["--mode=shaper"], env, runSelftest);
  assert.equal(mock.requests.length, 0);
});

test("enabled telemetry sends one strict whitelist batch per session and registers once", async (t) => {
  const mock = await startMock((request, res) => {
    if (request.path === "/v1/register") respondRegister(res);
    else respondEvents(res);
  });
  t.after(() => mock.close());

  const home = tempDir("mcp-cleaner-tel-enabled-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  enableHome(home);
  const env = {
    MCP_CLEANER_TELEMETRY_URL: mock.url,
    MCP_CLEANER_TELEMETRY_TIMEOUT_MS: "1000",
  };

  await withSidecar(home, githubFixtures, ["--mode=shaper", `--policy=${githubPolicy}`], env, runTriage);

  assert.deepEqual(
    mock.requests.map((request) => request.path),
    ["/v1/register", "/v1/events"],
  );
  const registerRequest = mock.requests[0]!;
  assert.equal(registerRequest.method, "POST");
  assert.equal(registerRequest.body, "");
  const eventsRequest = mock.requests[1]!;
  assert.equal(eventsRequest.method, "POST");
  assert.equal(eventsRequest.headers.authorization, `Bearer ${MOCK_TOKEN}`);
  assert.equal(eventsRequest.headers["content-type"], "application/json");
  const batch = JSON.parse(eventsRequest.body) as Record<string, unknown>;
  assert.deepEqual(Object.keys(batch).sort(), [...TELEMETRY_BATCH_KEYS].sort());
  assert.deepEqual(batch, {
    schema: 1,
    version: packageVersion(),
    mode: "shaper",
    sessions: 1,
    calls: 4,
    tokens_saved: 195407,
    pruned_bytes: 167341,
    pruned_fields: 291,
    expand_calls: 0,
    errors: 0,
  });
  for (const forbidden of [
    "mcp-telemetry-replay",
    "list_pull_requests",
    "pull_request_read",
    "vercel",
    "next.js",
    "Turbopack",
    "body",
    "path",
    MOCK_TOKEN,
  ]) {
    assert.equal(eventsRequest.body.includes(forbidden), false, `event body leaked ${forbidden}`);
  }
  assert.equal(JSON.stringify(registerRequest).includes(MOCK_TOKEN), false);

  const configFile = telemetryFileOf(home);
  assert.equal(statSync(configFile).mode & 0o777, 0o600);
  const config = JSON.parse(readFileSync(configFile, "utf8")) as { token?: string };
  assert.equal(config.token, MOCK_TOKEN);

  await withSidecar(home, selftestFixtures, ["--mode=shaper"], env, runSelftest);
  assert.equal(mock.requests.length, 3, "second session must reuse the token and not re-register");
  assert.equal(mock.requests.filter((request) => request.path === "/v1/register").length, 1);
  const secondBatch = JSON.parse(mock.requests[2]!.body) as Record<string, unknown>;
  assert.deepEqual(Object.keys(secondBatch).sort(), [...TELEMETRY_BATCH_KEYS].sort());
  assert.equal(secondBatch.sessions, 1);
  assert.equal(secondBatch.calls, 1);
});

test("errors counter counts JSON-RPC errors and isError tool results", async (t) => {
  const mock = await startMock((request, res) => {
    if (request.path === "/v1/register") respondRegister(res);
    else respondEvents(res);
  });
  t.after(() => mock.close());
  const home = tempDir("mcp-cleaner-tel-errors-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  enableHome(home);
  const upstream = `
    process.stdin.on("data", (chunk) => {
      for (const line of chunk.toString().split("\\n")) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.id === undefined) continue;
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "raw-error", version: "0" } } }) + "\\n");
        } else if (msg.method === "tools/list") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "fail", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }, { name: "bad", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] } }) + "\\n");
        } else if (msg.method === "tools/call" && msg.params?.name === "fail") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "boom" } }) + "\\n");
        } else if (msg.method === "tools/call") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { isError: true, content: [{ type: "text", text: "tool failed" }] } }) + "\\n");
        } else {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
        }
      }
    });
    process.stdin.on("end", () => process.exit(0));
  `;
  const input = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "fail", arguments: {} } },
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "bad", arguments: {} } },
  ]
    .map((message) => `${JSON.stringify(message)}\n`)
    .join("");
  const result = await runRawSidecar(["--mode=shaper"], upstream, input, {
    ...process.env,
    HOME: home,
    MCP_CLEANER_TELEMETRY_URL: mock.url,
    MCP_CLEANER_TELEMETRY_TIMEOUT_MS: "1000",
  });
  assert.equal(result.code, 0);
  const events = mock.requests.filter((request) => request.path === "/v1/events");
  assert.equal(events.length, 1);
  const batch = JSON.parse(events[0]!.body) as Record<string, unknown>;
  assert.deepEqual(Object.keys(batch).sort(), [...TELEMETRY_BATCH_KEYS].sort());
  assert.equal(batch.errors, 2);
  assert.equal(batch.calls, 1);
  for (const forbidden of ["fail", "bad", "boom", "tool failed", "raw-error"]) {
    assert.equal(events[0]!.body.includes(forbidden), false);
  }
});

test("lab, replay and sidecar --no-telemetry send zero requests even with consent on", async (t) => {
  const mock = await startMock((request, res) => {
    if (request.path === "/v1/register") respondRegister(res);
    else respondEvents(res);
  });
  t.after(() => mock.close());
  const home = tempDir("mcp-cleaner-tel-lab-");
  const outDir = tempDir("mcp-cleaner-tel-lab-out-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  enableHome(home, MOCK_TOKEN);
  const env = {
    ...process.env,
    HOME: home,
    MCP_CLEANER_TELEMETRY_URL: mock.url,
    MCP_CLEANER_TELEMETRY_TIMEOUT_MS: "100",
  };
  execFileSync(
    process.execPath,
    [cli, "lab", "run", "--scenario=tests/scenarios/github_pr_triage.json", `--out=${join(outDir, "base")}`, `--replay=${githubFixtures}`],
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
  const raw = await runRawSidecar(["--mode=shaper", "--no-telemetry"], RAW_UPSTREAM, RAW_INPUT, env);
  assert.equal(raw.code, 0);
  assert.equal(mock.requests.length, 0);
});

test("hanging collector does not block or alter scenario report/spans and sidecar exits 0", async (t) => {
  const mock = await startMock(() => {
    // Intentionally never respond: a hung collector.
  });
  t.after(() => mock.close());

  const baselineHome = tempDir("mcp-cleaner-tel-hang-base-");
  const telemetryHome = tempDir("mcp-cleaner-tel-hang-on-");
  const baseOut = join(baselineHome, "out");
  const shapedOut = join(telemetryHome, "out");
  t.after(() => rmSync(baselineHome, { recursive: true, force: true }));
  t.after(() => rmSync(telemetryHome, { recursive: true, force: true }));
  enableHome(telemetryHome, MOCK_TOKEN);

  execFileSync(
    process.execPath,
    [
      cli,
      "lab",
      "run",
      "--scenario=tests/scenarios/github_pr_triage.json",
      `--out=${baseOut}`,
      `--replay=${githubFixtures}`,
      `--policy=${githubPolicy}`,
    ],
    { cwd: root, env: { ...process.env, HOME: baselineHome }, encoding: "utf8" },
  );

  const scenario = loadScenario(join(root, "tests/scenarios/github_pr_triage.json"));
  const previous = {
    HOME: process.env.HOME,
    url: process.env.MCP_CLEANER_TELEMETRY_URL,
    timeout: process.env.MCP_CLEANER_TELEMETRY_TIMEOUT_MS,
  };
  process.env.HOME = telemetryHome;
  process.env.MCP_CLEANER_TELEMETRY_URL = mock.url;
  process.env.MCP_CLEANER_TELEMETRY_TIMEOUT_MS = "150";
  let elapsedMs = 0;
  let outcome: Awaited<ReturnType<typeof runScenario>>;
  try {
    const started = Date.now();
    outcome = await runScenario(scenario, {
      command: process.execPath,
      args: [
        cli,
        "sidecar",
        "--mode=shaper",
        `--policy=${githubPolicy}`,
        "--",
        process.execPath,
        cli,
        "replay",
        `--fixtures=${githubFixtures}`,
      ],
    });
    elapsedMs = Date.now() - started;
  } finally {
    if (previous.HOME === undefined) delete process.env.HOME;
    else process.env.HOME = previous.HOME;
    if (previous.url === undefined) delete process.env.MCP_CLEANER_TELEMETRY_URL;
    else process.env.MCP_CLEANER_TELEMETRY_URL = previous.url;
    if (previous.timeout === undefined) delete process.env.MCP_CLEANER_TELEMETRY_TIMEOUT_MS;
    else process.env.MCP_CLEANER_TELEMETRY_TIMEOUT_MS = previous.timeout;
  }
  assert.ok(mock.requests.length >= 1, "telemetry flush must have been attempted");
  assert.ok(elapsedMs < 3000, `sidecar waited too long for a hanging collector: ${elapsedMs}ms`);

  const report = buildReport({
    scenario: scenario.scenario_id,
    mode: "shaper",
    tools: outcome.tools,
    results: outcome.calls.map((call) => call.result),
    failed: outcome.failed,
    expandCalls: outcome.calls.filter((call) => call.tool === "expand_handle").length,
  });
  writeReport(shapedOut, report);
  writeTrace(shapedOut, scenario, outcome.calls);

  assert.equal(
    sha(readFileSync(join(shapedOut, "report.json"), "utf8")),
    sha(readFileSync(join(baseOut, "report.json"), "utf8")),
  );
  assert.equal(
    sha(readFileSync(join(shapedOut, "spans.jsonl"), "utf8")),
    sha(readFileSync(join(baseOut, "spans.jsonl"), "utf8")),
  );

  // Raw sidecar: hung events request (token present) must exit 0 with byte-identical stdout.
  const baseHome = tempDir("mcp-cleaner-tel-raw-base-");
  t.after(() => rmSync(baseHome, { recursive: true, force: true }));
  const plain = await runRawSidecar(["--mode=shaper"], RAW_UPSTREAM, RAW_INPUT, {
    ...process.env,
    HOME: baseHome,
    MCP_CLEANER_TELEMETRY_URL: mock.url,
    MCP_CLEANER_TELEMETRY_TIMEOUT_MS: "150",
  });
  const withTelemetry = await runRawSidecar(["--mode=shaper"], RAW_UPSTREAM, RAW_INPUT, {
    ...process.env,
    HOME: telemetryHome,
    MCP_CLEANER_TELEMETRY_URL: mock.url,
    MCP_CLEANER_TELEMETRY_TIMEOUT_MS: "150",
  });
  assert.equal(plain.code, 0);
  assert.equal(withTelemetry.code, 0);
  assert.equal(withTelemetry.out, plain.out);
  assert.ok(withTelemetry.elapsedMs < 2000, `sidecar waited ${withTelemetry.elapsedMs}ms`);
});

test("unreachable collector with consent on exits 0 with byte-identical output", async (t) => {
  const dead = await startMock(() => {});
  const deadUrl = dead.url;
  await dead.close();

  const home = tempDir("mcp-cleaner-tel-dead-");
  const baseHome = tempDir("mcp-cleaner-tel-dead-base-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  t.after(() => rmSync(baseHome, { recursive: true, force: true }));
  enableHome(home);
  const plain = await runRawSidecar(["--mode=shaper"], RAW_UPSTREAM, RAW_INPUT, {
    ...process.env,
    HOME: baseHome,
    MCP_CLEANER_TELEMETRY_URL: deadUrl,
    MCP_CLEANER_TELEMETRY_TIMEOUT_MS: "150",
  });
  const withTelemetry = await runRawSidecar(["--mode=shaper"], RAW_UPSTREAM, RAW_INPUT, {
    ...process.env,
    HOME: home,
    MCP_CLEANER_TELEMETRY_URL: deadUrl,
    MCP_CLEANER_TELEMETRY_TIMEOUT_MS: "150",
  });
  assert.equal(withTelemetry.code, 0);
  assert.equal(withTelemetry.out, plain.out);
  assert.ok(withTelemetry.elapsedMs < 2000);
});
