import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { JSONPath } from "jsonpath-plus";
import { expandStep } from "./scenario.ts";
import type { Call, Scenario } from "./scenario.ts";

export type Upstream = { command: string; args: string[] };

export type CallRecord = {
  stepId: string;
  tool: string;
  arguments: Record<string, unknown>;
  result: unknown;
};

export type RunOutcome = {
  tools: unknown;
  calls: CallRecord[];
  failed: string[];
  serverVersion: string;
};

/** The replay server exited 2 on a fixture miss; the lab propagates the code. */
export class FixtureMissError extends Error {}

export async function runScenario(scenario: Scenario, upstream: Upstream): Promise<RunOutcome> {
  const transport = new StdioClientTransport({
    command: upstream.command,
    args: upstream.args,
    stderr: "pipe",
    // The SDK strips env by default; upstream servers need their credentials.
    env: Object.fromEntries(
      Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined),
    ),
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
    process.stderr.write(chunk);
  });

  const client = new Client({ name: "mcp-telemetry-lab", version: "0.0.0" });
  await client.connect(transport);

  const tools = await client.listTools();
  const results = new Map<string, unknown>();
  const calls: CallRecord[] = [];
  const failed: string[] = [];

  try {
    for (const step of scenario.steps) {
      for (const call of expandStep(step, results)) {
        const result = await client.callTool({ name: call.tool, arguments: call.arguments });
        calls.push({ stepId: call.stepId, tool: call.tool, arguments: call.arguments, result });
        // shortcut: for a for_each step the last call's parsed result wins; no M0
        // scenario chains for_each off an expanded step.
        results.set(step.id, evaluate(call, result, failed));
      }
    }
  } catch (error) {
    if (stderr.includes("fixture miss:")) throw new FixtureMissError(stderr.trim());
    throw error;
  } finally {
    await client.close().catch(() => {});
  }

  return { tools, calls, failed, serverVersion: client.getServerVersion()?.version ?? "unknown" };
}

function evaluate(call: Call, result: unknown, failed: string[]): unknown {
  const content = (result as { content?: unknown }).content;
  const first = Array.isArray(content) ? (content[0] as { text?: unknown } | undefined) : undefined;
  const text = first?.text;

  if (typeof text !== "string") {
    for (const path of call.assertPaths) failed.push(`${call.stepId}: ${path} (content[0].text is missing)`);
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    for (const path of call.assertPaths) failed.push(`${call.stepId}: ${path} (content[0].text is not JSON)`);
    return undefined;
  }

  for (const path of call.assertPaths) {
    const matches = JSONPath({ path, json: parsed as object, wrap: true }) as unknown[];
    if (matches.length === 0) failed.push(`${call.stepId}: ${path}`);
  }
  return parsed;
}
