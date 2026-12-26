import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ConfigError,
  detectConfigs,
  installHttpIntoFile,
  installIntoFile,
  isWrapped,
  mergeConfig,
  serversOf,
  sidecarCommand,
  wrapServerInFile,
} from "../src/setup.ts";

test("npx-cached runs relaunch the pinned package", () => {
  const argv = sidecarCommand({
    self: "/home/u/.npm/_npx/abc/node_modules/mcp-cleaner/dist/mcp-cleaner.js",
    npx: "/usr/local/bin/npx",
    version: "0.1.4",
  });
  assert.deepEqual(argv, ["/usr/local/bin/npx", "-y", "mcp-cleaner@0.1", "sidecar", "--mode=shaper"]);
});

test("persistent installs point at their own file", () => {
  const self = "/usr/local/lib/node_modules/mcp-cleaner/dist/mcp-cleaner.js";
  assert.deepEqual(sidecarCommand({ self }), [process.execPath, self, "sidecar", "--mode=shaper"]);
});

test("mergeConfig keeps unrelated keys and both client shapes", () => {
  const opencode = mergeConfig("opencode", { theme: "dark", mcp: { other: { type: "local", command: ["x"] } } }, "github", ["node", "cli.js"]);
  assert.equal(opencode.theme, "dark");
  assert.deepEqual(opencode.mcp, {
    other: { type: "local", command: ["x"] },
    github: { type: "local", command: ["node", "cli.js"] },
  });

  const claude = mergeConfig("claude", { mcpServers: { other: { command: "x" } } }, "github", ["node", "cli.js", "--mode=shaper"]);
  assert.deepEqual(claude.mcpServers, {
    other: { command: "x" },
    github: { command: "node", args: ["cli.js", "--mode=shaper"] },
  });
});

test("installIntoFile merges, backs up once, and is idempotent", () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-install-"));
  const file = join(dir, "opencode.json");
  const original = JSON.stringify({ theme: "dark" });
  writeFileSync(file, original);

  const first = installIntoFile(file, "opencode", "github", ["node", "cli.js"]);
  assert.equal(first.changed, true);
  assert.equal(first.backup, `${file}.bak`);
  assert.equal(readFileSync(`${file}.bak`, "utf8"), original);
  const written = readFileSync(file, "utf8");
  assert.ok(written.endsWith("\n"));
  assert.equal(JSON.parse(written).mcp.github.type, "local");

  writeFileSync(`${file}.bak`, "first backup");
  const second = installIntoFile(file, "opencode", "github", ["node", "cli.js"]);
  assert.equal(second.changed, false);
  assert.equal(readFileSync(`${file}.bak`, "utf8"), "first backup");
  assert.equal(readFileSync(file, "utf8"), written);
});

test("installIntoFile creates a missing config and its directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-install-"));
  const file = join(dir, "nested", "claude_desktop_config.json");

  const result = installIntoFile(file, "claude", "github", ["node", "cli.js"]);
  assert.equal(result.changed, true);
  assert.equal(result.backup, undefined);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
    mcpServers: { github: { command: "node", args: ["cli.js"] } },
  });
});

test("installIntoFile refuses JSONC and leaves bytes intact", () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-install-"));
  const file = join(dir, "opencode.json");
  const jsonc = '{\n  // keep this comment\n  "theme": "dark"\n}\n';
  writeFileSync(file, jsonc);

  assert.throws(() => installIntoFile(file, "opencode", "github", ["node", "cli.js"]), ConfigError);
  assert.equal(readFileSync(file, "utf8"), jsonc);
  assert.equal(existsSync(`${file}.bak`), false);
});

test("dry-run reports the result without writing", () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-install-"));
  const file = join(dir, "opencode.json");
  writeFileSync(file, "{}\n");

  const result = installIntoFile(file, "opencode", "github", ["node", "cli.js"], { dryRun: true });
  assert.equal(result.changed, true);
  assert.equal(JSON.parse(JSON.stringify(result.config)).mcp.github.type, "local");
  assert.equal(readFileSync(file, "utf8"), "{}\n");
  assert.equal(existsSync(`${file}.bak`), false);
});

test("wrapServerInFile wraps a configured server and keeps its other fields", () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-wrap-"));
  const file = join(dir, "opencode.json");
  writeFileSync(
    file,
    JSON.stringify({
      mcp: {
        dokploy: {
          type: "local",
          command: ["/opt/bin/dokploy-mcp", "--stdio"],
          environment: { TOKEN: "x" },
          enabled: true,
        },
      },
    }),
  );

  const first = wrapServerInFile(file, "opencode", "dokploy");
  assert.equal(first.changed, true);
  const config = JSON.parse(readFileSync(file, "utf8")) as {
    mcp: { dokploy: { command: string[]; environment: Record<string, string>; enabled: boolean } };
  };
  const command = config.mcp.dokploy.command;
  assert.deepEqual(command.slice(2), ["sidecar", "--mode=shaper", "--", "/opt/bin/dokploy-mcp", "--stdio"]);
  assert.deepEqual(config.mcp.dokploy.environment, { TOKEN: "x" });
  assert.equal(config.mcp.dokploy.enabled, true);

  const second = wrapServerInFile(file, "opencode", "dokploy");
  assert.equal(second.changed, false);
});

test("wrapServerInFile keeps args of mcpServers entries and finds nested groups", () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-wrap-"));
  const claudeFile = join(dir, "claude_desktop_config.json");
  writeFileSync(
    claudeFile,
    JSON.stringify({
      mcpServers: {
        github: { command: "npx", args: ["-y", "server-github"], env: { GH: "1" } },
      },
    }),
  );
  wrapServerInFile(claudeFile, "claude", "github");
  const claude = JSON.parse(readFileSync(claudeFile, "utf8")) as {
    mcpServers: { github: { command: string; args: string[]; env: Record<string, string> } };
  };
  assert.equal(claude.mcpServers.github.command, process.execPath);
  assert.deepEqual(claude.mcpServers.github.args.slice(-4), ["--", "npx", "-y", "server-github"]);
  assert.deepEqual(claude.mcpServers.github.env, { GH: "1" });

  const opencodeFile = join(dir, "opencode.json");
  writeFileSync(
    opencodeFile,
    JSON.stringify({
      mcp: {
        servers: {
          easyeda: { type: "local", command: ["node", "wrapper.mjs"], enabled: false },
        },
      },
    }),
  );
  assert.deepEqual(serversOf("opencode", JSON.parse(readFileSync(opencodeFile, "utf8"))).map((s) => s.name), ["easyeda"]);
  wrapServerInFile(opencodeFile, "opencode", "easyeda");
  const opencode = JSON.parse(readFileSync(opencodeFile, "utf8")) as {
    mcp: { servers: { easyeda: { command: string[]; enabled: boolean } } };
  };
  assert.equal(opencode.mcp.servers.easyeda.command.at(-1), "wrapper.mjs");
  assert.equal(opencode.mcp.servers.easyeda.enabled, false);
  assert.equal(isWrapped(opencode.mcp.servers.easyeda.command), true);
});

test("wrapServerInFile turns a remote entry into a local HTTP sidecar", () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-wrap-"));
  const file = join(dir, "opencode.json");
  writeFileSync(
    file,
    JSON.stringify({
      mcp: {
        remote: {
          type: "remote",
          url: "https://example.com/mcp",
          protocol: "legacy",
          headers: { "X-Key": "abc" },
          enabled: false,
        },
      },
    }),
  );

  const result = wrapServerInFile(file, "opencode", "remote");
  assert.equal(result.changed, true);
  const entry = (JSON.parse(readFileSync(file, "utf8")) as { mcp: { remote: Record<string, unknown> } }).mcp.remote;
  assert.equal(entry.type, "local");
  assert.equal(entry.url, undefined);
  assert.equal(entry.protocol, undefined);
  assert.equal(entry.headers, undefined);
  assert.equal(entry.enabled, false);
  const command = entry.command as string[];
  assert.deepEqual(command.slice(2), ["sidecar", "--mode=shaper", "--url", "https://example.com/mcp", "--transport", "sse"]);
  assert.deepEqual(entry.environment, { MCP_CLEANER_HEADERS: JSON.stringify({ "X-Key": "abc" }) });

  const second = wrapServerInFile(file, "opencode", "remote");
  assert.equal(second.changed, false);
});

test("wrapServerInFile turns an OAuth remote into a local OAuth sidecar", () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-wrap-"));
  const file = join(dir, "opencode.json");
  writeFileSync(
    file,
    JSON.stringify({
      mcp: {
        paperclip: {
          type: "remote",
          url: "https://example.com/mcp",
          protocol: "legacy",
          oauth: { scope: "read offline_access" },
        },
      },
    }),
  );

  const result = wrapServerInFile(file, "opencode", "paperclip");
  assert.equal(result.changed, true);
  const entry = (JSON.parse(readFileSync(file, "utf8")) as { mcp: { paperclip: Record<string, unknown> } }).mcp.paperclip;
  assert.equal(entry.type, "local");
  assert.equal(entry.oauth, undefined);
  const command = entry.command as string[];
  assert.deepEqual(command.slice(-7), [
    "--url",
    "https://example.com/mcp",
    "--transport",
    "sse",
    "--oauth",
    "--oauth-scope",
    "read offline_access",
  ]);
  const second = wrapServerInFile(file, "opencode", "paperclip");
  assert.equal(second.changed, false);
});

test("wrapServerInFile reports unknown names with the available ones", () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-wrap-"));
  const file = join(dir, "opencode.json");
  writeFileSync(
    file,
    JSON.stringify({ mcp: { paperclip: { type: "remote", url: "https://example.com/mcp", oauth: { scope: "read" } } } }),
  );

  assert.throws(() => wrapServerInFile(file, "opencode", "nope"), /Disponíveis: paperclip/);
});

test("installHttpIntoFile writes headers to env and keeps the target idempotent", () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-wrap-"));
  const file = join(dir, "claude_desktop_config.json");

  installHttpIntoFile(file, "claude", "remote", "https://example.com/mcp", "streamable", { Authorization: "Bearer t" });
  const config = JSON.parse(readFileSync(file, "utf8")) as {
    mcpServers: { remote: { command: string; args: string[]; env: Record<string, string> } };
  };
  assert.equal(config.mcpServers.remote.command, process.execPath);
  assert.deepEqual(config.mcpServers.remote.args.slice(-2), ["--url", "https://example.com/mcp"]);
  assert.deepEqual(config.mcpServers.remote.env, { MCP_CLEANER_HEADERS: JSON.stringify({ Authorization: "Bearer t" }) });
});

test("installHttpIntoFile replaces a nested remote entry in place", () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-wrap-"));
  const file = join(dir, "opencode.json");
  writeFileSync(
    file,
    JSON.stringify({
      mcp: {
        servers: {
          paperclip: { type: "remote", url: "https://old/mcp", oauth: { scope: "x" }, enabled: false },
        },
      },
    }),
  );

  installHttpIntoFile(file, "opencode", "paperclip", "https://new/mcp", "sse", { "X-API-Key": "t" });
  const config = JSON.parse(readFileSync(file, "utf8")) as {
    mcp: { paperclip?: unknown; servers: { paperclip: Record<string, unknown> } };
  };
  assert.equal(config.mcp.paperclip, undefined);
  const entry = config.mcp.servers.paperclip;
  assert.equal(entry.type, "local");
  assert.equal(entry.oauth, undefined);
  assert.equal(entry.enabled, false);
  const command = entry.command as string[];
  assert.ok(command.includes("https://new/mcp"));
  assert.ok(command.join(" ").includes("--transport sse"));
  // The old entry's OAuth scope survives the rewrite.
  assert.deepEqual(command.slice(-2), ["--oauth-scope", "x"]);
  assert.deepEqual(entry.environment, { MCP_CLEANER_HEADERS: JSON.stringify({ "X-API-Key": "t" }) });
});

test("installHttpIntoFile refuses Authorization header on an OAuth entry", () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-wrap-"));
  const file = join(dir, "opencode.json");
  writeFileSync(
    file,
    JSON.stringify({ mcp: { remote: { type: "remote", url: "https://old/mcp", oauth: { scope: "x" } } } }),
  );
  const before = readFileSync(file, "utf8");

  assert.throws(
    () => installHttpIntoFile(file, "opencode", "remote", "https://new/mcp", "streamable", { Authorization: "Bearer t" }),
    /escolha --oauth ou --header Authorization/,
  );
  assert.equal(readFileSync(file, "utf8"), before);
});

test("detectConfigs finds project opencode.json and home configs", () => {
  const root = mkdtempSync(join(tmpdir(), "mcp-cleaner-detect-"));
  const home = join(root, "home");
  const cwd = join(root, "proj");
  mkdirSync(join(home, ".config/opencode"), { recursive: true });
  mkdirSync(join(home, ".cursor"), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, "opencode.json"), "{}");
  writeFileSync(join(home, ".config/opencode/opencode.json"), "{}");
  writeFileSync(join(home, ".cursor/mcp.json"), "{}");

  const found = detectConfigs({ cwd, home, platform: "linux", env: { PATH: "" } });
  assert.deepEqual(
    found.map((config) => `${config.kind}:${config.path}`),
    [
      `opencode:${join(cwd, "opencode.json")}`,
      `opencode:${join(home, ".config/opencode/opencode.json")}`,
      `cursor:${join(home, ".cursor/mcp.json")}`,
    ],
  );
});
