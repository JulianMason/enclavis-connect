import { DatabaseSync } from "node:sqlite";
import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * The lock database is a kernel-backed owner lease. Its existence is never
 * authority: the open connection's BEGIN EXCLUSIVE transaction is.
 */
export interface OwnerLock {
  readonly path: string;
  release(): void;
}

export const ownerLockPath = (dataDir: string): string => join(dataDir, "connectd-owner.sqlite");

const sqliteBusy = (error: unknown): boolean =>
  error instanceof Error && /SQLITE_BUSY|database is locked/i.test(error.message);

export const ownerLockIsHeld = (dataDir: string): boolean => {
  const path = ownerLockPath(dataDir);
  if (!existsSync(path)) return false;
  if (lstatSync(path).isSymbolicLink()) throw new Error("Connect owner database must not be a symlink");
  let probe: DatabaseSync | undefined;
  try {
    probe = new DatabaseSync(path);
    probe.exec("PRAGMA busy_timeout = 0");
    probe.exec("BEGIN EXCLUSIVE");
    probe.exec("ROLLBACK");
    return false;
  } catch (error) {
    if (sqliteBusy(error)) return true;
    throw error;
  } finally {
    probe?.close();
  }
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
    if (sqliteBusy(error)) throw new Error("connectd is already owned by another process");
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
