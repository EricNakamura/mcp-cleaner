import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { JSONPath } from "jsonpath-plus";
import { sortKeys } from "../lib/canonical.ts";
import type { FixtureCall } from "../replay/server.ts";
import { FixtureMissError } from "./runner.ts";
import type { Upstream } from "./runner.ts";
import type { Scenario } from "./scenario.ts";

export const HOST_PROTOCOL = "chat-completions-json-tools-v1";
export const OPENCODE_HOST_PROTOCOL = "opencode-cli-code-mode-v1";
export const OPENCODE_DEFAULT_MODEL = "openrouter/deepseek/deepseek-v4.1-flash-1214";
export const LLM_HOSTS = ["opencode", "api"] as const;
export type LlmHost = (typeof LLM_HOSTS)[number];
export const LLM_MODES = ["baseline", "shaper", "view"] as const;
export type LlmMode = (typeof LLM_MODES)[number];

const MAX_MODEL_CALLS = 16;
const OPENCODE_TIMEOUT_MS = 600_000;

const OPENCODE_PROMPT = [
  "You are triaging open pull requests using MCP tools.",
  "Do not use built-in tools (shell, read, edit, search, etc.). Call ONLY github MCP tools through the `execute` tool (Code Mode).",
  "The replay fixtures accept ONLY the exact arguments below; do not add optional fields (fields, perPage on pull_request_read, page, detail, etc.) and do not call any other tool than the ones in this plan.",
  "Plan:",
  "0. First check which tools exist: `return Object.keys(tools[\"github\"]);`.",
  "1A. If view_github_pr_triage exists: call it once with exactly {}; its rows repeat the PR fields per changed file. Group rows by PR number. Then for each PR number, its body is pruned: call expand_handle ONCE per PR with path `$[<firstRowIndex>].body` where <firstRowIndex> is the index in the rows array of the first row with that PR number (for example `$[0].body`, `$[30].body`). Never use `$[*].body` with the View Tool (it is huge and repeats).",
  "1B. If view_github_pr_triage does NOT exist: call list_pull_requests with exactly {\"owner\":\"vercel\",\"repo\":\"next.js\",\"state\":\"open\",\"perPage\":3}, then for each PR number call pull_request_read with exactly {\"owner\":\"vercel\",\"repo\":\"next.js\",\"pullNumber\":<number>,\"method\":\"get_files\"}. If body text is pruned, read the handle from the omission notice/_meta and call expand_handle once with exactly {\"handle\":\"<handle>\",\"path\":\"$[*].body\"}; the returned array is in PR list order.",
  "Task: produce a triage for every open pull request in vercel/next.js (state=open, perPage=3).",
  "For each PR return its number, title, user.login, the complete body text verbatim, and every changed file's filename and status.",
  "Include every changed file for every PR. Never invent or guess values; copy values verbatim.",
  'Reply with ONLY JSON in this exact shape: {"prs":[{"number":<number>,"title":"<title>","user":{"login":"<login>"},"body":"<complete body>","files":[{"filename":"<path>","status":"<status>"}]}]}',
].join("\n");

const SYSTEM_PROMPT = [
  "You are triaging open pull requests using MCP tools.",
  "The first user message contains the complete MCP tools/list result as JSON; the tools are described there.",
  "Reply with exactly one JSON object and nothing else, in one of these two shapes:",
  '{"action":"call","tool":"<tool name>","arguments":{...}}',
  '{"action":"final","answer":{"prs":[{"number":<number>,"title":"<title>","user":{"login":"<login>"},"body":"<complete body>","files":[{"filename":"<path>","status":"<status>"}]}]}}',
  "Task: produce a triage for every open pull request in vercel/next.js (state=open, perPage=3).",
  "For each PR return its number, title, user.login, the complete body text verbatim, and every changed file's filename and status.",
  "Include every changed file for every PR. Never invent or guess values; if a value or file list is missing from a tool result, use the available tools to retrieve it. Copy values verbatim.",
].join("\n");

export type LlmConfig = {
  apiKey: string;
  model: string;
  baseUrl: string;
  inputUsdPerM: number | null;
  outputUsdPerM: number | null;
};

export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

export type ChatUsage = {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  input?: number;
  output?: number;
  reasoning?: number;
  cache_read?: number;
  cache_write?: number;
};

export type OpenCodeTokens = {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
};

export function opencodeUsage(tokens: OpenCodeTokens | null): ChatUsage {
  const input = tokens?.input ?? 0;
  const output = tokens?.output ?? 0;
  const reasoning = tokens?.reasoning ?? 0;
  const cacheRead = tokens?.cache.read ?? 0;
  const cacheWrite = tokens?.cache.write ?? 0;
  const promptTokens = input + cacheRead + cacheWrite;
  const completionTokens = output + reasoning;
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: input + output + reasoning + cacheRead + cacheWrite,
    input,
    output,
    reasoning,
    cache_read: cacheRead,
    cache_write: cacheWrite,
  };
}

export type ChatResult = {
  content: string;
  usage: ChatUsage;
  costUsd: number | null;
};

function envNumber(env: NodeJS.ProcessEnv, name: string): number | null {
  const raw = env[name]?.trim();
  if (!raw) return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a non-negative number`);
  return value;
}

export function llmConfigFromEnv(env: NodeJS.ProcessEnv, modelOverride?: string): LlmConfig {
  const apiKey = env.MCP_CLEANER_LLM_API_KEY?.trim();
  const model = modelOverride?.trim() || env.MCP_CLEANER_LLM_MODEL?.trim();
  if (!apiKey) throw new Error("MCP_CLEANER_LLM_API_KEY is required");
  if (!model) throw new Error("MCP_CLEANER_LLM_MODEL is required");
  const baseUrl = (env.MCP_CLEANER_LLM_BASE_URL?.trim() || "https://api.openai.com/v1").replace(/\/+$/, "");
  const inputUsdPerM = envNumber(env, "MCP_CLEANER_LLM_INPUT_USD_PER_M");
  const outputUsdPerM = envNumber(env, "MCP_CLEANER_LLM_OUTPUT_USD_PER_M");
  if ((inputUsdPerM === null) !== (outputUsdPerM === null)) {
    throw new Error("set both MCP_CLEANER_LLM_INPUT_USD_PER_M and MCP_CLEANER_LLM_OUTPUT_USD_PER_M");
  }
  return { apiKey, model, baseUrl, inputUsdPerM, outputUsdPerM };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function redact(text: string, apiKey: string): string {
  return text.replaceAll(apiKey, "[redacted]");
}

function numeric(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

async function chat(cfg: LlmConfig, messages: ChatMessage[]): Promise<ChatResult> {
  const response = await fetch(`${cfg.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify({ model: cfg.model, messages }),
    signal: AbortSignal.timeout(120_000),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(redact(`llm api ${response.status}: ${text.slice(0, 300)}`, cfg.apiKey));
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("llm api: response is not JSON");
  }
  if (!isObject(parsed) || !Array.isArray(parsed.choices) || parsed.choices.length === 0) {
    throw new Error("llm api: response has no choices");
  }
  const first = parsed.choices[0];
  const message = isObject(first) ? first.message : undefined;
  const content = isObject(message) && typeof message.content === "string" ? message.content : null;
  if (content === null) throw new Error("llm api: response has no textual message content");

  const rawUsage = isObject(parsed.usage) ? parsed.usage : undefined;
  const promptTokens = numeric(rawUsage?.prompt_tokens);
  const completionTokens = numeric(rawUsage?.completion_tokens);
  if (promptTokens === null || completionTokens === null) {
    throw new Error("llm api: response usage is missing prompt_tokens or completion_tokens");
  }
  const totalTokens = numeric(rawUsage?.total_tokens) ?? promptTokens + completionTokens;
  const providerCost = numeric(rawUsage?.cost) ?? numeric(rawUsage?.total_cost);
  const computedCost =
    cfg.inputUsdPerM !== null && cfg.outputUsdPerM !== null
      ? (promptTokens * cfg.inputUsdPerM + completionTokens * cfg.outputUsdPerM) / 1_000_000
      : null;
  const costUsd = providerCost ?? computedCost;
  return {
    content,
    usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: totalTokens },
    costUsd,
  };
}

type ScenarioAction =
  | { action: "call"; tool: string; arguments: Record<string, unknown> }
  | { action: "final"; answer: unknown };

function parseAction(content: string): ScenarioAction | string {
  let text = content.trim();
  if (text.startsWith("```")) {
    const newline = text.indexOf("\n");
    if (newline !== -1) text = text.slice(newline + 1);
    if (text.endsWith("```")) text = text.slice(0, -3);
    text = text.trim();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "response is not valid JSON";
  }
  if (!isObject(parsed)) return "response must be a JSON object";
  if (parsed.action === "call") {
    if (typeof parsed.tool !== "string" || !parsed.tool) return "call action requires a non-empty tool";
    const args = parsed.arguments ?? {};
    if (!isObject(args)) return "call action arguments must be an object";
    return { action: "call", tool: parsed.tool, arguments: args };
  }
  if (parsed.action === "final") {
    if (!("answer" in parsed)) return "final action requires answer";
    return { action: "final", answer: parsed.answer };
  }
  return 'action must be "call" or "final"';
}

function parseTextPayload(result: unknown): unknown {
  const content = isObject(result) ? result.content : undefined;
  const first = Array.isArray(content) ? content[0] : undefined;
  const text = isObject(first) ? first.text : undefined;
  if (typeof text !== "string") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export type PrTruth = {
  number: number;
  title: string;
  user: { login: string };
  body: string;
  files: { filename: string; status: string }[];
};

export function groundTruth(replayDir: string): PrTruth[] {
  const fixtureCalls = JSON.parse(readFileSync(join(replayDir, "calls.json"), "utf8")) as FixtureCall[];
  const listCall = fixtureCalls.find((call) => call.request.tool === "list_pull_requests");
  if (!listCall) throw new Error("llm fixtures: no list_pull_requests call");
  const list = parseTextPayload(listCall.result);
  if (!Array.isArray(list)) throw new Error("llm fixtures: list_pull_requests result is not a JSON array");

  const filesByPr = new Map<number, { filename: string; status: string }[]>();
  for (const call of fixtureCalls) {
    if (call.request.tool !== "pull_request_read" || call.request.arguments.method !== "get_files") continue;
    const pullNumber = call.request.arguments.pullNumber;
    const parsed = parseTextPayload(call.result);
    if (typeof pullNumber !== "number" || !Array.isArray(parsed)) {
      throw new Error("llm fixtures: pull_request_read get_files call has invalid shape");
    }
    filesByPr.set(
      pullNumber,
      parsed.map((file) => {
        if (!isObject(file) || typeof file.filename !== "string" || typeof file.status !== "string") {
          throw new Error("llm fixtures: invalid file entry");
        }
        return { filename: file.filename, status: file.status };
      }),
    );
  }

  return list.map((raw, index) => {
    if (!isObject(raw)) throw new Error(`llm fixtures: list_pull_requests[${index}] is not an object`);
    const user = raw.user;
    if (
      typeof raw.number !== "number" ||
      typeof raw.title !== "string" ||
      !isObject(user) ||
      typeof user.login !== "string" ||
      typeof raw.body !== "string"
    ) {
      throw new Error(`llm fixtures: list_pull_requests[${index}] misses number/title/user.login/body`);
    }
    const files = filesByPr.get(raw.number);
    if (!files) throw new Error(`llm fixtures: no get_files call for PR ${raw.number}`);
    return { number: raw.number, title: raw.title, user: { login: user.login }, body: raw.body, files };
  });
}

export type Verification = {
  answer_valid: boolean;
  complete: boolean;
  divergences: string[];
  hallucinations: string[];
};

export function verifyAnswer(answer: unknown, truth: PrTruth[]): Verification {
  const divergences: string[] = [];
  const hallucinations: string[] = [];
  let missing = false;

  if (!isObject(answer) || !Array.isArray(answer.prs)) {
    return {
      answer_valid: false,
      complete: false,
      divergences: ["final answer: expected an object with a prs array"],
      hallucinations: [],
    };
  }

  let answerValid = true;
  const expected = new Map(truth.map((pr) => [pr.number, pr]));
  const seen = new Set<number>();

  for (const [index, raw] of answer.prs.entries()) {
    const where = `prs[${index}]`;
    if (!isObject(raw)) {
      answerValid = false;
      divergences.push(`${where}: not an object`);
      continue;
    }
    if (typeof raw.number !== "number" || !Number.isInteger(raw.number)) {
      answerValid = false;
      missing = true;
      divergences.push(`${where}: number must be an integer`);
      continue;
    }
    const number = raw.number;
    if (seen.has(number)) {
      divergences.push(`PR ${number}: duplicate`);
      hallucinations.push(`PR ${number}: duplicate`);
      continue;
    }
    seen.add(number);
    const expectedPr = expected.get(number);
    if (!expectedPr) {
      divergences.push(`PR ${number}: not in fixture`);
      hallucinations.push(`PR ${number}: not in fixture`);
      continue;
    }

    if (typeof raw.title !== "string") {
      answerValid = false;
      missing = true;
      divergences.push(`PR ${number}: title missing`);
    } else if (raw.title !== expectedPr.title) {
      divergences.push(`PR ${number}: title mismatch`);
      hallucinations.push(`PR ${number}: title mismatch`);
    }

    const user = raw.user;
    if (!isObject(user) || typeof user.login !== "string") {
      answerValid = false;
      missing = true;
      divergences.push(`PR ${number}: user.login missing`);
    } else if (user.login !== expectedPr.user.login) {
      divergences.push(`PR ${number}: user.login mismatch`);
      hallucinations.push(`PR ${number}: user.login mismatch`);
    }

    if (typeof raw.body !== "string") {
      answerValid = false;
      missing = true;
      divergences.push(`PR ${number}: body missing`);
    } else if (raw.body !== expectedPr.body) {
      divergences.push(`PR ${number}: body mismatch`);
      hallucinations.push(`PR ${number}: body mismatch`);
    }

    const files = raw.files;
    if (
      !Array.isArray(files) ||
      files.some(
        (file) => !isObject(file) || typeof file.filename !== "string" || typeof file.status !== "string",
      )
    ) {
      answerValid = false;
      missing = true;
      divergences.push(`PR ${number}: files invalid`);
      continue;
    }
    const expectedFiles = new Map(expectedPr.files.map((file) => [file.filename, file.status]));
    const seenFiles = new Set<string>();
    for (const file of files) {
      const filename = file.filename as string;
      const status = file.status as string;
      if (seenFiles.has(filename)) {
        divergences.push(`PR ${number}: duplicate filename ${filename}`);
        hallucinations.push(`PR ${number}: duplicate filename ${filename}`);
        continue;
      }
      seenFiles.add(filename);
      const expectedStatus = expectedFiles.get(filename);
      if (expectedStatus === undefined) {
        divergences.push(`PR ${number}: unexpected filename ${filename}`);
        hallucinations.push(`PR ${number}: unexpected filename ${filename}`);
      } else if (status !== expectedStatus) {
        divergences.push(`PR ${number}: status mismatch for ${filename}`);
        hallucinations.push(`PR ${number}: status mismatch for ${filename}`);
      }
    }
    for (const file of expectedPr.files) {
      if (!seenFiles.has(file.filename)) {
        missing = true;
        divergences.push(`PR ${number}: missing filename ${file.filename}`);
      }
    }
  }

  for (const pr of truth) {
    if (!seen.has(pr.number)) {
      missing = true;
      divergences.push(`PR ${pr.number}: missing`);
    }
  }

  divergences.sort();
  hallucinations.sort();
  return {
    answer_valid: answerValid,
    complete: answerValid && !missing,
    divergences,
    hallucinations,
  };
}

function hasPath(value: unknown, path: string): boolean {
  if (typeof value === "string") {
    const parsed = parseJsonPayloadText(value);
    return parsed === undefined ? false : hasPath(parsed, path);
  }
  if (value === undefined || value === null || typeof value !== "object") return false;
  const matches = JSONPath({ path, json: value as object, wrap: true }) as unknown[];
  if (matches.length > 0) return true;
  if (Array.isArray(value)) return value.some((item) => hasPath(item, path));
  return Object.values(value as Record<string, unknown>).some((item) => hasPath(item, path));
}

function checkIntegrity(scenario: Scenario, payloads: unknown[]): { passed: boolean; failed: string[] } {
  const failed: string[] = [];
  for (const step of scenario.steps) {
    for (const path of step.assert_paths_exist) {
      const ok = payloads.some((payload) => hasPath(payload, path));
      if (!ok) failed.push(`${step.id}: ${path}`);
    }
  }
  return { passed: failed.length === 0, failed };
}

const OPENCODE_DENY = [
  "shell",
  "read",
  "edit",
  "glob",
  "grep",
  "webfetch",
  "websearch",
  "question",
  "skill",
  "subagent",
  "external_directory",
].map((action) => ({ action, resource: "*", effect: "deny" }));

export function buildOpencodeConfig(model: string, upstream: Upstream): Record<string, unknown> {
  return {
    $schema: "https://opencode.ai/config.json",
    model,
    plugins: [],
    permissions: OPENCODE_DENY,
    mcp: {
      servers: {
        github: {
          type: "local",
          command: [upstream.command, ...upstream.args],
        },
      },
    },
  };
}

function parseOpenCodeTokens(raw: unknown): OpenCodeTokens | null {
  if (!isObject(raw)) return null;
  const cache = isObject(raw.cache) ? raw.cache : {};
  return {
    input: numeric(raw.input) ?? 0,
    output: numeric(raw.output) ?? 0,
    reasoning: numeric(raw.reasoning) ?? 0,
    cache: { read: numeric(cache.read) ?? 0, write: numeric(cache.write) ?? 0 },
  };
}

function addOpenCodeTokens(a: OpenCodeTokens, b: OpenCodeTokens): OpenCodeTokens {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    reasoning: a.reasoning + b.reasoning,
    cache: { read: a.cache.read + b.cache.read, write: a.cache.write + b.cache.write },
  };
}

function parseJsonPayloadText(text: string): unknown {
  let trimmed = text.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("```")) {
    const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)```/i);
    if (match?.[1]) trimmed = match[1].trim();
  }
  const firstBrace = trimmed.indexOf("{");
  const firstBracket = trimmed.indexOf("[");
  const starts = [firstBrace, firstBracket].filter((index) => index >= 0);
  if (starts.length === 0) return undefined;
  const start = Math.min(...starts);
  // The MCP result text can be followed by the sidecar omission notice, and
  // OpenCode can append truncation markers; parse the first complete JSON value.
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let index = start; index < trimmed.length; index++) {
    const char = trimmed[index]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "{" || char === "[") stack.push(char === "{" ? "}" : "]");
    else if (char === "}" || char === "]") {
      if (stack.pop() !== char) return undefined;
      if (stack.length === 0) {
        try {
          return JSON.parse(trimmed.slice(start, index + 1)) as unknown;
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

function parseFinalAnswer(text: string): unknown | string {
  let trimmed = text.trim();
  if (!trimmed) return "response is empty";
  if (trimmed.startsWith("```")) {
    const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)```$/i);
    if (match?.[1]) trimmed = match[1].trim();
  }
  const candidates = [trimmed];
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) candidates.push(fenced[1].trim());
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }
  let failure = "response is not valid JSON";
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (!isObject(parsed)) {
        failure = "response must be a JSON object";
        continue;
      }
      return parsed;
    } catch {
      // try next candidate
    }
  }
  return failure;
}

const GITHUB_MCP_TOOLS = new Set([
  "list_pull_requests",
  "pull_request_read",
  "expand_handle",
  "view_github_pr_triage",
]);

function mcpGithubToolName(raw: string): string | null {
  const name = raw.trim();
  for (const prefix of ["github.", "github_", "github/", "github:"]) {
    if (name.startsWith(prefix) && name.length > prefix.length) return name.slice(prefix.length);
  }
  return GITHUB_MCP_TOOLS.has(name) ? name : null;
}

function isExpandTool(name: string): boolean {
  return name === "expand_handle" || name.endsWith(".expand_handle") || name.endsWith("_expand_handle");
}

type OpencodeAccumulator = { roundTrips: number; expandCalls: number; accessible: unknown[] };

function scanOpencodeTool(name: string, state: unknown, acc: OpencodeAccumulator): void {
  const stateObj = isObject(state) ? state : null;
  if (stateObj) {
    const content = stateObj.content;
    if (Array.isArray(content)) {
      for (const item of content) {
        if (isObject(item) && item.type === "text" && typeof item.text === "string") {
          const parsed = parseJsonPayloadText(item.text);
          if (parsed !== undefined) acc.accessible.push(parsed);
        }
      }
    }
    if (typeof stateObj.output === "string") {
      const parsed = parseJsonPayloadText(stateObj.output);
      if (parsed !== undefined) acc.accessible.push(parsed);
    }
  }
  const metadata = stateObj && isObject(stateObj.metadata) ? stateObj.metadata : null;
  if (name === "execute") {
    const toolCalls = metadata && Array.isArray(metadata.toolCalls) ? metadata.toolCalls : [];
    for (const item of toolCalls) {
      if (!isObject(item)) continue;
      const raw = typeof item.tool === "string" ? item.tool : typeof item.name === "string" ? item.name : null;
      if (!raw) continue;
      const base = mcpGithubToolName(raw);
      if (!base) continue;
      acc.roundTrips++;
      if (isExpandTool(base)) acc.expandCalls++;
    }
    return;
  }
  const base = mcpGithubToolName(name);
  if (!base) return;
  acc.roundTrips++;
  if (isExpandTool(base)) acc.expandCalls++;
}

type ParsedOpencodeSession = {
  sessionId: string | null;
  tokens: OpenCodeTokens | null;
  costUsd: number | null;
  turns: number;
  roundTrips: number;
  expandCalls: number;
  finalText: string | null;
  accessible: unknown[];
};

function parseOpencodeExport(raw: unknown): ParsedOpencodeSession | null {
  if (!isObject(raw)) return null;
  const info = isObject(raw.info) ? raw.info : null;
  const messages = Array.isArray(raw.messages) ? raw.messages : [];
  let tokens = parseOpenCodeTokens(info?.tokens);
  let costUsd = numeric(info?.cost);
  let messageTokens: OpenCodeTokens | null = null;
  let messageCost: number | null = null;
  const acc: OpencodeAccumulator = { roundTrips: 0, expandCalls: 0, accessible: [] };
  let turns = 0;
  let finalText: string | null = null;

  for (const message of messages) {
    if (!isObject(message)) continue;
    const assistant = message.type === "assistant" || message.role === "assistant";
    if (!assistant) continue;
    turns++;
    const msgTokens = parseOpenCodeTokens(message.tokens);
    if (msgTokens) messageTokens = messageTokens ? addOpenCodeTokens(messageTokens, msgTokens) : msgTokens;
    const msgCost = numeric(message.cost);
    if (msgCost !== null) messageCost = (messageCost ?? 0) + msgCost;

    let text = "";
    if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (!isObject(part)) continue;
        if (part.type === "text" && typeof part.text === "string") {
          text += part.text;
        } else if (part.type === "tool") {
          const name = typeof part.name === "string" ? part.name : "";
          scanOpencodeTool(name, part.state, acc);
        }
      }
    }
    if (!text && typeof message.text === "string") text = message.text;
    if (text.trim()) finalText = text;
  }

  const sessionId = typeof info?.id === "string" ? info.id : null;
  return {
    sessionId,
    tokens: tokens ?? messageTokens,
    costUsd: costUsd ?? messageCost,
    turns,
    roundTrips: acc.roundTrips,
    expandCalls: acc.expandCalls,
    finalText,
    accessible: acc.accessible,
  };
}

function parseJsonLines(text: string): unknown[] {
  const lines: unknown[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      lines.push(JSON.parse(trimmed) as unknown);
    } catch {
      // ignore non-JSON log lines on stdout
    }
  }
  return lines;
}

function parseOpencodeEvents(events: unknown[]): ParsedOpencodeSession {
  let sessionId: string | null = null;
  let tokens: OpenCodeTokens | null = null;
  let costUsd: number | null = null;
  let turns = 0;
  const acc: OpencodeAccumulator = { roundTrips: 0, expandCalls: 0, accessible: [] };
  const textByMessage = new Map<string, string>();

  for (const event of events) {
    if (!isObject(event)) continue;
    if (!sessionId && typeof event.sessionID === "string") sessionId = event.sessionID;
    const part = isObject(event.part) ? event.part : null;
    if (!sessionId && part && typeof part.sessionID === "string") sessionId = part.sessionID;
    if (event.type === "step_finish") {
      turns++;
      const stepTokens = parseOpenCodeTokens(part?.tokens);
      if (stepTokens) tokens = tokens ? addOpenCodeTokens(tokens, stepTokens) : stepTokens;
      const stepCost = numeric(part?.cost);
      if (stepCost !== null) costUsd = (costUsd ?? 0) + stepCost;
    } else if (event.type === "tool_use") {
      const name = typeof part?.name === "string" ? part.name : typeof part?.tool === "string" ? part.tool : "";
      scanOpencodeTool(name, part?.state, acc);
    } else if (event.type === "text") {
      const text = typeof part?.text === "string" ? part.text : "";
      if (text) {
        const key = typeof part?.messageID === "string" ? part.messageID : typeof part?.id === "string" ? part.id : "";
        textByMessage.set(key, (textByMessage.get(key) ?? "") + text);
      }
    }
  }

  const lastText = [...textByMessage.values()].at(-1) ?? null;
  return {
    sessionId,
    tokens,
    costUsd,
    turns,
    roundTrips: acc.roundTrips,
    expandCalls: acc.expandCalls,
    finalText: lastText,
    accessible: acc.accessible,
  };
}

type CommandResult = { code: number | null; stdout: string; stderr: string; timedOut: boolean };

function runCommand(
  command: string,
  args: string[],
  options: { cwd: string; env: Record<string, string>; timeoutMs: number },
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      reject(error);
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, options.timeoutMs);
    timer.unref();
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

function opencodeEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || key.startsWith("MCP_CLEANER_LLM_")) continue;
    out[key] = value;
  }
  return out;
}

function errorSnippet(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.length > 300 ? `${normalized.slice(0, 300)}...` : normalized;
}

async function runOpencodeSession(input: {
  model: string;
  opencodeBin: string;
  mode: LlmMode;
  scenario: Scenario;
  run: number;
  upstream: Upstream;
  truth: PrTruth[];
  env: NodeJS.ProcessEnv;
  latencyRows: LatencyRow[] | null;
}): Promise<LlmRunReport> {
  const { model, opencodeBin, mode, scenario, run, upstream, truth, env, latencyRows } = input;
  const trace_id = llmTraceId(scenario.scenario_id, mode, run);
  const sessionDir = mkdtempSync(join(tmpdir(), "mcp-cleaner-opencode-"));
  const childEnv = opencodeEnv(env);
  const rawTimeout = env.MCP_CLEANER_OPENCODE_TIMEOUT_MS?.trim();
  const parsedTimeout = rawTimeout ? Number(rawTimeout) : OPENCODE_TIMEOUT_MS;
  const timeoutMs =
    Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : OPENCODE_TIMEOUT_MS;

  try {
    writeFileSync(
      join(sessionDir, "opencode.json"),
      `${JSON.stringify(buildOpencodeConfig(model, upstream), null, 2)}\n`,
    );
    const title = `mcp-cleaner-lab ${mode} ${scenario.scenario_id} run-${run}`;
    const started = latencyRows ? performance.now() : 0;
    const runResult = await runCommand(
      opencodeBin,
      [
        "run",
        "--standalone",
        "--archived",
        "--auto",
        "--format",
        "json",
        "--model",
        model,
        "--title",
        title,
        OPENCODE_PROMPT,
      ],
      { cwd: sessionDir, env: childEnv, timeoutMs },
    );
    if (latencyRows) {
      latencyRows.push({
        trace_id,
        mode,
        run,
        seq: 0,
        kind: "session",
        ms: performance.now() - started,
      });
    }
    const combined = `${runResult.stdout}\n${runResult.stderr}`;
    if (combined.includes("fixture miss:")) throw new FixtureMissError(combined.trim());

    const events = parseJsonLines(runResult.stdout);
    let sessionId: string | null = null;
    for (const event of events) {
      if (!isObject(event)) continue;
      if (typeof event.sessionID === "string") {
        sessionId = event.sessionID;
        break;
      }
      if (isObject(event.part) && typeof event.part.sessionID === "string") {
        sessionId = event.part.sessionID;
        break;
      }
    }

    let exportData: ParsedOpencodeSession | null = null;
    if (sessionId && !runResult.timedOut) {
      const exportResult = await runCommand(opencodeBin, ["session", "export", sessionId], {
        cwd: sessionDir,
        env: childEnv,
        timeoutMs: Math.min(timeoutMs, 120_000),
      });
      if (exportResult.code === 0 && !exportResult.timedOut) {
        try {
          exportData = parseOpencodeExport(JSON.parse(exportResult.stdout) as unknown);
        } catch {
          exportData = null;
        }
      }
    }

    const eventData = parseOpencodeEvents(events);
    const callSource = exportData && exportData.turns > 0 ? exportData : eventData;
    const tokens = exportData?.tokens ?? eventData.tokens;
    const costUsd = exportData?.costUsd ?? eventData.costUsd;
    const finalText = exportData?.finalText ?? eventData.finalText;
    const accessible =
      exportData && exportData.accessible.length > 0 ? exportData.accessible : eventData.accessible;

    let error: string | null = null;
    if (runResult.timedOut) {
      error = `opencode run timed out after ${timeoutMs}ms`;
    } else if (runResult.code !== 0) {
      error = `opencode run failed (exit ${runResult.code ?? "signal"}): ${errorSnippet(runResult.stderr || runResult.stdout)}`;
    }
    if (error) {
      error = error.replaceAll(sessionDir, "<session-dir>");
      if (sessionId) error = error.replaceAll(sessionId, "<session>");
    }

    let answer: unknown;
    let hasFinal = false;
    if (finalText !== null) {
      const parsed = parseFinalAnswer(finalText);
      if (typeof parsed === "string") {
        if (error === null) error = `invalid final answer: ${parsed}`;
      } else {
        answer = parsed;
        hasFinal = true;
      }
    } else if (error === null) {
      error = "no final assistant text";
    }

    const integrity = checkIntegrity(scenario, accessible);
    const verification = hasFinal ? verifyAnswer(answer, truth) : verifyAnswer(undefined, truth);
    const success =
      hasFinal &&
      error === null &&
      verification.answer_valid &&
      verification.complete &&
      verification.divergences.length === 0 &&
      integrity.passed;

    return {
      trace_id,
      run,
      mode,
      scenario: scenario.scenario_id,
      success,
      error,
      budget_exceeded: false,
      answer_valid: verification.answer_valid,
      complete: verification.complete,
      integrity,
      expand_calls: callSource.expandCalls,
      round_trips: callSource.roundTrips,
      turns: callSource.turns,
      tokens: opencodeUsage(tokens),
      cost_usd: costUsd,
      divergences: verification.divergences,
      hallucinations: verification.hallucinations,
    };
  } finally {
    rmSync(sessionDir, { recursive: true, force: true });
  }
}

export type LlmRunReport = {
  trace_id: string;
  run: number;
  mode: LlmMode;
  scenario: string;
  success: boolean;
  error: string | null;
  budget_exceeded: boolean;
  answer_valid: boolean;
  complete: boolean;
  integrity: { passed: boolean; failed: string[] };
  expand_calls: number;
  round_trips: number;
  turns: number;
  tokens: ChatUsage;
  cost_usd: number | null;
  divergences: string[];
  hallucinations: string[];
};

type LatencyRow = {
  trace_id: string;
  mode: LlmMode;
  run: number;
  seq: number;
  kind: "llm" | "tool" | "session";
  tool?: string;
  ms: number;
};

type Budget = { limitUsd: number; spentUsd: number };

export function llmTraceId(scenarioId: string, mode: LlmMode, run: number): string {
  return createHash("sha256").update(`llm:${scenarioId}:${mode}:${run}`).digest("hex").slice(0, 32);
}

async function runSession(input: {
  cfg: LlmConfig;
  mode: LlmMode;
  scenario: Scenario;
  run: number;
  upstream: Upstream;
  truth: PrTruth[];
  budget: Budget | null;
  latencyRows: LatencyRow[] | null;
}): Promise<LlmRunReport> {
  const { cfg, mode, scenario, run, upstream, truth, budget } = input;
  const trace_id = llmTraceId(scenario.scenario_id, mode, run);
  const transport = new StdioClientTransport({
    command: upstream.command,
    args: upstream.args,
    stderr: "pipe",
    // The LLM key is only for the host's API calls; never hand it to the MCP process.
    env: Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined && !entry[0].startsWith("MCP_CLEANER_LLM_"),
      ),
    ),
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  const client = new Client({ name: "mcp-cleaner-llm-lab", version: "0.0.0" });
  await client.connect(transport);

  const tokens: ChatUsage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  const costs: (number | null)[] = [];
  let turns = 0;
  let roundTrips = 0;
  let expandCalls = 0;
  let answer: unknown;
  let hasFinal = false;
  let error: string | null = null;
  let budgetExceeded = false;
  const accessible: unknown[] = [];
  let latencySeq = 0;

  try {
    const tools = await client.listTools();
    const messages: ChatMessage[] = [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: `MCP tools/list result:\n${JSON.stringify(tools)}` },
    ];

    for (let iteration = 0; iteration < MAX_MODEL_CALLS; iteration++) {
      if (budget && budget.spentUsd >= budget.limitUsd) {
        budgetExceeded = true;
        error = "budget exceeded";
        break;
      }
      const startedLlm = input.latencyRows ? performance.now() : 0;
      const response = await chat(cfg, messages);
      if (input.latencyRows) {
        input.latencyRows.push({
          trace_id,
          mode,
          run,
          seq: latencySeq++,
          kind: "llm",
          ms: performance.now() - startedLlm,
        });
      }
      turns++;
      tokens.prompt_tokens += response.usage.prompt_tokens;
      tokens.completion_tokens += response.usage.completion_tokens;
      tokens.total_tokens += response.usage.total_tokens;
      costs.push(response.costUsd);
      if (response.costUsd !== null && budget) budget.spentUsd += response.costUsd;

      messages.push({ role: "assistant", content: response.content });
      const action = parseAction(response.content);
      if (typeof action === "string") {
        error = `invalid model response: ${action}`;
        break;
      }
      if (action.action === "final") {
        answer = action.answer;
        hasFinal = true;
        break;
      }
      if (budget && budget.spentUsd >= budget.limitUsd) {
        budgetExceeded = true;
        error = "budget exceeded";
        break;
      }

      roundTrips++;
      if (action.tool === "expand_handle") expandCalls++;
      const startedTool = input.latencyRows ? performance.now() : 0;
      let result: unknown;
      try {
        result = await client.callTool({ name: action.tool, arguments: action.arguments });
      } catch (callError) {
        if (stderr.includes("fixture miss:")) throw callError;
        result = {
          isError: true,
          content: [{ type: "text", text: `tool call failed: ${(callError as Error).message}` }],
        };
      }
      if (input.latencyRows) {
        input.latencyRows.push({
          trace_id,
          mode,
          run,
          seq: latencySeq++,
          kind: "tool",
          tool: action.tool,
          ms: performance.now() - startedTool,
        });
      }
      const payload = parseTextPayload(result);
      if (payload !== undefined) accessible.push(payload);
      messages.push({ role: "user", content: `Tool result for ${action.tool}:\n${JSON.stringify(result)}` });
    }
  } catch (sessionError) {
    if (stderr.includes("fixture miss:")) throw new FixtureMissError(stderr.trim());
    throw sessionError;
  } finally {
    await client.close().catch(() => {});
  }

  if (!hasFinal && error === null && !budgetExceeded) error = `max turns (${MAX_MODEL_CALLS}) exceeded`;
  if (error) error = redact(error, cfg.apiKey);

  const integrity = checkIntegrity(scenario, accessible);
  const verification = hasFinal ? verifyAnswer(answer, truth) : verifyAnswer(undefined, truth);
  const costUsd = costs.every((cost) => cost !== null)
    ? costs.reduce<number>((sum, cost) => sum + (cost as number), 0)
    : null;
  const success =
    hasFinal &&
    error === null &&
    verification.answer_valid &&
    verification.complete &&
    verification.divergences.length === 0 &&
    integrity.passed;

  return {
    trace_id,
    run,
    mode,
    scenario: scenario.scenario_id,
    success,
    error,
    budget_exceeded: budgetExceeded,
    answer_valid: verification.answer_valid,
    complete: verification.complete,
    integrity,
    expand_calls: expandCalls,
    round_trips: roundTrips,
    turns,
    tokens,
    cost_usd: costUsd,
    divergences: verification.divergences,
    hallucinations: verification.hallucinations,
  };
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle] ?? null;
  return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

function medianOf(runs: LlmRunReport[], pick: (run: LlmRunReport) => number | null): number | null {
  const values: number[] = [];
  for (const run of runs) {
    const value = pick(run);
    if (value === null) return null;
    values.push(value);
  }
  return median(values);
}

export type ModeSummary = {
  runs: number;
  success_runs: number;
  integrity_passed_runs: number;
  hallucinating_runs: number;
  total_hallucinations: number;
  median_tokens_prompt: number | null;
  median_tokens_completion: number | null;
  median_tokens_total: number | null;
  median_tokens_input: number | null;
  median_tokens_output: number | null;
  median_tokens_reasoning: number | null;
  median_tokens_cache_read: number | null;
  median_tokens_cache_write: number | null;
  median_cost_usd: number | null;
  median_round_trips: number | null;
  median_expand_calls: number | null;
  median_turns: number | null;
};

function summarize(runs: LlmRunReport[]): ModeSummary {
  return {
    runs: runs.length,
    success_runs: runs.filter((run) => run.success).length,
    integrity_passed_runs: runs.filter((run) => run.integrity.passed).length,
    hallucinating_runs: runs.filter((run) => run.hallucinations.length > 0).length,
    total_hallucinations: runs.reduce((sum, run) => sum + run.hallucinations.length, 0),
    median_tokens_prompt: medianOf(runs, (run) => run.tokens.prompt_tokens),
    median_tokens_completion: medianOf(runs, (run) => run.tokens.completion_tokens),
    median_tokens_total: medianOf(runs, (run) => run.tokens.total_tokens),
    median_tokens_input: medianOf(runs, (run) => run.tokens.input ?? null),
    median_tokens_output: medianOf(runs, (run) => run.tokens.output ?? null),
    median_tokens_reasoning: medianOf(runs, (run) => run.tokens.reasoning ?? null),
    median_tokens_cache_read: medianOf(runs, (run) => run.tokens.cache_read ?? null),
    median_tokens_cache_write: medianOf(runs, (run) => run.tokens.cache_write ?? null),
    median_cost_usd: medianOf(runs, (run) => run.cost_usd),
    median_round_trips: medianOf(runs, (run) => run.round_trips),
    median_expand_calls: medianOf(runs, (run) => run.expand_calls),
    median_turns: medianOf(runs, (run) => run.turns),
  };
}

export type Comparison = {
  baseline_median_tokens_total: number | null;
  mode_median_tokens_total: number | null;
  baseline_median_cost_usd: number | null;
  mode_median_cost_usd: number | null;
  tokens_saved_median: number | null;
  tokens_reduction_pct: number | null;
  cost_saved_median: number | null;
  cost_reduction_pct: number | null;
  tokens_lower: boolean;
  cost_lower: boolean | null;
  all_success: boolean;
  integrity_all: boolean;
  no_hallucinations: boolean;
  gate_passed: boolean;
};

function compare(baseline: ModeSummary, mode: ModeSummary, runs: LlmRunReport[]): Comparison {
  const tokensLower =
    baseline.median_tokens_total !== null &&
    mode.median_tokens_total !== null &&
    mode.median_tokens_total < baseline.median_tokens_total;
  const tokensSaved =
    baseline.median_tokens_total !== null && mode.median_tokens_total !== null
      ? baseline.median_tokens_total - mode.median_tokens_total
      : null;
  const tokensReductionPct =
    tokensSaved !== null && baseline.median_tokens_total !== null && baseline.median_tokens_total > 0
      ? (tokensSaved / baseline.median_tokens_total) * 100
      : null;
  const costLower =
    baseline.median_cost_usd !== null &&
    mode.median_cost_usd !== null
      ? mode.median_cost_usd < baseline.median_cost_usd
      : null;
  const costSaved =
    baseline.median_cost_usd !== null && mode.median_cost_usd !== null
      ? baseline.median_cost_usd - mode.median_cost_usd
      : null;
  const costReductionPct =
    costSaved !== null && baseline.median_cost_usd !== null && baseline.median_cost_usd > 0
      ? (costSaved / baseline.median_cost_usd) * 100
      : null;
  const allSuccess = runs.length > 0 && runs.every((run) => run.success);
  const integrityAll = runs.length > 0 && runs.every((run) => run.integrity.passed);
  const noHallucinations = runs.length > 0 && runs.every((run) => run.hallucinations.length === 0);
  return {
    baseline_median_tokens_total: baseline.median_tokens_total,
    mode_median_tokens_total: mode.median_tokens_total,
    baseline_median_cost_usd: baseline.median_cost_usd,
    mode_median_cost_usd: mode.median_cost_usd,
    tokens_saved_median: tokensSaved,
    tokens_reduction_pct: tokensReductionPct,
    cost_saved_median: costSaved,
    cost_reduction_pct: costReductionPct,
    tokens_lower: tokensLower,
    cost_lower: costLower,
    all_success: allSuccess,
    integrity_all: integrityAll,
    no_hallucinations: noHallucinations,
    gate_passed: allSuccess && integrityAll && noHallucinations && tokensLower && costLower === true,
  };
}

export type LlmReport = {
  version: 1;
  kind: "llm_ab";
  host: LlmHost;
  host_protocol: string;
  scenario: string;
  view_scenario: string | null;
  model: string;
  runs_per_mode: number;
  modes_requested: LlmMode[];
  input_usd_per_m: number | null;
  output_usd_per_m: number | null;
  budget_usd: number | null;
  stopped: { reason: "budget_exceeded"; spent_usd: number } | null;
  modes: Partial<Record<LlmMode, { runs: LlmRunReport[]; summary: ModeSummary }>>;
  comparison: Partial<Record<"shaper" | "view", Comparison>>;
};

export type RunLlmInput = {
  scenario: Scenario;
  viewScenario: Scenario | null;
  replayDir: string;
  policyPath: string;
  outDir: string;
  modes: LlmMode[];
  runs: number;
  budgetUsd: number | null;
  latency: boolean;
  cliPath: string;
  host?: LlmHost;
  model?: string;
  opencodeBin?: string;
  env?: NodeJS.ProcessEnv;
};

function replayUpstream(cliPath: string, replayDir: string): Upstream {
  return { command: process.execPath, args: [cliPath, "replay", `--fixtures=${replayDir}`] };
}

function shaperUpstream(cliPath: string, replayDir: string, policyPath: string): Upstream {
  const replay = replayUpstream(cliPath, replayDir);
  return {
    command: process.execPath,
    args: [
      cliPath,
      "sidecar",
      "--mode=shaper",
      `--policy=${policyPath}`,
      "--no-learn",
      "--no-telemetry",
      "--",
      replay.command,
      ...replay.args,
    ],
  };
}

export async function runLlm(input: RunLlmInput): Promise<{ report: LlmReport; summary: string }> {
  const env = input.env ?? process.env;
  const host: LlmHost = input.host ?? "opencode";
  if (!(LLM_HOSTS as readonly string[]).includes(host)) {
    throw new Error(`unknown host "${String(host)}" (use opencode or api)`);
  }
  const cfg = host === "api" ? llmConfigFromEnv(env, input.model) : null;
  const model = cfg ? cfg.model : input.model?.trim() || OPENCODE_DEFAULT_MODEL;
  const opencodeBin =
    host === "opencode"
      ? input.opencodeBin?.trim() || env.MCP_CLEANER_OPENCODE_BIN?.trim() || "opencode"
      : "";
  if (!Number.isInteger(input.runs) || input.runs < 1) throw new Error("--runs must be a positive integer");
  if (input.budgetUsd !== null) {
    if (!Number.isFinite(input.budgetUsd) || input.budgetUsd <= 0) {
      throw new Error("--budget-usd must be a positive number");
    }
    if (host === "api" && (cfg!.inputUsdPerM === null || cfg!.outputUsdPerM === null)) {
      throw new Error(
        "--budget-usd requires MCP_CLEANER_LLM_INPUT_USD_PER_M and MCP_CLEANER_LLM_OUTPUT_USD_PER_M",
      );
    }
  }

  const truth = groundTruth(input.replayDir);
  const requestedModes = LLM_MODES.filter((mode) => input.modes.includes(mode));
  let tempPolicyDir: string | null = null;
  let shaperPolicyPath = input.policyPath;
  if (host === "opencode" && requestedModes.includes("shaper")) {
    // `shaper` measures payload pruning without the View Tool; `view` measures the View Tool.
    tempPolicyDir = mkdtempSync(join(tmpdir(), "mcp-cleaner-llm-policy-"));
    const policy = JSON.parse(readFileSync(input.policyPath, "utf8")) as Record<string, unknown>;
    policy.views = [];
    shaperPolicyPath = join(tempPolicyDir, "policy.json");
    writeFileSync(shaperPolicyPath, `${JSON.stringify(policy, null, 2)}\n`);
  }
  const budget: Budget | null = input.budgetUsd === null ? null : { limitUsd: input.budgetUsd, spentUsd: 0 };
  const latencyRows: LatencyRow[] | null = input.latency ? [] : null;
  const runsByMode: Record<LlmMode, LlmRunReport[]> = { baseline: [], shaper: [], view: [] };
  let stopped: LlmReport["stopped"] = null;

  for (const mode of requestedModes) {
    if (stopped) break;
    const scenario = mode === "view" ? input.viewScenario : input.scenario;
    if (!scenario) throw new Error("view mode requires a view scenario");
    const activePolicy = mode === "shaper" && host === "opencode" ? shaperPolicyPath : input.policyPath;
    const upstream =
      mode === "baseline"
        ? replayUpstream(input.cliPath, input.replayDir)
        : shaperUpstream(input.cliPath, input.replayDir, activePolicy);
    for (let run = 0; run < input.runs; run++) {
      if (budget && budget.spentUsd >= budget.limitUsd) {
        stopped = { reason: "budget_exceeded", spent_usd: budget.spentUsd };
        break;
      }
      const result =
        host === "opencode"
          ? await runOpencodeSession({
              model,
              opencodeBin,
              mode,
              scenario,
              run,
              upstream,
              truth,
              env,
              latencyRows,
            })
          : await runSession({
              cfg: cfg!,
              mode,
              scenario,
              run,
              upstream,
              truth,
              budget,
              latencyRows,
            });
      runsByMode[mode].push(result);
      if (result.budget_exceeded) {
        stopped = { reason: "budget_exceeded", spent_usd: budget?.spentUsd ?? 0 };
        break;
      }
      if (host === "opencode") {
        if (result.cost_usd !== null && budget) budget.spentUsd += result.cost_usd;
        if (budget && budget.spentUsd >= budget.limitUsd) {
          stopped = { reason: "budget_exceeded", spent_usd: budget.spentUsd };
          break;
        }
      }
    }
  }

  const modes: LlmReport["modes"] = {};
  for (const mode of requestedModes) {
    modes[mode] = { runs: runsByMode[mode], summary: summarize(runsByMode[mode]) };
  }
  const comparison: LlmReport["comparison"] = {};
  const baseline = modes.baseline;
  if (baseline && baseline.runs.length > 0) {
    for (const mode of requestedModes) {
      if (mode === "baseline") continue;
      const entry = modes[mode];
      if (!entry || entry.runs.length === 0) continue;
      comparison[mode] = compare(baseline.summary, entry.summary, entry.runs);
    }
  }

  const report: LlmReport = {
    version: 1,
    kind: "llm_ab",
    host,
    host_protocol: host === "opencode" ? OPENCODE_HOST_PROTOCOL : HOST_PROTOCOL,
    scenario: input.scenario.scenario_id,
    view_scenario: input.viewScenario?.scenario_id ?? null,
    model,
    runs_per_mode: input.runs,
    modes_requested: requestedModes,
    input_usd_per_m: cfg ? cfg.inputUsdPerM : null,
    output_usd_per_m: cfg ? cfg.outputUsdPerM : null,
    budget_usd: input.budgetUsd,
    stopped,
    modes,
    comparison,
  };

  mkdirSync(input.outDir, { recursive: true });
  const reportJson = `${JSON.stringify(sortKeys(report), null, 2)}\n`;
  writeFileSync(join(input.outDir, "report.json"), reportJson);
  if (latencyRows) {
    const lines = latencyRows.map((row) => `${JSON.stringify(sortKeys(row))}\n`).join("");
    writeFileSync(join(input.outDir, "latency.jsonl"), lines);
  }
  if (tempPolicyDir) rmSync(tempPolicyDir, { recursive: true, force: true });

  return { report, summary: formatSummary(report, input.outDir) };
}

function formatNumber(value: number | null): string {
  return value === null ? "n/a" : String(value);
}

function formatCost(value: number | null): string {
  return value === null ? "n/a" : `$${value.toFixed(6)}`;
}

function formatPct(value: number | null): string {
  return value === null ? "n/a" : `${value.toFixed(2)}%`;
}

function formatSummary(report: LlmReport, outDir: string): string {
  const lines = [
    `llm A/B (${report.host}, ${report.host_protocol}) model=${report.model} runs=${report.runs_per_mode}`,
  ];
  for (const mode of report.modes_requested) {
    const entry = report.modes[mode];
    if (!entry) continue;
    const summary = entry.summary;
    lines.push(
      `${mode}: success=${summary.success_runs}/${summary.runs} integrity=${summary.integrity_passed_runs}/${summary.runs} ` +
        `hallucinations=${summary.total_hallucinations} tokens(median)=${formatNumber(summary.median_tokens_total)} ` +
        `prompt=${formatNumber(summary.median_tokens_prompt)} completion=${formatNumber(summary.median_tokens_completion)} ` +
        `cost(median)=${formatCost(summary.median_cost_usd)} round-trips=${formatNumber(summary.median_round_trips)} ` +
        `expand=${formatNumber(summary.median_expand_calls)}`,
    );
    if (summary.median_tokens_input !== null) {
      lines.push(
        `  tokens breakdown(median): input=${formatNumber(summary.median_tokens_input)} ` +
          `output=${formatNumber(summary.median_tokens_output)} reasoning=${formatNumber(summary.median_tokens_reasoning)} ` +
          `cache_read=${formatNumber(summary.median_tokens_cache_read)} cache_write=${formatNumber(summary.median_tokens_cache_write)}`,
      );
    }
  }
  for (const mode of ["shaper", "view"] as const) {
    const entry = report.comparison[mode];
    if (!entry) continue;
    lines.push(
      `vs baseline (${mode}): tokens=${entry.tokens_lower ? "lower" : "not lower"} ` +
        `(saved=${formatNumber(entry.tokens_saved_median)}, ${formatPct(entry.tokens_reduction_pct)}) ` +
        `cost=${entry.cost_lower === null ? "n/a" : entry.cost_lower ? "lower" : "not lower"} ` +
        `(saved=${formatCost(entry.cost_saved_median)}, ${formatPct(entry.cost_reduction_pct)}) ` +
        `gate=${entry.gate_passed ? "PASS" : "FAIL"}`,
    );
  }
  if (report.stopped) {
    lines.push(`stopped: ${report.stopped.reason} spent_usd=${report.stopped.spent_usd}`);
  }
  lines.push(`wrote ${join(outDir, "report.json")}`);
  return `${lines.join("\n")}\n`;
}
