import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createOAuthSession } from "../../src/sidecar/oauth.ts";

function tempStorage(prefix: string): { storageFile: string; lockFile: string; serverUrl: string } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const storageFile = join(dir, "token.json");
  return { storageFile, lockFile: `${storageFile}.lock`, serverUrl: `https://example.com/${encodeURIComponent(dir)}` };
}

test("a live lock is not stolen just because it is old", async () => {
  const { storageFile, lockFile, serverUrl } = tempStorage("mcp-cleaner-oauth-lock-");
  writeFileSync(lockFile, `${process.pid}:other-owner\n`);
  const old = new Date(Date.now() - 11 * 60 * 1000);
  utimesSync(lockFile, old, old);
  const session = createOAuthSession({ serverUrl, storageFile });
  try {
    await session.ready;
    let done = false;
    const preparing = session.prepare().then(() => {
      done = true;
    });
    await new Promise((resolveWait) => setTimeout(resolveWait, 350));
    assert.equal(done, false);
    rmSync(lockFile);
    await preparing;
    assert.equal(done, true);
  } finally {
    session.releaseLogin();
    session.close();
  }
});

test("a dead-pid lock is taken over", async () => {
  const { storageFile, lockFile, serverUrl } = tempStorage("mcp-cleaner-oauth-dead-");
  writeFileSync(lockFile, "99999999:dead\n");
  const session = createOAuthSession({ serverUrl, storageFile });
  try {
    await session.ready;
    await session.prepare();
    assert.notEqual(readFileSync(lockFile, "utf8").trim(), "99999999:dead");
  } finally {
    session.releaseLogin();
    session.close();
  }
});

test("an old owner does not delete a lock someone else owns", async () => {
  const { storageFile, lockFile, serverUrl } = tempStorage("mcp-cleaner-oauth-owner-");
  const session = createOAuthSession({ serverUrl, storageFile });
  try {
    await session.ready;
    await session.prepare();
    assert.ok(existsSync(lockFile));
    writeFileSync(lockFile, "99999999:new-owner\n");
    session.releaseLogin();
    assert.equal(readFileSync(lockFile, "utf8").trim(), "99999999:new-owner");
  } finally {
    rmSync(lockFile, { force: true });
    session.close();
  }
});
