/* Schema v143: each batch of notes Brain's reflector already read, by its revision, so a restart does not pay to read it again. */
import type { MigrationStep } from "./migrations.js";

// ponytail: one short row per batch ever read and never pruned; prune by age if it ever shows in the database size.
export const memoryReflectedColumns = ["revision"] as const;

export const migrationV143: MigrationStep = {
  version: 143,
  statements: ["CREATE TABLE memory_reflected (revision TEXT PRIMARY KEY CHECK (length(revision) = 64)) STRICT"],
};
