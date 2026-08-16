import { DatabaseSync } from "node:sqlite";
import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { probeSqliteOwner } from "../../../../../scripts/sqlite-owner-probe.mjs";

/**
 * The lock database is a kernel-backed owner lease. Its existence is never
 * authority: the open connection's BEGIN EXCLUSIVE transaction is.
 */
export interface OwnerLock {
  readonly path: string;
  release(): void;
}

export const ownerLockPath = (dataDir: string): string => join(dataDir, "connectd-owner.sqlite");

export const ownerLockIsHeld = (dataDir: string): boolean => {
  const path = ownerLockPath(dataDir);
  if (!existsSync(path)) return false;
  if (lstatSync(path).isSymbolicLink()) throw new Error("Connect owner database must not be a symlink");
  return probeSqliteOwner(path) === "contended";
};

export const acquireOwnerLock = (dataDir: string): OwnerLock => {
  mkdirSync(dirname(dataDir), { recursive: true, mode: 0o700 });
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  chmodSync(dataDir, 0o700);
  const path = ownerLockPath(dataDir);
  if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw new Error("Connect owner database must not be a symlink");
  const database = new DatabaseSync(path);
  chmodSync(path, 0o600);
  try {
    database.exec("PRAGMA busy_timeout = 0; PRAGMA journal_mode = DELETE; PRAGMA locking_mode = NORMAL; BEGIN EXCLUSIVE;");
  } catch (error) {
    database.close();
    if (error instanceof Error && /SQLITE_BUSY|database is locked/i.test(error.message)) throw new Error("connectd is already owned by another process");
    throw error;
  }
  let released = false;
  return {
    path,
    release: () => {
      if (released) return;
      released = true;
      try { database.exec("ROLLBACK"); } finally { database.close(); }
    },
  };
};
