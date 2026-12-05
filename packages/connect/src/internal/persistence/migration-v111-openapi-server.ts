/* Schema v111: the server an OpenAPI source's owner chose among those its description names.
   Absent, Connect calls the first server each operation names, as before. */
import type { MigrationStep } from "./migrations.js";
export const migrationV111: MigrationStep = { version: 111, statements: ["ALTER TABLE tool_connections ADD COLUMN server TEXT CHECK (server IS NULL OR length(server) BETWEEN 8 AND 2048)"] };
