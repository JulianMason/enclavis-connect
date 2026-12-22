/* Schema v145: Brain keeps every turn it observed so an item can cite the exchange it came from, and Brain sync runs both ways. */
import type { MigrationStep } from "./migrations.js";

/* A turn the observer read, kept by a stable id. origin is null for a turn this Connect saw, else who sent it. */
export const memoryKeptTurnsColumns = ["turn_id", "session_hash", "agent_id", "project", "at", "user_text", "assistant_text", "origin"] as const;
export const memoryChangesV145Columns = ["seq", "item_id", "turn_id", "origin", "sync_item_id"] as const;
export const memoryItemsSyncColumns = ["sync_item_id", "sync_origin"] as const;
export const memoryItemsSyncedIndex = { name: "memory_items_synced", table: "memory_items", columns: ["sync_item_id"], unique: true, where: "sync_item_id IS NOT NULL" } as const;

const logged = (turn: "NEW" | "OLD"): string => `INSERT INTO memory_changes (turn_id) VALUES (${turn}.turn_id); DELETE FROM memory_changes WHERE turn_id = ${turn}.turn_id AND seq < (SELECT max(seq) FROM memory_changes);`;
export const keptTurnTriggers = [
  { name: "memory_kept_turns_added", table: "memory_kept_turns", statement: `CREATE TRIGGER memory_kept_turns_added AFTER INSERT ON memory_kept_turns BEGIN ${logged("NEW")} END` },
  { name: "memory_kept_turns_changed", table: "memory_kept_turns", statement: `CREATE TRIGGER memory_kept_turns_changed AFTER UPDATE ON memory_kept_turns BEGIN ${logged("NEW")} END` },
  { name: "memory_kept_turns_removed", table: "memory_kept_turns", statement: `CREATE TRIGGER memory_kept_turns_removed AFTER DELETE ON memory_kept_turns BEGIN ${logged("OLD")} END` },
];
/* A removed item keeps its cloud id on its change, so the forget names the copy the cloud holds. */
export const memoryItemsRemovedV145 = { name: "memory_items_removed", table: "memory_items", statement: "CREATE TRIGGER memory_items_removed AFTER DELETE ON memory_items BEGIN INSERT INTO memory_changes (item_id, sync_item_id) VALUES (OLD.id, OLD.sync_item_id); DELETE FROM memory_changes WHERE item_id = OLD.id AND seq < (SELECT max(seq) FROM memory_changes); END" };

export const migrationV145: MigrationStep = {
  version: 145,
  statements: [
    `CREATE TABLE memory_kept_turns (
      turn_id TEXT PRIMARY KEY CHECK (length(turn_id) BETWEEN 1 AND 200),
      session_hash TEXT NOT NULL CHECK (length(session_hash) BETWEEN 1 AND 200),
      agent_id TEXT NOT NULL CHECK (length(agent_id) BETWEEN 1 AND 256),
      project TEXT CHECK (project IS NULL OR length(project) BETWEEN 1 AND 1024),
      at TEXT NOT NULL,
      user_text TEXT NOT NULL,
      assistant_text TEXT NOT NULL,
      origin TEXT CHECK (origin IS NULL OR length(origin) BETWEEN 1 AND 200)
    ) STRICT`,
    "ALTER TABLE memory_changes ADD COLUMN turn_id TEXT",
    "ALTER TABLE memory_changes ADD COLUMN origin TEXT",
    "ALTER TABLE memory_changes ADD COLUMN sync_item_id TEXT",
    "ALTER TABLE memory_items ADD COLUMN sync_item_id TEXT CHECK (sync_item_id IS NULL OR length(sync_item_id) BETWEEN 1 AND 200)",
    "ALTER TABLE memory_items ADD COLUMN sync_origin TEXT CHECK (sync_origin IS NULL OR length(sync_origin) BETWEEN 1 AND 200)",
    "CREATE UNIQUE INDEX memory_items_synced ON memory_items (sync_item_id) WHERE sync_item_id IS NOT NULL",
    ...keptTurnTriggers.map((trigger) => trigger.statement),
    "DROP TRIGGER memory_items_removed",
    memoryItemsRemovedV145.statement,
    /* Personal and private items were never sent before, so every item goes again once. */
    "UPDATE memory_items SET id = id",
  ],
};
