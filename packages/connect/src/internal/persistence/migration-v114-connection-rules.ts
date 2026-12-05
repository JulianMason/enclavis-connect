/* Schema v114: a model connection may carry the owner's request rules (extra headers, body field
   rules, error rules, a quota fallback model, a concurrency limit) as one JSON document. */
import type { MigrationStep } from "./migrations.js";
export const migrationV114: MigrationStep = { version: 114, statements: ["ALTER TABLE model_connections ADD COLUMN connection_rules TEXT CHECK (connection_rules IS NULL OR length(connection_rules) BETWEEN 2 AND 65536)"] };
