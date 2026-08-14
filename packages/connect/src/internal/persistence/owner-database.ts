import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";

export interface OwnerDatabase {
  readonly path: string;
  readonly schemaVersion: 1;
  close(): void;
}

const applicationId = 0x45434f4e;
export const plannedTableNames = [
  "model_connections",
  "tool_connections",
  "oauth_operations",
  "model_catalogue",
  "tool_catalogue",
  "attachments",
  "invocations",
  "artifacts",
] as const;

const defaultDataDirectory = (): string =>
  join(homedir(), "Library", "Application Support", "Enclavis Connect");

export const dataDirectory = (): string =>
  process.env.ENCLAVIS_CONNECT_DATA_DIR ?? defaultDataDirectory();

export const databasePath = (): string =>
  process.env.ENCLAVIS_CONNECT_DATABASE ?? join(dataDirectory(), "connect.sqlite");

/** Read-only ownership check used by the host lifecycle before destructive removal. */
export const isConnectDatabase = (path: string): boolean => {
  if (!existsSync(path)) return false;
  try {
    const db = new DatabaseSync(path, { readOnly: true });
    const version = Number((db.prepare("PRAGMA user_version").get() as { user_version?: number }).user_version ?? 0);
    const actualApplicationId = Number((db.prepare("PRAGMA application_id").get() as { application_id?: number }).application_id ?? 0);
    const userTables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
    db.close();
    const planned = new Set<string>(plannedTableNames);
    return version >= 1 && actualApplicationId === applicationId && userTables.every((table) => planned.has(String(table.name)));
  } catch {
    return false;
  }
};

export const openOwnerDatabase = (path = databasePath()): OwnerDatabase => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const existed = existsSync(path);
  const db = new DatabaseSync(path);
  const versionBefore = Number((db.prepare("PRAGMA user_version").get() as { user_version?: number }).user_version ?? 0);
  const applicationIdBefore = Number((db.prepare("PRAGMA application_id").get() as { application_id?: number }).application_id ?? 0);
  const userTablesBefore = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>;
  if (existed && (applicationIdBefore !== 0 && applicationIdBefore !== applicationId || versionBefore !== 0 && versionBefore !== 1 || userTablesBefore.length !== 0)) {
    db.close();
    throw new Error(`connectd refused existing foreign database before metadata mutation (application_id=${applicationIdBefore}, user_version=${versionBefore}, tables=${userTablesBefore.map((table) => table.name).join(",") || "none"})`);
  }
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA trusted_schema = OFF; PRAGMA application_id = ${applicationId}; PRAGMA user_version = 1;`);
  chmodSync(path, 0o600);
  const version = Number((db.prepare("PRAGMA user_version").get() as { user_version?: number }).user_version ?? 0);
  const actualApplicationId = Number((db.prepare("PRAGMA application_id").get() as { application_id?: number }).application_id ?? 0);
  if (version !== 1 || actualApplicationId !== applicationId) { db.close(); throw new Error("connectd database metadata pragmas are invalid"); }
  const userTables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>;
  const planned = new Set<string>(plannedTableNames);
  const unexpectedTables = userTables.filter((table) => !planned.has(table.name));
  if (unexpectedTables.length !== 0) {
    db.close();
    throw new Error(`connectd database contains tables outside the planned eight-table migration chain: ${unexpectedTables.map((table) => table.name).join(", ")}`);
  }
  if (userTables.length !== 0) {
    db.close();
    throw new Error(`C0 database contains unexpected user tables: ${userTables.map((table) => table.name).join(", ")}`);
  }
  return {
    path,
    schemaVersion: 1,
    close: () => db.close(),
  };
};
