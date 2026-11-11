import { DatabaseSync } from "node:sqlite";

/** Copies the open database to path with VACUUM INTO and answers whether the copy passes quick_check. */
export const copyDatabaseInto = (database: DatabaseSync, path: string): boolean => {
  database.exec(`VACUUM INTO '${path.replaceAll("'", "''")}'`);
  return readDatabase(path, (copy) => copy.prepare("PRAGMA quick_check").get()?.quick_check === "ok");
};

/** Opens a database read only for one synchronous read and always closes it. */
export const readDatabase = <T>(path: string, read: (database: DatabaseSync) => T): T => {
  const database = new DatabaseSync(path, { readOnly: true });
  try { return read(database); } finally { database.close(); }
};
