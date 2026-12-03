/* Schema v81: the connections whose sends wait a moment for an Undo, and the calls waiting now. */
import type { MigrationStep } from "./migrations.js";
export const connectionsHoldingSendsTable = `CREATE TABLE connections_holding_sends (
  connection_id TEXT NOT NULL PRIMARY KEY CHECK (length(connection_id) BETWEEN 1 AND 256),
  set_at        TEXT NOT NULL CHECK (length(set_at) <= 64)
) STRICT`;

export const heldCallsTable = `CREATE TABLE held_calls (
  invocation_id TEXT NOT NULL PRIMARY KEY CHECK (length(invocation_id) = 64),
  label         TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 600),
  held_at       TEXT NOT NULL CHECK (length(held_at) <= 64),
  run_at        TEXT NOT NULL CHECK (length(run_at) <= 64)
) STRICT`;

export const connectionsHoldingSendsColumns = ["connection_id", "set_at"] as const;
export const heldCallsColumns = ["invocation_id", "label", "held_at", "run_at"] as const;

export const migrationV81: MigrationStep = { version: 81, statements: [connectionsHoldingSendsTable, heldCallsTable] };
