import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const cli = join(root, "src/cli.ts");
const scenario = join(root, "tests/fixtures/_selftest/scenario.json");
const fixtures = join(root, "tests/fixtures/_selftest");

type Run = { calls: string; report: string; spans: string };

function runAt(scenarioPath: string, fixturesDir: string, out: string, extra: string[] = []): Run {
  execFileSync(
    process.execPath,
    [cli, "lab", "run", `--scenario=${scenarioPath}`, `--replay=${fixturesDir}`, `--out=${out}`, ...extra],
    { cwd: root, encoding: "utf8" },
  );
  return {
    calls: readFileSync(join(out, "calls.jsonl"), "utf8"),
    report: readFileSync(join(out, "report.json"), "utf8"),
    spans: readFileSync(join(out, "spans.jsonl"), "utf8"),
  };
}

function run(out: string): Run {
  return runAt(scenario, fixtures, out);
}

function learn(traces: string, out: string): string {
  execFileSync(process.execPath, [cli, "lab", "learn", `--traces=${traces}`, `--out=${out}`], {
    cwd: root,
    encoding: "utf8",
  });
  return readFileSync(out, "utf8");
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

test("two runs produce byte-identical report.json, calls.jsonl and spans.jsonl", () => {
  const base = mkdtempSync(join(tmpdir(), "mcp-telemetry-det-"));
  const first = run(join(base, "a"));
  const second = run(join(base, "b"));

  assert.equal(sha(first.report), sha(second.report));
  assert.equal(sha(first.calls), sha(second.calls));
  assert.equal(sha(first.spans), sha(second.spans));
  assert.ok(first.report.endsWith("\n"));

  const report = JSON.parse(first.report);
  assert.deepEqual(Object.keys(report), [
    "expand_calls",
    "integrity",
    "mode",
    "scenario",
    "steps",
    "tokens_snowball",
    "tokens_tools",
    "tokens_total",
  ]);
  assert.equal(report.scenario, "selftest_pr_triage");
  assert.equal(report.mode, "passthrough");
  assert.equal(report.steps, 4);
  assert.equal(report.expand_calls, 0);
  assert.deepEqual(report.integrity, { failed: [], passed: true });
  assert.ok(report.tokens_snowball > report.tokens_total);
  assert.ok(report.tokens_total > 0);
});

test("spans come from a fixed counter, not the clock", () => {
  const base = mkdtempSync(join(tmpdir(), "mcp-telemetry-span-"));
  const { spans } = run(join(base, "a"));
  const rows = spans
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

  assert.equal(rows.length, 4);
  assert.deepEqual(Object.keys(rows[0]), [
    "trace_id",
    "span_id",
    "parent_span_id",
    "tool",
    "direction",
    "start_ns",
    "args_bytes",
    "result_bytes",
    "result_sha256",
    "status",
  ]);
  assert.deepEqual(
    rows.map((row) => row.start_ns),
    [0, 1_000_000, 2_000_000, 3_000_000],
  );
  assert.deepEqual(
    rows.map((row) => row.span_id),
    ["0000000000000000", "0000000000000001", "0000000000000002", "0000000000000003"],
  );
  assert.equal(rows[0].trace_id, sha("selftest_pr_triage").slice(0, 32));
  assert.ok(rows.every((row) => row.parent_span_id === null));
  assert.ok(rows.every((row) => row.direction === "downstream" && row.status === "ok"));
});

test("two shaper runs of the view scenario are byte-identical with one round-trip", () => {
  const base = mkdtempSync(join(tmpdir(), "mcp-telemetry-view-det-"));
  const viewScenario = join(root, "tests/scenarios/github_pr_view.json");
  const viewFixtures = join(root, "tests/fixtures/github/github_pr_triage");
  const policy = join(root, "tests/policy/github.json");
  const first = runAt(viewScenario, viewFixtures, join(base, "a"), [`--policy=${policy}`]);
  const second = runAt(viewScenario, viewFixtures, join(base, "b"), [`--policy=${policy}`]);

  assert.equal(sha(first.report), sha(second.report));
  assert.equal(sha(first.calls), sha(second.calls));
  assert.equal(sha(first.spans), sha(second.spans));

  const report = JSON.parse(first.report);
  assert.equal(report.scenario, "github_pr_view");
  assert.equal(report.mode, "shaper");
  assert.equal(report.steps, 1);
  assert.deepEqual(report.integrity, { failed: [], passed: true });
  assert.ok(report.tokens_snowball <= 35049);

  const rows = first.spans
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tool, "view_github_pr_triage");
  assert.equal(rows[0].status, "ok");
});

test("learn twice over the same traces is byte-identical", () => {
  const base = mkdtempSync(join(tmpdir(), "mcp-telemetry-learn-"));
  run(join(base, "run"));

  const first = learn(join(base, "run"), join(base, "p1.json"));
  const second = learn(join(base, "run"), join(base, "p2.json"));
  assert.equal(sha(first), sha(second));
  assert.ok(first.endsWith("\n"));

  const policy = JSON.parse(first);
  assert.equal(policy.version, 1);
  assert.equal(policy.server, "selftest");
  assert.deepEqual(policy.generated_from, {
    runs: 1,
    spans_sha256: sha(readFileSync(join(base, "run", "spans.jsonl"), "utf8")),
  });
  assert.deepEqual(policy.views, []);
  assert.ok(policy.prune.length > 0);
  assert.ok(policy.keep.some((rule: { reason: string }) => rule.reason === "hot_arg"));
});
