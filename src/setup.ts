import {
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { OAuthSpec } from "./sidecar/oauth.ts";

export type ClientKind = "opencode" | "claude" | "cursor";

export type UpstreamSpec = { name: string; command: string[] };

export type ClientConfig = { kind: ClientKind; path: string };

export class ConfigError extends Error {}

/** Reads the version from the package root: works from src/ and from dist/. */
export function packageVersion(): string {
  try {
    const raw = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      version?: string;
    };
    return raw.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function findOnPath(binary: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const names = process.platform === "win32" ? [binary, `${binary}.cmd`] : [binary];
  for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    for (const name of names) {
      const candidate = join(dir, name);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // keep looking
      }
    }
  }
  return undefined;
}

function minorPin(version: string): string {
  const [major = "0", minor = "0"] = version.split(".");
  return `${major}.${minor}`;
}

export type SidecarCommandOptions = { self?: string; npx?: string; version?: string; keepIcons?: boolean };

/**
 * The argv that launches the sidecar. Dev runs use the repo CLI; a run from the
 * npx cache is ephemeral, so it relaunches the pinned package; a real install
 * points at its own file, which survives npm cache cleanup.
 */
export function sidecarCommand(options: SidecarCommandOptions = {}): string[] {
  const self = options.self ?? fileURLToPath(import.meta.url);
  const keep = options.keepIcons ? ["--keep-icons"] : [];
  if (self.endsWith(".ts")) {
    return [process.execPath, fileURLToPath(new URL("./cli.ts", import.meta.url)), "sidecar", "--mode=shaper", ...keep];
  }
  if (/[\\/]_npx[\\/]/.test(self)) {
    const npx = options.npx ?? findOnPath("npx") ?? "npx";
    return [npx, "-y", `mcp-cleaner@${minorPin(options.version ?? packageVersion())}`, "sidecar", "--mode=shaper", ...keep];
  }
  return [process.execPath, self, "sidecar", "--mode=shaper", ...keep];
}

export type HttpTransportKind = "streamable" | "sse";
export type Headers = Record<string, string>;

export function hasAuthorization(headers: Headers): boolean {
  return Object.keys(headers).some((key) => key.toLowerCase() === "authorization");
}

/** Env var the sidecar reads headers from; keeps secrets out of argv. */
export const HEADERS_ENV = "MCP_CLEANER_HEADERS";

export function httpSidecarCommand(
  url: string,
  transport: HttpTransportKind = "streamable",
  oauth?: OAuthSpec,
  keepIcons = false,
): string[] {
  return [
    ...sidecarCommand({ keepIcons }),
    "--url",
    url,
    ...(transport === "sse" ? ["--transport", "sse"] : []),
    ...(oauth ? ["--oauth", ...(oauth.scope ? ["--oauth-scope", oauth.scope] : [])] : []),
  ];
}

/** A name is a label, not a path; bare commands stay in PATH, relative paths get resolved. */
export function resolveUpstream(own: string[], upstream: string[], verb: string): UpstreamSpec {
  const first = upstream[0];
  if (!first) throw new Error(`${verb}: missing server command, e.g. mcp-cleaner ${verb} github -- npx -y servidor-github`);
  const server = first.includes("/") ? resolve(first) : first;
  return { name: own[0] ?? basename(first), command: [server, ...upstream.slice(1)] };
}

export function configKey(kind: ClientKind): "mcp" | "mcpServers" {
  return kind === "opencode" ? "mcp" : "mcpServers";
}

export type ClientEntry =
  | { type: "local"; command: string[] }
  | { command: string; args: string[] };

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export function entryFor(kind: ClientKind, argv: string[]): ClientEntry {
  const [command = "", ...args] = argv;
  return kind === "opencode" ? { type: "local", command: argv } : { command, args };
}

/** True when the server command already runs through mcp-cleaner's sidecar. */
export function isWrapped(argv: unknown): boolean {
  if (!Array.isArray(argv)) return false;
  const entry = /(?:^|[\\/])(?:mcp-cleaner(?:\.js)?(?:@[\d.]+)?|cli\.ts|bin\.ts)$/;
  return argv.some(
    (part, index) =>
      typeof part === "string" && entry.test(part) && argv[index + 1] === "sidecar",
  );
}

/** The server's own argv, without any mcp-cleaner prefix. */
export function commandOf(kind: ClientKind, entry: Record<string, unknown>): string[] | undefined {
  if (kind === "opencode") {
    const command = entry.command;
    return Array.isArray(command) && command.every((part) => typeof part === "string") ? (command as string[]) : undefined;
  }
  if (typeof entry.command !== "string") return undefined;
  const args =
    Array.isArray(entry.args) && entry.args.every((part) => typeof part === "string") ? (entry.args as string[]) : [];
  return [entry.command, ...args];
}

export function isRemoteEntry(entry: Record<string, unknown>): boolean {
  return entry.type === "remote" || (typeof entry.url === "string" && entry.command === undefined);
}

export function hasOAuth(entry: Record<string, unknown>): boolean {
  return Boolean(asObject(entry.oauth));
}

export function remoteTransportOf(entry: Record<string, unknown>): HttpTransportKind {
  const protocol = typeof entry.protocol === "string" ? entry.protocol.toLowerCase() : "";
  return protocol === "legacy" || protocol === "sse" || entry.type === "sse" ? "sse" : "streamable";
}

export function oauthOf(entry: Record<string, unknown> | undefined): OAuthSpec | undefined {
  const raw = asObject(entry?.oauth);
  if (!raw) return undefined;
  const scope = typeof raw.scope === "string" && raw.scope.trim() !== "" ? raw.scope : undefined;
  return scope ? { scope } : {};
}

export function headersOf(entry: Record<string, unknown> | undefined): Headers {
  const raw = asObject(entry?.headers);
  if (!raw) return {};
  const headers: Headers = {};
  for (const [key, value] of Object.entries(raw)) if (typeof value === "string") headers[key] = value;
  return headers;
}

function withHeaders(kind: ClientKind, entry: Record<string, unknown>, headers: Headers): Record<string, unknown> {
  if (Object.keys(headers).length === 0) return entry;
  const key = kind === "opencode" ? "environment" : "env";
  const existing = asObject(entry[key]) ?? {};
  return { ...entry, [key]: { ...existing, [HEADERS_ENV]: JSON.stringify(headers) } };
}

/** A local entry whose sidecar talks to the remote URL; remote-only fields are dropped. */
export function localRemoteEntry(
  kind: ClientKind,
  existing: Record<string, unknown> | undefined,
  url: string,
  transport: HttpTransportKind,
  headers: Headers,
  oauth?: OAuthSpec,
  keepIcons = false,
): Record<string, unknown> {
  const base = { ...(existing ?? {}) };
  for (const field of ["url", "protocol", "oauth", "headers"]) delete base[field];
  if (kind !== "opencode") delete base.type;
  const argv = httpSidecarCommand(url, transport, oauth, keepIcons);
  return withHeaders(kind, { ...base, ...entryFor(kind, argv) }, headers);
}

export function mergeConfig(
  kind: ClientKind,
  config: Record<string, unknown>,
  name: string,
  argv: string[],
): Record<string, unknown> {
  const server = serversOf(kind, config).find((candidate) => candidate.name === name);
  const base = { ...(server?.entry ?? {}) };
  for (const field of ["url", "protocol", "oauth", "headers"]) delete base[field];
  const path = server ? [configKey(kind), ...server.path] : [configKey(kind), name];
  return setAtPath(config, path, { ...base, ...entryFor(kind, argv) });
}

export type ServerInfo = { name: string; path: string[]; entry: Record<string, unknown> };

function isServerEntry(entry: Record<string, unknown>): boolean {
  return (
    Array.isArray(entry.command) ||
    typeof entry.command === "string" ||
    entry.type === "remote" ||
    typeof entry.url === "string"
  );
}

function searchServers(group: unknown, path: string[], out: ServerInfo[]): void {
  const object = asObject(group);
  if (!object) return;
  for (const [name, value] of Object.entries(object)) {
    const entry = asObject(value);
    if (!entry) continue;
    if (isServerEntry(entry)) out.push({ name, path: [...path, name], entry });
    else searchServers(entry, [...path, name], out);
  }
}

/** Every server entry in the config, including ones nested inside a group. */
export function serversOf(kind: ClientKind, config: Record<string, unknown>): ServerInfo[] {
  const out: ServerInfo[] = [];
  searchServers(config[configKey(kind)], [], out);
  return out;
}

function setAtPath(current: Record<string, unknown>, path: string[], value: unknown): Record<string, unknown> {
  const [head, ...rest] = path;
  if (!head) return current;
  if (rest.length === 0) return { ...current, [head]: value };
  return { ...current, [head]: setAtPath(asObject(current[head]) ?? {}, rest, value) };
}

/** Replaces only the command fields, keeping env, cwd, enabled and friends. */
export function wrapEntry(kind: ClientKind, entry: Record<string, unknown>, argv: string[]): Record<string, unknown> {
  return { ...entry, ...entryFor(kind, argv) };
}

export function detectConfigs(options: {
  cwd?: string;
  home?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
} = {}): ClientConfig[] {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const home = options.home ?? env.HOME ?? homedir();
  const platform = options.platform ?? process.platform;

  const claudePath =
    platform === "darwin"
      ? resolve(home, "Library/Application Support/Claude/claude_desktop_config.json")
      : platform === "win32"
        ? resolve(env.APPDATA ?? join(home, "AppData/Roaming"), "Claude/claude_desktop_config.json")
        : resolve(home, ".config/Claude/claude_desktop_config.json");

  const candidates: ClientConfig[] = [
    ...(env.OPENCODE_CONFIG ? [{ kind: "opencode" as const, path: resolve(env.OPENCODE_CONFIG) }] : []),
    { kind: "opencode", path: resolve(cwd, "opencode.json") },
    { kind: "opencode", path: resolve(home, ".config/opencode/opencode.json") },
    { kind: "claude", path: claudePath },
    { kind: "cursor", path: resolve(home, ".cursor/mcp.json") },
  ];
  const seen = new Set<string>();
  return candidates.filter((config) => {
    if (seen.has(config.path)) return false;
    seen.add(config.path);
    return existsSync(config.path);
  });
}

export function kindForPath(file: string): ClientKind {
  return basename(file).toLowerCase().includes("opencode") ? "opencode" : "claude";
}

export type InstallOptions = { dryRun?: boolean; keepIcons?: boolean };

export type InstallResult = {
  backup?: string;
  changed: boolean;
  config: Record<string, unknown>;
  file: string;
  kind: ClientKind;
};

/**
 * Reads a client config. Refuses non-JSON files instead of rewriting comments
 * away, because a comment is user work we cannot recreate.
 */
export function readConfig(file: string): { path: string; config: Record<string, unknown> } {
  const path = resolve(file);
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  let parsed: unknown = {};
  if (text.trim() !== "") {
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ConfigError(`${path} não é JSON puro (tem comentário ou vírgula sobrando); não vou reescrever. Adicione à mão:`);
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ConfigError(`${path}: esperava um objeto JSON no topo; não vou reescrever.`);
  }
  return { path, config: parsed as Record<string, unknown> };
}

/**
 * Keeps a single `.bak` of the original and writes through a temp file so a
 * crash cannot leave a half-written config.
 */
function saveConfig(
  path: string,
  original: Record<string, unknown>,
  next: Record<string, unknown>,
  kind: ClientKind,
  options: InstallOptions,
): InstallResult {
  const changed = JSON.stringify(next) !== JSON.stringify(original);
  if (options.dryRun || !changed) return { changed, config: next, file: path, kind };

  let backup: string | undefined;
  const backupPath = `${path}.bak`;
  if (existsSync(path) && !existsSync(backupPath)) {
    copyFileSync(path, backupPath);
    backup = backupPath;
  }
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
  renameSync(tmp, path);
  return { backup, changed, config: next, file: path, kind };
}

/** Adds or replaces one server entry with the given sidecar command. */
export function installIntoFile(
  file: string,
  kind: ClientKind,
  name: string,
  argv: string[],
  options: InstallOptions = {},
): InstallResult {
  const { path, config } = readConfig(file);
  return saveConfig(path, config, mergeConfig(kind, config, name, argv), kind, options);
}

/** Adds or replaces a server entry that points at a remote HTTP MCP endpoint. */
export function installHttpIntoFile(
  file: string,
  kind: ClientKind,
  name: string,
  url: string,
  transport: HttpTransportKind = "streamable",
  headers: Headers = {},
  options: InstallOptions = {},
  oauth?: OAuthSpec,
  keepIcons = false,
): InstallResult {
  const { path, config } = readConfig(file);
  const server = serversOf(kind, config).find((candidate) => candidate.name === name);
  const existing = server?.entry;
  const mergedHeaders = { ...headersOf(existing), ...headers };
  const mergedOAuth = oauth ?? oauthOf(existing);
  if (mergedOAuth && hasAuthorization(mergedHeaders)) {
    throw new ConfigError("escolha --oauth ou --header Authorization, não os dois");
  }
  const entry = localRemoteEntry(kind, existing, url, transport, mergedHeaders, mergedOAuth, keepIcons);
  const target = server ? [configKey(kind), ...server.path] : [configKey(kind), name];
  return saveConfig(path, config, setAtPath(config, target, entry), kind, options);
}

/**
 * Wraps a server that is already configured: keeps its command, env and other
 * fields, and only puts the sidecar in front of it. Remotes become a local
 * entry that talks HTTP; OAuth-only remotes are refused because the sidecar
 * cannot complete their login yet.
 */
export function wrapServerInFile(
  file: string,
  kind: ClientKind,
  name: string,
  options: InstallOptions = {},
): InstallResult {
  const { path, config } = readConfig(file);
  const server = serversOf(kind, config).find((candidate) => candidate.name === name);
  if (!server) {
    const available = serversOf(kind, config).map((candidate) => candidate.name);
    const list = available.length > 0 ? ` Disponíveis: ${available.join(", ")}.` : "";
    throw new ConfigError(`"${name}" não está configurado em ${path}.${list}\nPara adicionar um servidor novo: mcp-cleaner install ${name} -- <comando do servidor>`);
  }
  if (isRemoteEntry(server.entry)) {
    const url = typeof server.entry.url === "string" ? server.entry.url : "";
    if (!/^https?:\/\//i.test(url)) {
      throw new ConfigError(`"${name}" não tem uma URL http(s) válida em ${path}.`);
    }
    const entry = localRemoteEntry(
      kind,
      server.entry,
      url,
      remoteTransportOf(server.entry),
      headersOf(server.entry),
      oauthOf(server.entry),
      options.keepIcons,
    );
    const next = setAtPath(config, [configKey(kind), ...server.path], entry);
    return saveConfig(path, config, next, kind, options);
  }
  const upstream = commandOf(kind, server.entry);
  if (!upstream || upstream.length === 0) {
    throw new ConfigError(`"${name}" não tem um comando local para envolver em ${path}.`);
  }
  if (isWrapped(upstream)) return { changed: false, config, file: path, kind };
  const argv = [...sidecarCommand({ keepIcons: options.keepIcons }), "--", ...upstream];
  const next = setAtPath(config, [configKey(kind), ...server.path], wrapEntry(kind, server.entry, argv));
  return saveConfig(path, config, next, kind, options);
}
