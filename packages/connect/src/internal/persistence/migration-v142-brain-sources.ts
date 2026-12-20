/* Schema v142: Brain learns from connected services. One row per source a connection can read, and every service item kept once by its key. */
import type { MigrationStep } from "./migrations.js";

/* A source starts on with seven days back. Changing back or filters starts its cursor again. */
export const brainSourcesColumns = ["connection_id", "service", "enabled", "back_days", "filters_json", "cursor_json"] as const;
/* An item a source gave the Brain, kept by connectionId:itemId. Rows are only added, so a repeat is never queued twice. */
export const brainSourceItemsColumns = ["item_key", "connection_id", "at"] as const;

export const brainSourceItemsKept = { name: "brain_source_items_kept", table: "brain_source_items", statement: "CREATE TRIGGER brain_source_items_kept BEFORE DELETE ON brain_source_items BEGIN SELECT RAISE(ABORT, 'brain_source_items is append-only'); END" };

export const migrationV142: MigrationStep = {
  version: 142,
  statements: [
    `CREATE TABLE brain_sources (
  connection_id TEXT PRIMARY KEY CHECK (length(connection_id) BETWEEN 1 AND 200),
  service       TEXT NOT NULL CHECK (length(service) BETWEEN 1 AND 80),
  enabled       INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  back_days     INTEGER NOT NULL DEFAULT 7 CHECK (back_days IN (0, 7, 30, 90)),
  filters_json  TEXT NOT NULL DEFAULT '{}',
  cursor_json   TEXT NOT NULL DEFAULT '{}'
) STRICT`,
    "CREATE TABLE brain_source_items (item_key TEXT PRIMARY KEY CHECK (length(item_key) BETWEEN 3 AND 401), connection_id TEXT NOT NULL, at TEXT NOT NULL) STRICT",
    brainSourceItemsKept.statement,
  ],
};
