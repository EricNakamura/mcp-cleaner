import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const run = promisify(execFile);

test("wrap prints a paste-ready entry with absolute paths", async () => {
  const { stdout } = await run(process.execPath, [cli, "wrap", "svc", "--", "./bin/server", "--flag"]);

  const entry = JSON.parse(stdout).mcp.svc;
  const command = entry.command as string[];
  assert.equal(entry.type, "local");
  assert.deepEqual(command.slice(0, 4), [process.execPath, cli, "sidecar", "--mode=shaper"]);
  assert.equal(command[5], `${process.cwd()}/bin/server`);
  assert.deepEqual(command.slice(6), ["--flag"]);
});

test("wrap defaults the name to the command", async () => {
  const { stdout } = await run(process.execPath, [cli, "wrap", "--", "npx", "-y", "@scope/pkg"]);

  const command = JSON.parse(stdout).mcp.npx.command as string[];
  assert.deepEqual(command.slice(5), ["npx", "-y", "@scope/pkg"]);
});

test("wrap refuses a missing server command", async () => {
  await assert.rejects(run(process.execPath, [cli, "wrap"]), /missing server command/);
});

test("install writes an opencode entry and keeps existing keys", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-cli-"));
  const file = join(dir, "opencode.json");
  writeFileSync(file, `${JSON.stringify({ theme: "dark" })}\n`);

  const { stdout } = await run(process.execPath, [
    cli, "install", "github", "--config", file, "--", "npx", "-y", "server-github",
  ]);
  assert.match(stdout, /"github" configurado/);
  const config = JSON.parse(readFileSync(file, "utf8")) as {
    theme: string;
    mcp: { github: { type: string; command: string[] } };
  };
  assert.equal(config.theme, "dark");
  assert.equal(config.mcp.github.type, "local");
  assert.deepEqual(config.mcp.github.command.slice(-4), ["--", "npx", "-y", "server-github"]);
});

test("install dry-run prints the config without writing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-cli-"));
  const file = join(dir, "opencode.json");
  writeFileSync(file, "{}\n");

  const { stdout } = await run(process.execPath, [
    cli, "install", "github", "--config", file, "--dry-run", "--", "npx", "-y", "server-github",
  ]);
  assert.equal(JSON.parse(stdout).mcp.github.type, "local");
  assert.equal(readFileSync(file, "utf8"), "{}\n");
});

test("install with no arguments lists configured servers and what to run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-cli-"));
  const file = join(dir, "opencode.json");
  writeFileSync(
    file,
    `${JSON.stringify({
      mcp: {
        dokploy: { type: "local", command: ["/opt/bin/dokploy-mcp"] },
        remote: { type: "remote", url: "https://example.com/mcp" },
        oauth: { type: "remote", url: "https://example.com/mcp", oauth: { scope: "read" } },
      },
    })}\n`,
  );

  const { stdout } = await run(process.execPath, [cli, "install", "--config", file]);
  assert.match(stdout, /Config: /);
  assert.match(stdout, /dokploy\s+envolver: mcp-cleaner install dokploy/);
  assert.match(stdout, /remote\s+remoto \(HTTP\) — envolver: mcp-cleaner install remote/);
  assert.match(stdout, /oauth\s+remoto \(HTTP \+ OAuth\) — envolver: mcp-cleaner install oauth/);
});

test("install --url writes a local HTTP sidecar and stores headers in env", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-cli-"));
  const file = join(dir, "opencode.json");
  writeFileSync(file, "{}\n");

  const { stdout } = await run(process.execPath, [
    cli, "install", "remote", "--config", file, "--url", "https://example.com/mcp",
    "--header", "Authorization: Bearer secret",
  ]);
  assert.match(stdout, /"remote" configurado/);
  const config = JSON.parse(readFileSync(file, "utf8")) as {
    mcp: { remote: { type: string; command: string[]; environment: Record<string, string> } };
  };
  assert.equal(config.mcp.remote.type, "local");
  assert.deepEqual(config.mcp.remote.command.slice(-2), ["--url", "https://example.com/mcp"]);
  assert.deepEqual(config.mcp.remote.environment, {
    MCP_CLEANER_HEADERS: JSON.stringify({ Authorization: "Bearer secret" }),
  });
});

test("install <name> without a command wraps an existing server", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-cli-"));
  const file = join(dir, "opencode.json");
  writeFileSync(file, `${JSON.stringify({ mcp: { dokploy: { type: "local", command: ["/opt/bin/dokploy-mcp"] } } })}\n`);

  const { stdout } = await run(process.execPath, [cli, "install", "dokploy", "--config", file]);
  assert.match(stdout, /"dokploy" configurado/);
  const config = JSON.parse(readFileSync(file, "utf8")) as {
    mcp: { dokploy: { command: string[] } };
  };
  assert.equal(config.mcp.dokploy.command.at(-1), "/opt/bin/dokploy-mcp");
});

test("new defaults a remote server to OAuth", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-cli-"));
  const file = join(dir, "opencode.json");
  writeFileSync(file, "{}\n");

  const { stdout } = await run(process.execPath, [
    cli, "new", "novo", "--config", file, "--url", "https://example.com/mcp",
  ]);
  assert.match(stdout, /"novo" configurado/);
  assert.match(stdout, /login OAuth abre no navegador/);
  const config = JSON.parse(readFileSync(file, "utf8")) as {
    mcp: { novo: { type: string; command: string[] } };
  };
  assert.equal(config.mcp.novo.type, "local");
  assert.ok(config.mcp.novo.command.includes("https://example.com/mcp"));
  assert.ok(config.mcp.novo.command.includes("--oauth"));
});

test("new --token stores a Bearer header and skips OAuth", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-cli-"));
  const file = join(dir, "opencode.json");
  writeFileSync(file, "{}\n");

  await run(process.execPath, [
    cli, "new", "novo", "--config", file, "--url", "https://example.com/mcp",
    "--token", "abc123", "--transport", "sse",
  ]);
  const config = JSON.parse(readFileSync(file, "utf8")) as {
    mcp: { novo: { command: string[]; environment: Record<string, string> } };
  };
  assert.ok(config.mcp.novo.command.includes("--oauth") === false);
  assert.deepEqual(config.mcp.novo.command.slice(-2), ["--transport", "sse"]);
  assert.deepEqual(config.mcp.novo.environment, {
    MCP_CLEANER_HEADERS: JSON.stringify({ Authorization: "Bearer abc123" }),
  });
});

test("new --no-auth wraps without OAuth", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-cli-"));
  const file = join(dir, "opencode.json");
  writeFileSync(file, "{}\n");

  await run(process.execPath, [
    cli, "new", "novo", "--config", file, "--url", "https://example.com/mcp", "--no-auth",
  ]);
  const config = JSON.parse(readFileSync(file, "utf8")) as { mcp: { novo: { command: string[] } } };
  assert.equal(config.mcp.novo.command.includes("--oauth"), false);
});

test("new without a TTY refuses to hang waiting for prompts", async () => {
  await assert.rejects(
    run(process.execPath, [cli, "new"]),
    (error: { stderr?: string }) => /informe o nome e a URL/.test(error.stderr ?? ""),
  );
});

test("install refuses OAuth plus an Authorization header", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-cli-"));
  const file = join(dir, "opencode.json");
  writeFileSync(file, "{}\n");

  await assert.rejects(
    run(process.execPath, [
      cli, "install", "novo", "--config", file, "--url", "https://example.com/mcp",
      "--oauth", "--header", "Authorization: Bearer abc",
    ]),
    (error: { stderr?: string }) => /escolha --oauth ou --header Authorization/.test(error.stderr ?? ""),
  );
  assert.equal(readFileSync(file, "utf8"), "{}\n");
});

test("install refuses JSONC and prints the snippet to paste", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cleaner-cli-"));
  const file = join(dir, "opencode.json");
  writeFileSync(file, '// comment\n{}\n');

  await assert.rejects(
    run(process.execPath, [cli, "install", "github", "--config", file, "--", "npx", "-y", "server-github"]),
    (error: { stderr?: string }) => {
      assert.match(error.stderr ?? "", /não vou reescrever/);
      assert.match(error.stderr ?? "", /"github"/);
      return true;
    },
  );
});
