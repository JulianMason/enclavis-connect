import { DatabaseSync } from "node:sqlite";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { probeSqliteOwner } from "../../../../../scripts/sqlite-owner-probe.mjs";
import { assertOwnedDataDirectory, checkPendingReset, connectDataLifecycleLockPath, connectDataMarkerPath } from "./data-directory.js";
import { checkDatabaseFiles } from "../persistence/owner-database.js";

/**
 * The lock database is a kernel-backed owner lease. Its existence is never
 * authority: the open connection's BEGIN EXCLUSIVE transaction is.
 */
export interface OwnerLock {
  readonly path: string;
  release(): void;
}

export const ownerLockPath = (dataDir: string): string => join(dataDir, "connectd-owner.sqlite");

/** Desktop, updater and headless commands share a lease distinct from the daemon's lifetime lease. */
export const withLifecycleLock = async <T>(operation: () => Promise<T>): Promise<T> => {
  assertOwnedDataDirectory();
  const path = connectDataLifecycleLockPath();
  const identity = (file: string) => {
    const stat = lstatSync(file, { bigint: true });
    return `${stat.dev}:${stat.ino}`;
  };
  const owner = () => `${identity(dirname(path))}/${identity(connectDataMarkerPath())}`;
  const expected = owner();
  let expectedLease: string | undefined;
  const checkLease = (): void => {
    const id = checkDatabaseFiles(path);
    if (!id && !expectedLease) return;
    expectedLease ??= id;
    if (expectedLease !== id) throw new Error("The Connect lifecycle lease changed. Retry the command.");
  };
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (owner() !== expected) throw new Error("The Connect installation changed while waiting. Retry the command.");
    checkLease();
    const db = new DatabaseSync(path);
    try {
      checkLease();
      if (!expectedLease || owner() !== expected) throw new Error("The Connect installation changed while opening the lease.");
      if (process.platform !== "win32") chmodSync(path, 0o600);
      db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;");
    } catch (error) {
      db.close();
      if (!/SQLITE_BUSY|database is locked/i.test(error instanceof Error ? error.message : String(error))) throw error;
      await new Promise(resolve => setTimeout(resolve, 50));
      continue;
    }
    try {
      // An uninstall may have removed this lease while we were waiting.
      checkLease();
      if (owner() !== expected) throw new Error("The Connect installation changed while waiting. Retry the command.");
      assertOwnedDataDirectory();
      checkPendingReset();
      return await operation();
    } finally { try { db.exec("ROLLBACK"); } finally { db.close(); } }
  }
  throw new Error("Timed out waiting for another Connect lifecycle command.");
};

export const ownerLockIsHeld = (dataDir: string): boolean => {
  const path = ownerLockPath(dataDir);
  const id = checkDatabaseFiles(path);
  if (!id) return false;
  const held = probeSqliteOwner(path) === "contended";
  if (checkDatabaseFiles(path) !== id) throw new Error("The Connect owner lease changed during inspection.");
  return held;
};

export const acquireOwnerLock = (dataDir: string): OwnerLock => {
  mkdirSync(dirname(dataDir), { recursive: true, mode: 0o700 });
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const path = ownerLockPath(dataDir);
  const before = checkDatabaseFiles(path);
  chmodSync(dataDir, 0o700);
  const database = new DatabaseSync(path);
  try {
    const id = checkDatabaseFiles(path);
    if (!id || before && before !== id) throw new Error("Invalid Connect owner lease.");
    chmodSync(path, 0o600);
    database.exec("PRAGMA busy_timeout = 0; PRAGMA journal_mode = DELETE; PRAGMA locking_mode = NORMAL; BEGIN EXCLUSIVE;");
    if (checkDatabaseFiles(path) !== id) throw new Error("The Connect owner lease changed during startup.");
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
