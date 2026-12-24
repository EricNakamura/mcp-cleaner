import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, writeFileSync } from "node:fs";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { digestCall } from "../lineage/digest.ts";
import type { SessionDigest } from "../lineage/digest.ts";
import { normalizePath } from "../lineage/paths.ts";
import { EXPAND_TOOL, HandleStore, expand, omissionNotice } from "./handles.ts";
import { applySession } from "./learn.ts";
import { createOAuthSession } from "./oauth.ts";
import type { OAuthSession, OAuthSpec } from "./oauth.ts";
import { defaultPolicyPath, emptyPolicy, loadPolicy, policyExists, savePolicy } from "./policy.ts";
import { payloadOf, rulesFor, shapeResult, shapeToolsList } from "./shaper.ts";
import type { Policy } from "./shaper.ts";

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

type Pending = { id: string | number; tool: string; args: Record<string, unknown> };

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

function withExpandTool(result: { tools?: unknown[]; [key: string]: unknown }) {
  const tools = Array.isArray(result.tools) ? result.tools : [];
  if (tools.some((tool) => (tool as { name?: string }).name === EXPAND_TOOL.name)) return result;
  return { ...result, tools: [...tools, EXPAND_TOOL] };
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
  const outbox: JSONRPCMessage[] = [];
  let httpReady = !transport;
  let transportReady = !transport;
  let pumping = false;
  let sendingHttp = false;
  let authInFlight: Promise<void> | null = null;
  let finished = false;
  let childAlive = Boolean(child);

  const writeDownstream = (message: unknown) =>
    forwardToDownstream(Buffer.from(`${JSON.stringify(message)}\n`, "utf8"));

  const failPending = (message: string) => {
    for (const entry of pending.values()) {
      writeDownstream({ jsonrpc: "2.0", id: entry.id, error: { code: -32603, message } });
    }
    pending.clear();
  };

  const failUpstreamSend = (message: JSONRPCMessage, error: unknown) => {
    const text = error instanceof Error ? error.message : String(error);
    process.stderr.write(`sidecar: upstream request failed: ${text}\n`);
    const rpc = message as { id?: string | number; method?: string };
    if (rpc.method === undefined || rpc.id === undefined) return;
    if (!pending.delete(String(rpc.id))) return;
    writeDownstream({
      jsonrpc: "2.0",
      id: rpc.id,
      error: { code: -32603, message: `mcp-cleaner: upstream request failed: ${text}` },
    });
  };

  const failAuth = (error: unknown, message: JSONRPCMessage) => {
    const text = error instanceof Error ? error.message : String(error);
    process.stderr.write(`sidecar: OAuth failed: ${text}\n`);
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

  /** Folds what the session taught into the policy file. Never throws into exit. */
  const consolidate = () => {
    if (options.learn === false || session.calls.length === 0) return;
    try {
      const file = options.policyPath ?? defaultPolicyPath(session.server);
      const base = policyExists(file) ? loadPolicy(file) : emptyPolicy(session.server);
      savePolicy(file, applySession(base, session));
    } catch (error) {
      process.stderr.write(`sidecar: could not save policy: ${(error as Error).message}\n`);
    }
  };

  /**
   * `process.exit()` truncates buffered stdout, which would drop the last
   * response. Flush first, then exit from the write callback.
   */
  const finish = (code: number) => {
    if (finished) return;
    finished = true;
    stopChild();
    if (transport) void Promise.resolve(transport.close()).catch(() => {});
    oauthSession?.close();
    consolidate();
    tap.flush();
    process.exitCode = code;
    if (process.stdout.destroyed) process.exit(code);
    else process.stdout.write("", () => process.exit(code));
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
      const tool = store.toolOf(handle === "latest" ? (store.latest() ?? "") : handle);
      if (tool && typeof callArgs.path === "string") {
        session.misses.push({ tool, path: normalizePath(callArgs.path) });
      }
      return writeDownstream({ jsonrpc: "2.0", id: message.id, result: expand(store, callArgs.handle, callArgs.path) });
    }

    if (message.id !== undefined) {
      const tool = message.method === "tools/call" ? message.params?.name : message.method;
      if (tool) pending.set(String(message.id), { id: message.id, tool, args: message.params?.arguments ?? {} });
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
    const entry = pending.get(String(message.id));
    if (!entry) return forwardToDownstream(line);
    pending.delete(String(message.id));

    if (entry.tool === "initialize" && message.result !== undefined) {
      const result = message.result as { protocolVersion?: string; serverInfo?: { name?: string } };
      if (typeof result.protocolVersion === "string") transport?.setProtocolVersion?.(result.protocolVersion);
      const info = result.serverInfo;
      if (info?.name) {
        session.server = info.name;
        if (!options.policyPath && options.learn !== false) {
          const file = defaultPolicyPath(info.name);
          if (policyExists(file)) {
            try {
              policy = loadPolicy(file);
            } catch (error) {
              process.stderr.write(`sidecar: ignoring unreadable policy: ${(error as Error).message}\n`);
            }
          }
        }
      }
      return forwardToDownstream(line);
    }

    if (entry.tool === "tools/list" && message.result !== undefined) {
      if (!options.shaping) return forwardToDownstream(line);
      const shaped = shapeToolsList(message.result as { tools?: unknown[] }, rulesFor(policy, "tools/list"));
      return writeDownstream({ ...message, result: withExpandTool(shaped.result) });
    }

    if (message.result !== undefined) {
      const trees = payloadOf(message.result as { content?: Array<{ type?: string; text?: string }> });
      if (trees.length > 0) session.calls.push(digestCall(entry.tool, entry.args, trees[0]));
    }

    if (!options.shaping) return forwardToDownstream(line);

    const shaped = shapeResult(
      message.result as { content?: Array<{ type?: string; text?: string }> },
      rulesFor(policy, entry.tool),
    );
    if (!shaped.changed) return forwardToDownstream(line);

    const handle = store.put(payloadOf(message.result as { content?: Array<{ type?: string; text?: string }> }), entry.tool);
    const content = [
      ...(shaped.result.content ?? []),
      { type: "text", text: omissionNotice(handle, shaped.removed) },
    ];
    writeDownstream({
      ...message,
      result: { ...shaped.result, content, _meta: { "mcp-cleaner": { handle } } },
    });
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
            const text = authError instanceof Error ? authError.message : String(authError);
            process.stderr.write(`sidecar: OAuth failed: ${text}\n`);
            failPending(`mcp-cleaner: OAuth failed: ${text}`);
            finish(1);
            return;
          }
        }
        const text = error instanceof Error ? error.message : String(error);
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
