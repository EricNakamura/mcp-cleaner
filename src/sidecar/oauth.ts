import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  discoverOAuthServerInfo,
  refreshAuthorization,
  selectResourceURL,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientProvider, OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { createLockOwner, releaseFileLock, tryAcquireFileLock } from "./file-lock.ts";

export type OAuthSpec = { scope?: string };

const REFRESH_SKEW_MS = 30_000;
const CLIENT_ID_ENV = "MCP_CLEANER_OAUTH_CLIENT_ID";
const CLIENT_SECRET_ENV = "MCP_CLEANER_OAUTH_CLIENT_SECRET";

function readEnvClient(): OAuthClientInformationMixed | undefined {
  const clientId = process.env[CLIENT_ID_ENV];
  const clientSecret = process.env[CLIENT_SECRET_ENV];
  if (clientSecret && !clientId) {
    throw new Error(
      `OAuth: ${CLIENT_SECRET_ENV} definido sem ${CLIENT_ID_ENV}; informe o client_id pré-registrado (e o secret, se houver).`,
    );
  }
  return clientId ? { client_id: clientId, ...(clientSecret ? { client_secret: clientSecret } : {}) } : undefined;
}

/** Adds a configuration hint when dynamic registration fails without a pre-registered client. */
export function oauthErrorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const name = error instanceof Error ? error.name : "";
  if (
    !process.env[CLIENT_ID_ENV] &&
    (/dynamic client registration/i.test(text) ||
      /^(InvalidClientMetadataError|InvalidClientError|UnauthorizedClientError)$/.test(name))
  ) {
    return `${text} (defina ${CLIENT_ID_ENV} e, se o cliente tiver segredo, ${CLIENT_SECRET_ENV} no ambiente do app para usar um cliente pré-registrado)`;
  }
  return text;
}

type Stored = {
  clientInformation?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  /** Epoch ms; null = server gave no expires_in; absent = old file. */
  expiresAt?: number | null;
  codeVerifier?: string;
};

export type OAuthSession = {
  provider: OAuthClientProvider;
  /** Resolves once the loopback callback server is listening. */
  ready: Promise<void>;
  /** Ensures only one process opens the browser; others wait for its tokens. */
  prepare(): Promise<void>;
  releaseLogin(): void;
  /** Waits for the authorization code of the redirect triggered by the SDK. */
  waitForCode(): Promise<string>;
  close(): void;
  storageFile: string;
};

function log(line: string): void {
  process.stderr.write(`[mcp-cleaner] ${line}\n`);
}

function openBrowser(url: URL): void {
  const command =
    process.platform === "darwin"
      ? ["open", url.toString()]
      : process.platform === "win32"
        ? ["cmd", "/c", "start", "", url.toString()]
        : ["xdg-open", url.toString()];
  const [bin, ...args] = command;
  if (!bin) return;
  try {
    const child = spawn(bin, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    // the URL is always printed to stderr, so headless machines can open it
  }
}

/** Stable loopback port per server URL, so a registered client keeps its redirect_uri. */
export function callbackPort(serverUrl: string): number {
  const digest = createHash("sha256").update(serverUrl).digest();
  return 40000 + (digest.readUInt16BE(0) % 20000);
}

export function oauthStorageFile(serverUrl: string, home = homedir()): string {
  const digest = createHash("sha256").update(serverUrl).digest("hex").slice(0, 16);
  return join(home, ".mcp-cleaner", "oauth", `${digest}.json`);
}

function loadStore(file: string): Stored {
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Stored;
  } catch {
    log(`aviso: não consegui ler ${file}; refazendo o login OAuth`);
    return {};
  }
}

function saveStore(file: string, store: Stored): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  try {
    chmodSync(file, 0o600);
  } catch {
    // best effort on filesystems without POSIX modes
  }
}

function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      const address = server.address();
      resolve(typeof address === "object" && address ? address.port : port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}

/**
 * OAuth provider backed by a local file and a loopback callback server. The
 * SDK's transports drive discovery, dynamic client registration, PKCE, token
 * refresh and call `redirectToAuthorization` when a browser is needed.
 */
export function createOAuthSession(options: { serverUrl: string; scope?: string; storageFile?: string }): OAuthSession {
  const file = options.storageFile ?? oauthStorageFile(options.serverUrl);
  const store = loadStore(file);
  const envClient = readEnvClient();
  if (envClient) delete store.clientInformation;
  const explicitScope = options.scope && options.scope.trim() ? options.scope : undefined;
  let discoveryState: OAuthDiscoveryState | undefined;
  const announcedScope = (): string | undefined => {
    const resourceScopes = discoveryState?.resourceMetadata?.scopes_supported?.filter(Boolean).join(" ");
    if (resourceScopes) return resourceScopes;
    const serverScopes = discoveryState?.authorizationServerMetadata?.scopes_supported?.filter(Boolean).join(" ");
    return serverScopes || undefined;
  };
  let redirectUrl: string | undefined;
  let expectedState: string | undefined;
  let codePromise: Promise<string> | undefined;
  let pending:
    | {
        resolve: (code: string) => void;
        reject: (error: Error) => void;
      }
    | undefined;
  const lockFile = `${file}.lock`;
  const lockOwner = createLockOwner();
  let lockHeld = false;

  const releaseLock = () => {
    if (!lockHeld) return;
    lockHeld = false;
    releaseFileLock(lockFile, lockOwner);
  };

  const tryTakeLock = (): boolean => {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    try {
      if (!tryAcquireFileLock(lockFile, lockOwner)) return false;
    } catch {
      // Best effort: if the lock cannot be created, proceed without it rather than hang.
      return true;
    }
    lockHeld = true;
    return true;
  };

  const callbackServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/callback") {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("not found");
      return;
    }
    const error = url.searchParams.get("error");
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const fail = (message: string) => {
      const waiter = pending;
      pending = undefined;
      waiter?.reject(new Error(message));
      res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
      res.end(`<h1>Autorização falhou</h1><p>${message}</p>`);
    };
    if (error) return fail(url.searchParams.get("error_description") ?? error);
    if (!code) return fail("sem código na resposta");
    if (expectedState && state !== expectedState) return fail("state não confere");
    const waiter = pending;
    pending = undefined;
    waiter?.resolve(code);
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<h1>Autorizado!</h1><p>Pode fechar esta janela e voltar para o app.</p>");
  });

  const registrationMismatch = (): boolean => {
    const info = store.clientInformation;
    const registered = info && "redirect_uris" in info ? info.redirect_uris : undefined;
    return Boolean(redirectUrl && Array.isArray(registered) && !registered.includes(redirectUrl));
  };

  const ensureRegistration = () => {
    if (envClient) return;
    // A different callback port means a different redirect_uri; drop the old
    // client registration so dynamic registration happens again.
    if (registrationMismatch()) {
      delete store.clientInformation;
      delete store.codeVerifier;
      saveStore(file, store);
    }
  };

  const adoptFromDisk = () => {
    const onDisk = loadStore(file);
    if (!onDisk.tokens) return;
    store.tokens = onDisk.tokens;
    store.expiresAt = onDisk.expiresAt;
    store.clientInformation = onDisk.clientInformation;
    store.codeVerifier = onDisk.codeVerifier;
  };

  const tokenNeedsAttention = (): boolean => {
    if (!store.tokens) return true;
    if (store.expiresAt === null) return false;
    if (typeof store.expiresAt === "number") return store.expiresAt <= Date.now() + REFRESH_SKEW_MS;
    // Older files have no expiresAt; refresh once under the lock if possible.
    return Boolean(store.tokens.refresh_token);
  };

  const persistTokens = (tokens: OAuthTokens) => {
    store.tokens = tokens;
    store.expiresAt = typeof tokens.expires_in === "number" ? Date.now() + tokens.expires_in * 1000 : null;
    saveStore(file, store);
    releaseLock();
  };

  const ready = (async () => {
    const preferred = callbackPort(options.serverUrl);
    let port: number;
    try {
      port = await listen(callbackServer, preferred);
    } catch {
      port = await listen(callbackServer, 0);
    }
    redirectUrl = `http://127.0.0.1:${port}/callback`;
  })();

  const prepare = async () => {
    await ready;
    if (lockHeld || !tokenNeedsAttention()) return;
    while (!tryTakeLock()) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 200));
      adoptFromDisk();
      if (!tokenNeedsAttention()) return;
    }
    adoptFromDisk();
    if (!tokenNeedsAttention()) {
      releaseLock();
      return;
    }
    if (store.tokens?.refresh_token) {
      try {
        await refreshAccessToken();
        releaseLock();
        return;
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        log(`aviso: não consegui renovar o token OAuth (${text}); tentando pelo 401`);
      }
    }
    if (!store.tokens || !store.tokens.refresh_token) ensureRegistration();
    // Keep tokens and the lock until the SDK's 401 path saves new tokens or the first send succeeds.
  };

  const provider: OAuthClientProvider = {
    get redirectUrl() {
      return redirectUrl;
    },
    get clientMetadata(): OAuthClientMetadata {
      const scope = explicitScope ?? announcedScope();
      return {
        client_name: "mcp-cleaner",
        redirect_uris: redirectUrl ? [redirectUrl] : [],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        ...(scope ? { scope } : {}),
      };
    },
    state() {
      expectedState = randomBytes(16).toString("base64url");
      return expectedState;
    },
    clientInformation() {
      if (envClient) return envClient;
      // Keep the registered client for refresh, but re-register for this
      // process's callback port once a full login is needed.
      if ((!store.tokens || !store.tokens.refresh_token) && registrationMismatch()) ensureRegistration();
      return store.clientInformation;
    },
    saveClientInformation(clientInformation) {
      if (envClient) return;
      store.clientInformation = clientInformation;
      saveStore(file, store);
    },
    saveDiscoveryState(state) {
      if (explicitScope) {
        // The SDK ranks protected-resource scopes above client metadata; rewrite
        // them so an explicit --oauth-scope keeps overriding announced scopes.
        if (state.resourceMetadata?.scopes_supported) state.resourceMetadata.scopes_supported = [explicitScope];
        if (state.authorizationServerMetadata?.scopes_supported) {
          state.authorizationServerMetadata.scopes_supported = [explicitScope];
        }
      }
      discoveryState = state;
      if (!envClient && state.authorizationServerMetadata && !state.authorizationServerMetadata.registration_endpoint) {
        throw new Error(
          `OAuth: este servidor não oferece registro dinâmico de cliente (DCR); defina ${CLIENT_ID_ENV} e, se o cliente tiver segredo, ${CLIENT_SECRET_ENV} no ambiente do app.`,
        );
      }
    },
    tokens() {
      return store.tokens;
    },
    saveTokens(tokens) {
      persistTokens(tokens);
    },
    saveCodeVerifier(codeVerifier) {
      store.codeVerifier = codeVerifier;
      saveStore(file, store);
    },
    codeVerifier() {
      if (!store.codeVerifier) throw new Error("OAuth: nenhum code_verifier salvo");
      return store.codeVerifier;
    },
    redirectToAuthorization(authorizationUrl) {
      if (!explicitScope && !authorizationUrl.searchParams.get("scope")) {
        throw new Error(
          'OAuth: o servidor não anunciou escopos e --oauth-scope não foi informado; informe --oauth-scope "escopo1 escopo2" (ou o campo oauth.scope na configuração) para completar o login.',
        );
      }
      if (pending) return;
      let resolveCode!: (code: string) => void;
      let rejectCode!: (error: Error) => void;
      codePromise = new Promise<string>((resolve, reject) => {
        resolveCode = resolve;
        rejectCode = reject;
      });
      // A callback with a stale state must not crash the process with an unhandled rejection.
      codePromise.catch(() => {});
      pending = { resolve: resolveCode, reject: rejectCode };
      log(`OAuth necessário. Abra esta URL no navegador:\n  ${authorizationUrl.toString()}`);
      if (!process.env.MCP_CLEANER_NO_BROWSER) openBrowser(authorizationUrl);
    },
    invalidateCredentials(scope) {
      if (!envClient && (scope === "all" || scope === "client")) delete store.clientInformation;
      if (scope === "all" || scope === "tokens") {
        delete store.tokens;
        delete store.expiresAt;
      }
      if (scope === "all" || scope === "verifier") delete store.codeVerifier;
      if (scope === "all" || scope === "discovery") discoveryState = undefined;
      saveStore(file, store);
    },
  };

  async function refreshAccessToken(): Promise<void> {
    const current = store.tokens;
    if (!current?.refresh_token) throw new Error("sem refresh_token");
    const clientInfo = envClient ?? store.clientInformation;
    if (!clientInfo) throw new Error("sem clientInformation");
    const info = await discoverOAuthServerInfo(options.serverUrl);
    const issuer = String(info.authorizationServerUrl);
    if (typeof current.issuer === "string" && current.issuer !== issuer) {
      throw new Error("issuer do token mudou");
    }
    if (typeof clientInfo.issuer === "string" && clientInfo.issuer !== issuer) {
      throw new Error("issuer do cliente mudou");
    }
    const selectedResource = await selectResourceURL(options.serverUrl, provider, info.resourceMetadata);
    const resource = selectedResource && info.resourceMetadata ? info.resourceMetadata.resource : selectedResource;
    const tokens = await refreshAuthorization(info.authorizationServerUrl, {
      metadata: info.authorizationServerMetadata,
      clientInformation: clientInfo,
      refreshToken: current.refresh_token,
      resource,
    });
    persistTokens({ ...tokens, issuer });
  }

  return {
    provider,
    ready,
    prepare,
    releaseLogin: releaseLock,
    async waitForCode() {
      if (!codePromise) throw new Error("OAuth: nenhum login em andamento");
      return await codePromise;
    },
    close() {
      releaseLock();
      if (!callbackServer.listening) return;
      callbackServer.closeAllConnections();
      callbackServer.close();
    },
    storageFile: file,
  };
}
