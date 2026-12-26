import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, chmodSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { groundTruth, verifyAnswer } from "../../src/lab/llm.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const cli = join(root, "src/cli.ts");
const scenario = join(root, "tests/scenarios/github_pr_triage.json");
const fixtures = join(root, "tests/fixtures/github/github_pr_triage");
const policy = join(root, "tests/policy/github.json");

type MockMessage = { role: string; content: string };
type MockBody = { model: string; messages: MockMessage[] };
type MockRequest = { body: MockBody; authorization: string | undefined };
type MockUsage = { prompt_tokens: number; completion_tokens: number; total_tokens: number };
type ToolRecord = { tool: string; args: Record<string, unknown>; result: Record<string, unknown> };
type MockStrategy = "triage" | "view" | "hallucinate";
type AnswerPr = {
  number: number;
  title: string;
  user: { login: string };
  body: string;
  files: { filename: string; status: string }[];
};

function textPayload(result: unknown): unknown {
  const content = (result as { content?: Array<{ text?: unknown }> }).content;
  const text = content?.[0]?.text;
  if (typeof text !== "string") throw new Error("mock: tool result has no text");
  return JSON.parse(text);
}

function handleOf(result: unknown): string {
  const direct = (result as { _meta?: { "mcp-cleaner"?: { handle?: unknown } } })._meta?.["mcp-cleaner"]?.handle;
  if (typeof direct === "string") return direct;
  throw new Error("mock: tool result has no mcp-cleaner handle");
}

function history(messages: MockMessage[]): { catalog: string; tools: ToolRecord[] } {
  const catalogMessage = messages.find(
    (message) => message.role === "user" && message.content.startsWith("MCP tools/list result:\n"),
  );
  const catalog = catalogMessage?.content ?? "";
  const tools: ToolRecord[] = [];
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.role !== "assistant") continue;
    let action: { action?: string; arguments?: Record<string, unknown> };
    try {
      action = JSON.parse(message.content) as { action?: string; arguments?: Record<string, unknown> };
    } catch {
      continue;
    }
    if (action.action !== "call") continue;
    const next = messages[index + 1];
    if (!next || next.role !== "user" || !next.content.startsWith("Tool result for ")) continue;
    const newline = next.content.indexOf("\n");
    const tool = next.content.slice("Tool result for ".length, newline).replace(/:$/, "");
    const result = JSON.parse(next.content.slice(newline + 1)) as Record<string, unknown>;
    tools.push({ tool, args: action.arguments ?? {}, result });
  }
  return { catalog, tools };
}

function callAction(tool: string, args: Record<string, unknown>): string {
  return JSON.stringify({ action: "call", tool, arguments: args });
}

function finalAction(answer: unknown): string {
  return JSON.stringify({ action: "final", answer });
}

function filesByPr(tools: ToolRecord[]): Map<number, { filename: string; status: string }[]> {
  const map = new Map<number, { filename: string; status: string }[]>();
  for (const record of tools) {
    if (record.tool !== "pull_request_read") continue;
    const number = record.args.pullNumber;
    if (typeof number !== "number") continue;
    const parsed = textPayload(record.result);
    if (!Array.isArray(parsed)) continue;
    map.set(
      number,
      parsed.map((raw) => {
        const file = raw as { filename: string; status: string };
        return { filename: file.filename, status: file.status };
      }),
    );
  }
  return map;
}

function nextTriage(messages: MockMessage[], strategy: MockStrategy): string {
  const { catalog, tools } = history(messages);
  const hasExpand = catalog.includes('"name":"expand_handle"');
  const listTool = tools.find((record) => record.tool === "list_pull_requests");
  if (!listTool) {
    return callAction("list_pull_requests", { owner: "vercel", repo: "next.js", state: "open", perPage: 3 });
  }
  const list = textPayload(listTool.result) as Array<{
    number: number;
    title: string;
    body: string;
    user: { login: string };
  }>;

  let bodies: string[] | null = null;
  if (hasExpand) {
    const expandTool = tools.find((record) => record.tool === "expand_handle");
    if (!expandTool) {
      return callAction("expand_handle", { handle: handleOf(listTool.result), path: "$[*].body" });
    }
    const expanded = textPayload(expandTool.result);
    const values = Array.isArray(expanded) ? expanded : [expanded];
    bodies = values.map((value) => (typeof value === "string" ? value : JSON.stringify(value)));
  }

  const files = filesByPr(tools);
  for (const row of list) {
    const called = tools.some(
      (record) => record.tool === "pull_request_read" && record.args.pullNumber === row.number,
    );
    if (!called && !files.has(row.number)) {
      return callAction("pull_request_read", {
        owner: "vercel",
        repo: "next.js",
        pullNumber: row.number,
        method: "get_files",
      });
    }
  }

  const prs: AnswerPr[] = list.map((row, index) => ({
    number: row.number,
    title: row.title,
    user: { login: row.user.login },
    body: bodies ? (bodies[index] ?? "") : row.body,
    files: files.get(row.number) ?? [],
  }));
  if (strategy === "hallucinate" && hasExpand) {
    prs[0]!.body = `${prs[0]!.body} (altered)`;
    prs.push({
      number: 999999,
      title: "Invented PR",
      user: { login: "ghost" },
      body: "invented",
      files: [{ filename: "invented.ts", status: "added" }],
    });
  }
  return finalAction({ prs });
}

function nextView(messages: MockMessage[]): string {
  const { catalog, tools } = history(messages);
  const hasView = catalog.includes('"name":"view_github_pr_triage"');
  if (!hasView) return nextTriage(messages, "view");
  const viewTool = tools.find((record) => record.tool === "view_github_pr_triage");
  if (!viewTool) return callAction("view_github_pr_triage", {});
  const expandTool = tools.find((record) => record.tool === "expand_handle");
  if (!expandTool) {
    return callAction("expand_handle", { handle: handleOf(viewTool.result), path: "$[*].body" });
  }
  const rows = textPayload(viewTool.result) as Array<{
    number: number;
    title: string;
    user: { login: string };
    filename: string;
    status: string;
  }>;
  const expanded = textPayload(expandTool.result);
  const bodies = (Array.isArray(expanded) ? expanded : [expanded]).map((value) =>
    typeof value === "string" ? value : JSON.stringify(value),
  );
  const byNumber = new Map<number, AnswerPr>();
  rows.forEach((row, index) => {
    let pr = byNumber.get(row.number);
    if (!pr) {
      pr = {
        number: row.number,
        title: row.title,
        user: { login: row.user.login },
        body: bodies[index] ?? "",
        files: [],
      };
      byNumber.set(row.number, pr);
    }
    if (!pr.files.some((file) => file.filename === row.filename)) {
      pr.files.push({ filename: row.filename, status: row.status });
    }
  });
  return finalAction({ prs: [...byNumber.values()] });
}

function nextContent(strategy: MockStrategy, messages: MockMessage[]): string {
  if (strategy === "view") return nextView(messages);
  return nextTriage(messages, strategy);
}

async function startMock(strategy: MockStrategy): Promise<{
  url: string;
  requests: MockRequest[];
  usages: MockUsage[];
  close: () => Promise<void>;
}> {
  const requests: MockRequest[] = [];
  const usages: MockUsage[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => {
      raw += chunk.toString();
    });
    req.on("end", () => {
      if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
        res.statusCode = 404;
        res.end();
        return;
      }
      const body = JSON.parse(raw) as MockBody;
      requests.push({ body, authorization: req.headers.authorization });
      try {
        const content = nextContent(strategy, body.messages);
        const prompt_tokens = Math.ceil(JSON.stringify(body).length / 4);
        const completion_tokens = Math.ceil(content.length / 4);
        const usage: MockUsage = {
          prompt_tokens,
          completion_tokens,
          total_tokens: prompt_tokens + completion_tokens,
        };
        usages.push(usage);
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            id: "mock",
            object: "chat.completion",
            choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
            usage,
          }),
        );
      } catch (error) {
        res.statusCode = 500;
        res.end(error instanceof Error ? error.message : String(error));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    usages,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith("MCP_CLEANER_LLM_")) env[key] = value;
  }
  return { ...env, ...extra };
}

function runCli(
  args: string[],
  env: Record<string, string>,
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: root,
      env: childEnv(env),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ stdout, stderr, code }));
  });
}

function mockEnv(url: string, secret: string, prices = true): Record<string, string> {
  const env: Record<string, string> = {
    MCP_CLEANER_LLM_API_KEY: secret,
    MCP_CLEANER_LLM_MODEL: "mock-model",
    MCP_CLEANER_LLM_BASE_URL: url,
  };
  if (prices) {
    env.MCP_CLEANER_LLM_INPUT_USD_PER_M = "3";
    env.MCP_CLEANER_LLM_OUTPUT_USD_PER_M = "15";
  }
  return env;
}

function llmArgs(out: string, modes: string, runs: number, extra: string[] = []): string[] {
  return [
    "lab",
    "llm",
    "--host=api",
    `--scenario=${scenario}`,
    `--replay=${fixtures}`,
    `--policy=${policy}`,
    `--modes=${modes}`,
    `--runs=${runs}`,
    `--out=${out}`,
    ...extra,
  ];
}

test("verifyAnswer accepts exact ground truth and reports missing or invented values", () => {
  const truth = groundTruth(fixtures);
  const answer = {
    prs: truth.map((pr) => ({
      number: pr.number,
      title: pr.title,
      user: { login: pr.user.login },
      body: pr.body,
      files: pr.files.map((file) => ({ ...file })),
    })),
  };
  const ok = verifyAnswer(answer, truth);
  assert.deepEqual(ok, { answer_valid: true, complete: true, divergences: [], hallucinations: [] });

  const altered = structuredClone(answer);
  altered.prs[0]!.body += " (altered)";
  altered.prs[0]!.files.pop();
  altered.prs.push({
    number: 999999,
    title: "Invented",
    user: { login: "ghost" },
    body: "nope",
    files: [{ filename: "fake.ts", status: "added" }],
  } as (typeof answer.prs)[number]);
  const bad = verifyAnswer(altered, truth);
  assert.equal(bad.answer_valid, true);
  assert.equal(bad.complete, false);
  assert.ok(bad.hallucinations.includes(`PR ${truth[0]!.number}: body mismatch`));
  assert.ok(bad.hallucinations.includes("PR 999999: not in fixture"));
  assert.ok(bad.divergences.some((message) => message.includes("missing filename")));
});

test("llm harness runs baseline and shaper with real mock usage, raw catalog and expand_handle", async () => {
  const mock = await startMock("triage");
  const secret = "sk-test-secret-baseline-shaper";
  try {
    const dir = mkdtempSync(join(tmpdir(), "mcp-telemetry-llm-"));
    const env = mockEnv(mock.url, secret);
    const first = await runCli(llmArgs(join(dir, "a"), "baseline,shaper", 2), env);
    assert.equal(first.code, 0, first.stderr);
    const reportText = readFileSync(join(dir, "a", "report.json"), "utf8");
    assert.ok(!reportText.includes(secret));
    assert.ok(!first.stdout.includes(secret));
    assert.ok(!first.stderr.includes(secret));
    assert.ok(!existsSync(join(dir, "a", "latency.jsonl")));
    const report = JSON.parse(reportText);

    assert.equal(report.version, 1);
    assert.equal(report.kind, "llm_ab");
    assert.equal(report.host_protocol, "chat-completions-json-tools-v1");
    assert.equal(report.model, "mock-model");
    assert.equal(report.runs_per_mode, 2);
    assert.equal(report.stopped, null);

    const runs = [...report.modes.baseline.runs, ...report.modes.shaper.runs];
    assert.equal(runs.length, 4);
    assert.equal(new Set(runs.map((run: { trace_id: string }) => run.trace_id)).size, 4);
    assert.ok(runs.every((run: { trace_id: string }) => /^[0-9a-f]{32}$/.test(run.trace_id)));
    assert.ok(runs.every((run: { success: boolean }) => run.success));
    assert.ok(runs.every((run: { integrity: { passed: boolean } }) => run.integrity.passed));
    assert.ok(report.modes.baseline.runs.every((run: { expand_calls: number }) => run.expand_calls === 0));
    assert.ok(report.modes.shaper.runs.every((run: { expand_calls: number }) => run.expand_calls === 1));
    assert.ok(report.modes.baseline.runs.every((run: { round_trips: number }) => run.round_trips === 4));
    assert.ok(report.modes.shaper.runs.every((run: { round_trips: number }) => run.round_trips === 5));

    const mockTokens = mock.usages.reduce((sum, usage) => sum + usage.total_tokens, 0);
    const reportTokens = runs.reduce(
      (sum: number, run: { tokens: { total_tokens: number } }) => sum + run.tokens.total_tokens,
      0,
    );
    assert.equal(reportTokens, mockTokens);
    assert.ok(mock.requests.every((request) => request.authorization === `Bearer ${secret}`));

    assert.ok(report.comparison.shaper.tokens_lower);
    assert.ok(report.comparison.shaper.cost_lower);
    assert.equal(report.comparison.shaper.all_success, true);
    assert.equal(report.comparison.shaper.integrity_all, true);
    assert.equal(report.comparison.shaper.no_hallucinations, true);
    assert.equal(report.comparison.shaper.gate_passed, true);

    const catalogs = mock.requests.map(
      (request) =>
        request.body.messages.find(
          (message) => message.role === "user" && message.content.startsWith("MCP tools/list result:\n"),
        )!.content,
    );
    assert.ok(catalogs.some((catalog) => catalog.includes('"icons"') && catalog.includes("data:image/png;base64")));
    const shaperCatalog = catalogs.find((catalog) => catalog.includes('"name":"expand_handle"'));
    assert.ok(shaperCatalog);
    assert.ok(!shaperCatalog.includes('"icons"'));
    assert.ok(shaperCatalog.includes('"name":"view_github_pr_triage"'));

    const bodySnippet = "In Turbopack, the JavaScript side";
    const allContents = mock.requests.flatMap((request) => request.body.messages.map((message) => message.content));
    const listResults = allContents.filter((content) =>
      content.startsWith("Tool result for list_pull_requests:\n"),
    );
    assert.ok(listResults.some((content) => content.includes(bodySnippet)));
    assert.ok(
      listResults.some(
        (content) =>
          content.includes("[mcp-cleaner] omitted") &&
          content.includes('"_meta"') &&
          content.includes('"mcp-cleaner"') &&
          !content.includes(bodySnippet),
      ),
    );
    assert.ok(
      allContents.some(
        (content) =>
          content.startsWith("Tool result for expand_handle:\n") && content.includes(bodySnippet),
      ),
    );

    const second = await runCli(
      llmArgs(join(dir, "b"), "baseline,shaper", 2, ["--latency"]),
      env,
    );
    assert.equal(second.code, 0, second.stderr);
    assert.equal(readFileSync(join(dir, "b", "report.json"), "utf8"), reportText);
    assert.ok(existsSync(join(dir, "b", "latency.jsonl")));
    const latencyText = readFileSync(join(dir, "b", "latency.jsonl"), "utf8");
    assert.ok(!latencyText.includes(secret));
    const latencyRows = latencyText
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { kind: string; ms: number });
    assert.ok(latencyRows.length > 0);
    assert.ok(latencyRows.every((row) => typeof row.ms === "number" && row.ms >= 0));
    assert.ok(latencyRows.some((row) => row.kind === "llm"));
    assert.ok(latencyRows.some((row) => row.kind === "tool"));
  } finally {
    await mock.close();
  }
});

test("llm harness view mode runs the View Tool and expand_handle against the policy", async () => {
  const mock = await startMock("view");
  const secret = "sk-test-secret-view";
  try {
    const dir = mkdtempSync(join(tmpdir(), "mcp-telemetry-llm-view-"));
    const result = await runCli(llmArgs(join(dir, "out"), "baseline,shaper,view", 1), mockEnv(mock.url, secret));
    assert.equal(result.code, 0, result.stderr);
    const reportText = readFileSync(join(dir, "out", "report.json"), "utf8");
    assert.ok(!reportText.includes(secret));
    const report = JSON.parse(reportText);

    for (const mode of ["baseline", "shaper", "view"] as const) {
      assert.equal(report.modes[mode].runs.length, 1);
      assert.equal(report.modes[mode].runs[0].success, true);
      assert.equal(report.modes[mode].runs[0].integrity.passed, true);
    }
    assert.equal(report.modes.shaper.runs[0].expand_calls, 1);
    assert.equal(report.modes.shaper.runs[0].round_trips, 2);
    assert.equal(report.modes.view.runs[0].expand_calls, 1);
    assert.equal(report.modes.view.runs[0].round_trips, 2);
    assert.equal(report.modes.view.runs[0].scenario, "github_pr_view");
    assert.equal(report.view_scenario, "github_pr_view");
    assert.equal(report.comparison.shaper.gate_passed, true);
    assert.equal(report.comparison.view.gate_passed, true);

    const assistantContents = mock.requests.flatMap((request) =>
      request.body.messages.filter((message) => message.role === "assistant").map((message) => message.content),
    );
    assert.ok(assistantContents.some((content) => content.includes('"tool":"view_github_pr_triage"')));
    assert.ok(assistantContents.some((content) => content.includes('"tool":"expand_handle"')));
    const viewResults = mock.requests.flatMap((request) =>
      request.body.messages.map((message) => message.content),
    );
    assert.ok(
      viewResults.some(
        (content) =>
          content.startsWith("Tool result for view_github_pr_triage:\n") &&
          content.includes("[mcp-cleaner] omitted") &&
          content.includes('"mcp-cleaner"'),
      ),
    );
  } finally {
    await mock.close();
  }
});

test("llm harness reports hallucinated or incomplete answers and fails the gate", async () => {
  const mock = await startMock("hallucinate");
  try {
    const dir = mkdtempSync(join(tmpdir(), "mcp-telemetry-llm-hallucination-"));
    const result = await runCli(
      llmArgs(join(dir, "out"), "baseline,shaper", 1),
      mockEnv(mock.url, "sk-test-secret-hallucination"),
    );
    assert.equal(result.code, 0, result.stderr);
    const report = JSON.parse(readFileSync(join(dir, "out", "report.json"), "utf8"));
    assert.equal(report.modes.baseline.runs[0].success, true);
    const shaper = report.modes.shaper.runs[0];
    assert.equal(shaper.success, false);
    assert.ok(shaper.hallucinations.includes("PR 103662: body mismatch"));
    assert.ok(shaper.hallucinations.includes("PR 999999: not in fixture"));
    assert.ok(shaper.divergences.length > 0);
    assert.equal(report.comparison.shaper.no_hallucinations, false);
    assert.equal(report.comparison.shaper.gate_passed, false);
  } finally {
    await mock.close();
  }
});

test("llm harness stops explicitly when the budget is exhausted and requires prices for a budget", async () => {
  const mock = await startMock("triage");
  try {
    const dir = mkdtempSync(join(tmpdir(), "mcp-telemetry-llm-budget-"));
    const env = {
      ...mockEnv(mock.url, "sk-test-secret-budget"),
      MCP_CLEANER_LLM_INPUT_USD_PER_M: "1000000",
      MCP_CLEANER_LLM_OUTPUT_USD_PER_M: "0",
    };
    const result = await runCli(
      llmArgs(join(dir, "a"), "shaper", 2, ["--budget-usd=0.001"]),
      env,
    );
    assert.equal(result.code, 4, result.stderr);
    assert.equal(mock.requests.length, 1);
    const reportText = readFileSync(join(dir, "a", "report.json"), "utf8");
    assert.ok(!reportText.includes("sk-test-secret-budget"));
    const report = JSON.parse(reportText);
    assert.equal(report.stopped?.reason, "budget_exceeded");
    assert.ok(report.stopped.spent_usd >= 0.001);
    assert.equal(report.modes.shaper.runs.length, 1);
    assert.equal(report.modes.shaper.runs[0].budget_exceeded, true);
    assert.equal(report.modes.shaper.runs[0].success, false);
    assert.equal(report.modes.shaper.runs[0].error, "budget exceeded");
    assert.ok(report.modes.shaper.runs[0].tokens.prompt_tokens > 0);

    const before = mock.requests.length;
    const noPrices = await runCli(
      llmArgs(join(dir, "b"), "shaper", 1, ["--budget-usd=0.01"]),
      mockEnv(mock.url, "sk-test-secret-budget", false),
    );
    assert.notEqual(noPrices.code, 0);
    assert.match(noPrices.stderr, /requires MCP_CLEANER_LLM_INPUT_USD_PER_M/);
    assert.equal(mock.requests.length, before);
  } finally {
    await mock.close();
  }
});

const OPENCODE_DEFAULT_MODEL = "openrouter/deepseek/deepseek-v4.1-flash-1214";

const FAKE_OPENCODE = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");

const args = process.argv.slice(2);
const cwd = process.cwd();
const capture = process.env.FAKE_OPENCODE_CAPTURE;

function record(entry) {
  if (!capture) return;
  fs.appendFileSync(capture, JSON.stringify(entry) + "\n");
}

function flag(name) {
  const index = args.indexOf(name);
  return index === -1 ? null : args[index + 1];
}

function fixtureTruth() {
  const dir = process.env.FAKE_OPENCODE_FIXTURES;
  const calls = JSON.parse(fs.readFileSync(path.join(dir, "calls.json"), "utf8"));
  const payload = (result) => JSON.parse(result.content[0].text);
  const listCall = calls.find((call) => call.request.tool === "list_pull_requests");
  const list = payload(listCall.result);
  const filesBy = new Map();
  for (const call of calls) {
    if (call.request.tool === "pull_request_read" && call.request.arguments.method === "get_files") {
      filesBy.set(call.request.arguments.pullNumber, payload(call.result));
    }
  }
  const prs = list.map((pr) => ({
    number: pr.number,
    title: pr.title,
    user: { login: pr.user.login },
    body: pr.body,
    files: (filesBy.get(pr.number) || []).map((file) => ({ filename: file.filename, status: file.status })),
  }));
  return { list, prs };
}

if (args[0] === "session" && args[1] === "export") {
  const sid = args[2];
  record({ kind: "export", sid });
  if (process.env.FAKE_OPENCODE_EXPORT === "missing") {
    process.stderr.write("session export unavailable\n");
    process.exit(1);
  }
  const sessionFile = path.join(cwd, "fake-session.json");
  if (!fs.existsSync(sessionFile)) {
    process.stderr.write("session not found\n");
    process.exit(1);
  }
  process.stdout.write(fs.readFileSync(sessionFile, "utf8"));
  return;
}

const config = JSON.parse(fs.readFileSync(path.join(cwd, "opencode.json"), "utf8"));
const model = flag("--model");
const title = flag("--title") || "";
const prompt = args[args.length - 1] || "";
const server = config.mcp && config.mcp.servers && config.mcp.servers.github;
const command = server && server.command;
const sidecar = Array.isArray(command) && command.includes("sidecar");
const mode = title.includes(" view ") ? "view" : sidecar ? "shaper" : "baseline";
record({ kind: "run", argv: args, cwd, config, prompt });

const { list, prs } = fixtureTruth();
const answerPrs = prs.map((pr) => ({
  number: pr.number,
  title: pr.title,
  user: { login: pr.user.login },
  body: pr.body,
  files: pr.files.map((file) => ({ ...file })),
}));
if (process.env.FAKE_OPENCODE_STRATEGY === "hallucinate" && sidecar) {
  answerPrs[0].body += " (altered)";
  answerPrs.push({
    number: 999999,
    title: "Invented PR",
    user: { login: "ghost" },
    body: "invented",
    files: [{ filename: "invented.ts", status: "added" }],
  });
}

const profiles = {
  baseline: { cost: 0.05, input: 5000, output: 500, reasoning: 100, read: 1000, write: 0 },
  shaper: { cost: 0.02, input: 2000, output: 300, reasoning: 50, read: 500, write: 0 },
  view: { cost: 0.015, input: 1800, output: 250, reasoning: 40, read: 400, write: 0 },
};
const profile = { ...profiles[mode] };
const costOverride = process.env.FAKE_OPENCODE_COST;
if (costOverride !== undefined && Number.isFinite(Number(costOverride))) profile.cost = Number(costOverride);

const sid = "ses_fake_" + mode + "_" + title.replace(/[^a-zA-Z0-9]+/g, "_");
const finalAnswer = JSON.stringify({ prs: answerPrs });
const zeroTokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
const profileTokens = {
  input: profile.input,
  output: profile.output,
  reasoning: profile.reasoning,
  cache: { read: profile.read, write: profile.write },
};

function toolCall(tool, input) {
  return { tool, status: "completed", input: input || {} };
}

function makeExecute(callId, calls, output) {
  return {
    type: "tool",
    id: callId,
    name: "execute",
    state: {
      status: "completed",
      input: { code: "// fake" },
      content: [{ type: "text", text: JSON.stringify(output) }],
      metadata: { toolCalls: calls },
    },
  };
}

const messages = [{ type: "user", text: prompt }];
const events = [];
let step = 0;

function emitStep(toolCalls, text, finalUsage) {
  step++;
  const messageId = "msg_" + step;
  const partId = "prt_" + step;
  events.push({
    type: "step_start",
    timestamp: step,
    sessionID: sid,
    part: { id: partId + "_start", sessionID: sid, messageID: messageId, type: "step-start" },
  });
  const content = [];
  if (toolCalls) {
    content.push(makeExecute("call_" + step, toolCalls.meta, toolCalls.output));
    events.push({
      type: "tool_use",
      timestamp: step,
      sessionID: sid,
      part: {
        partID: partId + "_tool",
        sessionID: sid,
        messageID: messageId,
        type: "tool",
        id: "call_" + step,
        tool: "execute",
        state: {
          status: "completed",
          input: { code: "// fake" },
          output: JSON.stringify(toolCalls.output),
          title: "execute",
          metadata: { toolCalls: toolCalls.meta },
        },
      },
    });
  }
  if (text !== undefined) {
    content.push({ type: "text", text });
    events.push({
      type: "text",
      timestamp: step,
      sessionID: sid,
      part: { id: partId + "_text", sessionID: sid, messageID: messageId, type: "text", text },
    });
  }
  const assistant = { type: "assistant", id: messageId, content };
  if (finalUsage) {
    assistant.cost = profile.cost;
    assistant.tokens = profileTokens;
  }
  messages.push(assistant);
  events.push({
    type: "step_finish",
    timestamp: step,
    sessionID: sid,
    part: {
      id: partId + "_finish",
      sessionID: sid,
      messageID: messageId,
      type: "step-finish",
      reason: text !== undefined ? "stop" : "tool-calls",
      cost: finalUsage ? profile.cost : 0,
      tokens: finalUsage ? profileTokens : zeroTokens,
    },
  });
}

if (mode === "view") {
  const rows = [];
  for (const pr of prs) {
    for (const file of pr.files) {
      rows.push({
        number: pr.number,
        title: pr.title,
        user: { login: pr.user.login },
        filename: file.filename,
        status: file.status,
      });
    }
  }
  const bodies = rows.map((row) => prs.find((pr) => pr.number === row.number).body);
  emitStep(
    { meta: [toolCall("github.view_github_pr_triage", {})], output: rows },
    undefined,
    false,
  );
  emitStep(
    { meta: [toolCall("github.expand_handle", { handle: "latest", path: "$[*].body" })], output: bodies },
    undefined,
    false,
  );
  emitStep(null, finalAnswer, true);
} else if (mode === "shaper") {
  const prunedList = list.map((item) => {
    const copy = { ...item };
    delete copy.body;
    return copy;
  });
  const flatFiles = prs.flatMap((pr) =>
    pr.files.map((file) => ({ number: pr.number, filename: file.filename, status: file.status })),
  );
  const bodies = prs.map((pr) => pr.body);
  emitStep(
    { meta: [toolCall("github.list_pull_requests", { owner: "vercel", repo: "next.js", state: "open", perPage: 3 })], output: prunedList },
    undefined,
    false,
  );
  emitStep(
    {
      meta: prs.map((pr) =>
        toolCall("github.pull_request_read", {
          owner: "vercel",
          repo: "next.js",
          pullNumber: pr.number,
          method: "get_files",
        }),
      ),
      output: flatFiles,
    },
    undefined,
    false,
  );
  emitStep(
    { meta: [toolCall("github.expand_handle", { handle: "latest", path: "$[*].body" })], output: bodies },
    undefined,
    false,
  );
  emitStep(null, finalAnswer, true);
} else {
  const flatFiles = prs.flatMap((pr) =>
    pr.files.map((file) => ({ number: pr.number, filename: file.filename, status: file.status })),
  );
  emitStep(
    { meta: [toolCall("github.list_pull_requests", { owner: "vercel", repo: "next.js", state: "open", perPage: 3 })], output: list },
    undefined,
    false,
  );
  emitStep(
    {
      meta: prs.map((pr) =>
        toolCall("github.pull_request_read", {
          owner: "vercel",
          repo: "next.js",
          pullNumber: pr.number,
          method: "get_files",
        }),
      ),
      output: flatFiles,
    },
    undefined,
    false,
  );
  emitStep(null, finalAnswer, true);
}

const session = {
  info: {
    id: sid,
    model: { providerID: "test", id: model },
    cost: profile.cost,
    tokens: profileTokens,
    outcome: "succeeded",
    title,
  },
  messages,
};
fs.writeFileSync(path.join(cwd, "fake-session.json"), JSON.stringify(session, null, 2));
for (const event of events) process.stdout.write(JSON.stringify(event) + "\n");
`;

function writeFakeOpencode(dir: string): string {
  const bin = join(dir, "fake-opencode.cjs");
  writeFileSync(bin, FAKE_OPENCODE);
  chmodSync(bin, 0o755);
  return bin;
}

function opencodeEnv(capturePath: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    FAKE_OPENCODE_FIXTURES: fixtures,
    FAKE_OPENCODE_CAPTURE: capturePath,
    ...extra,
  };
}

function opencodeArgs(out: string, modes: string, runs: number, bin: string, extra: string[] = []): string[] {
  return [
    "lab",
    "llm",
    `--scenario=${scenario}`,
    `--replay=${fixtures}`,
    `--policy=${policy}`,
    `--modes=${modes}`,
    `--runs=${runs}`,
    `--out=${out}`,
    `--opencode-bin=${bin}`,
    ...extra,
  ];
}

type CapturedOpencode = {
  kind: "run" | "export";
  sid?: string;
  argv?: string[];
  cwd?: string;
  config?: {
    $schema?: string;
    model?: string;
    plugins?: unknown[];
    permissions?: unknown[];
    mcp?: { servers?: Record<string, { type?: string; command?: string[] }> };
  };
  prompt?: string;
};

function captures(path: string): CapturedOpencode[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as CapturedOpencode);
}

test("opencode host builds isolated project config, runs fake CLI and reports token/cost gains", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-telemetry-opencode-"));
  const bin = writeFakeOpencode(dir);
  const capturePath = join(dir, "capture.jsonl");
  const out = join(dir, "out");
  const result = await runCli(
    opencodeArgs(out, "baseline,shaper,view", 1, bin),
    opencodeEnv(capturePath),
  );
  assert.equal(result.code, 0, result.stderr);
  const reportText = readFileSync(join(out, "report.json"), "utf8");
  assert.ok(!reportText.includes("sk-"));
  const report = JSON.parse(reportText);

  assert.equal(report.host, "opencode");
  assert.equal(report.host_protocol, "opencode-cli-code-mode-v1");
  assert.equal(report.model, OPENCODE_DEFAULT_MODEL);
  assert.equal(report.runs_per_mode, 1);
  assert.equal(report.input_usd_per_m, null);
  assert.equal(report.output_usd_per_m, null);
  assert.equal(report.stopped, null);

  const baseline = report.modes.baseline.runs[0];
  const shaper = report.modes.shaper.runs[0];
  const view = report.modes.view.runs[0];
  assert.equal(baseline.success, true);
  assert.equal(shaper.success, true);
  assert.equal(view.success, true);
  assert.equal(baseline.integrity.passed, true);
  assert.equal(shaper.integrity.passed, true);
  assert.equal(view.integrity.passed, true);
  assert.equal(baseline.expand_calls, 0);
  assert.equal(shaper.expand_calls, 1);
  assert.equal(view.expand_calls, 1);
  assert.equal(baseline.round_trips, 4);
  assert.equal(shaper.round_trips, 5);
  assert.equal(view.round_trips, 2);
  assert.equal(view.scenario, "github_pr_view");

  assert.deepEqual(baseline.tokens, {
    prompt_tokens: 6000,
    completion_tokens: 600,
    total_tokens: 6600,
    input: 5000,
    output: 500,
    reasoning: 100,
    cache_read: 1000,
    cache_write: 0,
  });
  assert.equal(shaper.tokens.total_tokens, 2850);
  assert.equal(view.tokens.total_tokens, 2490);
  assert.equal(baseline.cost_usd, 0.05);
  assert.equal(shaper.cost_usd, 0.02);
  assert.equal(view.cost_usd, 0.015);
  assert.equal(report.comparison.shaper.tokens_saved_median, 3750);
  assert.ok(Math.abs(report.comparison.shaper.tokens_reduction_pct - (3750 / 6600) * 100) < 1e-9);
  assert.ok(Math.abs(report.comparison.shaper.cost_saved_median - 0.03) < 1e-9);
  assert.ok(Math.abs(report.comparison.shaper.cost_reduction_pct - 60) < 1e-9);
  assert.equal(report.comparison.shaper.gate_passed, true);
  assert.equal(report.comparison.view.gate_passed, true);
  assert.match(result.stdout, /llm A\/B \(opencode, opencode-cli-code-mode-v1\)/);

  const records = captures(capturePath);
  const runs = records.filter((record) => record.kind === "run");
  assert.equal(runs.length, 3);
  const [baselineRun, shaperRun, viewRun] = runs;
  for (const run of runs) {
    assert.equal(run.config?.$schema, "https://opencode.ai/config.json");
    assert.equal(run.config?.model, OPENCODE_DEFAULT_MODEL);
    assert.deepEqual(run.config?.plugins, []);
    assert.deepEqual(Object.keys(run.config?.mcp?.servers ?? {}), ["github"]);
    assert.equal(run.config?.mcp?.servers?.github?.type, "local");
    assert.ok(run.argv?.includes("--standalone"));
    assert.ok(run.argv?.includes("--archived"));
    assert.ok(run.argv?.includes("--auto"));
    assert.ok(run.argv?.includes("--format"));
    assert.ok(run.argv?.includes("--model"));
    assert.ok(run.cwd && run.cwd !== root && !existsSync(run.cwd));
    assert.equal(run.prompt, baselineRun!.prompt);
  }
  const replayCommand = [process.execPath, cli, "replay", `--fixtures=${fixtures}`];
  const shaperCommand = [
    process.execPath,
    cli,
    "sidecar",
    "--mode=shaper",
    `--policy=${policy}`,
    "--no-learn",
    "--no-telemetry",
    "--",
    ...replayCommand,
  ];
  assert.deepEqual(baselineRun?.config?.mcp?.servers?.github?.command, replayCommand);
  const shaperRunCommand = shaperRun?.config?.mcp?.servers?.github?.command as string[];
  const shaperPolicyArg = shaperRunCommand.find((arg) => arg.startsWith("--policy="));
  assert.match(String(shaperPolicyArg), /^--policy=.*mcp-cleaner-llm-policy-.*\/policy\.json$/);
  assert.deepEqual(
    shaperRunCommand.map((arg) => (arg.startsWith("--policy=") ? `--policy=${policy}` : arg)),
    shaperCommand,
  );
  assert.deepEqual(viewRun?.config?.mcp?.servers?.github?.command, shaperCommand);
  assert.ok(Array.isArray(baselineRun?.config?.permissions));
  assert.ok(baselineRun?.prompt?.includes('tools["github"]'));
  assert.ok(baselineRun?.prompt?.includes("view_github_pr_triage"));
  assert.ok(baselineRun?.prompt?.includes("ONLY JSON"));
  assert.equal(new Set(runs.map((run) => run.cwd)).size, 3);
});

test("opencode host falls back to JSON events when session export fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-telemetry-opencode-events-"));
  const bin = writeFakeOpencode(dir);
  const capturePath = join(dir, "capture.jsonl");
  const out = join(dir, "out");
  const result = await runCli(
    opencodeArgs(out, "baseline,shaper", 1, bin, ["--model=test/custom-model"]),
    opencodeEnv(capturePath, { FAKE_OPENCODE_EXPORT: "missing" }),
  );
  assert.equal(result.code, 0, result.stderr);
  const report = JSON.parse(readFileSync(join(out, "report.json"), "utf8"));
  assert.equal(report.model, "test/custom-model");
  assert.equal(report.modes.baseline.runs[0].success, true);
  assert.equal(report.modes.shaper.runs[0].success, true);
  assert.equal(report.modes.baseline.runs[0].tokens.total_tokens, 6600);
  assert.equal(report.modes.shaper.runs[0].tokens.total_tokens, 2850);
  assert.equal(report.modes.baseline.runs[0].cost_usd, 0.05);
  assert.equal(report.modes.shaper.runs[0].cost_usd, 0.02);
  assert.equal(report.modes.baseline.runs[0].round_trips, 4);
  assert.equal(report.modes.shaper.runs[0].round_trips, 5);
  assert.equal(report.modes.shaper.runs[0].expand_calls, 1);
  assert.equal(report.comparison.shaper.gate_passed, true);
  const runs = captures(capturePath).filter((record) => record.kind === "run");
  assert.ok(runs.every((run) => run.config?.model === "test/custom-model"));
});

test("opencode host detects hallucinated answers and fails the gate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-telemetry-opencode-hallucination-"));
  const bin = writeFakeOpencode(dir);
  const capturePath = join(dir, "capture.jsonl");
  const out = join(dir, "out");
  const result = await runCli(
    opencodeArgs(out, "baseline,shaper", 1, bin),
    opencodeEnv(capturePath, { FAKE_OPENCODE_STRATEGY: "hallucinate" }),
  );
  assert.equal(result.code, 0, result.stderr);
  const report = JSON.parse(readFileSync(join(out, "report.json"), "utf8"));
  assert.equal(report.modes.baseline.runs[0].success, true);
  const shaper = report.modes.shaper.runs[0];
  assert.equal(shaper.success, false);
  assert.ok(shaper.hallucinations.some((message: string) => message.includes("body mismatch")));
  assert.ok(shaper.hallucinations.includes("PR 999999: not in fixture"));
  assert.ok(shaper.divergences.length > 0);
  assert.equal(report.comparison.shaper.no_hallucinations, false);
  assert.equal(report.comparison.shaper.gate_passed, false);
});

test("opencode host stops before the next session when the accumulated budget is reached", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-telemetry-opencode-budget-"));
  const bin = writeFakeOpencode(dir);
  const capturePath = join(dir, "capture.jsonl");
  const out = join(dir, "out");
  const result = await runCli(
    opencodeArgs(out, "shaper", 2, bin, ["--budget-usd=0.05"]),
    opencodeEnv(capturePath, { FAKE_OPENCODE_COST: "0.2" }),
  );
  assert.equal(result.code, 4, result.stderr);
  const report = JSON.parse(readFileSync(join(out, "report.json"), "utf8"));
  assert.equal(report.stopped?.reason, "budget_exceeded");
  assert.ok(report.stopped.spent_usd >= 0.05);
  assert.equal(report.modes.shaper.runs.length, 1);
  assert.equal(report.modes.shaper.runs[0].success, true);
  assert.equal(report.modes.shaper.runs[0].cost_usd, 0.2);
  const runs = captures(capturePath).filter((record) => record.kind === "run");
  assert.equal(runs.length, 1);
});

test("opencode host report is deterministic and latency stays in a separate file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-telemetry-opencode-det-"));
  const bin = writeFakeOpencode(dir);
  const env = opencodeEnv(join(dir, "capture.jsonl"));
  const first = await runCli(
    opencodeArgs(join(dir, "a"), "baseline,shaper", 1, bin, ["--latency"]),
    env,
  );
  assert.equal(first.code, 0, first.stderr);
  const second = await runCli(
    opencodeArgs(join(dir, "b"), "baseline,shaper", 1, bin, ["--latency"]),
    env,
  );
  assert.equal(second.code, 0, second.stderr);
  const reportText = readFileSync(join(dir, "a", "report.json"), "utf8");
  assert.equal(readFileSync(join(dir, "b", "report.json"), "utf8"), reportText);
  assert.ok(!reportText.includes('"ms"'));
  const latencyText = readFileSync(join(dir, "a", "latency.jsonl"), "utf8");
  const rows = latencyText
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { kind: string; ms: number });
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row.kind === "session" && typeof row.ms === "number" && row.ms >= 0));
});
