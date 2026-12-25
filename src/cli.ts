#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createNew, die, gain, install, sidecar, telemetry, wrap } from "./commands.ts";
import { sortKeys } from "./lib/canonical.ts";
import { LLM_HOSTS, LLM_MODES, runLlm } from "./lab/llm.ts";
import type { LlmHost, LlmMode } from "./lab/llm.ts";
import { loadScenario } from "./lab/scenario.ts";
import { FixtureMissError, runScenario } from "./lab/runner.ts";
import type { RunOutcome, Upstream } from "./lab/runner.ts";
import { buildReport, writeReport } from "./lab/report.ts";
import { writeTrace } from "./lab/trace.ts";
import { learnPolicy, policyJSON } from "./lineage/learn.ts";
import { serveFixtures } from "./replay/server.ts";
import { loadPolicy } from "./sidecar/policy.ts";

const cliPath = fileURLToPath(import.meta.url);

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  switch (command) {
    case "sidecar":
      return sidecar(rest);
    case "wrap":
      return wrap(rest);
    case "install":
      return install(rest);
    case "new":
      return createNew(rest);
    case "replay":
      return replay(rest);
    case "lab":
      return lab(rest);
    case "gain":
      return gain(rest);
    case "telemetry":
      return telemetry(rest);
    case "--help":
    case "-h":
      return usage();
    default:
      die("usage: mcp-cleaner <new|install|wrap|sidecar|gain|telemetry|replay|lab> ...");
  }
}

function usage(): void {
  process.stdout.write(
    [
      "usage: mcp-cleaner <new|install|wrap|sidecar|gain|telemetry|replay|lab> ...",
      "",
      "  new, install, wrap   configuram MCPs para passar pelo mcp-cleaner",
      "  sidecar              proxy/shaper (gerado na config)",
      "  gain [--server <nome>] [--json] [--reset]",
      "                       resumo local estimado do que o shaper economizou",
      "  telemetry on|off|status",
      "                       telemetria anônima opt-in (agregados, sem payload)",
      "  replay --fixtures=<dir>",
      "  lab record|run|learn|llm",
      "",
    ].join("\n"),
  );
}

async function replay(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { fixtures: { type: "string" } } });
  if (!values.fixtures) die("replay: --fixtures is required");
  await serveFixtures(resolve(values.fixtures));
}

async function lab(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  if (sub === "run") return labRun(rest);
  if (sub === "record") return labRecord(rest);
  if (sub === "learn") return labLearn(rest);
  if (sub === "llm") return labLlm(rest);
  die(`lab: unknown subcommand "${sub ?? ""}"`);
}

async function labLlm(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      host: { type: "string", default: "opencode" },
      model: { type: "string" },
      "opencode-bin": { type: "string" },
      scenario: { type: "string" },
      "view-scenario": { type: "string" },
      replay: { type: "string" },
      policy: { type: "string" },
      out: { type: "string" },
      modes: { type: "string", default: "baseline,shaper" },
      runs: { type: "string", default: "3" },
      "budget-usd": { type: "string" },
      latency: { type: "boolean", default: false },
    },
  });

  if (!values.scenario) die("lab llm: --scenario is required");
  if (!values.replay) die("lab llm: --replay is required");
  if (!values.out) die("lab llm: --out is required");
  if (!(LLM_HOSTS as readonly string[]).includes(values.host)) {
    die(`lab llm: unknown host "${values.host}" (use opencode or api)`);
  }
  const host = values.host as LlmHost;

  const modes: LlmMode[] = [];
  for (const raw of values.modes.split(",").map((mode) => mode.trim()).filter(Boolean)) {
    if (!(LLM_MODES as readonly string[]).includes(raw)) die(`lab llm: unknown mode "${raw}"`);
    if (modes.includes(raw as LlmMode)) die(`lab llm: duplicate mode "${raw}"`);
    modes.push(raw as LlmMode);
  }
  if (modes.length === 0) die("lab llm: --modes must list at least one mode");
  const needsPolicy = modes.includes("shaper") || modes.includes("view");
  if (needsPolicy && !values.policy) die("lab llm: --policy is required for shaper/view");

  const runs = Number(values.runs);
  if (!Number.isInteger(runs) || runs < 1) die("lab llm: --runs must be a positive integer");
  let budgetUsd: number | null = null;
  if (values["budget-usd"] !== undefined) {
    budgetUsd = Number(values["budget-usd"]);
    if (!Number.isFinite(budgetUsd) || budgetUsd <= 0) {
      die("lab llm: --budget-usd must be a positive number");
    }
  }

  const scenarioPath = resolve(values.scenario);
  const scenario = loadScenario(scenarioPath);
  let viewScenario: ReturnType<typeof loadScenario> | null = null;
  if (modes.includes("view")) {
    const viewPath = values["view-scenario"]
      ? resolve(values["view-scenario"])
      : join(dirname(scenarioPath), "github_pr_view.json");
    if (!values["view-scenario"] && !existsSync(viewPath)) {
      die("lab llm: view mode needs --view-scenario (no sibling github_pr_view.json)");
    }
    viewScenario = loadScenario(viewPath);
  }
  const policyPath = values.policy ? resolve(values.policy) : "";
  if (needsPolicy) loadPolicy(policyPath);

  try {
    const { report, summary } = await runLlm({
      scenario,
      viewScenario,
      replayDir: resolve(values.replay),
      policyPath,
      outDir: resolve(values.out),
      modes,
      runs,
      budgetUsd,
      latency: values.latency,
      cliPath,
      host,
      model: values.model,
      opencodeBin: values["opencode-bin"],
    });
    process.stdout.write(summary, () => {
      process.exit(report.stopped?.reason === "budget_exceeded" ? 4 : 0);
    });
  } catch (error) {
    if (error instanceof FixtureMissError) process.exit(2);
    throw error;
  }
}

async function labRun(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      scenario: { type: "string" },
      out: { type: "string" },
      replay: { type: "string" },
      upstream: { type: "string" },
      policy: { type: "string" },
      "keep-icons": { type: "boolean", default: false },
    },
  });

  if (!values.scenario) die("lab run: --scenario is required");
  if (!values.out) die("lab run: --out is required");

  const scenario = loadScenario(resolve(values.scenario));
  const mode = values.policy ? "shaper" : "passthrough";
  let upstream = upstreamOf(values);
  if (values.policy) {
    const policyPath = resolve(values.policy);
    loadPolicy(policyPath);
    upstream = {
      command: process.execPath,
      args: [
        cliPath,
        "sidecar",
        "--mode=shaper",
        `--policy=${policyPath}`,
        "--no-learn",
        "--no-telemetry",
        ...(values["keep-icons"] ? ["--keep-icons"] : []),
        "--",
        upstream.command,
        ...upstream.args,
      ],
    };
  }
  const outcome = await run(scenario, upstream);
  const report = buildReport({
    scenario: scenario.scenario_id,
    mode,
    tools: outcome.tools,
    results: outcome.calls.map((call) => call.result),
    failed: outcome.failed,
    expandCalls: outcome.calls.filter((call) => call.tool === "expand_handle").length,
  });

  const json = writeReport(resolve(values.out), report);
  writeTrace(resolve(values.out), scenario, outcome.calls);
  process.stdout.write(json, () => process.exit(report.integrity.passed ? 0 : 1));
}

async function labLearn(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      traces: { type: "string" },
      out: { type: "string" },
    },
  });

  if (!values.traces) die("lab learn: --traces is required");
  if (!values.out) die("lab learn: --out is required");

  const policy = learnPolicy(resolve(values.traces));
  const out = resolve(values.out);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, policyJSON(policy));
  process.stdout.write(`learned ${policy.prune.length} prune rules from ${policy.generated_from.runs} run(s)\n`);
}

async function labRecord(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      scenario: { type: "string" },
      out: { type: "string" },
      upstream: { type: "string" },
    },
  });

  if (!values.scenario) die("lab record: --scenario is required");
  if (!values.out) die("lab record: --out is required");
  if (!values.upstream) die("lab record: --upstream is required");

  const scenario = loadScenario(resolve(values.scenario));
  const outcome = await run(scenario, upstreamOf({ upstream: values.upstream }));
  const dir = resolve(values.out);
  mkdirSync(dir, { recursive: true });

  writeFileSync(join(dir, "tools.json"), `${JSON.stringify(outcome.tools, null, 2)}\n`);

  const calls = outcome.calls.map((call) => ({
    request: { tool: call.tool, arguments: call.arguments },
    result: call.result,
  }));
  const callsJson = `${JSON.stringify(calls, null, 2)}\n`;
  writeFileSync(join(dir, "calls.json"), callsJson);

  const tools = (outcome.tools as { tools?: Array<{ name?: string }> }).tools ?? [];
  const meta = {
    sha256: createHash("sha256").update(callsJson).digest("hex"),
    toolsets: tools.map((tool) => tool.name ?? "").sort(),
    upstream: values.upstream,
    version: outcome.serverVersion,
  };
  writeFileSync(join(dir, "meta.json"), `${JSON.stringify(sortKeys(meta), null, 2)}\n`);

  process.stdout.write(`recorded ${calls.length} calls to ${dir}\n`);
}

async function run(scenario: ReturnType<typeof loadScenario>, upstream: Upstream): Promise<RunOutcome> {
  try {
    return await runScenario(scenario, upstream);
  } catch (error) {
    if (error instanceof FixtureMissError) process.exit(2);
    throw error;
  }
}

function upstreamOf(values: { replay?: string; upstream?: string }): Upstream {
  if (values.replay && values.upstream) die("pass only one of --replay or --upstream");
  if (values.replay) {
    return { command: process.execPath, args: [cliPath, "replay", `--fixtures=${resolve(values.replay)}`] };
  }
  if (values.upstream) {
    const [command, ...args] = values.upstream.split(/\s+/).filter(Boolean);
    if (!command) die("--upstream is empty");
    return { command, args };
  }
  die("one of --replay or --upstream is required");
}

try {
  await main();
} catch (error) {
  die(error instanceof Error ? error.message : String(error));
}
