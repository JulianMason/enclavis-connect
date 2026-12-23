/* Schema v146: brain.changes says which connected service item was opened, and which item a connected services turn came from. Ids only, never text. */
import type { MigrationStep } from "./migrations.js";

export const memoryChangesV146Columns = ["seq", "item_id", "turn_id", "origin", "sync_item_id", "source_json"] as const;
export const brainSourceItemsV146Columns = ["item_key", "connection_id", "at", "service", "turn_id"] as const;
export const brainSourceItemsTurnIndex = { name: "brain_source_items_turn", table: "brain_source_items", columns: ["turn_id"], unique: false, where: "turn_id IS NOT NULL" } as const;

export const migrationV146: MigrationStep = {
  version: 146,
  statements: [
    "ALTER TABLE memory_changes ADD COLUMN source_json TEXT",
    "ALTER TABLE brain_source_items ADD COLUMN service TEXT",
    "ALTER TABLE brain_source_items ADD COLUMN turn_id TEXT",
    "CREATE INDEX brain_source_items_turn ON brain_source_items (turn_id) WHERE turn_id IS NOT NULL",
  ],
};
