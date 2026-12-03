/* Schema v62 to v65: the installation identity, models switched off, the usage index and provider limit readings. */
import { randomBytes } from "node:crypto";
import type { MigrationStep } from "./migrations.js";
import { connectInstallationTable, modelsSwitchedOffTable, providerLimitReadingsTable } from "./migration-schema-definitions.js";

export const migrationsV62ToV65: readonly MigrationStep[] = [
  // One random identity names this Connect installation to Enclavis, with no path or machine detail.
  { version: 62, statements: [connectInstallationTable], after: (db) => { db.prepare("INSERT INTO connect_installation (singleton, installation_identity) VALUES (1, ?)").run(randomBytes(32).toString("base64url")); } },
  { version: 63, statements: [modelsSwitchedOffTable] },
  // Usage reads model attempts and tool calls by ledger format and creation time.
  { version: 64, statements: ["CREATE INDEX invocations_usage ON invocations (model_attempt_format, created_at)"] },
  // The latest plan use and rate limits a provider reported, one reading per model connection.
  { version: 65, statements: [providerLimitReadingsTable] },
];
