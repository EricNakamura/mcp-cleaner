import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sortKeys } from "../lib/canonical.ts";
import { countTokens, snowball } from "./metrics.ts";

export type Report = {
  expand_calls: number;
  integrity: { failed: string[]; passed: boolean };
  mode: string;
  scenario: string;
  steps: number;
  tokens_snowball: number;
  tokens_tools: number;
  tokens_total: number;
};

export function buildReport(input: {
  scenario: string;
  mode: string;
  tools: unknown;
  results: unknown[];
  failed: string[];
  expandCalls?: number;
}): Report {
  const tokensTools = countTokens(input.tools);
  const resultTokens = input.results.map((result) => countTokens(result));
  return {
    expand_calls: input.expandCalls ?? 0,
    integrity: { failed: input.failed, passed: input.failed.length === 0 },
    mode: input.mode,
    scenario: input.scenario,
    steps: input.results.length,
    tokens_snowball: snowball(tokensTools, resultTokens),
    tokens_tools: tokensTools,
    tokens_total: resultTokens.reduce((sum, tokens) => sum + tokens, 0),
  };
}

/** Writes report.json: keys sorted, 2-space indent, trailing newline. */
export function writeReport(outDir: string, report: Report): string {
  const json = `${JSON.stringify(sortKeys(report), null, 2)}\n`;
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "report.json"), json);
  return json;
}
