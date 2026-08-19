import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { latestSchemaVersion, migrateOwnerDatabase, verifyOwnerSchema } from "./migrations.js";
import { homedir } from "node:os";

export interface OwnerDatabase {
  readonly path: string;
  readonly schemaVersion: number;
  /** The one open handle. Only the persistence seam may hold it; hosts read `schemaVersion`. */
  readonly database: DatabaseSync;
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
    return version >= 1 && version <= latestSchemaVersion && actualApplicationId === applicationId && userTables.every((table) => planned.has(String(table.name)));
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
  const planned = new Set<string>(plannedTableNames);
  const foreignTablesBefore = userTablesBefore.filter((table) => !planned.has(table.name));
  // An existing file may carry application id zero for one reason only: a
  // previous start created the file and died before branding it. Such a file has
  // no schema at all. Any other file at id zero belongs to someone else, so
  // branding it would claim a database Connect never made.
  const schemaObjectsBefore = Number((db.prepare("SELECT count(*) AS present FROM sqlite_master").get() as { present?: number }).present ?? 0);
  const ownedBefore = applicationIdBefore === applicationId || (applicationIdBefore === 0 && versionBefore === 0 && schemaObjectsBefore === 0);
  if (existed && (!ownedBefore || versionBefore < 0 || versionBefore > latestSchemaVersion || foreignTablesBefore.length !== 0)) {
    db.close();
    throw new Error(`connectd refused existing foreign database before metadata mutation (application_id=${applicationIdBefore}, user_version=${versionBefore}, tables=${foreignTablesBefore.map((table) => table.name).join(",") || "none"})`);
  }
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA trusted_schema = OFF; PRAGMA application_id = ${applicationId};`);
  chmodSync(path, 0o600);
  try {
    migrateOwnerDatabase(db, Math.max(versionBefore, 1));
  } catch (error) {
    db.close();
    throw error;
  }
  const version = Number((db.prepare("PRAGMA user_version").get() as { user_version?: number }).user_version ?? 0);
  const actualApplicationId = Number((db.prepare("PRAGMA application_id").get() as { application_id?: number }).application_id ?? 0);
  if (version !== latestSchemaVersion || actualApplicationId !== applicationId) { db.close(); throw new Error("connectd database metadata pragmas are invalid"); }
  const userTables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>;
  const unexpectedTables = userTables.filter((table) => !planned.has(table.name));
  if (unexpectedTables.length !== 0) {
    db.close();
    throw new Error(`connectd database contains tables outside the planned eight-table migration chain: ${unexpectedTables.map((table) => table.name).join(", ")}`);
  }
  // The version number is a claim about the schema. A file that says version 2
  // but holds no model_connections table, or one built by another hand, would
  // open here and crash on the first read, so the claim is checked.
  try {
    verifyOwnerSchema(db, version);
  } catch (error) {
    db.close();
    throw error;
  }
  return {
    path,
    schemaVersion: version,
    database: db,
    close: () => db.close(),
  };
};

export const prepareOwnerDatabaseForPreservation = (path: string): void => {
  if (!existsSync(path)) throw new Error("cannot prepare a missing Connect owner database for preservation");
  if (!isConnectDatabase(path)) throw new Error("cannot prepare a foreign or invalid Connect database for preservation");
  const db = new DatabaseSync(path, { readOnly: false });
  try {
    const checkpoint = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy?: number; log?: number; checkpointed?: number };
    const busy = Number(checkpoint.busy);
    const log = Number(checkpoint.log);
    const checkpointed = Number(checkpoint.checkpointed);
    if (busy !== 0 || !((log === 0 && checkpointed === 0) || (log === -1 && checkpointed === -1))) throw new Error("Connect owner database WAL checkpoint did not complete");
    const mode = String((db.prepare("PRAGMA journal_mode=DELETE").get() as { journal_mode?: string }).journal_mode ?? "").toLowerCase();
    if (mode !== "delete") throw new Error(`Connect owner database journal conversion returned ${mode || "no mode"}`);
    const version = Number((db.prepare("PRAGMA user_version").get() as { user_version?: number }).user_version ?? 0);
    const actualApplicationId = Number((db.prepare("PRAGMA application_id").get() as { application_id?: number }).application_id ?? 0);
    const userTables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
    const planned = new Set<string>(plannedTableNames);
    const integrity = String((db.prepare("PRAGMA integrity_check").get() as { integrity_check?: string }).integrity_check ?? "");
    if (actualApplicationId !== applicationId || version < 1 || version > latestSchemaVersion || userTables.some((table) => !planned.has(table.name)) || integrity !== "ok") throw new Error("Connect owner database preservation validation failed");
  } finally {
    db.close();
  }
  if (existsSync(`${path}-wal`) || existsSync(`${path}-shm`)) throw new Error("Connect owner database preservation left SQLite sidecars present");
};
