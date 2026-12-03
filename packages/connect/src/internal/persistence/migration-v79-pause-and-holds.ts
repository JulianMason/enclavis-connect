/* Schema v79: whether the owner paused Connect, and the removals held back for the undo window. */
import type { MigrationStep } from "./migrations.js";

export const connectPauseTable = `CREATE TABLE connect_pause (
  singleton  INTEGER NOT NULL PRIMARY KEY CHECK (singleton = 1),
  paused     INTEGER NOT NULL CHECK (paused IN (0, 1)),
  changed_at TEXT NOT NULL CHECK (length(changed_at) <= 64)
) STRICT`;

export const heldRemovalsTable = `CREATE TABLE held_removals (
  hold_id    TEXT NOT NULL PRIMARY KEY CHECK (length(hold_id) BETWEEN 1 AND 64),
  kind       TEXT NOT NULL CHECK (kind IN ('provider', 'connection', 'skill', 'harness', 'folder', 'package')),
  item_id    TEXT NOT NULL CHECK (length(item_id) BETWEEN 1 AND 256),
  label      TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 200),
  input_json TEXT NOT NULL CHECK (length(input_json) <= 65536 AND json_valid(input_json) AND json_type(input_json) = 'object'),
  held_at    TEXT NOT NULL CHECK (length(held_at) <= 64),
  purge_at   TEXT NOT NULL CHECK (length(purge_at) <= 64),
  UNIQUE (kind, item_id)
) STRICT`;

export const connectPauseColumns = ["singleton", "paused", "changed_at"] as const;
export const heldRemovalsColumns = ["hold_id", "kind", "item_id", "label", "input_json", "held_at", "purge_at"] as const;

export const migrationV79: MigrationStep = { version: 79, statements: [connectPauseTable, heldRemovalsTable] };
