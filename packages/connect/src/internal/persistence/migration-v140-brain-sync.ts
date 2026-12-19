/* Schema v140: Brain sync. A paired device may be the Enclavis team cloud, Brain keeps one change row per item, and observed turns are kept by id. */
import type { MigrationStep } from "./migrations.js";

/*
 * One row per item at its latest change, so a cursor is a seq. A new row comes first and the old one
 * goes after, so a seq is never used twice. A row with no item is a forget_all: everything older goes.
 */
export const memoryChangesColumns = ["seq", "item_id"] as const;
const logged = (item: "NEW" | "OLD"): string => `INSERT INTO memory_changes (item_id) VALUES (${item}.id); DELETE FROM memory_changes WHERE item_id = ${item}.id AND seq < (SELECT max(seq) FROM memory_changes);`;
export const memoryChangeTriggers = [
  { name: "memory_items_added", table: "memory_items", statement: `CREATE TRIGGER memory_items_added AFTER INSERT ON memory_items BEGIN ${logged("NEW")} END` },
  { name: "memory_items_changed", table: "memory_items", statement: `CREATE TRIGGER memory_items_changed AFTER UPDATE ON memory_items BEGIN ${logged("NEW")} END` },
  { name: "memory_items_removed", table: "memory_items", statement: `CREATE TRIGGER memory_items_removed AFTER DELETE ON memory_items BEGIN ${logged("OLD")} END` },
];

/* A turn the cloud sent with brain.observe, kept by its id so the same turn sent again is not queued twice. */
export const brainObservedColumns = ["turn_id", "at"] as const;

export const migrationV140: MigrationStep = {
  version: 140,
  statements: [
    `CREATE TABLE paired_devices_next (
  device_id   TEXT PRIMARY KEY CHECK (length(device_id) BETWEEN 8 AND 64),
  name        TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  public_key  TEXT NOT NULL UNIQUE CHECK (length(public_key) = 43),
  paired_at   TEXT NOT NULL CHECK (length(paired_at) <= 64),
  removed_at  TEXT CHECK (removed_at IS NULL OR length(removed_at) <= 64),
  reach       TEXT NOT NULL DEFAULT 'full' CHECK (reach IN ('reads', 'full')),
  kind        TEXT NOT NULL DEFAULT 'device' CHECK (kind IN ('device', 'phone', 'cloud'))
) STRICT`,
    "INSERT INTO paired_devices_next SELECT device_id, name, public_key, paired_at, removed_at, reach, kind FROM paired_devices",
    "DROP TABLE paired_devices",
    "ALTER TABLE paired_devices_next RENAME TO paired_devices",
    "CREATE TABLE memory_changes (seq INTEGER PRIMARY KEY, item_id INTEGER) STRICT",
    "CREATE TABLE brain_observed (turn_id TEXT PRIMARY KEY CHECK (length(turn_id) BETWEEN 1 AND 200), at TEXT NOT NULL) STRICT",
    ...memoryChangeTriggers.map((trigger) => trigger.statement),
    "INSERT INTO memory_changes (item_id) SELECT id FROM memory_items ORDER BY id",
  ],
};
