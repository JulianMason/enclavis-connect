/* Schema v124: an Always allow that ended because its tool changed, kept so the next card says why it asks again, after a restart too. */
import type { MigrationStep } from "./migrations.js";

/* One row per harness, connection and tool. Giving the Always allow again deletes the row. */
export const approvalRulesEndedColumns = ["agent_id", "connection_id", "operation_key", "ended_at"] as const;
const approvalRulesEnded = `CREATE TABLE approval_rules_ended (
  agent_id      TEXT NOT NULL CHECK (length(agent_id) BETWEEN 1 AND 64),
  connection_id TEXT NOT NULL CHECK (length(connection_id) BETWEEN 1 AND 256),
  operation_key TEXT NOT NULL CHECK (length(operation_key) BETWEEN 1 AND 1024),
  ended_at      TEXT NOT NULL CHECK (length(ended_at) <= 64),
  PRIMARY KEY (agent_id, connection_id, operation_key)
) STRICT`;

export const migrationV124: MigrationStep = { version: 124, statements: [approvalRulesEnded] };
