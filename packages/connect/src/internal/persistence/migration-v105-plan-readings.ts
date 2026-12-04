/* Schema v105: a limit reading says where it came from, a plan use read or an answer's headers,
   and the plan the provider named on a read. Readings from before keep "answer", which they were. */
import type { MigrationStep } from "./migrations.js";

export const migrationV105: MigrationStep = {
  version: 105,
  statements: [
    "ALTER TABLE provider_limit_readings ADD COLUMN source TEXT NOT NULL DEFAULT 'answer' CHECK (source IN ('answer', 'read'))",
    "ALTER TABLE provider_limit_readings ADD COLUMN plan TEXT CHECK (plan IS NULL OR length(plan) BETWEEN 1 AND 128)",
  ],
};
