/* Schema v148: Brain is split by workspace. Each turn and item names its scope: "own" for the member's own
 * brain, else the id of the workspace it happened in. Rows from before stay in the own brain. */
import type { MigrationStep } from "./migrations.js";

const scoped = (table: string): string =>
  `ALTER TABLE ${table} ADD COLUMN scope TEXT NOT NULL DEFAULT 'own' CHECK (length(scope) BETWEEN 1 AND 100)`;

export const migrationV148: MigrationStep = {
  version: 148,
  statements: [scoped("memory_turns"), scoped("memory_items"), scoped("memory_kept_turns")],
};
