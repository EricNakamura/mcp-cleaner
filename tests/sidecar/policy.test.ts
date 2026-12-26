import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { SessionDigest } from "../../src/lineage/digest.ts";
import { applySession } from "../../src/sidecar/learn.ts";
import { createLockOwner, releaseFileLock, tryAcquireFileLock } from "../../src/sidecar/file-lock.ts";
import { emptyPolicy, loadPolicy, savePolicy, updatePolicy } from "../../src/sidecar/policy.ts";

const execFileAsync = promisify(execFile);
const policyModule = new URL("../../src/sidecar/policy.ts", import.meta.url).href;
const learnModule = new URL("../../src/sidecar/learn.ts", import.meta.url).href;

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeSession(
  server: string,
  paths: Array<[string, number]> = [],
  misses: Array<[string, string]> = [],
): SessionDigest {
  return {
    server,
    calls: paths.length
      ? [
          {
            tool: "list",
            argKeys: [],
            paths: paths.map(([path, bytes]) => ({
              path,
              bytes,
              count: 1,
              nulls: 0,
              empties: 0,
              values: [`value:${path}`],
            })),
          },
        ]
      : [],
    misses: misses.map(([tool, path]) => ({ tool, path })),
  };
}

test("emptyPolicy and loadPolicy include the static $schema rule", (t) => {
  const dir = tempDir("mcp-cleaner-policy-static-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "srv.json");

  assert.deepEqual(emptyPolicy("srv").prune, [
    { tool: "tools/list", path: "$..icons", reason: "static" },
    { tool: "tools/list", path: "$.._links", reason: "static" },
    { tool: "tools/list", path: "$..$schema", reason: "static" },
  ]);

  writeFileSync(
    file,
    JSON.stringify({
      version: 2,
      server: "srv",
      prune: [{ tool: "t", path: "$.x", reason: "old" }],
      keep: [],
      views: [],
    }),
  );
  const loaded = loadPolicy(file);
  assert.deepEqual(
    loaded.prune.filter((rule) => rule.tool === "tools/list"),
    [
      { tool: "tools/list", path: "$..icons", reason: "static" },
      { tool: "tools/list", path: "$.._links", reason: "static" },
      { tool: "tools/list", path: "$..$schema", reason: "static" },
    ],
  );
});

test("updatePolicy releases the lock on success and on error", (t) => {
  const dir = tempDir("mcp-cleaner-policy-lock-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "srv.json");
  const lockFile = `${file}.lock`;

  updatePolicy(file, () => emptyPolicy("srv"));
  assert.equal(existsSync(lockFile), false);

  const before = readFileSync(file, "utf8");
  assert.throws(
    () =>
      updatePolicy(file, () => {
        throw new Error("boom");
      }),
    /boom/,
  );
  assert.equal(existsSync(lockFile), false);
  assert.equal(readFileSync(file, "utf8"), before);
});

test("a dead or malformed lock is taken over and removed", (t) => {
  const dir = tempDir("mcp-cleaner-policy-stale-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "srv.json");
  const lockFile = `${file}.lock`;

  writeFileSync(lockFile, "99999999:dead\n");
  const policy = updatePolicy(file, () => emptyPolicy("srv"));
  assert.equal(policy.server, "srv");
  assert.equal(existsSync(lockFile), false);

  writeFileSync(lockFile, "not-a-pid\n");
  updatePolicy(file, (base) => ({ ...base!, keep: [{ tool: "t", path: "$.x", reason: "manual" }] }));
  assert.equal(existsSync(lockFile), false);
  assert.equal(loadPolicy(file).keep.length, 1);
});

test("a live lock is not stolen and only its owner releases it", (t) => {
  const dir = tempDir("mcp-cleaner-policy-live-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lockFile = join(dir, "srv.json.lock");
  const owner = createLockOwner();
  const other = createLockOwner();

  assert.equal(tryAcquireFileLock(lockFile, owner), true);
  assert.equal(tryAcquireFileLock(lockFile, other), false);
  releaseFileLock(lockFile, other);
  assert.equal(existsSync(lockFile), true);
  releaseFileLock(lockFile, owner);
  assert.equal(existsSync(lockFile), false);
});

test("same base and session produce byte-identical policy files with no lock left", (t) => {
  const dir = tempDir("mcp-cleaner-policy-determinism-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = join(dir, "a", "srv.json");
  const second = join(dir, "b", "srv.json");
  const base = emptyPolicy("srv");
  base.evidence?.push({ tool: "list", path: "$.z", sessions: 1, misses: 0, bytes: 2 });
  base.keep.push({ tool: "z", path: "$.manual", reason: "manual" });
  savePolicy(first, base);
  savePolicy(second, base);

  const session = makeSession("srv", [
    ["$.b", 5],
    ["$.a", 7],
    ["$.z", 2],
  ]);
  updatePolicy(first, (current) => applySession(current!, session));
  updatePolicy(second, (current) => applySession(current!, session));

  assert.deepEqual(readFileSync(first), readFileSync(second));
  assert.equal(existsSync(`${first}.lock`), false);
  assert.equal(existsSync(`${second}.lock`), false);
  const final = loadPolicy(first);
  assert.deepEqual(
    final.evidence?.map((entry) => [entry.tool, entry.path, entry.sessions]),
    [
      ["list", "$.a", 1],
      ["list", "$.b", 1],
      ["list", "$.z", 2],
    ],
  );
});

test("a miss removes a pruned rule and later clean sessions do not resurrect it", (t) => {
  const dir = tempDir("mcp-cleaner-policy-miss-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "srv.json");

  const base = emptyPolicy("srv");
  base.prune.push({ tool: "t", path: "$.body", reason: "never_read", bytes: 10 });
  base.evidence?.push({ tool: "t", path: "$.body", sessions: 2, misses: 0, bytes: 10 });
  savePolicy(file, base);

  updatePolicy(file, (current) => applySession(current!, makeSession("srv", [], [["t", "$.body"]])));
  let final = loadPolicy(file);
  assert.equal(final.evidence?.find((entry) => entry.tool === "t")?.misses, 1);
  assert.equal(final.evidence?.find((entry) => entry.tool === "t")?.sessions, 0);
  assert.equal(final.prune.some((rule) => rule.tool === "t" && rule.path === "$.body"), false);

  updatePolicy(file, (current) =>
    applySession(current!, {
      server: "srv",
      calls: [
        {
          tool: "t",
          argKeys: [],
          paths: [{ path: "$.body", bytes: 10, count: 1, nulls: 0, empties: 0, values: ["clean"] }],
        },
      ],
      misses: [],
    }),
  );
  final = loadPolicy(file);
  assert.equal(final.evidence?.find((entry) => entry.tool === "t")?.misses, 1);
  assert.equal(final.evidence?.find((entry) => entry.tool === "t")?.sessions, 1);
  assert.equal(final.prune.some((rule) => rule.tool === "t" && rule.path === "$.body"), false);
});

test("two concurrent processes merge evidence by (tool, path) without losing sessions", async (t) => {
  const dir = tempDir("mcp-cleaner-policy-concurrent-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "srv.json");

  const base = emptyPolicy("srv");
  const manual = { tool: "manual", path: "$.kept", reason: "manual" };
  base.keep.push(manual);
  savePolicy(file, base);

  const rounds = 20;
  const child = `
    import { updatePolicy, emptyPolicy } from ${JSON.stringify(policyModule)};
    import { applySession } from ${JSON.stringify(learnModule)};
    const file = process.env.POLICY_FILE;
    const session = JSON.parse(process.env.SESSION_JSON);
    const rounds = Number(process.env.ROUNDS);
    for (let i = 0; i < rounds; i++) {
      updatePolicy(file, (base) => applySession(base ?? emptyPolicy(session.server), session));
    }
  `;
  const run = (session: SessionDigest) =>
    execFileAsync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", child], {
      env: {
        ...process.env,
        POLICY_FILE: file,
        SESSION_JSON: JSON.stringify(session),
        ROUNDS: String(rounds),
      },
    });

  await Promise.all([
    run(makeSession("srv", [["$.shared", 400], ["$.a", 320]])),
    run(makeSession("srv", [["$.shared", 400], ["$.b", 330]])),
  ]);

  const final = loadPolicy(file);
  assert.equal(existsSync(`${file}.lock`), false);
  assert.deepEqual(final.keep, [manual]);
  assert.deepEqual(
    final.evidence?.map((entry) => [entry.tool, entry.path, entry.sessions, entry.misses]),
    [
      ["list", "$.a", rounds, 0],
      ["list", "$.b", rounds, 0],
      ["list", "$.shared", rounds * 2, 0],
    ],
  );
  assert.equal(final.prune.some((rule) => rule.tool === "list" && rule.path === "$.shared"), true);
});
