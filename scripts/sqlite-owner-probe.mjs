import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";

export const probeSqliteOwner = (lockPath) => {
  if (!existsSync(lockPath)) return "missing";
  let database;
  try {
    database = new DatabaseSync(lockPath);
    database.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE; ROLLBACK;");
    return "acquired";
  } catch (error) {
    if (/SQLITE_BUSY|database is locked/i.test(String(error))) return "contended";
    throw error;
  } finally {
    database?.close();
  }
};
