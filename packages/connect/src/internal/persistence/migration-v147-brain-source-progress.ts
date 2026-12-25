/* Schema v147: each source's progress. found counts the ids its read listed that are or will be items, and the
 * last read's end, error and wait show on memory.sources. Each item keeps its queue session and when Brain observed it. */
import { brainSourcesColumns } from "./migration-v142-brain-sources.js";
import { brainSourceItemsV146Columns } from "./migration-v146-brain-source-ops.js";
import type { MigrationStep } from "./migrations.js";

export const brainSourcesV147Columns = [...brainSourcesColumns, "found", "found_done", "last_read_at", "last_error", "retry_at", "failed_at"] as const;
export const brainSourceItemsV147Columns = [...brainSourceItemsV146Columns, "session_hash", "observed_at"] as const;

export const migrationV147: MigrationStep = {
  version: 147,
  statements: [
    "ALTER TABLE brain_sources ADD COLUMN found INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE brain_sources ADD COLUMN found_done INTEGER NOT NULL DEFAULT 0 CHECK (found_done IN (0, 1))",
    "ALTER TABLE brain_sources ADD COLUMN last_read_at TEXT",
    "ALTER TABLE brain_sources ADD COLUMN last_error TEXT",
    "ALTER TABLE brain_sources ADD COLUMN retry_at TEXT",
    "ALTER TABLE brain_sources ADD COLUMN failed_at TEXT",
    "ALTER TABLE brain_source_items ADD COLUMN session_hash TEXT",
    "ALTER TABLE brain_source_items ADD COLUMN observed_at TEXT",
  ],
};
