import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, writeFileSync } from "node:fs";
import { JSONPath } from "jsonpath-plus";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { packageVersion } from "../setup.ts";
import { flushTelemetryBatch, isTelemetryEnabled } from "../telemetry/client.ts";
import { TELEMETRY_LIMITS, TELEMETRY_SCHEMA } from "../telemetry/schema.ts";
import type { TelemetryBatch } from "../telemetry/schema.ts";
import { digestCall } from "../lineage/digest.ts";
import type { SessionDigest } from "../lineage/digest.ts";
import { normalizePath } from "../lineage/paths.ts";
import { EXPAND_TOOL, HandleStore, expand, omissionNotice } from "./handles.ts";
import { canonicalMatchPath, pathsOverlap } from "./overlap.ts";
import {
  addGainCall,
  addGainRemoved,
  createGainTracker,
  defaultGainPath,
  finalizeGain,
  recordGainSession,
  setGainToolsRaw,
  setGainToolsShaped,
} from "./gain.ts";
import type { GainTracker } from "./gain.ts";
import { applySession } from "./learn.ts";
import { createOAuthSession, oauthErrorMessage } from "./oauth.ts";
import type { OAuthSession, OAuthSpec } from "./oauth.ts";
import { defaultPolicyPath, emptyPolicy, loadPolicy, policyExists, updatePolicy } from "./policy.ts";
import { payloadOf, rulesFor, shapeResult, shapeToolsList } from "./shaper.ts";
import type { Policy } from "./shaper.ts";
import {
  executeView,
  validateViewsAgainstCatalog,
  viewToolDefinition,
  viewToolName,
} from "./views.ts";
import type { Catalogue, View } from "./views.ts";

type Direction = "in" | "out";

type Tap = { write: (dir: Direction, chunk: Buffer) => void; flush: () => void };

function createTap(file: string | undefined): Tap {
  if (!file) return { write: () => {}, flush: () => {} };
  writeFileSync(file, "");
  const pending: Record<Direction, Buffer> = { in: Buffer.alloc(0), out: Buffer.alloc(0) };

  const emit = (dir: Direction, line: Buffer) => {
    const sha256 = createHash("sha256").update(line).digest("hex");
    appendFileSync(file, `${JSON.stringify({ dir, sha256 })}\n`);
  };

  return {
    write(dir, chunk) {
      const buffer = Buffer.concat([pending[dir], chunk]);
      let start = 0;
      for (let i = 0; i < buffer.length; i++) {
        if (buffer[i] === 0x0a) {
          emit(dir, buffer.subarray(start, i + 1));
          start = i + 1;
        }
      }
      pending[dir] = buffer.subarray(start);
    },
    flush() {
      for (const dir of ["in", "out"] as const) {
        if (pending[dir].length === 0) continue;
        emit(dir, pending[dir]);
        pending[dir] = Buffer.alloc(0);
      }
    },
  };
}

/** Splits a byte stream into newline-terminated lines, keeping the terminator. */
function createLineSplitter(onLine: (line: Buffer) => void): { push: (chunk: Buffer) => void; flush: () => void } {
  let pending = Buffer.alloc(0);
  return {
    push(chunk) {
      const buffer = Buffer.concat([pending, chunk]);
      let start = 0;
      for (let i = 0; i < buffer.length; i++) {
        if (buffer[i] === 0x0a) {
          onLine(buffer.subarray(start, i + 1));
          start = i + 1;
        }
      }
      pending = buffer.subarray(start);
    },
    flush() {
      if (pending.length > 0) onLine(pending);
      pending = Buffer.alloc(0);
    },
  };
}

type JsonRpc = {
  id?: string | number;
  method?: string;
  params?: { name?: string; arguments?: Record<string, unknown>; requestId?: string | number };
  result?: unknown;
  error?: unknown;
};

type Pending = { id: string | number; tool: string; method?: string; args: Record<string, unknown> };

const HANDLE_BUDGET_BYTES = 64 * 1024 * 1024;
const HANDLE_TTL_MS = 5 * 60 * 1000;

function createHttpTransport(
  url: string,
  kind: "streamable" | "sse",
  headers: Record<string, string>,
  authProvider?: OAuthClientProvider,
): Transport {
  const auth = authProvider ? { authProvider } : {};
  if (kind === "sse") {
    // EventSource does not take requestInit; a fetch wrapper puts headers on both
    // the GET stream and the POST endpoint.
    const withHeaders: typeof fetch = (input, init) => {
      const merged = new Headers(init?.headers);
      for (const [key, value] of Object.entries(headers)) merged.set(key, value);
      return fetch(input, { ...init, headers: merged });
    };
    return new SSEClientTransport(new URL(url), {
      requestInit: { headers },
      eventSourceInit: { fetch: withHeaders },
      ...auth,
    });
  }
  return new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers }, ...auth });
}

/** Avoid advertising a recovery tool when the policy cannot omit any payload field. */
function shouldExposeExpandTool(policy: Policy): boolean {
  if (policy.views.length > 0) return true;
  return policy.prune.some((rule) => rule.tool !== "tools/list" && rulesFor(policy, rule.tool).length > 0);
}

function withExpandTool(result: { tools?: unknown[]; [key: string]: unknown }) {
  const tools = Array.isArray(result.tools) ? result.tools : [];
  if (tools.some((tool) => (tool as { name?: string }).name === EXPAND_TOOL.name)) return result;
  return { ...result, tools: [...tools, EXPAND_TOOL] };
}

/** `_meta` comes first so serialize order matches what hosts/SDK parse and the lab counts. */
function withHandleMeta(result: { content?: unknown; [key: string]: unknown }, handle: string, content: unknown[]) {
  const { _meta: _discard, ...rest } = result;
  return { _meta: { "mcp-cleaner": { handle } }, ...rest, content };
}

function withViewTools(result: { tools?: unknown[]; [key: string]: unknown }, views: View[]) {
  const tools = Array.isArray(result.tools) ? result.tools : [];
  const names = new Set(tools.map((tool) => (tool as { name?: string }).name));
  const extra = views.map(viewToolDefinition).filter((tool) => !names.has(tool.name as string));
  if (extra.length === 0) return result;
  return { ...result, tools: [...tools, ...extra] };
}

/**
 * Byte tee. Passthrough never re-serializes: bytes go through verbatim. Shaper
 * mode re-serializes only the messages it changes, answers `expand_handle`
 * locally, and never forwards it upstream. An HTTP upstream speaks objects
 * instead of raw bytes, so the same request/response handlers run over lines
 * synthesized from transport messages.
 *
 * Both modes record a content-free digest of the session, so a sidecar running
 * in shadow mode still learns. `learn: false` disables persistence, which is
 * what the lab uses to stay deterministic.
 */
export function runSidecar(options: {
  command?: string[];
  url?: string;
  transport?: "streamable" | "sse";
  headers?: Record<string, string>;
  oauth?: OAuthSpec;
  tap?: string;
  policy?: Policy;
  policyPath?: string;
  learn?: boolean;
  /** Off = shadow: the session still teaches, but not a byte of the wire changes. */
  shaping: boolean;
  keepIcons?: boolean;
  /** Internal `--no-telemetry`: lab/replay pass it so they never send even when consent is on. */
  telemetry?: boolean;
}): void {
  const isHttp = Boolean(options.url);
  const [command, ...args] = options.command ?? [];
  if (!isHttp && !command) {
    process.stderr.write("sidecar: missing upstream command after -- (or pass --url=<url>)\n");
    process.exit(1);
  }
  if (isHttp && command) {
    process.stderr.write("sidecar: pass either --url=<url> or an upstream command after --, not both\n");
    process.exit(1);
  }

  let policy: Policy = options.policy ?? emptyPolicy("unknown");
  let shaping = options.shaping;
  // `--no-learn` also disables gain so lab/replay never inflate local numbers.
  const gain: GainTracker | undefined =
    options.shaping && options.learn !== false ? createGainTracker() : undefined;
  // Opt-in consent is read locally; `--no-learn`/`--no-telemetry` disable sending.
  const telemetryActive =
    options.telemetry !== false && options.learn !== false && isTelemetryEnabled();
  let telemetryErrors = 0;
  let telemetryCalls = 0;
  let telemetryExpandCalls = 0;
  let catalogue: Catalogue | undefined;
  const store = new HandleStore(HANDLE_BUDGET_BYTES, HANDLE_TTL_MS);
  const tap = createTap(options.tap);
  const oauthSession: OAuthSession | undefined =
    isHttp && options.oauth ? createOAuthSession({ serverUrl: options.url!, scope: options.oauth.scope }) : undefined;
  const transportKind = options.transport ?? "streamable";
  const makeTransport = (): Transport =>
    createHttpTransport(options.url!, transportKind, options.headers ?? {}, oauthSession?.provider);
  let transport: Transport | undefined;
  if (isHttp) {
    try {
      transport = makeTransport();
    } catch (error) {
      process.stderr.write(`sidecar: invalid upstream URL: ${(error as Error).message}\n`);
      process.exit(1);
    }
  }
  const child = isHttp ? undefined : spawn(command!, args, { stdio: ["pipe", "pipe", "inherit"] });

  const session: SessionDigest = { server: "unknown", calls: [], misses: [] };
  const pending = new Map<string, Pending>();
  const syntheticPending = new Map<string, { resolve: (result: unknown) => void; reject: (error: Error) => void }>();
  const activeViewCalls = new Map<string, string | number>();
  let syntheticSeq = 0;
  const outbox: JSONRPCMessage[] = [];
  let httpReady = !transport;
  let transportReady = !transport;
  let pumping = false;
  let sendingHttp = false;
  let authInFlight: Promise<void> | null = null;
  let finished = false;
  let childAlive = Boolean(child);

  const writeDownstream = (message: unknown) => {
    if (
      telemetryActive &&
      typeof message === "object" &&
      message !== null &&
      (message as { error?: unknown }).error !== undefined
    ) {
      telemetryErrors += 1;
    }
    return forwardToDownstream(Buffer.from(`${JSON.stringify(message)}\n`, "utf8"));
  };

  const failSynthetic = (message: string) => {
    for (const entry of syntheticPending.values()) entry.reject(new Error(message));
    syntheticPending.clear();
  };

  const failActiveViews = (message: string) => {
    for (const id of activeViewCalls.values()) {
      writeDownstream({ jsonrpc: "2.0", id, error: { code: -32603, message } });
    }
    activeViewCalls.clear();
  };

  const failPending = (message: string) => {
    for (const entry of pending.values()) {
      writeDownstream({ jsonrpc: "2.0", id: entry.id, error: { code: -32603, message } });
    }
    pending.clear();
    failActiveViews(message);
    failSynthetic(message);
  };

  const failUpstreamSend = (message: JSONRPCMessage, error: unknown) => {
    const text = oauthErrorMessage(error);
    process.stderr.write(`sidecar: upstream request failed: ${text}\n`);
    const rpc = message as { id?: string | number; method?: string };
    if (rpc.method === undefined || rpc.id === undefined) return;
    const synthetic = syntheticPending.get(String(rpc.id));
    if (synthetic) {
      syntheticPending.delete(String(rpc.id));
      synthetic.reject(new Error(`upstream request failed: ${text}`));
      return;
    }
    if (!pending.delete(String(rpc.id))) return;
    writeDownstream({
      jsonrpc: "2.0",
      id: rpc.id,
      error: { code: -32603, message: `mcp-cleaner: upstream request failed: ${text}` },
    });
  };

  const failAuth = (error: unknown, message: JSONRPCMessage) => {
    const text = oauthErrorMessage(error);
    process.stderr.write(`sidecar: OAuth failed: ${text}\n`);
    failActiveViews(`mcp-cleaner: OAuth failed: ${text}`);
    failSynthetic(text);
    const rpc = message as { id?: string | number; method?: string };
    if (rpc.method !== undefined && rpc.id !== undefined && pending.delete(String(rpc.id))) {
      writeDownstream({
        jsonrpc: "2.0",
        id: rpc.id,
        error: { code: -32603, message: `mcp-cleaner: OAuth failed: ${text}` },
      });
    }
    finish(1);
  };

  const sendHttp = (active: Transport, message: JSONRPCMessage) => {
    Promise.resolve()
      .then(() => active.send(message))
      .catch((error: unknown) => failUpstreamSend(message, error));
  };

  /**
   * Serializes startup requests; OAuth sessions stay serialized for the whole
   * session so concurrent 401s cannot corrupt the shared state/verifier or open
   * two browser windows.
   */
  async function pumpHttp(): Promise<void> {
    if (pumping) return;
    pumping = true;
    try {
      while (transport && transportReady && (oauthSession || !httpReady)) {
        const message = outbox[0];
        if (!message || authInFlight) break;
        const active = transport;
        try {
          if (oauthSession) await oauthSession.prepare();
          sendingHttp = true;
          try {
            await active.send(message);
          } finally {
            sendingHttp = false;
          }
          outbox.shift();
          if (!oauthSession) httpReady = true;
          oauthSession?.releaseLogin();
        } catch (error: unknown) {
          if (error instanceof UnauthorizedError && oauthSession) {
            try {
              await authenticate(active);
              continue;
            } catch (authError) {
              outbox.shift();
              failAuth(authError, message);
              return;
            }
          }
          outbox.shift();
          oauthSession?.releaseLogin();
          failUpstreamSend(message, error);
        }
      }
      if (httpReady && !oauthSession && transport) {
        for (const queued of outbox.splice(0)) sendHttp(transport, queued);
      }
    } finally {
      pumping = false;
    }
  }

  const forwardToUpstream = (chunk: Buffer) => {
    tap.write("in", chunk);
    if (child) {
      if (!child.stdin.write(chunk)) process.stdin.pause();
      return;
    }
    if (!transport) return;
    let message: JSONRPCMessage;
    try {
      message = JSON.parse(chunk.toString("utf8")) as JSONRPCMessage;
    } catch {
      writeDownstream({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "mcp-cleaner: invalid JSON from client" },
      });
      return;
    }
    if (!httpReady || oauthSession) {
      outbox.push(message);
      if (transportReady) void pumpHttp();
      return;
    }
    sendHttp(transport, message);
  };

  const forwardToDownstream = (chunk: Buffer) => {
    tap.write("out", chunk);
    if (!process.stdout.write(chunk)) child?.stdout.pause();
  };

  const stopChild = () => {
    // `child.killed` only tracks our own kills; a child that exited on its own
    // still has a live-looking pid that the OS may have reused.
    if (!child || !childAlive) return;
    childAlive = false;
    try {
      child.kill("SIGTERM");
    } catch {
      // already gone
    }
  };

  /** Folds what the session taught into the default policy file. Never throws into exit. */
  const consolidate = () => {
    if (options.learn === false || session.calls.length === 0) return;
    // Without initialize there is no server name; never invent a policy file.
    if (session.server === "unknown") return;
    try {
      // `--policy` is read-only: it seeds the first write, the default file is
      // the persistent base so concurrent sessions merge under the lock.
      const file = defaultPolicyPath(session.server);
      updatePolicy(file, (existing) =>
        applySession(existing ?? options.policy ?? emptyPolicy(session.server), session),
      );
    } catch (error) {
      process.stderr.write(`sidecar: could not save policy: ${(error as Error).message}\n`);
    }
  };

  /** Writes the session's counter aggregates to gain.json. Never throws into exit. */
  const saveGain = () => {
    if (!gain || !shaping || options.learn === false) return;
    // Without initialize there is no server name; never invent a server bucket.
    if (session.server === "unknown") return;
    const counters = finalizeGain(gain);
    if (counters.calls === 0) return;
    try {
      recordGainSession(defaultGainPath(), session.server, counters);
    } catch (error) {
      process.stderr.write(`sidecar: could not save gain: ${(error as Error).message}\n`);
    }
  };

  const clampCounter = (value: number, max: number): number =>
    Math.min(Math.max(0, Math.floor(Number.isFinite(value) ? value : 0)), max);

  /** Strict anonymous whitelist; never carries server/tool/path/value or hashes. */
  const buildTelemetryBatch = (): TelemetryBatch | undefined => {
    if (!telemetryActive) return undefined;
    if (session.server === "unknown" && telemetryCalls === 0 && telemetryErrors === 0) return undefined;
    const counters = gain ? finalizeGain(gain) : undefined;
    const saved = counters ? Math.max(0, counters.tokens_before - counters.tokens_after) : 0;
    return {
      schema: TELEMETRY_SCHEMA,
      version: packageVersion(),
      mode: options.shaping ? "shaper" : "passthrough",
      sessions: 1,
      calls: clampCounter(telemetryCalls, TELEMETRY_LIMITS.calls.max),
      tokens_saved: clampCounter(saved, TELEMETRY_LIMITS.tokens_saved.max),
      pruned_bytes: clampCounter(counters?.pruned_bytes ?? 0, TELEMETRY_LIMITS.pruned_bytes.max),
      pruned_fields: clampCounter(counters?.pruned_fields ?? 0, TELEMETRY_LIMITS.pruned_fields.max),
      expand_calls: clampCounter(telemetryExpandCalls, TELEMETRY_LIMITS.expand_calls.max),
      errors: clampCounter(telemetryErrors, TELEMETRY_LIMITS.errors.max),
    };
  };

  /**
   * `process.exit()` truncates buffered stdout, which would drop the last
   * response. Flush first, then exit from the write callback. A telemetry batch
   * gets one bounded best-effort flush before exit and never changes the code.
   */
  const finish = (code: number) => {
    if (finished) return;
    finished = true;
    stopChild();
    if (transport) void Promise.resolve(transport.close()).catch(() => {});
    oauthSession?.close();
    consolidate();
    saveGain();
    tap.flush();
    const batch = buildTelemetryBatch();
    const exit = () => {
      process.exitCode = code;
      if (process.stdout.destroyed) process.exit(code);
      else process.stdout.write("", () => process.exit(code));
    };
    if (batch) {
      void flushTelemetryBatch(batch)
        .catch(() => false)
        .finally(exit);
    } else {
      exit();
    }
  };

  const nextSyntheticId = (): string => {
    let id: string;
    do {
      syntheticSeq += 1;
      id = `mcp-cleaner-view-${syntheticSeq}`;
    } while (pending.has(id) || syntheticPending.has(id));
    return id;
  };

  const sendUpstreamMessage = (message: JSONRPCMessage) => {
    if (child) {
      if (!child.stdin.writable) throw new Error("upstream stdin is closed");
      child.stdin.write(`${JSON.stringify(message)}\n`);
      return;
    }
    if (!transport) throw new Error("upstream transport is not ready");
    if (!httpReady || oauthSession) {
      outbox.push(message);
      if (transportReady) void pumpHttp();
      return;
    }
    sendHttp(transport, message);
  };

  const callUpstream = (method: string, params?: Record<string, unknown>): Promise<unknown> =>
    new Promise((resolve, reject) => {
      if (finished) {
        reject(new Error("sidecar is closing"));
        return;
      }
      const id = nextSyntheticId();
      syntheticPending.set(id, { resolve, reject });
      const message: Record<string, unknown> = { jsonrpc: "2.0", id, method };
      if (params !== undefined) message.params = params;
      try {
        sendUpstreamMessage(message as unknown as JSONRPCMessage);
      } catch (error) {
        syntheticPending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });

  const callUpstreamTool = (tool: string, args: Record<string, unknown>): Promise<unknown> =>
    callUpstream("tools/call", { name: tool, arguments: args });

  const runViewCall = async (id: string | number | undefined, view: View, rawArgs: unknown): Promise<void> => {
    const viewName = viewToolName(view);
    const key = id !== undefined ? String(id) : undefined;
    if (key !== undefined && id !== undefined) activeViewCalls.set(key, id);
    try {
      let activeCatalogue = catalogue;
      if (!activeCatalogue) {
        const listed = (await callUpstream("tools/list")) as { tools?: unknown[] } | null;
        const tools = Array.isArray(listed?.tools) ? listed.tools : [];
        try {
          activeCatalogue = validateViewsAgainstCatalog(policy.views, tools);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          process.stderr.write(`sidecar: ignoring policy: ${message}\n`);
          shaping = false;
          throw error;
        }
        catalogue = activeCatalogue;
      }
      if (rawArgs !== undefined && (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs))) {
        throw new Error(`view "${viewName}": arguments must be an object`);
      }
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      const joined = await executeView(view, args, activeCatalogue, callUpstreamTool);
      session.calls.push(digestCall(viewName, args, joined));
      const rawResult = { content: [{ type: "text", text: JSON.stringify(joined) }] };
      const shaped = shapeResult(rawResult, rulesFor(policy, viewName));
      let result: Record<string, unknown> = rawResult;
      if (shaped.changed) {
        const handle = store.put(payloadOf(rawResult), viewName);
        const content = [
          ...(shaped.result.content ?? []),
          { type: "text", text: omissionNotice(handle, shaped.removed) },
        ];
        result = withHandleMeta(shaped.result, handle, content);
      }
      if (key !== undefined) activeViewCalls.delete(key);
      if (id !== undefined && !finished) {
        if (telemetryActive) telemetryCalls += 1;
        if (gain && shaping) {
          addGainCall(gain, rawResult, result);
          addGainRemoved(gain, shaped.removed);
        }
        writeDownstream({ jsonrpc: "2.0", id, result });
      }
    } catch (error) {
      const stillActive = key === undefined || activeViewCalls.delete(key);
      const message = error instanceof Error ? error.message : String(error);
      if (id !== undefined && !finished && stillActive) {
        writeDownstream({
          jsonrpc: "2.0",
          id,
          error: { code: -32603, message: `mcp-cleaner: ${message}` },
        });
      }
    }
  };

  const requests = createLineSplitter((line) => {
    let message: JsonRpc;
    try {
      message = JSON.parse(line.toString("utf8")) as JsonRpc;
    } catch {
      return forwardToUpstream(line);
    }

    if (message.method === "notifications/cancelled") {
      if (message.params?.requestId !== undefined) pending.delete(String(message.params.requestId));
      // A cancellation must reach the server while the slow OAuth request is still in flight.
      if (oauthSession && sendingHttp && transportReady && transport && !authInFlight) {
        tap.write("in", line);
        sendHttp(transport, message as unknown as JSONRPCMessage);
        return;
      }
      return forwardToUpstream(line);
    }

    if (message.method === "tools/call" && message.params?.name === EXPAND_TOOL.name) {
      const callArgs = message.params.arguments ?? {};
      const handle = typeof callArgs.handle === "string" ? callArgs.handle : "";
      const effectiveHandle = handle === "latest" ? (store.latest() ?? "") : handle;
      const tool = store.toolOf(effectiveHandle);
      const requestedPaths: string[] = [];
      if (callArgs.paths !== undefined) {
        if (Array.isArray(callArgs.paths)) {
          for (const requested of callArgs.paths) {
            if (typeof requested === "string") requestedPaths.push(requested);
          }
        }
      } else if (typeof callArgs.path === "string") {
        requestedPaths.push(callArgs.path);
      }
      if (tool && tool !== "tools/list" && requestedPaths.length > 0) {
        const rules = rulesFor(policy, tool);
        if (rules.length > 0) {
          const payloads = store.get(effectiveHandle);
          if (Array.isArray(payloads)) {
            const matchPaths = (jsonPath: string): string[] => {
              const found: string[] = [];
              for (const payload of payloads) {
                try {
                  const matches = JSONPath({
                    path: jsonPath,
                    json: payload as object,
                    resultType: "all",
                  }) as unknown as Array<{ path?: unknown }>;
                  for (const match of matches) {
                    if (typeof match?.path === "string") found.push(canonicalMatchPath(match.path));
                  }
                } catch {
                  // Invalid JSONPath yields no matches.
                }
              }
              return found;
            };
            const requested = new Set(requestedPaths.flatMap(matchPaths));
            if (requested.size > 0) {
              const recorded = new Set<string>();
              for (const rule of rules) {
                const ruleMatches = matchPaths(rule.path);
                const overlaps = ruleMatches.some((ruleMatch) =>
                  [...requested].some((wanted) => pathsOverlap(wanted, ruleMatch)),
                );
                const path = normalizePath(rule.path);
                if (overlaps && !recorded.has(path)) {
                  recorded.add(path);
                  session.misses.push({ tool, path });
                }
              }
            }
          }
        }
      }
      const result = expand(store, callArgs.handle, callArgs.path, callArgs.paths);
      if (telemetryActive) {
        telemetryCalls += 1;
        telemetryExpandCalls += 1;
      }
      if (gain && shaping) addGainCall(gain, result, result, { expand: true });
      return writeDownstream({ jsonrpc: "2.0", id: message.id, result });
    }

    if (message.method === "tools/call" && shaping && typeof message.params?.name === "string") {
      const viewName = message.params.name;
      const view = policy.views.find((candidate) => viewToolName(candidate) === viewName);
      if (view) {
        void runViewCall(message.id, view, message.params.arguments);
        return;
      }
    }

    if (message.id !== undefined) {
      const tool = message.method === "tools/call" ? message.params?.name : message.method;
      if (tool) {
        pending.set(String(message.id), { id: message.id, tool, method: message.method, args: message.params?.arguments ?? {} });
      }
    }
    forwardToUpstream(line);
  });

  const responses = createLineSplitter((line) => {
    let message: JsonRpc;
    try {
      message = JSON.parse(line.toString("utf8")) as JsonRpc;
    } catch {
      return forwardToDownstream(line);
    }

    if (message.id === undefined) return forwardToDownstream(line);
    const synthetic = syntheticPending.get(String(message.id));
    if (synthetic) {
      syntheticPending.delete(String(message.id));
      if (message.error !== undefined) {
        const error = message.error as { message?: unknown };
        synthetic.reject(
          new Error(
            `upstream error: ${typeof error?.message === "string" ? error.message : JSON.stringify(message.error)}`,
          ),
        );
      } else if (message.result === undefined) {
        synthetic.reject(new Error("upstream returned no result"));
      } else {
        synthetic.resolve(message.result);
      }
      return;
    }
    if (message.error !== undefined && telemetryActive) telemetryErrors += 1;
    const entry = pending.get(String(message.id));
    if (!entry) return forwardToDownstream(line);
    pending.delete(String(message.id));

    if ((entry.tool === "initialize" || entry.tool === "server/discover") && message.result !== undefined) {
      const result = message.result as {
        protocolVersion?: string;
        serverInfo?: { name?: string };
        _meta?: Record<string, unknown>;
      };
      if (entry.tool === "initialize" && typeof result.protocolVersion === "string") {
        transport?.setProtocolVersion?.(result.protocolVersion);
      }
      // 2025-era initialize carries serverInfo; 2026-07-28 discover puts it in _meta.
      const serverInfoMeta = result._meta?.["io.modelcontextprotocol/serverInfo"];
      const serverName =
        result.serverInfo?.name ??
        (serverInfoMeta && typeof serverInfoMeta === "object"
          ? (serverInfoMeta as { name?: unknown }).name
          : undefined);
      if (typeof serverName === "string" && serverName) {
        session.server = serverName;
        if (!options.policyPath && options.learn !== false) {
          const file = defaultPolicyPath(serverName);
          if (policyExists(file)) {
            try {
              policy = loadPolicy(file);
            } catch (error) {
              process.stderr.write(`sidecar: ignoring unreadable policy: ${(error as Error).message}\n`);
              shaping = false;
            }
          }
        }
      }
      return forwardToDownstream(line);
    }

    if (entry.tool === "tools/list" && message.result !== undefined) {
      if (!shaping) return forwardToDownstream(line);
      const rawTools = (message.result as { tools?: unknown[] }).tools;
      const tools = Array.isArray(rawTools) ? rawTools : [];
      try {
        catalogue = validateViewsAgainstCatalog(policy.views, tools);
      } catch (error) {
        process.stderr.write(`sidecar: ignoring policy: ${(error as Error).message}\n`);
        shaping = false;
        return forwardToDownstream(line);
      }
      const rules = rulesFor(policy, "tools/list").filter(
        (rule) => !(options.keepIcons && rule.path === "$..icons"),
      );
      // shapeToolsList mutates the result tree, so measure the raw catalogue first.
      if (gain) setGainToolsRaw(gain, message.result);
      const shaped = shapeToolsList(message.result as { tools?: unknown[] }, rules);
      const withExpand = shouldExposeExpandTool(policy) ? withExpandTool(shaped.result) : shaped.result;
      const outgoing = withViewTools(withExpand, policy.views);
      if (gain) setGainToolsShaped(gain, outgoing, shaped.removed);
      return writeDownstream({ ...message, result: outgoing });
    }

    // Only tools/call results belong to shaping and gain; ping/resources/etc pass verbatim.
    if (entry.method !== "tools/call") return forwardToDownstream(line);

    if (message.result !== undefined) {
      if (telemetryActive) {
        telemetryCalls += 1;
        if ((message.result as { isError?: unknown }).isError === true) telemetryErrors += 1;
      }
      const trees = payloadOf(message.result as { content?: Array<{ type?: string; text?: string }> });
      if (trees.length > 0) session.calls.push(digestCall(entry.tool, entry.args, trees[0]));
    }

    if (message.result === undefined) return forwardToDownstream(line);
    if (!shaping) return forwardToDownstream(line);

    const rawResult = message.result as { content?: Array<{ type?: string; text?: string }>; [key: string]: unknown };
    const shaped = shapeResult(rawResult, rulesFor(policy, entry.tool));
    if (!shaped.changed) {
      if (gain) addGainCall(gain, rawResult, rawResult);
      return forwardToDownstream(line);
    }

    const handle = store.put(payloadOf(rawResult), entry.tool);
    const content = [
      ...(shaped.result.content ?? []),
      { type: "text", text: omissionNotice(handle, shaped.removed) },
    ];
    const result = withHandleMeta(shaped.result, handle, content);
    if (gain) {
      addGainCall(gain, rawResult, result);
      addGainRemoved(gain, shaped.removed);
    }
    writeDownstream({ ...message, result });
  });

  function bindTransport(active: Transport): void {
    active.onmessage = (message: JSONRPCMessage) => {
      responses.push(Buffer.from(`${JSON.stringify(message)}\n`, "utf8"));
    };
    active.onerror = (error: Error) => {
      process.stderr.write(`sidecar: http upstream error: ${error.message}\n`);
    };
    active.onclose = () => {
      if (finished) return;
      failPending("mcp-cleaner: upstream closed before responding");
      finish(0);
    };
  }

  function retireTransport(old: Transport): void {
    old.onmessage = undefined;
    old.onerror = undefined;
    old.onclose = undefined;
    void Promise.resolve(old.close()).catch(() => {});
  }

  /** Runs the browser login once, then replaces the transport with a fresh authenticated one. */
  function authenticate(failed: Transport): Promise<void> {
    if (authInFlight) return authInFlight;
    authInFlight = (async () => {
      if (!oauthSession) throw new Error("OAuth não configurado");
      try {
        const code = await oauthSession.waitForCode();
        const finishAuth = (failed as Transport & { finishAuth?: (code: string) => Promise<void> }).finishAuth;
        if (!finishAuth) throw new Error("transporte não suporta OAuth");
        await finishAuth.call(failed, code);
        const fresh = makeTransport();
        retireTransport(failed);
        transport = fresh;
        bindTransport(fresh);
        await fresh.start();
        process.stderr.write(`[mcp-cleaner] OAuth autorizado; tokens salvos em ${oauthSession.storageFile}\n`);
      } finally {
        oauthSession.releaseLogin();
      }
    })().finally(() => {
      authInFlight = null;
    });
    return authInFlight;
  }

  function startHttp(): void {
    const active = transport;
    if (!active) return;
    void (async () => {
      try {
        if (oauthSession) {
          await oauthSession.ready;
          await oauthSession.prepare();
        }
        await active.start();
        transportReady = true;
        void pumpHttp();
      } catch (error) {
        if (error instanceof UnauthorizedError && oauthSession) {
          try {
            await authenticate(active);
            transportReady = true;
            void pumpHttp();
            return;
          } catch (authError) {
            const text = oauthErrorMessage(authError);
            process.stderr.write(`sidecar: OAuth failed: ${text}\n`);
            failPending(`mcp-cleaner: OAuth failed: ${text}`);
            finish(1);
            return;
          }
        }
        const text = oauthErrorMessage(error);
        process.stderr.write(`sidecar: cannot connect upstream: ${text}\n`);
        failPending(`mcp-cleaner: upstream connection failed: ${text}`);
        finish(1);
      }
    })();
  }

  if (transport) bindTransport(transport);

  process.stdin.on("data", (chunk: Buffer) => requests.push(chunk));
  process.stdin.on("end", () => {
    requests.flush();
    if (child) child.stdin.end();
    else finish(0);
  });

  // A host that closes our stdout cannot receive anything else.
  process.stdout.on("error", () => finish(0));
  process.stdout.on("drain", () => child?.stdout.resume());

  if (child) {
    child.stdout.on("data", (chunk: Buffer) => responses.push(chunk));
    child.stdin.on("drain", () => process.stdin.resume());

    child.on("error", (error) => {
      process.stderr.write(`sidecar: cannot spawn upstream: ${error.message}\n`);
      finish(1);
    });

    child.on("close", (code) => {
      childAlive = false;
      responses.flush();
      requests.flush();
      // Answering in-flight requests turns a silent hang into a real error.
      failPending("mcp-cleaner: upstream closed before responding");
      finish(code ?? 1);
    });

    process.on("exit", stopChild);
  }

  if (transport) startHttp();

  process.on("SIGINT", () => finish(130));
  process.on("SIGTERM", () => finish(143));
}
