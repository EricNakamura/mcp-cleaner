import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { canonicalJSON } from "../lib/canonical.ts";

export type FixtureCall = {
  request: { tool: string; arguments: Record<string, unknown> };
  result: CallToolResult;
};

export type Fixtures = { tools: unknown; calls: Map<string, CallToolResult> };

/** Fixtures match on (tool, canonicalJSON(arguments)) only. */
export function fixtureKey(tool: string, args: unknown): string {
  return `${tool}\u0000${canonicalJSON(args)}`;
}

export function loadFixtures(dir: string): Fixtures {
  const tools: unknown = JSON.parse(readFileSync(join(dir, "tools.json"), "utf8"));
  const calls = JSON.parse(readFileSync(join(dir, "calls.json"), "utf8")) as FixtureCall[];
  const index = new Map<string, CallToolResult>();
  for (const call of calls) {
    index.set(fixtureKey(call.request.tool, call.request.arguments), call.result);
  }
  return { tools, calls: index };
}

export function findResult(fixtures: Fixtures, tool: string, args: unknown): CallToolResult | undefined {
  return fixtures.calls.get(fixtureKey(tool, args));
}

export async function serveFixtures(dir: string): Promise<void> {
  const fixtures = loadFixtures(dir);
  const server = new Server(
    { name: "mcp-telemetry-replay", version: "0.0.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => fixtures.tools as { tools: [] });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const args = request.params.arguments ?? {};
    const result = findResult(fixtures, request.params.name, args);
    if (!result) {
      process.stderr.write(`fixture miss: tool=${request.params.name} arguments=${canonicalJSON(args)}\n`);
      process.exit(2);
    }
    return result;
  });

  await server.connect(new StdioServerTransport());
}
