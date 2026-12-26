import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { oauthStorageFile } from "../../src/sidecar/oauth.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const cli = join(root, "src/cli.ts");
const TOKEN = "Bearer test-token";

const TOOLS = [
  {
    name: "get_pr",
    description: "read a PR",
    inputSchema: { type: "object" },
    icons: [{ src: "data:image/png;base64,AAAA" }],
  },
];

function resultFor(message: { method?: string; params?: { name?: string; [key: string]: unknown } }): unknown {
  if (message.method === "tools/list") return { tools: TOOLS };
  if (message.method === "tools/call" && message.params?.name === "get_pr") {
    return { content: [{ type: "text", text: JSON.stringify({ number: 1, title: "Fix", body: "long body" }) }] };
  }
  return {};
}

function policyFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-http-"));
  const file = join(dir, "policy.json");
  writeFileSync(
    file,
    JSON.stringify({
      version: 2,
      server: "fake-http",
      prune: [{ tool: "get_pr", path: "$.body", reason: "never_read" }],
      keep: [],
      views: [],
    }),
  );
  return file;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, reject) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => (raw += chunk.toString()));
    req.on("end", () => resolveBody(raw));
    req.on("error", reject);
  });
}

async function listen(server: ReturnType<typeof createServer>): Promise<string> {
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const port = (server.address() as AddressInfo).port;
  return `http://127.0.0.1:${port}`;
}

function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolveClose) => server.close(() => resolveClose()));
}

async function startStreamableServer() {
  let calls = 0;
  let sawAuth = true;
  const server = createServer(async (req, res: ServerResponse) => {
    if (req.headers.authorization !== TOKEN) {
      sawAuth = false;
      res.writeHead(401);
      res.end();
      return;
    }
    if (req.method === "GET") {
      res.writeHead(405);
      res.end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(404);
      res.end();
      return;
    }
    const message = JSON.parse(await readBody(req)) as {
      id?: string | number;
      method?: string;
      params?: { name?: string; protocolVersion?: string };
    };
    if (message.method === "notifications/initialized") {
      res.writeHead(202);
      res.end();
      return;
    }
    calls += 1;
    const result =
      message.method === "initialize"
        ? {
            protocolVersion: message.params?.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "fake-http", version: "1.0" },
          }
        : resultFor(message);
    res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess-1" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });

  const base = await listen(server);
  return {
    url: `${base}/mcp`,
    stats: () => ({ calls, sawAuth }),
    close: () => closeServer(server),
  };
}

async function startSseServer() {
  let calls = 0;
  let sawAuth = true;
  const streams = new Set<ServerResponse>();
  const server = createServer(async (req, res: ServerResponse) => {
    if (req.headers.authorization !== TOKEN) {
      sawAuth = false;
      res.writeHead(401);
      res.end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/sse") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write("event: endpoint\ndata: /messages?sessionId=s1\n\n");
      streams.add(res);
      req.on("close", () => streams.delete(res));
      return;
    }
    if (req.method === "POST" && url.pathname === "/messages") {
      const message = JSON.parse(await readBody(req)) as {
        id?: string | number;
        method?: string;
        params?: { name?: string; protocolVersion?: string };
      };
      res.writeHead(202);
      res.end();
      if (message.id === undefined) return;
      calls += 1;
      const result =
        message.method === "initialize"
          ? {
              protocolVersion: message.params?.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "fake-sse", version: "1.0" },
            }
          : resultFor(message);
      const payload = JSON.stringify({ jsonrpc: "2.0", id: message.id, result });
      for (const stream of streams) stream.write(`event: message\ndata: ${payload}\n\n`);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const base = await listen(server);
  return {
    url: `${base}/sse`,
    stats: () => ({ calls, sawAuth }),
    close: () => closeServer(server),
  };
}

async function withSidecar(
  args: string[],
  run: (client: Client) => Promise<void>,
): Promise<void> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, "sidecar", "--mode=shaper", "--no-learn", ...args],
    env: { ...process.env, MCP_CLEANER_HEADERS: JSON.stringify({ Authorization: TOKEN }) },
  });
  const client = new Client({ name: "http-test", version: "0.0.0" });
  await client.connect(transport);
  try {
    await run(client);
  } finally {
    await client.close();
  }
}

async function assertShaped(client: Client): Promise<void> {
  const tools = await client.listTools();
  const getPr = tools.tools.find((tool) => tool.name === "get_pr");
  assert.ok(getPr);
  assert.equal("icons" in getPr, false);
  assert.ok(tools.tools.some((tool) => tool.name === "expand_handle"));

  const result = await client.callTool({ name: "get_pr", arguments: {} });
  const content = result.content as Array<{ type: string; text: string }>;
  assert.deepEqual(JSON.parse(content[0]!.text), { number: 1, title: "Fix" });
  const notice = content[1]!.text;
  assert.match(notice, /\[mcp-cleaner\] omitted \$\.body/);
  const handle = /handle=([a-z0-9]+)/.exec(notice)?.[1];
  assert.ok(handle);

  const expanded = await client.callTool({ name: "expand_handle", arguments: { handle, path: "$.body" } });
  const expandedContent = expanded.content as Array<{ text: string }>;
  assert.match(expandedContent[0]!.text, /long body/);
}

test("shapes a Streamable HTTP upstream and answers expand_handle locally", async () => {
  const server = await startStreamableServer();
  try {
    await withSidecar([`--policy=${policyFile()}`, "--url", server.url], async (client) => {
      await assertShaped(client);
      // initialize + tools/list + get_pr hit the server; expand_handle did not.
      assert.deepEqual(server.stats(), { calls: 3, sawAuth: true });
    });
  } finally {
    await server.close();
  }
});

type OAuthServerOptions = {
  /** null = server advertises no scopes in either metadata document. */
  scopesSupported?: string[] | null;
  requirePreRegistered?: { clientId: string; clientSecret?: string };
};

async function startOAuthMcpServer(options: OAuthServerOptions = {}) {
  let base = "";
  const scopes = options.scopesSupported === undefined ? ["read", "offline_access"] : options.scopesSupported;
  const scopeField = scopes ? { scopes_supported: scopes } : {};
  let authorizeScope: string | null = null;
  let codeChallenge = "";
  let lastClientId = "";
  let registrationRedirects: string[] = [];
  let registrations = 0;
  let refreshes = 0;
  let failRefresh = false;
  let failRefreshRemaining = 0;
  let tokenSeq = 0;
  let validAccess = "";
  let currentRefresh = "";
  let slowStarted = false;
  let slowCancelled = false;
  let releaseSlow: (() => void) | undefined;
  const streams = new Set<ServerResponse>();
  const issueTokens = () => {
    tokenSeq += 1;
    validAccess = `oauth-access-${tokenSeq}`;
    currentRefresh = `oauth-refresh-${tokenSeq}`;
    return {
      access_token: validAccess,
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token: currentRefresh,
      scope: "read offline_access",
    };
  };
  const server = createServer(async (req, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", base || "http://127.0.0.1");
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const unauthorized = (metadataPath = "/.well-known/oauth-protected-resource") => {
      res.writeHead(401, {
        "www-authenticate": `Bearer resource_metadata="${base}${metadataPath}"`,
      });
      res.end();
    };

    if (req.method === "GET" && url.pathname === "/.well-known/oauth-protected-resource") {
      return json(200, { resource: `${base}/mcp`, authorization_servers: [base], ...scopeField });
    }
    if (req.method === "GET" && url.pathname === "/.well-known/oauth-protected-resource-sse") {
      return json(200, { resource: `${base}/sse`, authorization_servers: [base], ...scopeField });
    }
    if (
      req.method === "GET" &&
      (url.pathname === "/.well-known/oauth-authorization-server" || url.pathname === "/.well-known/openid-configuration")
    ) {
      return json(200, {
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`,
        ...scopeField,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post", "none"],
      });
    }
    if (req.method === "POST" && url.pathname === "/register") {
      const body = JSON.parse(await readBody(req)) as { redirect_uris?: string[] };
      registrationRedirects = body.redirect_uris ?? [];
      registrations += 1;
      if (options.requirePreRegistered) {
        return json(400, {
          error: "invalid_client_metadata",
          error_description: "este servidor exige cliente OAuth pré-registrado",
        });
      }
      return json(201, { ...body, client_id: "test-client", client_id_issued_at: 1 });
    }
    if (req.method === "GET" && url.pathname === "/authorize") {
      authorizeScope = url.searchParams.get("scope");
      codeChallenge = url.searchParams.get("code_challenge") ?? "";
      const redirectUri = url.searchParams.get("redirect_uri") ?? "";
      const state = url.searchParams.get("state") ?? "";
      const target = new URL(redirectUri);
      target.searchParams.set("code", "test-code");
      if (state) target.searchParams.set("state", state);
      res.writeHead(302, { location: target.toString() });
      res.end();
      return;
    }
    if (req.method === "POST" && url.pathname === "/token") {
      const form = new URLSearchParams(await readBody(req));
      let clientId = form.get("client_id");
      let clientSecret = form.get("client_secret");
      const basic = /^Basic\s+(.+)$/i.exec(req.headers.authorization ?? "");
      if (basic) {
        const decoded = Buffer.from(basic[1]!, "base64").toString("utf8");
        const separator = decoded.indexOf(":");
        if (separator >= 0) {
          clientId = decoded.slice(0, separator);
          clientSecret = decoded.slice(separator + 1);
        }
      }
      lastClientId = clientId ?? "";
      if (!clientId) return json(400, { error: "invalid_client" });
      if (options.requirePreRegistered) {
        const expected = options.requirePreRegistered;
        const secretMatches = expected.clientSecret ? clientSecret === expected.clientSecret : !clientSecret;
        if (clientId !== expected.clientId || !secretMatches) {
          return json(401, { error: "invalid_client" });
        }
      }
      if (form.get("grant_type") === "refresh_token") {
        refreshes += 1;
        if (failRefreshRemaining > 0) {
          failRefreshRemaining -= 1;
          return json(400, { error: "invalid_grant" });
        }
        if (failRefresh || form.get("refresh_token") !== currentRefresh) {
          return json(400, { error: "invalid_grant" });
        }
        return json(200, issueTokens());
      }
      if (form.get("grant_type") !== "authorization_code" || form.get("code") !== "test-code" || !form.get("code_verifier")) {
        return json(400, { error: "invalid_grant" });
      }
      const challenge = createHash("sha256").update(form.get("code_verifier")!).digest("base64url");
      if (!codeChallenge || challenge !== codeChallenge) return json(400, { error: "invalid_grant" });
      failRefresh = false;
      return json(200, issueTokens());
    }
    if (url.pathname === "/sse") {
      if (req.headers.authorization !== `Bearer ${validAccess}`) {
        return unauthorized("/.well-known/oauth-protected-resource-sse");
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write("event: endpoint\ndata: /messages?sessionId=oauth-sse\n\n");
      streams.add(res);
      req.on("close", () => streams.delete(res));
      return;
    }
    if (url.pathname === "/messages") {
      if (req.headers.authorization !== `Bearer ${validAccess}`) return unauthorized();
      const message = JSON.parse(await readBody(req)) as {
        id?: string | number;
        method?: string;
        params?: { protocolVersion?: string };
      };
      res.writeHead(202);
      res.end();
      if (message.id === undefined) return;
      const result =
        message.method === "initialize"
          ? {
              protocolVersion: message.params?.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "fake-oauth-sse", version: "1.0" },
            }
          : resultFor(message);
      const payload = JSON.stringify({ jsonrpc: "2.0", id: message.id, result });
      for (const stream of streams) stream.write(`event: message\ndata: ${payload}\n\n`);
      return;
    }
    if (url.pathname === "/mcp") {
      if (req.headers.authorization !== `Bearer ${validAccess}`) return unauthorized();
      if (req.method === "GET") {
        res.writeHead(405);
        res.end();
        return;
      }
      const message = JSON.parse(await readBody(req)) as {
        id?: string | number;
        method?: string;
        params?: { name?: string; protocolVersion?: string };
      };
      if (message.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      if (message.method === "notifications/cancelled") {
        slowCancelled = true;
        releaseSlow?.();
        res.writeHead(202);
        res.end();
        return;
      }
      if (message.method === "slow") {
        slowStarted = true;
        await new Promise<void>((resolveSlow) => {
          releaseSlow = resolveSlow;
        });
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess-oauth" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }));
        return;
      }
      const result =
        message.method === "initialize"
          ? {
              protocolVersion: message.params?.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "fake-oauth", version: "1.0" },
            }
          : resultFor(message);
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess-oauth" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const origin = await listen(server);
  base = origin;
  return {
    url: `${origin}/mcp`,
    sseUrl: `${origin}/sse`,
    stats: () => ({
      authorizeScope,
      registrationRedirects,
      registrations,
      refreshes,
      lastClientId,
      slow: { started: slowStarted, cancelled: slowCancelled },
    }),
    revokeAccess() {
      validAccess = "revoked";
    },
    failRefresh(value: boolean) {
      failRefresh = value;
    },
    failRefreshTimes(times: number) {
      failRefreshRemaining = times;
    },
    close: () => closeServer(server),
  };
}

function oauthEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  const merged: NodeJS.ProcessEnv = { ...process.env, HOME: home, MCP_CLEANER_NO_BROWSER: "1", ...extra };
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(merged)) {
    if (value === undefined) continue;
    if (!(key in extra) && (key === "MCP_CLEANER_OAUTH_CLIENT_ID" || key === "MCP_CLEANER_OAUTH_CLIENT_SECRET")) continue;
    env[key] = value;
  }
  return env;
}

async function connectWithOAuth(remoteArgs: string[], home: string, envExtra: Record<string, string> = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, "sidecar", "--mode=shaper", "--no-learn", `--policy=${policyFile()}`, ...remoteArgs],
    env: oauthEnv(home, envExtra),
    stderr: "pipe",
  });
  let err = "";
  let sawAuthUrl = false;
  const authUrl = new Promise<string>((resolveUrl) => {
    transport.stderr?.on("data", (chunk: Buffer) => {
      err += chunk.toString();
      const match = /Abra esta URL no navegador:\s*\n\s*(\S+)/.exec(err);
      if (match?.[1]) {
        sawAuthUrl = true;
        resolveUrl(match[1]);
      }
    });
  });
  const client = new Client({ name: "oauth-test", version: "0.0.0" });
  const connecting = client.connect(transport);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<string>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no auth url; stderr=${err}`)), 5000);
  });
  let urlSeen: string;
  try {
    urlSeen = await Promise.race([authUrl, connecting.then(() => "connected-without-auth"), timeout]);
  } finally {
    clearTimeout(timer);
  }
  if (urlSeen !== "connected-without-auth") {
    const authorize = await fetch(urlSeen, { redirect: "manual" });
    const callback = authorize.headers.get("location");
    assert.ok(callback, "authorize must redirect to the loopback callback");
    const callbackResponse = await fetch(callback);
    assert.equal(callbackResponse.status, 200);
  }
  await connecting;
  return { client, sawAuthUrl: () => sawAuthUrl };
}

test("logs in through OAuth, retries the request, and reuses saved tokens", async () => {
  const server = await startOAuthMcpServer();
  const home = mkdtempSync(join(tmpdir(), "mcp-cleaner-oauth-"));
  const args = ["--url", server.url, "--oauth", "--oauth-scope", "read offline_access"];
  try {
    const first = await connectWithOAuth(args, home);
    try {
      assert.equal(first.sawAuthUrl(), true);
      await assertShaped(first.client);
    } finally {
      await first.client.close();
    }

    const oauthDir = join(home, ".mcp-cleaner", "oauth");
    assert.equal(readdirSync(oauthDir).length, 1);
    assert.equal(server.stats().authorizeScope, "read offline_access");

    // Second session must use the saved tokens: no redirect, no browser URL.
    const second = await connectWithOAuth(args, home);
    try {
      assert.equal(second.sawAuthUrl(), false);
      const tools = await second.client.listTools();
      assert.ok(tools.tools.some((tool) => tool.name === "expand_handle"));
    } finally {
      await second.client.close();
    }
  } finally {
    await server.close();
  }
});

test("pre-registered OAuth client from env wins over saved DCR and refreshes without DCR", async () => {
  const server = await startOAuthMcpServer({
    requirePreRegistered: { clientId: "pre-client", clientSecret: "pre-secret" },
  });
  const home = mkdtempSync(join(tmpdir(), "mcp-cleaner-oauth-pre-"));
  const storageFile = oauthStorageFile(server.url, home);
  mkdirSync(join(home, ".mcp-cleaner", "oauth"), { recursive: true });
  writeFileSync(
    storageFile,
    JSON.stringify({
      clientInformation: {
        client_id: "stale-dcr",
        client_secret: "stale-secret",
        redirect_uris: ["http://127.0.0.1:1/callback"],
      },
    }),
  );
  const env = { MCP_CLEANER_OAUTH_CLIENT_ID: "pre-client", MCP_CLEANER_OAUTH_CLIENT_SECRET: "pre-secret" };
  try {
    const first = await connectWithOAuth(["--url", server.url, "--oauth"], home, env);
    try {
      assert.equal(first.sawAuthUrl(), true);
      await assertShaped(first.client);
      assert.equal(server.stats().registrations, 0);
      assert.equal(server.stats().lastClientId, "pre-client");
      assert.equal(server.stats().authorizeScope, "read offline_access");

      server.revokeAccess();
      const tools = await first.client.listTools();
      assert.ok(tools.tools.some((tool) => tool.name === "expand_handle"));
      assert.equal(server.stats().refreshes, 1);
      assert.equal(server.stats().registrations, 0);
      assert.equal(server.stats().lastClientId, "pre-client");
      const saved = readFileSync(storageFile, "utf8");
      assert.equal(saved.includes("pre-secret"), false);
      assert.equal(saved.includes("stale-secret"), false);
    } finally {
      await first.client.close();
    }
  } finally {
    await server.close();
  }
});

test("pre-registered public OAuth client works with only client_id", async () => {
  const server = await startOAuthMcpServer({ requirePreRegistered: { clientId: "public-client" } });
  const home = mkdtempSync(join(tmpdir(), "mcp-cleaner-oauth-public-"));
  try {
    const session = await connectWithOAuth(["--url", server.url, "--oauth"], home, {
      MCP_CLEANER_OAUTH_CLIENT_ID: "public-client",
    });
    try {
      assert.equal(session.sawAuthUrl(), true);
      await assertShaped(session.client);
      assert.equal(server.stats().registrations, 0);
      assert.equal(server.stats().lastClientId, "public-client");
    } finally {
      await session.client.close();
    }
  } finally {
    await server.close();
  }
});

test("pre-registered OAuth server without env client fails with a clear configuration error", async () => {
  const server = await startOAuthMcpServer({
    requirePreRegistered: { clientId: "pre-client", clientSecret: "pre-secret" },
  });
  const home = mkdtempSync(join(tmpdir(), "mcp-cleaner-oauth-nopre-"));
  const sidecar = spawnOAuthSidecar(server.url, home);
  try {
    sidecar.initialize();
    await sidecar.response(1);
    assert.equal(sidecar.authUrls().length, 0);
    assert.match(sidecar.stderr(), /MCP_CLEANER_OAUTH_CLIENT_ID/);
    assert.equal(server.stats().registrations, 1);
  } finally {
    sidecar.child.kill();
    await server.close();
  }
});

test("OAuth client secret without client id fails explicitly", async () => {
  const home = mkdtempSync(join(tmpdir(), "mcp-cleaner-oauth-orphan-"));
  const sidecar = spawnOAuthSidecar("https://example.com/mcp", home, [], {
    MCP_CLEANER_OAUTH_CLIENT_SECRET: "orphan-secret",
  });
  try {
    const code = await sidecar.closed;
    assert.notEqual(code, 0);
    assert.match(sidecar.stderr(), /MCP_CLEANER_OAUTH_CLIENT_ID/);
    assert.equal(sidecar.authUrls().length, 0);
  } finally {
    sidecar.child.kill();
  }
});

test("OAuth without announced scopes fails before the browser and --oauth-scope enables login", async () => {
  const server = await startOAuthMcpServer({ scopesSupported: null });
  const home = mkdtempSync(join(tmpdir(), "mcp-cleaner-oauth-noscope-"));
  const sidecar = spawnOAuthSidecar(server.url, home);
  try {
    sidecar.initialize();
    await sidecar.response(1);
    assert.equal(sidecar.authUrls().length, 0);
    assert.equal(sidecar.stderr().includes("Abra esta URL"), false);
    assert.match(sidecar.stderr(), /--oauth-scope/);

    sidecar.child.kill();
    await sidecar.closed;
    const scopedHome = mkdtempSync(join(tmpdir(), "mcp-cleaner-oauth-scoped-"));
    const session = await connectWithOAuth(["--url", server.url, "--oauth", "--oauth-scope", "read"], scopedHome);
    try {
      assert.equal(session.sawAuthUrl(), true);
      assert.equal(server.stats().authorizeScope, "read");
      await assertShaped(session.client);
    } finally {
      await session.client.close();
    }
  } finally {
    sidecar.child.kill();
    await server.close();
  }
});

test("--oauth-scope overrides scopes announced by the server", async () => {
  const server = await startOAuthMcpServer();
  const home = mkdtempSync(join(tmpdir(), "mcp-cleaner-oauth-override-"));
  try {
    const session = await connectWithOAuth(["--url", server.url, "--oauth", "--oauth-scope", "read"], home);
    try {
      assert.equal(session.sawAuthUrl(), true);
      assert.equal(server.stats().authorizeScope, "read");
    } finally {
      await session.client.close();
    }
  } finally {
    await server.close();
  }
});

function spawnOAuthSidecar(
  url: string,
  home: string,
  extraArgs: string[] = [],
  envExtra: Record<string, string> = {},
) {
  const child = spawn(
    process.execPath,
    [cli, "sidecar", "--mode=shaper", "--no-learn", "--url", url, "--oauth", ...extraArgs],
    { env: oauthEnv(home, envExtra), stdio: ["pipe", "pipe", "pipe"] },
  );
  let stderr = "";
  let stdout = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  const closed = new Promise<number | null>((resolveClose) => child.on("close", (code) => resolveClose(code)));
  const waitFor = async (read: () => string | undefined): Promise<string> => {
    const deadline = Date.now() + 5000;
    for (;;) {
      const value = read();
      if (value !== undefined) return value;
      if (Date.now() > deadline) throw new Error(`timeout; stderr=${stderr}`);
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    }
  };
  const authUrls = () =>
    [...stderr.matchAll(/Abra esta URL no navegador:\s*\n\s*(\S+)/g)].map((match) => match[1]!);
  return {
    child,
    closed,
    stderr: () => stderr,
    authUrls,
    initialize() {
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } },
        })}\n`,
      );
    },
    authUrl() {
      return waitFor(() => authUrls()[0]);
    },
    nthAuthUrl(index: number) {
      return waitFor(() => authUrls()[index]);
    },
    request(id: number, method: string) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method })}\n`);
    },
    response(id: number) {
      return waitFor(() =>
        stdout.split("\n").some((line) => {
          try {
            return (JSON.parse(line) as { id?: number }).id === id;
          } catch {
            return false;
          }
        })
          ? "ok"
          : undefined,
      );
    },
  };
}

async function waitUntil(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("waitUntil timed out");
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
}

test("concurrent startup requests trigger only one OAuth redirect", async () => {
  const server = await startOAuthMcpServer();
  const home = mkdtempSync(join(tmpdir(), "mcp-cleaner-oauth-race-"));
  const sidecar = spawnOAuthSidecar(server.url, home);
  try {
    sidecar.initialize();
    sidecar.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })}\n`);
    const url = await sidecar.authUrl();
    await new Promise((resolveWait) => setTimeout(resolveWait, 300));
    assert.equal(sidecar.stderr().match(/Abra esta URL no navegador/g)?.length, 1);

    const authorize = await fetch(url, { redirect: "manual" });
    const callback = authorize.headers.get("location");
    assert.ok(callback);
    assert.equal((await fetch(callback)).status, 200);
    await sidecar.response(1);
    await sidecar.response(2);
    assert.equal(sidecar.stderr().match(/Abra esta URL no navegador/g)?.length, 1);
  } finally {
    sidecar.child.kill();
    await server.close();
  }
});

test("two sidecars sharing a login open only one OAuth window", async () => {
  const server = await startOAuthMcpServer();
  const home = mkdtempSync(join(tmpdir(), "mcp-cleaner-oauth-shared-"));
  const first = spawnOAuthSidecar(server.url, home);
  const second = spawnOAuthSidecar(server.url, home);
  try {
    first.initialize();
    second.initialize();
    const url = await Promise.race([first.authUrl(), second.authUrl()]);
    await new Promise((resolveWait) => setTimeout(resolveWait, 400));
    const windows = () =>
      (first.stderr() + second.stderr()).match(/Abra esta URL no navegador/g)?.length ?? 0;
    assert.equal(windows(), 1);

    const authorize = await fetch(url, { redirect: "manual" });
    const callback = authorize.headers.get("location");
    assert.ok(callback);
    assert.equal((await fetch(callback)).status, 200);
    await Promise.all([first.response(1), second.response(1)]);
    assert.equal(windows(), 1);

    // The waiting sidecar adopted the whole store, so it refreshes without registering again.
    server.revokeAccess();
    second.request(2, "ping");
    await second.response(2);
    assert.equal(windows(), 1);
    assert.equal(server.stats().registrations, 1);
    assert.equal(server.stats().refreshes, 1);
  } finally {
    first.child.kill();
    second.child.kill();
    await server.close();
  }
});

test("an expired token is refreshed once across two sidecars", async () => {
  const server = await startOAuthMcpServer();
  const home = mkdtempSync(join(tmpdir(), "mcp-cleaner-oauth-expired-"));
  const args = ["--url", server.url, "--oauth"];
  const first = await connectWithOAuth(args, home);
  await first.client.close();

  const oauthDir = join(home, ".mcp-cleaner", "oauth");
  const file = join(oauthDir, readdirSync(oauthDir).find((name) => name.endsWith(".json"))!);
  const stored = JSON.parse(readFileSync(file, "utf8")) as { expiresAt?: number };
  stored.expiresAt = Date.now() - 1000;
  writeFileSync(file, JSON.stringify(stored));

  const a = spawnOAuthSidecar(server.url, home);
  const b = spawnOAuthSidecar(server.url, home);
  try {
    a.initialize();
    b.initialize();
    await Promise.all([a.response(1), b.response(1)]);
    assert.equal(server.stats().refreshes, 1);
    assert.equal(a.authUrls().length + b.authUrls().length, 0);
  } finally {
    a.child.kill();
    b.child.kill();
    await server.close();
  }
});

test("a failed proactive refresh keeps tokens and lets the 401 path refresh", async () => {
  const server = await startOAuthMcpServer();
  const home = mkdtempSync(join(tmpdir(), "mcp-cleaner-oauth-retry-"));
  const args = ["--url", server.url, "--oauth"];
  const first = await connectWithOAuth(args, home);
  await first.client.close();

  const oauthDir = join(home, ".mcp-cleaner", "oauth");
  const file = join(oauthDir, readdirSync(oauthDir).find((name) => name.endsWith(".json"))!);
  const stored = JSON.parse(readFileSync(file, "utf8")) as { expiresAt?: number };
  stored.expiresAt = Date.now() - 1000;
  writeFileSync(file, JSON.stringify(stored));
  server.revokeAccess();
  server.failRefreshTimes(1);

  const a = spawnOAuthSidecar(server.url, home);
  const b = spawnOAuthSidecar(server.url, home);
  try {
    a.initialize();
    b.initialize();
    await Promise.all([a.response(1), b.response(1)]);
    assert.equal(server.stats().refreshes, 2);
    assert.equal(a.authUrls().length + b.authUrls().length, 0);
    const after = JSON.parse(readFileSync(file, "utf8")) as { tokens?: { refresh_token?: string } };
    assert.ok(after.tokens?.refresh_token);
  } finally {
    a.child.kill();
    b.child.kill();
    await server.close();
  }
});

test("a non-auth send failure releases the OAuth lock", async () => {
  const bad = createServer((_req, res) => {
    res.writeHead(500, { "content-type": "text/plain" });
    res.end("boom");
  });
  const base = await listen(bad);
  const home = mkdtempSync(join(tmpdir(), "mcp-cleaner-oauth-lock-release-"));
  const first = spawnOAuthSidecar(`${base}/mcp`, home);
  let second: ReturnType<typeof spawnOAuthSidecar> | undefined;
  try {
    first.initialize();
    await first.response(1);
    const lockFiles = () =>
      readdirSync(join(home, ".mcp-cleaner", "oauth")).filter((name) => name.endsWith(".lock"));
    assert.deepEqual(lockFiles(), []);

    second = spawnOAuthSidecar(`${base}/mcp`, home);
    second.initialize();
    await second.response(1);
    assert.deepEqual(lockFiles(), []);
  } finally {
    first.child.kill();
    second?.child.kill();
    await closeServer(bad);
  }
});

test("a follower re-registers its callback port for a full login", async () => {
  const server = await startOAuthMcpServer();
  const home = mkdtempSync(join(tmpdir(), "mcp-cleaner-oauth-follower-"));
  const first = spawnOAuthSidecar(server.url, home);
  let second: ReturnType<typeof spawnOAuthSidecar> | undefined;
  try {
    first.initialize();
    const firstUrl = await first.authUrl();
    second = spawnOAuthSidecar(server.url, home);
    second.initialize();
    await new Promise((resolveWait) => setTimeout(resolveWait, 300));
    assert.equal(second.authUrls().length, 0);

    const authorize = await fetch(firstUrl, { redirect: "manual" });
    const callback = authorize.headers.get("location");
    assert.ok(callback);
    assert.equal((await fetch(callback)).status, 200);
    await Promise.all([first.response(1), second.response(1)]);
    assert.equal(server.stats().registrations, 1);

    server.revokeAccess();
    server.failRefresh(true);
    second.request(2, "ping");
    const secondUrl = await second.authUrl();
    assert.equal(server.stats().registrations, 2);
    const redirectParam = new URL(secondUrl).searchParams.get("redirect_uri");
    assert.ok(redirectParam);
    assert.ok(server.stats().registrationRedirects.includes(redirectParam));

    const authorize2 = await fetch(secondUrl, { redirect: "manual" });
    const callback2 = authorize2.headers.get("location");
    assert.ok(callback2);
    assert.equal((await fetch(callback2)).status, 200);
    await second.response(2);
  } finally {
    first.child.kill();
    second?.child.kill();
    await server.close();
  }
});

test("cancellation bypasses the serialized OAuth queue", async () => {
  const server = await startOAuthMcpServer();
  const home = mkdtempSync(join(tmpdir(), "mcp-cleaner-oauth-cancel-"));
  const sidecar = spawnOAuthSidecar(server.url, home);
  try {
    sidecar.initialize();
    const url = await sidecar.authUrl();
    const authorize = await fetch(url, { redirect: "manual" });
    const callback = authorize.headers.get("location");
    assert.ok(callback);
    assert.equal((await fetch(callback)).status, 200);
    await sidecar.response(1);

    sidecar.request(2, "slow");
    await waitUntil(() => server.stats().slow.started);
    sidecar.child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } })}\n`,
    );
    await sidecar.response(2);
    assert.equal(server.stats().slow.cancelled, true);
  } finally {
    sidecar.child.kill();
    await server.close();
  }
});

test("two concurrent requests after a revoked token open only one OAuth window", async () => {
  const server = await startOAuthMcpServer();
  const home = mkdtempSync(join(tmpdir(), "mcp-cleaner-oauth-reauth-"));
  const sidecar = spawnOAuthSidecar(server.url, home);
  try {
    sidecar.initialize();
    const firstUrl = await sidecar.authUrl();
    const authorize = await fetch(firstUrl, { redirect: "manual" });
    const callback = authorize.headers.get("location");
    assert.ok(callback);
    assert.equal((await fetch(callback)).status, 200);
    await sidecar.response(1);

    server.revokeAccess();
    server.failRefresh(true);
    sidecar.request(2, "ping");
    sidecar.request(3, "ping");
    const secondUrl = await sidecar.nthAuthUrl(1);
    await new Promise((resolveWait) => setTimeout(resolveWait, 300));
    assert.equal(sidecar.authUrls().length, 2);

    const authorize2 = await fetch(secondUrl, { redirect: "manual" });
    const callback2 = authorize2.headers.get("location");
    assert.ok(callback2);
    assert.equal((await fetch(callback2)).status, 200);
    await sidecar.response(2);
    await sidecar.response(3);
    assert.equal(sidecar.authUrls().length, 2);
  } finally {
    sidecar.child.kill();
    await server.close();
  }
});

test("logs in through OAuth on a legacy SSE upstream", async () => {
  const server = await startOAuthMcpServer();
  const home = mkdtempSync(join(tmpdir(), "mcp-cleaner-oauth-sse-"));
  try {
    const session = await connectWithOAuth(["--url", server.sseUrl, "--transport", "sse", "--oauth"], home);
    try {
      assert.equal(session.sawAuthUrl(), true);
      const tools = await session.client.listTools();
      assert.ok(tools.tools.some((tool) => tool.name === "expand_handle"));
      assert.equal("icons" in (tools.tools.find((tool) => tool.name === "get_pr") ?? {}), false);
    } finally {
      await session.client.close();
    }
  } finally {
    await server.close();
  }
});

test("shapes a legacy SSE upstream", async () => {
  const server = await startSseServer();
  try {
    await withSidecar([`--policy=${policyFile()}`, "--url", server.url, "--transport", "sse"], async (client) => {
      await assertShaped(client);
      assert.deepEqual(server.stats(), { calls: 3, sawAuth: true });
    });
  } finally {
    await server.close();
  }
});
