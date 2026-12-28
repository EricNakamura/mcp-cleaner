import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { loadPolicy } from "../../src/sidecar/policy.ts";
import {
  buildCatalogue,
  executeView,
  extractForEach,
  parseViews,
  validateViewsAgainstCatalog,
  viewToolName,
} from "../../src/sidecar/views.ts";
import type { View } from "../../src/sidecar/views.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const cli = join(root, "src/cli.ts");
const githubFixtures = join(root, "tests/fixtures/github/github_pr_triage");
const githubPolicy = join(root, "tests/policy/github.json");

const wrap = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });

const readOnlyTool = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  description: name,
  inputSchema: { type: "object" },
  annotations: { readOnlyHint: true },
  ...extra,
});

function makeView(overrides: Record<string, unknown> = {}): View {
  const views = parseViews([
    {
      name: "prs",
      root: { tool: "list", arguments: {} },
      leg: {
        tool: "get",
        for_each: { from: "root", path: "$[*].number", as: "pr" },
        arguments: { id: "${pr}" },
        join: "1:1",
      },
      ...overrides,
    },
  ]);
  assert.ok(views[0]);
  return views[0];
}

const defaultTools = [readOnlyTool("list"), readOnlyTool("get")];

test("parseViews defaults max_calls to 20, accepts custom limits and rejects collisions", () => {
  const defaultView = makeView();
  assert.equal(defaultView.max_calls, 20);
  assert.equal(viewToolName(defaultView), "view_prs");
  assert.equal(defaultView.leg.for_each.from, "root");

  const custom = makeView({ name: "custom", max_calls: 3 });
  assert.equal(custom.max_calls, 3);

  assert.throws(() => makeView({ name: "expand_handle" }), /collides with expand_handle/);
  assert.throws(
    () =>
      parseViews([
        { name: "dup", root: { tool: "list" }, leg: { tool: "get", for_each: { from: "root", path: "$[*].number", as: "pr" }, join: "1:1" } },
        { name: "dup", root: { tool: "list" }, leg: { tool: "get", for_each: { from: "root", path: "$[*].number", as: "pr" }, join: "1:1" } },
      ]),
    /duplicate view "view_dup"/,
  );
  assert.throws(() => makeView({ max_calls: 0 }), /max_calls must be a positive integer/);
  assert.throws(() => makeView({ leg: { tool: "get", for_each: { from: "leg", path: "$[*].number", as: "pr" }, join: "1:1" } }), /for_each.from must be "root"/);
  assert.throws(() => makeView({ leg: { tool: "get", for_each: { from: "root", path: "$[*].number", as: "pr" }, join: "N:M" } }), /join must be "1:1" or "1:N"/);
  assert.throws(() => parseViews("nope"), /"views" must be an array/);
});

test("loadPolicy rejects view collisions and keeps valid views", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-view-load-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "policy.json");
  writeFileSync(
    file,
    JSON.stringify({
      version: 2,
      server: "srv",
      prune: [],
      keep: [],
      views: [
        { name: "a", root: { tool: "list" }, leg: { tool: "get", for_each: { from: "root", path: "$[*].number", as: "pr" }, join: "1:1" } },
        { name: "a", root: { tool: "list" }, leg: { tool: "get", for_each: { from: "root", path: "$[*].number", as: "pr" }, join: "1:1" } },
      ],
    }),
  );
  assert.throws(() => loadPolicy(file), /duplicate view/);

  writeFileSync(
    file,
    JSON.stringify({
      version: 2,
      server: "srv",
      prune: [],
      keep: [],
      views: [
        { name: "ok", description: "ok", max_calls: 4, root: { tool: "list" }, leg: { tool: "get", for_each: { from: "root", path: "$[*].number", as: "pr" }, join: "1:N" } },
      ],
    }),
  );
  const loaded = loadPolicy(file);
  assert.equal(loaded.views.length, 1);
  assert.equal(loaded.views[0]?.max_calls, 4);
});

test("validateViewsAgainstCatalog requires readOnlyHint, existing tools and no upstream collision", () => {
  const view = makeView();
  const catalogue = validateViewsAgainstCatalog([view], defaultTools);
  assert.equal(catalogue.has("list"), true);

  assert.throws(() => validateViewsAgainstCatalog([view], [readOnlyTool("list")]), /unknown upstream tool "get"/);
  assert.throws(
    () => validateViewsAgainstCatalog([view], [readOnlyTool("list"), { name: "get", inputSchema: { type: "object" } }]),
    /not annotated readOnlyHint=true/,
  );
  assert.throws(
    () =>
      validateViewsAgainstCatalog([view], [
        readOnlyTool("list"),
        readOnlyTool("get", { annotations: { readOnlyHint: false } }),
      ]),
    /not annotated readOnlyHint=true/,
  );
  assert.throws(
    () => validateViewsAgainstCatalog([view], [...defaultTools, readOnlyTool("view_prs")]),
    /collides with upstream tool "view_prs"/,
  );
});

test("extractForEach fails on missing or ambiguous root matches", () => {
  const forEach = { from: "root" as const, path: "$[*].number", as: "pr" };
  assert.deepEqual(extractForEach([{ number: 1 }, { number: 2 }], forEach), [1, 2]);
  assert.throws(() => extractForEach([{ number: 1 }, {}], forEach), /matched 1 of 2/);
  assert.throws(() => extractForEach([{ labels: ["a", "b"] }], { from: "root", path: "$[*].labels[*]", as: "l" }), /more than once/);
  assert.deepEqual(extractForEach([], forEach), []);
});

test("fan-out runs legs in parallel and joins 1:N in root order despite out-of-order completion", async () => {
  const view = makeView({
    leg: {
      tool: "get",
      for_each: { from: "root", path: "$[*].number", as: "pr" },
      arguments: { id: "${pr}" },
      join: "1:N",
    },
  });
  let started = 0;
  const pending = new Map<number, () => void>();
  const callTool = (tool: string, args: Record<string, unknown>) => {
    if (tool === "list") {
      return Promise.resolve(wrap([{ number: 1, title: "A" }, { number: 2, title: "B" }, { number: 3, title: "C" }]));
    }
    const id = args.id as number;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("fan-out timeout: legs were not started in parallel")),
        1000,
      );
      started += 1;
      const finish = () => {
        clearTimeout(timer);
        resolve(wrap([{ filename: `f${id}a` }, { filename: `f${id}b` }]));
      };
      pending.set(id, finish);
      if (started === 3) {
        // Resolve out of order: join must still follow root item order.
        for (const finishId of [3, 2, 1]) pending.get(finishId)?.();
      }
    });
  };
  const joined = await executeView(view, {}, buildCatalogue(defaultTools), callTool);
  assert.deepEqual(joined, [
    { number: 1, title: "A", filename: "f1a" },
    { number: 1, title: "A", filename: "f1b" },
    { number: 2, title: "B", filename: "f2a" },
    { number: 2, title: "B", filename: "f2b" },
    { number: 3, title: "C", filename: "f3a" },
    { number: 3, title: "C", filename: "f3b" },
  ]);
});

test("1:1 join merges root and leg objects and leg fields win on collision", async () => {
  const view = makeView();
  const callTool = (tool: string, args: Record<string, unknown>) => {
    if (tool === "list") return Promise.resolve(wrap([{ number: 1, title: "root1" }, { number: 2, title: "root2" }]));
    return Promise.resolve(wrap({ id: args.id, title: `leg${String(args.id)}`, state: "open" }));
  };
  const joined = await executeView(view, {}, buildCatalogue(defaultTools), callTool);
  assert.deepEqual(joined, [
    { number: 1, title: "leg1", id: 1, state: "open" },
    { number: 2, title: "leg2", id: 2, state: "open" },
  ]);
});

test("a failing leg aborts the whole view instead of returning partial rows", async () => {
  const view = makeView({
    leg: {
      tool: "get",
      for_each: { from: "root", path: "$[*].number", as: "pr" },
      arguments: { id: "${pr}" },
      join: "1:1",
    },
  });
  const callTool = (tool: string, args: Record<string, unknown>) => {
    if (tool === "list") return Promise.resolve(wrap([{ number: 1 }, { number: 2 }, { number: 3 }]));
    if (args.id === 2) return Promise.reject(new Error("leg two exploded"));
    return Promise.resolve(wrap({ state: "open" }));
  };
  await assert.rejects(executeView(view, {}, buildCatalogue(defaultTools), callTool), /leg two exploded/);
});

test("fan-out cap defaults to 20 legs, is adjustable and fails before any leg call", async () => {
  const items = (count: number) => Array.from({ length: count }, (_, index) => ({ number: index + 1 }));
  let legCalls = 0;
  const caller = (rootItems: unknown[]) => (tool: string) => {
    if (tool === "list") return Promise.resolve(wrap(rootItems));
    legCalls += 1;
    return Promise.resolve(wrap({ ok: true }));
  };

  await assert.rejects(
    executeView(makeView(), {}, buildCatalogue(defaultTools), caller(items(21))),
    /fan-out needs 21 calls, above max_calls 20/,
  );
  assert.equal(legCalls, 0);

  const allowed = await executeView(makeView(), {}, buildCatalogue(defaultTools), caller(items(20)));
  assert.equal(Array.isArray(allowed) ? allowed.length : 0, 20);

  legCalls = 0;
  const custom = makeView({
    name: "capped",
    max_calls: 3,
    leg: {
      tool: "get",
      for_each: { from: "root", path: "$[*].number", as: "pr" },
      arguments: { id: "${pr}" },
      join: "1:1",
    },
  });
  await assert.rejects(
    executeView(custom, {}, buildCatalogue(defaultTools), caller(items(4))),
    /fan-out needs 4 calls, above max_calls 3/,
  );
  assert.equal(legCalls, 0);
  const ok = await executeView(custom, {}, buildCatalogue(defaultTools), caller(items(3)));
  assert.equal(Array.isArray(ok) ? ok.length : 0, 3);
  assert.equal(legCalls, 3);
});

test("missing required arguments, unresolved placeholders and bad payloads fail explicitly", async () => {
  const rootRequired = [
    readOnlyTool("list", { inputSchema: { type: "object", required: ["owner"], properties: { owner: { type: "string" } } } }),
    readOnlyTool("get", { inputSchema: { type: "object", required: ["id"], properties: { id: { type: "number" } } } }),
  ];
  await assert.rejects(
    executeView(makeView(), {}, buildCatalogue(rootRequired), async () => wrap([{ number: 1 }])),
    /missing required argument "owner" for tool "list"/,
  );

  const unresolved = makeView({
    leg: {
      tool: "get",
      for_each: { from: "root", path: "$[*].number", as: "pr" },
      arguments: { id: "${other}" },
      join: "1:1",
    },
  });
  await assert.rejects(
    executeView(unresolved, {}, buildCatalogue(defaultTools), async (tool) =>
      tool === "list" ? wrap([{ number: 1 }]) : wrap({}),
    ),
    /unresolved placeholder "\$\{other\}"/,
  );

  await assert.rejects(
    executeView(makeView(), {}, buildCatalogue([readOnlyTool("list")]), async () => wrap([{ number: 1 }])),
    /unknown upstream tool "get"/,
  );
  await assert.rejects(
    executeView(makeView(), {}, buildCatalogue([readOnlyTool("list"), { name: "get", annotations: { readOnlyHint: false } }]), async () => wrap([{ number: 1 }])),
    /not annotated readOnlyHint=true/,
  );
  await assert.rejects(
    executeView(makeView(), {}, buildCatalogue(defaultTools), async (tool) =>
      tool === "list"
        ? { isError: true, content: [{ type: "text", text: "upstream failed" }] }
        : wrap({}),
    ),
    /tool "list" failed: upstream failed/,
  );
  await assert.rejects(
    executeView(makeView(), {}, buildCatalogue(defaultTools), async (tool) =>
      tool === "list" ? { content: [{ type: "text", text: "not json" }] } : wrap({}),
    ),
    /tool "list" returned non-JSON content/,
  );
  await assert.rejects(
    executeView(makeView(), {}, buildCatalogue(defaultTools), async (tool) =>
      tool === "list" ? wrap([{ number: 1 }]) : wrap([{ a: 1 }]),
    ),
    /1:1 leg for root item 0 must return an object/,
  );
  const oneToN = makeView({
    name: "one_to_n",
    leg: {
      tool: "get",
      for_each: { from: "root", path: "$[*].number", as: "pr" },
      arguments: { id: "${pr}" },
      join: "1:N",
    },
  });
  await assert.rejects(
    executeView(oneToN, {}, buildCatalogue(defaultTools), async (tool) =>
      tool === "list" ? wrap([{ number: 1 }]) : wrap({ a: 1 }),
    ),
    /1:N leg for root item 0 must return an array/,
  );
});

type RawFixtures = {
  tools: unknown[];
  calls: Array<{ request: { tool: string; arguments: Record<string, unknown> }; result: unknown }>;
};

function writeFixtures(dir: string, fixtures: RawFixtures): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "tools.json"), `${JSON.stringify({ tools: fixtures.tools })}\n`);
  writeFileSync(join(dir, "calls.json"), `${JSON.stringify(fixtures.calls)}\n`);
}

function writePolicy(file: string, views: unknown[], prune: unknown[] = []): void {
  writeFileSync(
    file,
    `${JSON.stringify({ version: 2, server: "fixture", prune, keep: [], views }, null, 2)}\n`,
  );
}

function envFor(home: string): Record<string, string> {
  return Object.fromEntries(
    Object.entries({ ...process.env, HOME: home }).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

async function withReplaySidecar(
  fixtures: string,
  sidecarArgs: string[],
  run: (client: Client, stderr: () => string) => Promise<void>,
  env: Record<string, string> = envFor(mkdtempSync(join(tmpdir(), "mcp-cleaner-view-home-"))),
): Promise<void> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      cli,
      "sidecar",
      ...sidecarArgs,
      "--",
      process.execPath,
      cli,
      "replay",
      `--fixtures=${fixtures}`,
    ],
    stderr: "pipe",
    env,
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const client = new Client({ name: "views-test", version: "0.0.0" });
  await client.connect(transport);
  try {
    await run(client, () => stderr);
  } finally {
    await client.close().catch(() => {});
  }
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("view appears only in shaper, and passthrough never exposes or shapes it", async () => {
  await withReplaySidecar(
    githubFixtures,
    ["--mode=shaper", "--no-learn", `--policy=${githubPolicy}`],
    async (client) => {
      const listed = await client.listTools();
      const names = listed.tools.map((tool) => tool.name);
      assert.ok(names.includes("view_github_pr_triage"));
      assert.ok(names.includes("expand_handle"));
    },
  );

  await withReplaySidecar(
    githubFixtures,
    ["--mode=passthrough", "--no-learn", `--policy=${githubPolicy}`],
    async (client) => {
      const listed = await client.listTools();
      const names = listed.tools.map((tool) => tool.name);
      assert.equal(names.some((name) => name.startsWith("view_")), false);
      assert.equal(names.includes("expand_handle"), false);

      const result = await client.callTool({
        name: "list_pull_requests",
        arguments: { owner: "vercel", repo: "next.js", state: "open", perPage: 3 },
      });
      const content = result.content as Array<{ text: string }>;
      const payload = JSON.parse(content[0]!.text) as Array<Record<string, unknown>>;
      assert.equal(typeof payload[0]!.body, "string");
      assert.equal(content.length, 1);
    },
  );
});

test("a view-only policy still exposes expand_handle", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-view-expand-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const github = JSON.parse(readFileSync(githubPolicy, "utf8")) as { views: unknown[] };
  const policy = join(dir, "policy.json");
  writePolicy(policy, github.views, []);

  await withReplaySidecar(githubFixtures, ["--mode=shaper", "--no-learn", `--policy=${policy}`], async (client) => {
    const listed = await client.listTools();
    const names = listed.tools.map((tool) => tool.name);
    assert.ok(names.includes("view_github_pr_triage"));
    assert.ok(names.includes("expand_handle"));
  });
});

test("passthrough forwards a same-named tool upstream instead of executing a view", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-view-passthrough-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixtures = join(dir, "fixtures");
  writeFixtures(fixtures, {
    tools: [readOnlyTool("view_foo")],
    calls: [
      {
        request: { tool: "view_foo", arguments: {} },
        result: wrap({ upstream: true, raw: "untouched" }),
      },
    ],
  });
  const policy = join(dir, "policy.json");
  writePolicy(policy, [
    {
      name: "foo",
      root: { tool: "view_foo", arguments: {} },
      leg: { tool: "view_foo", for_each: { from: "root", path: "$[0].upstream", as: "x" }, arguments: {}, join: "1:1" },
    },
  ]);
  await withReplaySidecar(fixtures, ["--mode=passthrough", "--no-learn", `--policy=${policy}`], async (client) => {
    const listed = await client.listTools();
    assert.deepEqual(listed.tools.map((tool) => tool.name), ["view_foo"]);
    const result = await client.callTool({ name: "view_foo", arguments: {} });
    const content = result.content as Array<{ text: string }>;
    assert.deepEqual(JSON.parse(content[0]!.text), { upstream: true, raw: "untouched" });
  });
});

test("view call does parallel fan-out, prunes with handle notice and expand_handle recovers fields", async () => {
  await withReplaySidecar(
    githubFixtures,
    ["--mode=shaper", "--no-learn", `--policy=${githubPolicy}`],
    async (client) => {
      const result = await client.callTool({ name: "view_github_pr_triage", arguments: {} });
      const content = result.content as Array<{ text: string }>;
      assert.equal(content.length, 2);
      const rows = JSON.parse(content[0]!.text) as Array<Record<string, unknown>>;
      assert.equal(rows.length, 61);
      assert.deepEqual([...new Set(rows.map((row) => row.number))], [103662, 103660, 103659]);
      assert.ok(rows.every((row) => typeof row.title === "string"));
      assert.ok(rows.every((row) => typeof (row.user as { login?: unknown }).login === "string"));
      assert.ok(rows.every((row) => typeof row.filename === "string" && typeof row.status === "string"));
      assert.equal(rows.some((row) => "body" in row || "patch" in row), false);

      const notice = content[1]!.text;
      const handle = /handle=(h[0-9a-f]+)/.exec(notice)?.[1];
      assert.ok(handle);
      assert.match(notice, /\$\[\*\]\.body/);
      assert.match(notice, /\$\[\*\]\.patch/);

      const expanded = await client.callTool({
        name: "expand_handle",
        arguments: { handle, path: "$[*].body" },
      });
      const bodies = JSON.parse(((expanded.content as Array<{ text: string }>)[0] ?? { text: "[]" }).text) as unknown[];
      assert.equal(bodies.length, 61);
      assert.ok(bodies.every((body) => typeof body === "string" && body.length > 0));

      const missing = await client.callTool({
        name: "expand_handle",
        arguments: { handle, path: "$[*].nope" },
      });
      assert.equal((missing as { isError?: boolean }).isError, true);
    },
  );
});

test("view handle miss recalibrates only the exact (view, path) and preserves policy.views", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mcp-cleaner-view-miss-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, ".mcp-cleaner"), { recursive: true });
  const policyFile = join(home, ".mcp-cleaner", "mcp-telemetry-replay.json");
  writeFileSync(policyFile, readFileSync(githubPolicy));

  await withReplaySidecar(
    githubFixtures,
    ["--mode=shaper"],
    async (client) => {
      const result = await client.callTool({ name: "view_github_pr_triage", arguments: {} });
      const content = result.content as Array<{ text: string }>;
      const handle = /handle=(h[0-9a-f]+)/.exec(content[1]!.text)?.[1];
      assert.ok(handle);
      const expanded = await client.callTool({
        name: "expand_handle",
        arguments: { handle, path: "$[*].body" },
      });
      assert.equal((expanded as { isError?: boolean }).isError, undefined);
    },
    envFor(home),
  );

  const afterMiss = JSON.parse(readFileSync(policyFile, "utf8")) as {
    prune: Array<{ tool: string; path: string }>;
    keep: Array<{ tool: string; path: string; reason: string }>;
    views: Array<{ name: string }>;
    evidence?: Array<{ tool: string; path: string; misses: number }>;
  };
  assert.equal(
    afterMiss.prune.some((rule) => rule.tool === "view_github_pr_triage" && rule.path === "$[*].body"),
    false,
  );
  assert.ok(
    afterMiss.keep.some(
      (entry) => entry.tool === "view_github_pr_triage" && entry.path === "$[*].body" && entry.reason === "handle_miss",
    ),
  );
  assert.equal(
    afterMiss.prune.some((rule) => rule.tool === "list_pull_requests" && rule.path === "$[*].body"),
    true,
  );
  assert.equal(
    afterMiss.prune.some((rule) => rule.tool === "view_github_pr_triage" && rule.path === "$[*].patch"),
    true,
  );
  assert.deepEqual(afterMiss.views.map((view) => view.name), ["github_pr_triage"]);
  assert.equal(
    afterMiss.evidence?.some(
      (entry) => entry.tool === "view_github_pr_triage" && entry.path === "$[*].body" && entry.misses === 1,
    ),
    true,
  );

  await withReplaySidecar(
    githubFixtures,
    ["--mode=shaper"],
    async (client) => {
      const result = await client.callTool({ name: "view_github_pr_triage", arguments: {} });
      const content = result.content as Array<{ text: string }>;
      const rows = JSON.parse(content[0]!.text) as Array<Record<string, unknown>>;
      assert.ok(rows.every((row) => typeof row.body === "string" && row.body.length > 0));
      assert.equal(content[1]!.text.includes("$[*].body"), false);
    },
    envFor(home),
  );
});

test("a failing leg turns the view call into an explicit JSON-RPC error, never partial data", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-view-fail-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixtures = join(dir, "fixtures");
  writeFixtures(fixtures, {
    tools: [readOnlyTool("list"), readOnlyTool("get")],
    calls: [
      { request: { tool: "list", arguments: {} }, result: wrap([{ number: 1, title: "A" }]) },
      {
        request: { tool: "get", arguments: { id: 1 } },
        result: { isError: true, content: [{ type: "text", text: "leg exploded" }] },
      },
    ],
  });
  const policy = join(dir, "policy.json");
  writePolicy(policy, [
    {
      name: "prs",
      root: { tool: "list", arguments: {} },
      leg: { tool: "get", for_each: { from: "root", path: "$[*].number", as: "pr" }, arguments: { id: "${pr}" }, join: "1:1" },
    },
  ]);

  await withReplaySidecar(fixtures, ["--mode=shaper", "--no-learn", `--policy=${policy}`], async (client) => {
    await assert.rejects(
      client.callTool({ name: "view_prs", arguments: {} }),
      /leg exploded/,
    );
  });
});

test("missing root argument gives an explicit view call error", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-view-args-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixtures = join(dir, "fixtures");
  writeFixtures(fixtures, {
    tools: [
      readOnlyTool("read", { inputSchema: { type: "object", required: ["owner"], properties: { owner: { type: "string" } } } }),
    ],
    calls: [{ request: { tool: "read", arguments: { owner: "x" } }, result: wrap({ ok: true }) }],
  });
  const policy = join(dir, "policy.json");
  writePolicy(policy, [
    {
      name: "args",
      root: { tool: "read", arguments: {} },
      leg: { tool: "read", for_each: { from: "root", path: "$[0].owner", as: "x" }, arguments: { owner: "${x}" }, join: "1:1" },
    },
  ]);

  await withReplaySidecar(fixtures, ["--mode=shaper", "--no-learn", `--policy=${policy}`], async (client) => {
    const listed = await client.listTools();
    assert.ok(listed.tools.some((tool) => tool.name === "view_args"));
    await assert.rejects(
      client.callTool({ name: "view_args", arguments: {} }),
      /missing required argument "owner" for tool "read"/,
    );
  });
});

test("catalogue collisions and non-readOnly references fail open with stderr warning and intact traffic", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-view-open-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixtures = join(dir, "fixtures");
  const icons = [{ src: "data:image/png;base64,AAAA" }];
  writeFixtures(fixtures, {
    tools: [
      readOnlyTool("read", { icons }),
      readOnlyTool("view_foo", { icons }),
      { name: "plain", description: "no readonly hint", inputSchema: { type: "object" }, icons },
    ],
    calls: [{ request: { tool: "read", arguments: {} }, result: wrap({ ok: true, body: "secret" }) }],
  });

  const collisionPolicy = join(dir, "collision.json");
  writePolicy(collisionPolicy, [
    {
      name: "foo",
      root: { tool: "read", arguments: {} },
      leg: { tool: "read", for_each: { from: "root", path: "$[0].ok", as: "x" }, arguments: {}, join: "1:1" },
    },
  ]);
  await withReplaySidecar(fixtures, ["--mode=shaper", "--no-learn", `--policy=${collisionPolicy}`], async (client, stderr) => {
    const listed = await client.listTools();
    const names = listed.tools.map((tool) => tool.name);
    assert.equal(names.includes("expand_handle"), false);
    assert.equal(names.includes("view_foo"), true);
    assert.equal(names.filter((name) => name === "view_foo").length, 1);
    assert.deepEqual((listed.tools.find((tool) => tool.name === "read") as { icons?: unknown }).icons, icons);
    const result = await client.callTool({ name: "read", arguments: {} });
    const payload = JSON.parse(((result.content as Array<{ text: string }>)[0] ?? { text: "{}" }).text);
    assert.equal(payload.body, "secret");
    await wait(20);
    assert.match(stderr(), /ignoring policy: policy: view "view_foo" collides with upstream tool "view_foo"/);
  });

  const nonReadOnlyPolicy = join(dir, "readonly.json");
  writePolicy(nonReadOnlyPolicy, [
    {
      name: "plain",
      root: { tool: "plain", arguments: {} },
      leg: { tool: "read", for_each: { from: "root", path: "$[0].ok", as: "x" }, arguments: {}, join: "1:1" },
    },
  ]);
  await withReplaySidecar(fixtures, ["--mode=shaper", "--no-learn", `--policy=${nonReadOnlyPolicy}`], async (client, stderr) => {
    const listed = await client.listTools();
    assert.equal(listed.tools.some((tool) => tool.name === "view_plain"), false);
    assert.equal(listed.tools.some((tool) => tool.name === "expand_handle"), false);
    await wait(20);
    assert.match(stderr(), /ignoring policy: policy: view "view_plain" tool "plain" is not annotated readOnlyHint=true/);
  });

  const unknownPolicy = join(dir, "unknown.json");
  writePolicy(unknownPolicy, [
    {
      name: "missing",
      root: { tool: "nope", arguments: {} },
      leg: { tool: "read", for_each: { from: "root", path: "$[0].ok", as: "x" }, arguments: {}, join: "1:1" },
    },
  ]);
  await withReplaySidecar(fixtures, ["--mode=shaper", "--no-learn", `--policy=${unknownPolicy}`], async (client, stderr) => {
    const listed = await client.listTools();
    assert.equal(listed.tools.some((tool) => tool.name === "view_missing"), false);
    await wait(20);
    assert.match(stderr(), /references unknown upstream tool "nope"/);
  });
});

test("policy load collisions fail open in the sidecar with a warning and untouched traffic", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-view-load-open-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixtures = join(dir, "fixtures");
  const icons = [{ src: "data:image/png;base64,AAAA" }];
  writeFixtures(fixtures, {
    tools: [readOnlyTool("read", { icons })],
    calls: [{ request: { tool: "read", arguments: {} }, result: wrap({ ok: true, body: "secret" }) }],
  });
  const policy = join(dir, "policy.json");
  writePolicy(policy, [
    {
      name: "expand_handle",
      root: { tool: "read", arguments: {} },
      leg: { tool: "read", for_each: { from: "root", path: "$[0].ok", as: "x" }, arguments: {}, join: "1:1" },
    },
  ]);

  await withReplaySidecar(fixtures, ["--mode=shaper", "--no-learn", `--policy=${policy}`], async (client, stderr) => {
    const listed = await client.listTools();
    assert.deepEqual((listed.tools.find((tool) => tool.name === "read") as { icons?: unknown }).icons, icons);
    assert.equal(listed.tools.some((tool) => tool.name === "expand_handle"), false);
    const result = await client.callTool({ name: "read", arguments: {} });
    const payload = JSON.parse(((result.content as Array<{ text: string }>)[0] ?? { text: "{}" }).text);
    assert.equal(payload.body, "secret");
    await wait(20);
    assert.match(stderr(), /ignoring unreadable policy: policy: view "view_expand_handle" collides with expand_handle/);
  });
});
