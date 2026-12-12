/* Schema v133: an approval the owner answered with their own press in Enclavis, such as Send on a Today card, and webhook triggers Gmail and Microsoft sign. */
import type { MigrationStep } from "./migrations.js";
import { webhookRoutesColumns, webhookRoutesTable } from "./migration-v95-webhook-routes.js";

const columns = webhookRoutesColumns.join(", ");

export const migrationV133: MigrationStep = {
  version: 133,
  statements: [
    `CREATE TABLE approval_answers_v133 (
      invocation_id TEXT PRIMARY KEY CHECK (length(invocation_id) BETWEEN 1 AND 128),
      via           TEXT NOT NULL CHECK (via IN ('notification', 'harness', 'model', 'press')),
      answered_at   TEXT NOT NULL CHECK (length(answered_at) <= 64)
    ) STRICT`,
    "INSERT INTO approval_answers_v133 (invocation_id, via, answered_at) SELECT invocation_id, via, answered_at FROM approval_answers",
    "DROP TABLE approval_answers",
    "ALTER TABLE approval_answers_v133 RENAME TO approval_answers",
    webhookRoutesTable.replace("CREATE TABLE webhook_routes", "CREATE TABLE webhook_routes_v133").replace("'slack', 'google')", "'slack', 'google', 'gmail', 'microsoft')"),
    `INSERT INTO webhook_routes_v133 (${columns}) SELECT ${columns} FROM webhook_routes`,
    "DROP TABLE webhook_routes",
    "ALTER TABLE webhook_routes_v133 RENAME TO webhook_routes",
  ],
};
