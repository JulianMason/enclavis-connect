/* Schema v87: a run a tool's own screen started is marked as one, apart from a trial and a run by hand. SQLite cannot change a CHECK in place, so the table is made again with the same rows. */
import type { MigrationStep } from "./migrations.js";
export const trialRunsTableV87 = `CREATE TABLE trial_runs_v87 (
  client_request_id TEXT PRIMARY KEY CHECK (length(client_request_id) BETWEEN 1 AND 128),
  attachment_id     TEXT NOT NULL CHECK (length(attachment_id) BETWEEN 1 AND 256),
  tool_name         TEXT NOT NULL CHECK (length(tool_name) BETWEEN 1 AND 64),
  version           INTEGER NOT NULL CHECK (version >= 1),
  invocation_id     TEXT CHECK (invocation_id IS NULL OR length(invocation_id) <= 128),
  started_at        TEXT NOT NULL CHECK (length(started_at) <= 64),
  kind              TEXT NOT NULL DEFAULT 'trial' CHECK (kind IN ('trial', 'hand', 'screen'))
) STRICT`;
export const copyTrialRuns = "INSERT INTO trial_runs_v87 SELECT client_request_id, attachment_id, tool_name, version, invocation_id, started_at, kind FROM trial_runs";
export const dropTrialRuns = "DROP TABLE trial_runs";
export const renameTrialRuns = "ALTER TABLE trial_runs_v87 RENAME TO trial_runs";

export const migrationV87: MigrationStep = { version: 87, statements: [trialRunsTableV87, copyTrialRuns, dropTrialRuns, renameTrialRuns] };
