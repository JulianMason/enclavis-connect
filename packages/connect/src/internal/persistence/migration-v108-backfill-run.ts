/* Schema v108: each start of learning from past work marks the parts it will read, so its
   progress and its done line count what this run did, not what earlier runs read. A run that
   was going or done before this version keeps its old count: every part counts as in it. */
import type { MigrationStep } from "./migrations.js";

export const migrationV108: MigrationStep = {
  version: 108,
  statements: [
    "ALTER TABLE memory_backfill_sources ADD COLUMN in_run INTEGER NOT NULL DEFAULT 0 CHECK (in_run IN (0, 1))",
    "UPDATE memory_backfill_sources SET in_run = 1",
  ],
};
