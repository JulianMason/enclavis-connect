import { chmodSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";

export interface OwnerDatabase {
  readonly path: string;
  readonly schemaVersion: 1;
  close(): void;
}

const defaultDataDirectory = (): string =>
  join(homedir(), "Library", "Application Support", "Enclavis Connect");

export const dataDirectory = (): string =>
  process.env.ENCLAVIS_CONNECT_DATA_DIR ?? defaultDataDirectory();

export const databasePath = (): string =>
  process.env.ENCLAVIS_CONNECT_DATABASE ?? join(dataDirectory(), "connect.sqlite");

export const openOwnerDatabase = (path = databasePath()): OwnerDatabase => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  chmodSync(path, 0o600);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA trusted_schema = OFF;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS connect_metadata (
      key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL
    ) STRICT;
  `);
  db.prepare("INSERT OR REPLACE INTO connect_metadata (key, value) VALUES (?, ?)").run(
    "schema_version",
    "1",
  );
  db.prepare("INSERT OR REPLACE INTO connect_metadata (key, value) VALUES (?, ?)").run(
    "owner",
    "connectd",
  );
  return {
    path,
    schemaVersion: 1,
    close: () => db.close(),
  };
};
