/* Schema v144: when each paired device last held its link, so Connect can tell an Enclavis web link that no longer reaches it. */
import type { MigrationStep } from "./migrations.js";

export const migrationV144: MigrationStep = {
  version: 144,
  statements: ["ALTER TABLE paired_devices ADD COLUMN linked_at TEXT CHECK (linked_at IS NULL OR length(linked_at) <= 64)"],
};
