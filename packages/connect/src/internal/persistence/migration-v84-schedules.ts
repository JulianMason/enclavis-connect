/* Schema v84: built tools that run on a timetable, each run they made, and the saved steps of a built tool run. */
import type { MigrationStep } from "./migrations.js";
export const schedulesTable = `CREATE TABLE schedules (
  schedule_id    TEXT PRIMARY KEY CHECK (length(schedule_id) BETWEEN 1 AND 64),
  tool_name      TEXT NOT NULL CHECK (length(tool_name) BETWEEN 1 AND 64),
  input_json     TEXT NOT NULL CHECK (length(input_json) <= 16384 AND json_valid(input_json) AND json_type(input_json) = 'object'),
  timetable_json TEXT NOT NULL CHECK (length(timetable_json) <= 1024 AND json_valid(timetable_json) AND json_type(timetable_json) = 'object'),
  agent_id       TEXT NOT NULL CHECK (length(agent_id) BETWEEN 1 AND 256),
  proposer_agent TEXT CHECK (proposer_agent IS NULL OR length(proposer_agent) BETWEEN 1 AND 256),
  status         TEXT NOT NULL CHECK (status IN ('proposed', 'live', 'paused', 'declined', 'removed')),
  pause_reason   TEXT CHECK (pause_reason IS NULL OR length(pause_reason) <= 600),
  pause_fix      TEXT CHECK (pause_fix IS NULL OR pause_fix IN ('scope', 'access_ended', 'edit', 'run')),
  version        INTEGER CHECK (version IS NULL OR version >= 1),
  next_at        TEXT CHECK (next_at IS NULL OR length(next_at) <= 64),
  failures       INTEGER NOT NULL CHECK (failures >= 0),
  created_at     TEXT NOT NULL CHECK (length(created_at) <= 64),
  updated_at     TEXT NOT NULL CHECK (length(updated_at) <= 64)
) STRICT`;

export const scheduleRunsTable = `CREATE TABLE schedule_runs (
  run_id        INTEGER PRIMARY KEY,
  schedule_id   TEXT NOT NULL CHECK (length(schedule_id) BETWEEN 1 AND 64),
  slot_at       TEXT NOT NULL CHECK (length(slot_at) <= 64),
  started_at    TEXT NOT NULL CHECK (length(started_at) <= 64),
  finished_at   TEXT CHECK (finished_at IS NULL OR length(finished_at) <= 64),
  result        TEXT NOT NULL CHECK (result IN ('running', 'waiting', 'succeeded', 'failed', 'denied', 'expired', 'skipped', 'stopped')),
  version       INTEGER CHECK (version IS NULL OR version >= 1),
  reason        TEXT CHECK (reason IS NULL OR length(reason) <= 600),
  invocation_id TEXT CHECK (invocation_id IS NULL OR length(invocation_id) <= 128)
) STRICT`;

/* A step with a result never runs again in the same run. A step that was sending with no result may have sent, so the run does not repeat it. Each change a step sent keeps its answer as a receipt, saved in the same statement that clears the sending mark, so a retry or a resumed run gets the answer back and does not send again. The time of the next try is saved too, so a wait between tries outlasts a restart. */
export const builtToolStepsTable = `CREATE TABLE built_tool_steps (
  invocation_id TEXT NOT NULL CHECK (length(invocation_id) BETWEEN 1 AND 128),
  name          TEXT NOT NULL CHECK (length(name) <= 200),
  result_json   TEXT CHECK (result_json IS NULL OR (length(CAST(result_json AS BLOB)) <= 1048576 AND json_valid(result_json))),
  sending       INTEGER NOT NULL CHECK (sending IN (0, 1)),
  attempts      INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 100),
  receipts_json TEXT NOT NULL DEFAULT '[]' CHECK (length(CAST(receipts_json AS BLOB)) <= 1048576 AND json_valid(receipts_json) AND json_type(receipts_json) = 'array'),
  next_try_at   INTEGER CHECK (next_try_at IS NULL OR next_try_at >= 0),
  PRIMARY KEY (invocation_id, name)
) STRICT`;

/* The person stopped a built tool run. Its next step, wait or change is refused. */
export const builtToolStopsTable = `CREATE TABLE built_tool_stops (
  invocation_id TEXT PRIMARY KEY CHECK (length(invocation_id) BETWEEN 1 AND 128),
  stopped_at    TEXT NOT NULL CHECK (length(stopped_at) <= 64)
) STRICT`;

export const schedulesColumns = ["schedule_id", "tool_name", "input_json", "timetable_json", "agent_id", "proposer_agent", "status", "pause_reason", "pause_fix", "version", "next_at", "failures", "created_at", "updated_at"] as const;
export const scheduleRunsColumns = ["run_id", "schedule_id", "slot_at", "started_at", "finished_at", "result", "version", "reason", "invocation_id"] as const;
export const builtToolStepsColumns = ["invocation_id", "name", "result_json", "sending", "attempts", "receipts_json", "next_try_at"] as const;
export const builtToolStopsColumns = ["invocation_id", "stopped_at"] as const;

export const migrationV84: MigrationStep = { version: 84, statements: [schedulesTable, scheduleRunsTable, builtToolStepsTable, builtToolStopsTable] };
