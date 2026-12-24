import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { loadPolicy } from "./sidecar/policy.ts";
import { runSidecar } from "./sidecar/proxy.ts";
import {
  ConfigError,
  commandOf,
  configKey,
  detectConfigs,
  entryFor,
  hasAuthorization,
  hasOAuth,
  installHttpIntoFile,
  installIntoFile,
  isRemoteEntry,
  isWrapped,
  kindForPath,
  localRemoteEntry,
  readConfig,
  resolveUpstream,
  serversOf,
  sidecarCommand,
  wrapServerInFile,
} from "./setup.ts";
import type { ClientKind, HttpTransportKind, InstallResult } from "./setup.ts";

export function die(message: string, code = 1): never {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

function splitArgs(args: string[]): { own: string[]; upstream: string[] } {
  const separator = args.indexOf("--");
  return separator === -1
    ? { own: args, upstream: [] }
    : { own: args.slice(0, separator), upstream: args.slice(separator + 1) };
}

function parseHeaders(raw: string[] | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const item of raw ?? []) {
    const index = item.indexOf(":");
    if (index <= 0) die(`--header inválido: "${item}" (use "Nome: valor")`);
    headers[item.slice(0, index).trim()] = item.slice(index + 1).trim();
  }
  return headers;
}

function httpTransportOf(value: string | undefined): HttpTransportKind {
  if (value === undefined || value === "streamable") return "streamable";
  if (value === "sse" || value === "legacy") return "sse";
  die(`transport desconhecido "${value}" (use streamable ou sse)`);
}

/** Prints a paste-ready client entry; install writes the same thing into the config. */
export function wrap(args: string[]): void {
  const { own, upstream } = splitArgs(args);
  const { values, positionals } = parseArgs({
    args: own,
    allowPositionals: true,
    options: {
      url: { type: "string" },
      transport: { type: "string" },
      header: { type: "string", multiple: true },
      oauth: { type: "boolean", default: false },
      "oauth-scope": { type: "string" },
    },
  });

  let entry: Record<string, unknown>;
  let name: string;
  if (values.url) {
    if (upstream.length > 0) die("wrap: use --url ou comando depois de --, não os dois");
    const label = positionals[0];
    if (!label) die("wrap: com --url, informe um nome: mcp-cleaner wrap github --url https://...");
    name = label;
    const scope = values["oauth-scope"];
    const oauth = values.oauth || scope !== undefined ? (scope !== undefined ? { scope } : {}) : undefined;
    const headers = parseHeaders(values.header);
    if (oauth && hasAuthorization(headers)) die("wrap: escolha --oauth ou --header Authorization, não os dois");
    entry = localRemoteEntry(
      "opencode",
      undefined,
      values.url,
      httpTransportOf(values.transport),
      headers,
      oauth,
    );
  } else {
    const spec = resolveUpstream(positionals, upstream, "wrap");
    name = spec.name;
    entry = { type: "local", command: [...sidecarCommand(), "--", ...spec.command] };
  }

  const config = { mcp: { [name]: entry } };
  process.stdout.write(`${JSON.stringify(config, null, 2)}\n`);
  process.stderr.write(`\ncole o bloco na configuração de MCP do seu app (OpenCode: opencode.json, dentro de "mcp") e reinicie.\n`);
}

const CLIENT_KINDS: ClientKind[] = ["opencode", "claude", "cursor"];

function resolveTarget(values: { config?: string; client?: string }): { kind: ClientKind; file: string } {
  const client = values.client;
  if (client !== undefined && !CLIENT_KINDS.includes(client as ClientKind)) {
    die(`cliente desconhecido "${client}" (use opencode, claude ou cursor)`);
  }
  if (values.config) {
    const file = resolve(values.config);
    return { file, kind: (client as ClientKind | undefined) ?? kindForPath(file) };
  }
  const found = detectConfigs();
  const chosen = client ? found.find((config) => config.kind === client) : found[0];
  if (!chosen) {
    die(
      "Nenhuma configuração do OpenCode, Claude Desktop ou Cursor encontrada.\n" +
        "Diga o caminho acrescentando --config <arquivo> (ex.: ~/.config/opencode/opencode.json).",
    );
  }
  return { kind: chosen.kind, file: chosen.path };
}

function showStatus(file: string, kind: ClientKind): void {
  const { config } = readConfig(file);
  const servers = serversOf(kind, config);
  const lines = [`Config: ${file}`, ""];
  if (servers.length === 0) {
    lines.push("Nenhum servidor configurado ainda.");
  } else {
    lines.push("Servidores neste arquivo:");
    const width = Math.max(...servers.map((server) => server.name.length));
    for (const server of servers) {
      let state: string;
      if (isRemoteEntry(server.entry)) {
        state = `remoto (HTTP${hasOAuth(server.entry) ? " + OAuth" : ""}) — envolver: mcp-cleaner install ${server.name}`;
      } else if (isWrapped(commandOf(kind, server.entry))) {
        state = "já passa pelo mcp-cleaner ✓";
      } else {
        state = `envolver: mcp-cleaner install ${server.name}`;
      }
      lines.push(`  ${server.name.padEnd(width)}  ${state}`);
    }
  }
  lines.push(
    "",
    "Adicionar um servidor novo:",
    "  guiado (MCP via API): mcp-cleaner new",
    "  local:  mcp-cleaner install <nome> -- <comando do servidor>",
    "  remoto: mcp-cleaner install <nome> --url https://... [--oauth]",
    "",
    "Só imprimir o bloco, sem gravar:",
    "  mcp-cleaner wrap <nome> --url https://...",
  );
  process.stdout.write(`${lines.join("\n")}\n`);
}

function reportInstall(result: InstallResult, name: string, dryRun: boolean): void {
  if (dryRun) {
    process.stdout.write(`${JSON.stringify(result.config, null, 2)}\n`);
    process.stderr.write("\n(simulação: nada foi gravado)\n");
    return;
  }
  if (!result.changed) {
    process.stdout.write(`= "${name}" já está pronto em ${result.file}; nada mudou.\n`);
    return;
  }
  const backup = result.backup ? `\nbackup do original: ${result.backup}` : "";
  process.stdout.write(`✓ "${name}" configurado em ${result.file}${backup}\nReinicie o app que usa essa configuração.\n`);
}

export function install(args: string[]): void {
  const { own, upstream } = splitArgs(args);
  const { values, positionals } = parseArgs({
    args: own,
    allowPositionals: true,
    options: {
      config: { type: "string" },
      client: { type: "string" },
      url: { type: "string" },
      transport: { type: "string" },
      header: { type: "string", multiple: true },
      oauth: { type: "boolean", default: false },
      "oauth-scope": { type: "string" },
      "dry-run": { type: "boolean", default: false },
    },
  });

  const { kind, file } = resolveTarget(values);
  const name = positionals[0];
  const dryRun = values["dry-run"];

  if (values.url) {
    if (upstream.length > 0) die("install: use --url ou comando depois de --, não os dois");
    if (!name) die("install: com --url, informe um nome: mcp-cleaner install github --url https://...");
    const transport = httpTransportOf(values.transport);
    const headers = parseHeaders(values.header);
    const scope = values["oauth-scope"];
    const oauth = values.oauth || scope !== undefined ? (scope !== undefined ? { scope } : {}) : undefined;
    if (oauth && hasAuthorization(headers)) die("install: escolha --oauth ou --header Authorization, não os dois");
    try {
      const result = installHttpIntoFile(file, kind, name, values.url, transport, headers, { dryRun }, oauth);
      reportInstall(result, name, dryRun);
    } catch (error) {
      if (error instanceof ConfigError) {
        const snippet = {
          [configKey(kind)]: { [name]: localRemoteEntry(kind, undefined, values.url, transport, headers, oauth) },
        };
        die(`${error.message}\n${JSON.stringify(snippet, null, 2)}`);
      }
      throw error;
    }
    return;
  }

  if (upstream.length > 0) {
    const spec = resolveUpstream(positionals, upstream, "install");
    const fullArgv = [...sidecarCommand(), "--", ...spec.command];
    try {
      const result = installIntoFile(file, kind, spec.name, fullArgv, { dryRun });
      reportInstall(result, spec.name, dryRun);
    } catch (error) {
      if (error instanceof ConfigError) {
        const snippet = { [configKey(kind)]: { [spec.name]: entryFor(kind, fullArgv) } };
        die(`${error.message}\n${JSON.stringify(snippet, null, 2)}`);
      }
      throw error;
    }
    return;
  }

  if (!name) {
    try {
      showStatus(file, kind);
    } catch (error) {
      if (error instanceof ConfigError) die(error.message);
      throw error;
    }
    return;
  }

  try {
    const result = wrapServerInFile(file, kind, name, { dryRun });
    reportInstall(result, name, dryRun);
  } catch (error) {
    if (error instanceof ConfigError) die(error.message);
    throw error;
  }
}

type NewAuth = "oauth" | "token" | "none";

/** Guided setup for a brand-new remote MCP server (the "via API" path). */
export async function createNew(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      config: { type: "string" },
      client: { type: "string" },
      url: { type: "string" },
      transport: { type: "string" },
      header: { type: "string", multiple: true },
      oauth: { type: "boolean", default: false },
      "oauth-scope": { type: "string" },
      token: { type: "string" },
      "no-auth": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
    },
  });

  let name = positionals[0];
  let url = values.url;
  const headers = parseHeaders(values.header);
  let token = values.token;
  const scope = values["oauth-scope"];
  let transport = values.transport;

  if (values.token !== undefined && (values.oauth || scope !== undefined)) {
    die("new: escolha --oauth ou --token, não os dois");
  }
  if (values["no-auth"] && (values.oauth || scope !== undefined || values.token !== undefined)) {
    die("new: --no-auth não combina com --oauth ou --token");
  }
  if ((values.oauth || scope !== undefined) && hasAuthorization(headers)) {
    die("new: escolha --oauth ou --header Authorization, não os dois");
  }

  let auth: NewAuth | undefined;
  if (values.token !== undefined || hasAuthorization(headers)) auth = "token";
  if (values.oauth || scope !== undefined) auth = "oauth";
  if (values["no-auth"]) auth = "none";

  if (process.stdin.isTTY && (!name || !url || !auth || (auth === "token" && !token && !hasAuthorization(headers)) || !transport)) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      while (!name || !/^[A-Za-z0-9._-]+$/.test(name)) {
        name = (await rl.question("Nome do servidor (ex: github): ")).trim();
        if (name && !/^[A-Za-z0-9._-]+$/.test(name)) process.stdout.write("Use só letras, números, ponto, hífen ou sublinhado.\n");
      }
      while (!url || !/^https?:\/\//i.test(url)) {
        url = (await rl.question("URL do MCP (https://...): ")).trim();
        if (url && !/^https?:\/\//i.test(url)) process.stdout.write("A URL precisa começar com http:// ou https://.\n");
      }
      if (!auth) {
        let choice: string;
        do {
          choice = (await rl.question("Autenticação: [1] OAuth (padrão)  [2] Token fixo  [3] Sem autenticação: ")).trim();
        } while (!["", "1", "2", "3"].includes(choice));
        auth = choice === "2" ? "token" : choice === "3" ? "none" : "oauth";
      }
      if (auth === "token" && !token && !hasAuthorization(headers)) {
        do {
          token = (await rl.question("Cole o token (Bearer): ")).trim();
        } while (!token);
      }
      if (!transport) {
        const answer = (await rl.question("O servidor usa SSE legado? [s/N]: ")).trim().toLowerCase();
        transport = ["s", "sim", "y", "yes"].includes(answer) ? "sse" : "streamable";
      }
    } finally {
      rl.close();
    }
  }

  if (!name || !url) {
    die(
      "new: informe o nome e a URL do novo servidor.\n" +
        "Exemplo: mcp-cleaner new github --url https://exemplo.com/mcp --oauth",
    );
  }
  if (!/^https?:\/\//i.test(url)) die(`new: URL inválida "${url}" (precisa começar com http:// ou https://)`);
  auth ??= "oauth";
  if (auth === "token" && !token && !hasAuthorization(headers)) die("new: informe o token com --token <token>");

  if (auth === "token" && token) {
    headers.Authorization = token.startsWith("Bearer ") ? token : `Bearer ${token}`;
  }
  const kindHttp = httpTransportOf(transport);
  const oauth = auth === "oauth" ? (scope !== undefined ? { scope } : {}) : undefined;
  const { kind, file } = resolveTarget(values);
  const dryRun = values["dry-run"];

  try {
    const result = installHttpIntoFile(file, kind, name, url, kindHttp, headers, { dryRun }, oauth);
    reportInstall(result, name, dryRun);
    if (result.changed && !dryRun && oauth) {
      process.stdout.write("Na primeira conexão, o login OAuth abre no navegador.\n");
    }
  } catch (error) {
    if (error instanceof ConfigError) {
      const snippet = { [configKey(kind)]: { [name]: localRemoteEntry(kind, undefined, url, kindHttp, headers, oauth) } };
      die(`${error.message}\n${JSON.stringify(snippet, null, 2)}`);
    }
    throw error;
  }
}

function headersFromEnv(): Record<string, string> {
  const raw = process.env.MCP_CLEANER_HEADERS;
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    die("sidecar: MCP_CLEANER_HEADERS precisa ser um objeto JSON ({\"Authorization\":\"Bearer ...\"})");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    die("sidecar: MCP_CLEANER_HEADERS precisa ser um objeto JSON");
  }
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== "string") die(`sidecar: header "${key}" precisa ser texto`);
    headers[key] = value;
  }
  return headers;
}

export function sidecar(args: string[]): void {
  const { own, upstream } = splitArgs(args);
  const { values } = parseArgs({
    args: own,
    options: {
      mode: { type: "string", default: "passthrough" },
      tap: { type: "string" },
      policy: { type: "string" },
      "no-learn": { type: "boolean", default: false },
      url: { type: "string" },
      transport: { type: "string", default: "streamable" },
      oauth: { type: "boolean", default: false },
      "oauth-scope": { type: "string" },
    },
  });

  if (values.mode !== "passthrough" && values.mode !== "shaper") die(`sidecar: unknown mode "${values.mode}"`);
  if (!values.url && upstream.length === 0) die("sidecar: missing upstream command after -- (or --url=<url>)");
  if (values.url && upstream.length > 0) die("sidecar: use --url=<url> or a command after --, not both");
  if (values.oauth && !values.url) die("sidecar: --oauth requires --url=<url>");
  if (values.transport !== "streamable" && values.transport !== "sse") {
    die(`sidecar: unknown transport "${values.transport}" (use streamable or sse)`);
  }

  const policyPath = values.policy ? resolve(values.policy) : undefined;
  const shaping = values.mode === "shaper" || policyPath !== undefined;
  const common = {
    tap: values.tap,
    policy: policyPath ? loadPolicy(policyPath) : undefined,
    policyPath,
    learn: !values["no-learn"],
    shaping,
  };
  if (values.url) {
    const scope = values["oauth-scope"];
    runSidecar({
      ...common,
      url: values.url,
      transport: values.transport,
      headers: headersFromEnv(),
      oauth: values.oauth || scope !== undefined ? (scope !== undefined ? { scope } : {}) : undefined,
    });
  } else {
    runSidecar({ ...common, command: upstream });
  }
}
