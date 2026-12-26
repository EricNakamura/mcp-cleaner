import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  collectorStats,
  hashToken,
  revokeAllTokens,
  startCollector,
  utcDay,
} from "../../src/collector/collector.ts";
import type { Collector, CollectorOptions } from "../../src/collector/collector.ts";

const VALID_BATCH = {
  schema: 1,
  version: "0.5.0",
  mode: "shaper",
  sessions: 1,
  calls: 4,
  tokens_saved: 100,
  pruned_bytes: 50,
  pruned_fields: 2,
  expand_calls: 0,
  errors: 0,
} as const;

const DAILY_COLUMNS = [
  "calls",
  "day",
  "errors",
  "expand_calls",
  "mode",
  "pruned_bytes",
  "pruned_fields",
  "sessions",
  "tokens_saved",
  "version",
];

async function makeCollector(
  t: { after: (fn: () => Promise<void> | void) => void },
  options: Partial<CollectorOptions> = {},
): Promise<{ collector: Collector; dbPath: string }> {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-collector-"));
  const dbPath = join(dir, "collector.sqlite");
  const collector = await startCollector({ dbPath, ...options });
  t.after(async () => {
    await collector.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  return { collector, dbPath };
}

async function register(collector: Collector): Promise<{ status: number; token: string; raw: string }> {
  const response = await fetch(`${collector.url}/v1/register`, { method: "POST" });
  const raw = await response.text();
  const body = JSON.parse(raw) as { token?: string };
  return { status: response.status, token: body.token ?? "", raw };
}

async function sendEvent(
  collector: Collector,
  token: string | undefined,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  const requestHeaders: Record<string, string> = {
    "content-type": "application/json",
    ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
    ...headers,
  };
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  return fetch(`${collector.url}/v1/events`, {
    method: "POST",
    headers: requestHeaders,
    body: payload,
  });
}

test("register returns a new token once and stores only its SHA-256 hash, DB mode 600", async (t) => {
  const { collector, dbPath } = await makeCollector(t, { registerLimit: 100 });
  assert.equal(statSync(dbPath).mode & 0o777, 0o600);

  const logged: string[] = [];
  const original = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  console.log = (...args: unknown[]) => logged.push(args.map(String).join(" "));
  console.warn = (...args: unknown[]) => logged.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => logged.push(args.map(String).join(" "));
  console.info = (...args: unknown[]) => logged.push(args.map(String).join(" "));
  let first: Awaited<ReturnType<typeof register>>;
  let second: Awaited<ReturnType<typeof register>>;
  try {
    first = await register(collector);
    second = await register(collector);
    const response = await sendEvent(collector, first.token, VALID_BATCH);
    assert.equal(response.status, 204);
  } finally {
    Object.assign(console, original);
  }

  assert.equal(first!.status, 201);
  assert.equal(second!.status, 201);
  assert.ok(first!.token.length >= 32);
  assert.match(first!.token, /^[A-Za-z0-9_-]+$/);
  assert.notEqual(first!.token, second!.token);

  const rows = collector.db.prepare("SELECT token_hash FROM tokens ORDER BY token_hash").all() as Array<{
    token_hash: string;
  }>;
  assert.equal(rows.length, 2);
  const hashes = rows.map((row) => row.token_hash);
  assert.ok(hashes.includes(hashToken(first!.token)));
  assert.ok(hashes.includes(hashToken(second!.token)));
  assert.equal(hashes.includes(first!.token), false);

  const rawDb = readFileSync(dbPath);
  assert.equal(rawDb.includes(first!.token), false, "plaintext token must not be in SQLite");
  assert.equal(rawDb.includes(second!.token), false, "plaintext token must not be in SQLite");

  const dailyColumns = (
    collector.db.prepare("PRAGMA table_info(daily)").all() as Array<{ name: string }>
  )
    .map((column) => column.name)
    .sort();
  assert.deepEqual(dailyColumns, DAILY_COLUMNS);

  const tokenColumns = (collector.db.prepare("PRAGMA table_info(tokens)").all() as Array<{ name: string }>).map(
    (column) => column.name,
  );
  assert.deepEqual(tokenColumns.sort(), ["created_at", "token_hash"]);

  const rawText = rawDb.toString("utf8");
  for (const forbidden of [
    "install_id",
    "user-agent",
    "User-Agent",
    "Authorization",
    "Bearer",
    "x-forwarded-for",
    "127.0.0.1",
  ]) {
    assert.equal(rawText.includes(forbidden), false, `DB leaked ${forbidden}`);
  }
  assert.deepEqual(logged, [], "collector must not log request details");
});

test("register enforces the global token cap and per-IP rate limit with generic 429", async (t) => {
  const capped = await makeCollector(t, { maxTokens: 1, registerLimit: 100 });
  const first = await register(capped.collector);
  assert.equal(first.status, 201);
  const second = await register(capped.collector);
  assert.equal(second.status, 429);
  assert.equal(second.token, "");
  assert.deepEqual(JSON.parse(second.raw), { error: "too many requests" });

  const limited = await makeCollector(t, { maxTokens: 100, registerLimit: 1 });
  assert.equal((await register(limited.collector)).status, 201);
  const blocked = await fetch(`${limited.collector.url}/v1/register`, {
    method: "POST",
    headers: { "x-forwarded-for": "203.0.113.9, 127.0.0.1" },
  });
  assert.equal(blocked.status, 429);
  const blockedRaw = await blocked.text();
  assert.doesNotMatch(blockedRaw, /token_hash|sqlite|Bearer/i);
});

test("events enforce auth, content-type, 8KB limit and strict v1 whitelist", async (t) => {
  const { collector } = await makeCollector(t, { registerLimit: 100 });
  const { token } = await register(collector);

  const missing = await sendEvent(collector, undefined, VALID_BATCH);
  assert.equal(missing.status, 401);
  const missingBody = await missing.text();
  assert.deepEqual(JSON.parse(missingBody), { error: "unauthorized" });
  assert.equal(missing.headers.get("access-control-allow-origin"), null);

  const wrong = await sendEvent(collector, "a".repeat(43), VALID_BATCH);
  assert.equal(wrong.status, 401);
  assert.equal(await wrong.text(), missingBody, "401 must not reveal token existence");

  const malformed = await sendEvent(collector, token, VALID_BATCH, {
    authorization: "Basic abc",
  });
  assert.equal(malformed.status, 401);

  const contentType = await sendEvent(collector, token, VALID_BATCH, {
    "content-type": "text/plain",
  });
  assert.equal(contentType.status, 415);

  const big = await sendEvent(collector, token, `${JSON.stringify(VALID_BATCH)}${" ".repeat(9 * 1024)}`);
  assert.equal(big.status, 413);
  const bigRaw = await big.text();
  assert.doesNotMatch(bigRaw, /Bearer|token_hash/i);

  const invalidBodies: Array<[string, unknown]> = [
    ["unknown field server", { ...VALID_BATCH, server: "github" }],
    ["unknown field tool", { ...VALID_BATCH, tool: "list_pull_requests" }],
    ["unknown field path", { ...VALID_BATCH, path: "$[*].body" }],
    ["missing field", { ...VALID_BATCH, errors: undefined }],
    ["wrong schema", { ...VALID_BATCH, schema: 2 }],
    ["wrong mode", { ...VALID_BATCH, mode: "shadow" }],
    ["bad version", { ...VALID_BATCH, version: "latest" }],
    ["negative calls", { ...VALID_BATCH, calls: -1 }],
    ["float calls", { ...VALID_BATCH, calls: 1.5 }],
    ["sessions zero", { ...VALID_BATCH, sessions: 0 }],
    ["errors too big", { ...VALID_BATCH, errors: 1_000_000_001 }],
    ["tokens too big", { ...VALID_BATCH, tokens_saved: 1_000_000_000_001 }],
    ["array body", [VALID_BATCH]],
    ["null body", null],
    ["string field", { ...VALID_BATCH, calls: "4" }],
    ["non-json", "not json"],
  ];
  for (const [label, body] of invalidBodies) {
    const response = await sendEvent(collector, token, body);
    assert.equal(response.status, 400, label);
    assert.deepEqual(JSON.parse(await response.text()), { error: "bad request" }, label);
  }

  const accepted = await sendEvent(collector, token, VALID_BATCH);
  assert.equal(accepted.status, 204);
  assert.equal(await accepted.text(), "");
});

test("valid event increments the UTC daily aggregate without install id/IP/UA", async (t) => {
  const nowMs = Date.UTC(2026, 11, 25, 15, 30, 0);
  const { collector } = await makeCollector(t, { now: () => nowMs, registerLimit: 100 });
  const { token } = await register(collector);

  assert.equal((await sendEvent(collector, token, VALID_BATCH)).status, 204);
  assert.equal(
    (
      await sendEvent(collector, token, {
        ...VALID_BATCH,
        calls: 2,
        tokens_saved: 50,
        pruned_bytes: 25,
        pruned_fields: 1,
        expand_calls: 1,
        errors: 2,
      })
    ).status,
    204,
  );
  assert.equal(
    (
      await sendEvent(collector, token, {
        ...VALID_BATCH,
        mode: "passthrough",
        calls: 1,
        tokens_saved: 0,
        pruned_bytes: 0,
        pruned_fields: 0,
        errors: 1,
      })
    ).status,
    204,
  );

  const stats = collectorStats(collector.db);
  assert.equal(stats.registrations, 1);
  assert.equal(stats.daily.length, 2);
  assert.deepEqual(stats.daily[0], {
    day: utcDay(nowMs),
    schema: 1,
    version: "0.5.0",
    mode: "passthrough",
    sessions: 1,
    calls: 1,
    tokens_saved: 0,
    pruned_bytes: 0,
    pruned_fields: 0,
    expand_calls: 0,
    errors: 1,
  });
  assert.deepEqual(stats.daily[1], {
    day: utcDay(nowMs),
    schema: 1,
    version: "0.5.0",
    mode: "shaper",
    sessions: 2,
    calls: 6,
    tokens_saved: 150,
    pruned_bytes: 75,
    pruned_fields: 3,
    expand_calls: 1,
    errors: 2,
  });

  const rows = collector.db.prepare("SELECT * FROM daily").all() as Array<Record<string, unknown>>;
  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(), DAILY_COLUMNS);
    const line = JSON.stringify(row);
    for (const forbidden of ["127.0.0.1", "mozilla", "user-agent", token, hashToken(token)]) {
      assert.equal(line.includes(forbidden), false, `daily row leaked ${forbidden}`);
    }
  }
});

test("events rate limits by token and by IP in memory, returning generic 429", async (t) => {
  const perToken = await makeCollector(t, { registerLimit: 100, eventTokenLimit: 1, eventIpLimit: 100 });
  const token = (await register(perToken.collector)).token;
  assert.equal((await sendEvent(perToken.collector, token, VALID_BATCH)).status, 204);
  const tokenBlocked = await sendEvent(perToken.collector, token, VALID_BATCH);
  assert.equal(tokenBlocked.status, 429);
  assert.deepEqual(JSON.parse(await tokenBlocked.text()), { error: "too many requests" });

  const perIp = await makeCollector(t, { registerLimit: 100, eventTokenLimit: 100, eventIpLimit: 1 });
  const tokenA = (await register(perIp.collector)).token;
  const tokenB = (await register(perIp.collector)).token;
  assert.equal((await sendEvent(perIp.collector, tokenA, VALID_BATCH)).status, 204);
  assert.equal((await sendEvent(perIp.collector, tokenB, VALID_BATCH)).status, 429);
});

test("routes and methods are strict: healthz 200, 405 on wrong method, 404 elsewhere, no CORS", async (t) => {
  const { collector } = await makeCollector(t);

  const health = await fetch(`${collector.url}/healthz`);
  assert.equal(health.status, 200);
  assert.equal(await health.text(), "ok\n");
  assert.equal(health.headers.get("access-control-allow-origin"), null);

  const postHealth = await fetch(`${collector.url}/healthz`, { method: "POST" });
  assert.equal(postHealth.status, 405);

  for (const [path, method] of [
    ["/v1/register", "GET"],
    ["/v1/register", "PUT"],
    ["/v1/events", "GET"],
    ["/v1/events", "DELETE"],
  ] as const) {
    const response = await fetch(`${collector.url}${path}`, { method });
    assert.equal(response.status, 405, `${method} ${path}`);
    assert.equal(response.headers.get("allow"), "POST");
    assert.equal(response.headers.get("access-control-allow-origin"), null);
  }

  for (const path of ["/", "/v1", "/v1/stats", "/events", "/v1/events/extra"]) {
    const response = await fetch(`${collector.url}${path}`);
    assert.equal(response.status, 404, path);
    assert.equal(response.headers.get("access-control-allow-origin"), null);
  }
});

test("retention deletes daily buckets older than the configured UTC days", async (t) => {
  let nowMs = Date.UTC(2026, 0, 1, 12, 0, 0);
  const { collector } = await makeCollector(t, {
    now: () => nowMs,
    retentionDays: 2,
    registerLimit: 100,
  });
  const { token } = await register(collector);
  assert.equal((await sendEvent(collector, token, VALID_BATCH)).status, 204);
  assert.deepEqual(
    collectorStats(collector.db).daily.map((row) => row.day),
    ["2026-01-01"],
  );

  // 2026-01-05: cutoff for 2 days including today is 2026-01-04, so Jan 1 is pruned.
  nowMs = Date.UTC(2026, 0, 5, 12, 0, 0);
  assert.equal((await sendEvent(collector, token, VALID_BATCH)).status, 204);
  assert.deepEqual(
    collectorStats(collector.db).daily.map((row) => row.day),
    ["2026-01-05"],
  );
});

test("revoke-all invalidates tokens and admin stats read only aggregates", async (t) => {
  const { collector, dbPath } = await makeCollector(t, { registerLimit: 100 });
  const { token } = await register(collector);
  assert.equal((await sendEvent(collector, token, VALID_BATCH)).status, 204);
  assert.equal(revokeAllTokens(collector.db), 1);
  assert.equal((await sendEvent(collector, token, VALID_BATCH)).status, 401);
  assert.equal(collectorStats(collector.db).registrations, 0);

  const db = new DatabaseSync(dbPath);
  try {
    const text = JSON.stringify(collectorStats(db));
    assert.equal(text.includes(token), false);
    assert.equal(text.includes(hashToken(token)), false);
    assert.match(text, /tokens_saved/);
  } finally {
    db.close();
  }
});
