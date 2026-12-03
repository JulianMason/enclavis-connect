/* Schema v99: the tick finds due schedules, open runs and a schedule's newest
   runs through indexes, not by reading every row each second. runs_from is the
   first run that may still count against a schedule: a person's pause, resume
   or edit moves it past every run already started, so a run in flight then
   cannot pause or count a failure against the schedule as it is now. */
import type { MigrationStep } from "./migrations.js";
export const scheduleIndexExpectations = [
  { name: "schedules_due", table: "schedules", columns: ["next_at"], unique: false, where: "status = 'live' AND next_at IS NOT NULL" },
  { name: "schedule_runs_by_schedule", table: "schedule_runs", columns: ["schedule_id", "run_id"], unique: false, where: undefined },
  { name: "schedule_runs_open", table: "schedule_runs", columns: ["result"], unique: false, where: "result IN ('running', 'waiting')" },
] as const;
export const migrationV99: MigrationStep = { version: 99, statements: [
  "ALTER TABLE schedules ADD COLUMN runs_from INTEGER NOT NULL DEFAULT 0 CHECK (runs_from >= 0)",
  "CREATE INDEX schedules_due ON schedules (next_at) WHERE status = 'live' AND next_at IS NOT NULL",
  "CREATE INDEX schedule_runs_by_schedule ON schedule_runs (schedule_id, run_id)",
  "CREATE INDEX schedule_runs_open ON schedule_runs (result) WHERE result IN ('running', 'waiting')",
] };
