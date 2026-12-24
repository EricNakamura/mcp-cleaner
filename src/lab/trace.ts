import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJSON, sortKeys } from "../lib/canonical.ts";
import type { CallRecord } from "./runner.ts";
import type { Scenario } from "./scenario.ts";

export type TraceCall = {
  trace_id: string;
  seq: number;
  tool: string;
  arguments: Record<string, unknown>;
  result: unknown;
};

export type Span = {
  trace_id: string;
  span_id: string;
  parent_span_id: null;
  tool: string;
  direction: "downstream";
  start_ns: number;
  args_bytes: number;
  result_bytes: number;
  result_sha256: string;
  status: "ok" | "error";
};

/** One trace per run, derived from the scenario id: no clock, no randomness. */
export function traceId(scenarioId: string): string {
  return createHash("sha256").update(scenarioId).digest("hex").slice(0, 32);
}

// start_ns is a fixed step per call, not a measured duration: durations are
// non-deterministic and must never reach spans.jsonl.
const STEP_NS = 1_000_000;

export function buildTrace(
  scenario: Scenario,
  calls: CallRecord[],
): { calls: TraceCall[]; spans: Span[] } {
  const trace_id = traceId(scenario.scenario_id);
  const traceCalls = calls.map((call, seq) => ({
    trace_id,
    seq,
    tool: call.tool,
    arguments: call.arguments,
    result: call.result,
  }));
  const spans = calls.map((call, seq): Span => {
    const result = canonicalJSON(call.result);
    return {
      trace_id,
      span_id: seq.toString(16).padStart(16, "0"),
      parent_span_id: null,
      tool: call.tool,
      direction: "downstream",
      start_ns: seq * STEP_NS,
      args_bytes: Buffer.byteLength(canonicalJSON(call.arguments)),
      result_bytes: Buffer.byteLength(result),
      result_sha256: createHash("sha256").update(result).digest("hex"),
      status: isError(call.result) ? "error" : "ok",
    };
  });
  return { calls: traceCalls, spans };
}

/** Writes calls.jsonl, spans.jsonl and meta.json (what `lab learn` needs). */
export function writeTrace(outDir: string, scenario: Scenario, calls: CallRecord[]): void {
  const trace = buildTrace(scenario, calls);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "calls.jsonl"), jsonl(trace.calls));
  writeFileSync(join(outDir, "spans.jsonl"), jsonl(trace.spans));

  const assertPaths = scenario.steps
    .flatMap((step) => step.assert_paths_exist.map((path) => ({ path, tool: step.tool })))
    .sort((a, b) => compare(a.tool, b.tool) || compare(a.path, b.path));
  const meta = { assert_paths: assertPaths, scenario: scenario.scenario_id, server: scenario.server };
  writeFileSync(join(outDir, "meta.json"), `${JSON.stringify(sortKeys(meta), null, 2)}\n`);
}

function jsonl(rows: unknown[]): string {
  return rows.map((row) => `${JSON.stringify(row)}\n`).join("");
}

function isError(result: unknown): boolean {
  return typeof result === "object" && result !== null && (result as { isError?: unknown }).isError === true;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
