/* Schema v80: the calls the owner chose to always allow, and an Undo window for forgetting one. */
import type { MigrationStep } from "./migrations.js";
import { heldRemovalsTable } from "./migration-v79-pause-and-holds.js";

export const approvalRulesTable = `CREATE TABLE approval_rules (
  rule_id       TEXT NOT NULL PRIMARY KEY CHECK (length(rule_id) BETWEEN 1 AND 64),
  agent_id      TEXT NOT NULL CHECK (length(agent_id) BETWEEN 1 AND 64),
  connection_id TEXT NOT NULL CHECK (length(connection_id) BETWEEN 1 AND 256),
  operation_key TEXT NOT NULL CHECK (length(operation_key) BETWEEN 1 AND 1024),
  created_at    TEXT NOT NULL CHECK (length(created_at) <= 64),
  UNIQUE (agent_id, connection_id, operation_key)
) STRICT`;

/* A forgotten rule waits for its Undo like any other removal, so the hold kinds gain one. */
export const heldRemovalsWithRulesStatements = [
  heldRemovalsTable.replace("CREATE TABLE held_removals (", "CREATE TABLE held_removals_v80 (").replace("'package')", "'package', 'approval_rule')"),
  "INSERT INTO held_removals_v80 (hold_id, kind, item_id, label, input_json, held_at, purge_at) SELECT hold_id, kind, item_id, label, input_json, held_at, purge_at FROM held_removals",
  "DROP TABLE held_removals",
  "ALTER TABLE held_removals_v80 RENAME TO held_removals",
] as const;

export const approvalRulesColumns = ["rule_id", "agent_id", "connection_id", "operation_key", "created_at"] as const;

export const migrationV80: MigrationStep = { version: 80, statements: [approvalRulesTable, ...heldRemovalsWithRulesStatements] };
