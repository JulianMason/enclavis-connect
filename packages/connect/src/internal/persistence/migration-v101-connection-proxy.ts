/* Schema v101: a model connection may name its own outbound proxy, or "direct" to skip the owner's. */
import type { MigrationStep } from "./migrations.js";
export const migrationV101: MigrationStep = { version: 101, statements: ["ALTER TABLE model_connections ADD COLUMN outbound_proxy TEXT CHECK (outbound_proxy IS NULL OR length(outbound_proxy) BETWEEN 6 AND 2048)"] };
