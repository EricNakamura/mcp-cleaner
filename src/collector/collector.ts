import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { validateTelemetryBatch } from "../telemetry/schema.ts";
import type { TelemetryBatch } from "../telemetry/schema.ts";

export const DAY_MS = 86_400_000;
export const DEFAULT_MAX_TOKENS = 10_000;
export const DEFAULT_RETENTION_DAYS = 90;
export const DEFAULT_MAX_BODY_BYTES = 8 * 1024;
export const DEFAULT_REGISTER_LIMIT = 5;
export const DEFAULT_REGISTER_WINDOW_MS = 3_600_000;
export const DEFAULT_EVENT_TOKEN_LIMIT = 60;
export const DEFAULT_EVENT_IP_LIMIT = 120;
export const DEFAULT_EVENT_WINDOW_MS = 60_000;

const TOKEN_RE = /^Bearer ([A-Za-z0-9_-]{32,256})$/;

export type CollectorOptions = {
  dbPath: string;
  host?: string;
  port?: number;
  maxTokens?: number;
  retentionDays?: number;
  maxBodyBytes?: number;
  registerLimit?: number;
  registerWindowMs?: number;
  eventTokenLimit?: number;
  eventIpLimit?: number;
  eventWindowMs?: number;
  now?: () => number;
};

export type CollectorDailyRow = TelemetryBatch & { day: string };

export type CollectorStats = {
  registrations: number;
  daily: CollectorDailyRow[];
};

export type Collector = {
  url: string;
  port: number;
  db: DatabaseSync;
  close: () => Promise<void>;
};

function isPositiveInt(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 1 ? value : fallback;
}

export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** CSPRNG, 32 bytes, base64url (43 chars); only the SHA-256 hash is stored server-side. */
export function generateToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Keeps events for `retentionDays` UTC days including today; deletes older days. */
export function pruneEvents(db: DatabaseSync, nowMs: number, retentionDays: number): number {
  const days = Math.max(1, Math.floor(retentionDays));
  const cutoff = utcDay(nowMs - (days - 1) * DAY_MS);
  const result = db.prepare("DELETE FROM daily WHERE day < ?").run(cutoff);
  return Number(result.changes ?? 0);
}

export function collectorStats(db: DatabaseSync): CollectorStats {
  const registrations = Number(
    (db.prepare("SELECT COUNT(*) AS n FROM tokens").get() as { n?: number } | undefined)?.n ?? 0,
  );
  const rows = db
    .prepare(
      `SELECT day, version, mode, sessions, calls, tokens_saved, pruned_bytes,
              pruned_fields, expand_calls, errors
         FROM daily
        ORDER BY day, version, mode`,
    )
    .all() as Array<Record<string, unknown>>;
  const daily: CollectorDailyRow[] = rows.map((row) => ({
    day: String(row.day),
    schema: 1,
    version: String(row.version),
    mode: row.mode === "passthrough" ? "passthrough" : "shaper",
    sessions: Number(row.sessions),
    calls: Number(row.calls),
    tokens_saved: Number(row.tokens_saved),
    pruned_bytes: Number(row.pruned_bytes),
    pruned_fields: Number(row.pruned_fields),
    expand_calls: Number(row.expand_calls),
    errors: Number(row.errors),
  }));
  return { registrations, daily };
}

export function revokeAllTokens(db: DatabaseSync): number {
  const result = db.prepare("DELETE FROM tokens").run();
  return Number(result.changes ?? 0);
}

function openDb(dbPath: string): DatabaseSync {
  if (dbPath !== ":memory:") {
    const dir = dirname(dbPath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ":memory:") chmodSync(dbPath, 0o600);
  db.exec(`
    CREATE TABLE IF NOT EXISTS tokens (
      token_hash TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS daily (
      day TEXT NOT NULL,
      version TEXT NOT NULL,
      mode TEXT NOT NULL,
      sessions INTEGER NOT NULL,
      calls INTEGER NOT NULL,
      tokens_saved INTEGER NOT NULL,
      pruned_bytes INTEGER NOT NULL,
      pruned_fields INTEGER NOT NULL,
      expand_calls INTEGER NOT NULL,
      errors INTEGER NOT NULL,
      PRIMARY KEY (day, version, mode)
    ) WITHOUT ROWID;
  `);
  return db;
}

function createRateLimiter(now: () => number) {
  const entries = new Map<string, { count: number; resetAt: number }>();
  return {
    allow(key: string, limit: number, windowMs: number): boolean {
      const t = now();
      if (entries.size > 5000) {
        for (const [entryKey, entry] of entries) {
          if (entry.resetAt <= t) entries.delete(entryKey);
        }
      }
      const max = Math.max(1, Math.floor(limit));
      const current = entries.get(key);
      if (!current || current.resetAt <= t) {
        entries.set(key, { count: 1, resetAt: t + Math.max(1, Math.floor(windowMs)) });
        return 1 <= max;
      }
      current.count += 1;
      return current.count <= max;
    },
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(payload)),
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(payload);
}

function sendMethodNotAllowed(res: ServerResponse, allow: string): void {
  sendJson(res, 405, { error: "method not allowed" }, { allow });
}

function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer | "too_large"> {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks: Buffer[] = [];
    const declared = req.headers["content-length"];
    if (typeof declared === "string" && Number(declared) > maxBytes) tooLarge = true;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on("end", () => resolve(tooLarge ? "too_large" : Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function clientIp(req: IncomingMessage): string {
  // Behind the trusted TLS proxy the real client is the rightmost entry (the
  // proxy appends it); the leftmost part is client-controlled and spoofable.
  const forwarded = req.headers["x-forwarded-for"];
  const raw = Array.isArray(forwarded) ? forwarded.join(",") : forwarded;
  const entries = raw?.split(",").map((entry) => entry.trim()).filter(Boolean) ?? [];
  return entries.at(-1) || req.socket.remoteAddress || "unknown";
}

function bearerToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (typeof header !== "string") return undefined;
  return TOKEN_RE.exec(header.trim())?.[1];
}

function isJsonContentType(req: IncomingMessage): boolean {
  const header = req.headers["content-type"];
  if (typeof header !== "string") return false;
  return header.split(";")[0]!.trim().toLowerCase() === "application/json";
}

export async function startCollector(options: CollectorOptions): Promise<Collector> {
  const now = options.now ?? Date.now;
  const host = options.host ?? "127.0.0.1";
  const maxTokens = isPositiveInt(options.maxTokens, DEFAULT_MAX_TOKENS);
  const retentionDays = isPositiveInt(options.retentionDays, DEFAULT_RETENTION_DAYS);
  const maxBodyBytes = isPositiveInt(options.maxBodyBytes, DEFAULT_MAX_BODY_BYTES);
  const registerLimit = isPositiveInt(options.registerLimit, DEFAULT_REGISTER_LIMIT);
  const registerWindowMs = isPositiveInt(options.registerWindowMs, DEFAULT_REGISTER_WINDOW_MS);
  const eventTokenLimit = isPositiveInt(options.eventTokenLimit, DEFAULT_EVENT_TOKEN_LIMIT);
  const eventIpLimit = isPositiveInt(options.eventIpLimit, DEFAULT_EVENT_IP_LIMIT);
  const eventWindowMs = isPositiveInt(options.eventWindowMs, DEFAULT_EVENT_WINDOW_MS);
  const limiter = createRateLimiter(now);

  const db = openDb(options.dbPath);
  pruneEvents(db, now(), retentionDays);

  const handleRegister = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!limiter.allow(`register:${clientIp(req)}`, registerLimit, registerWindowMs)) {
      req.resume();
      sendJson(res, 429, { error: "too many requests" });
      return;
    }
    const body = await readBody(req, maxBodyBytes);
    if (body === "too_large") {
      sendJson(res, 413, { error: "payload too large" });
      return;
    }
    if (body.length > 0) {
      sendJson(res, 400, { error: "bad request" });
      return;
    }
    const registrations = Number(
      (db.prepare("SELECT COUNT(*) AS n FROM tokens").get() as { n?: number } | undefined)?.n ?? 0,
    );
    if (registrations >= maxTokens) {
      sendJson(res, 429, { error: "too many requests" });
      return;
    }
    const token = generateToken();
    db.prepare("INSERT INTO tokens (token_hash, created_at) VALUES (?, ?)").run(hashToken(token), now());
    sendJson(res, 201, { token });
  };

  const handleEvents = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!limiter.allow(`events-ip:${clientIp(req)}`, eventIpLimit, eventWindowMs)) {
      req.resume();
      sendJson(res, 429, { error: "too many requests" });
      return;
    }
    const token = bearerToken(req);
    if (!token) {
      req.resume();
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }
    const tokenHash = hashToken(token);
    const registered = db.prepare("SELECT 1 AS ok FROM tokens WHERE token_hash = ?").get(tokenHash);
    if (!registered) {
      req.resume();
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }
    if (!limiter.allow(`events-token:${tokenHash}`, eventTokenLimit, eventWindowMs)) {
      req.resume();
      sendJson(res, 429, { error: "too many requests" });
      return;
    }
    if (!isJsonContentType(req)) {
      req.resume();
      sendJson(res, 415, { error: "unsupported media type" });
      return;
    }
    const body = await readBody(req, maxBodyBytes);
    if (body === "too_large") {
      sendJson(res, 413, { error: "payload too large" });
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.toString("utf8"));
    } catch {
      sendJson(res, 400, { error: "bad request" });
      return;
    }
    const batch = validateTelemetryBatch(parsed);
    if (!batch) {
      sendJson(res, 400, { error: "bad request" });
      return;
    }
    const nowMs = now();
    pruneEvents(db, nowMs, retentionDays);
    db.prepare(
      `INSERT INTO daily (day, version, mode, sessions, calls, tokens_saved, pruned_bytes,
                          pruned_fields, expand_calls, errors)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(day, version, mode) DO UPDATE SET
         sessions = sessions + excluded.sessions,
         calls = calls + excluded.calls,
         tokens_saved = tokens_saved + excluded.tokens_saved,
         pruned_bytes = pruned_bytes + excluded.pruned_bytes,
         pruned_fields = pruned_fields + excluded.pruned_fields,
         expand_calls = expand_calls + excluded.expand_calls,
         errors = errors + excluded.errors`,
    ).run(
      utcDay(nowMs),
      batch.version,
      batch.mode,
      batch.sessions,
      batch.calls,
      batch.tokens_saved,
      batch.pruned_bytes,
      batch.pruned_fields,
      batch.expand_calls,
      batch.errors,
    );
    res.writeHead(204, { "cache-control": "no-store" });
    res.end();
  };

  const server = createServer((req, res) => {
    const route = async (): Promise<void> => {
      const pathname = new URL(req.url ?? "/", "http://collector.local").pathname;
      if (pathname === "/healthz") {
        if (req.method !== "GET") {
          req.resume();
          sendMethodNotAllowed(res, "GET");
          return;
        }
        res.writeHead(200, {
          "content-type": "text/plain; charset=utf-8",
          "content-length": "3",
          "cache-control": "no-store",
        });
        res.end("ok\n");
        return;
      }
      if (pathname === "/v1/register") {
        if (req.method !== "POST") {
          req.resume();
          sendMethodNotAllowed(res, "POST");
          return;
        }
        await handleRegister(req, res);
        return;
      }
      if (pathname === "/v1/events") {
        if (req.method !== "POST") {
          req.resume();
          sendMethodNotAllowed(res, "POST");
          return;
        }
        await handleEvents(req, res);
        return;
      }
      req.resume();
      sendJson(res, 404, { error: "not found" });
    };
    void route().catch(() => {
      // Never log request details: method/URL/headers/body/IP stay out of logs.
      if (!res.headersSent) sendJson(res, 500, { error: "internal error" });
      else {
        try {
          res.end();
        } catch {
          // socket already closed
        }
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, host, () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : (options.port ?? 0);
  const displayHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;

  return {
    url: `http://${displayHost}:${port}`,
    port,
    db,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections?.();
      });
      db.close();
    },
  };
}
