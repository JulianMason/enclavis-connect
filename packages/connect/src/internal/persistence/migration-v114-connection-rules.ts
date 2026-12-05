/* Schema v114: a model connection may carry the owner's request rules (extra headers, body field
   rules, error rules, a quota fallback model, a concurrency limit) as one JSON document, and the owner
   may turn on a raw request log for it for a bounded time. The log is kept apart from the ledger. */
import type { MigrationStep } from "./migrations.js";
export const modelDebugWindowsColumns = ["connection_id", "until"] as const;
export const modelDebugRecordsColumns = ["record_id", "connection_id", "at", "bytes", "record"] as const;
export const migrationV114: MigrationStep = {
  version: 114,
  statements: [
    "ALTER TABLE model_connections ADD COLUMN connection_rules TEXT CHECK (connection_rules IS NULL OR length(connection_rules) BETWEEN 2 AND 65536)",
    `CREATE TABLE model_debug_windows (
      connection_id TEXT PRIMARY KEY CHECK (length(connection_id) > 0),
      until TEXT NOT NULL
    ) STRICT`,
    `CREATE TABLE model_debug_records (
      record_id INTEGER PRIMARY KEY,
      connection_id TEXT NOT NULL CHECK (length(connection_id) > 0),
      at TEXT NOT NULL,
      bytes INTEGER NOT NULL CHECK (bytes > 0),
      record TEXT NOT NULL
    ) STRICT`,
    "CREATE INDEX model_debug_records_connection ON model_debug_records (connection_id, record_id)",
  ],
};
