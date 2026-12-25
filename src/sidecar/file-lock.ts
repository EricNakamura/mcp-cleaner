import { randomBytes } from "node:crypto";
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Unique owner token for a lock file; never persisted in artifacts. */
export function createLockOwner(): string {
  return `${process.pid}:${randomBytes(8).toString("hex")}`;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Takes `<lockFile>` with an exclusive create. A lock held by a live pid is
 * left alone; a lock whose pid is dead is moved aside atomically and only
 * discarded if it is still the same stale file.
 */
export function tryAcquireFileLock(lockFile: string, owner: string): boolean {
  mkdirSync(dirname(lockFile), { recursive: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(lockFile, "wx", 0o600);
      try {
        writeFileSync(fd, `${owner}\n`);
      } finally {
        closeSync(fd);
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let content: string;
      try {
        content = readFileSync(lockFile, "utf8").trim();
      } catch {
        continue;
      }
      const pid = Number(content.split(":")[0]);
      if (Number.isFinite(pid) && pidAlive(pid)) return false;
      const moved = `${lockFile}.${owner}.${attempt}.stale`;
      try {
        renameSync(lockFile, moved);
      } catch {
        continue;
      }
      let movedContent = "";
      try {
        movedContent = readFileSync(moved, "utf8").trim();
      } catch {
        // unreadable stale lock; treat as stale
      }
      if (movedContent !== content) {
        // Someone replaced the stale lock while we read it; restore without clobbering a newer lock.
        try {
          linkSync(moved, lockFile);
        } catch {
          // another lock already exists; keep it
        }
        try {
          unlinkSync(moved);
        } catch {
          // already gone
        }
        return false;
      }
      try {
        unlinkSync(moved);
      } catch {
        // already gone
      }
    }
  }
  return false;
}

/** Releases only a lock this owner still holds. */
export function releaseFileLock(lockFile: string, owner: string): void {
  try {
    if (readFileSync(lockFile, "utf8").trim() === owner) unlinkSync(lockFile);
  } catch {
    // already gone or ownership changed
  }
}
