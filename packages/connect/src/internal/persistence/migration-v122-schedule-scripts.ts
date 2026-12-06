/* Schema v122: a schedule may run a short script in place of a built tool. The script and the tool paths
   it calls are kept as the person confirmed them, with the state one run hands the next. A run that
   finished says whether it stayed quiet, is waking its harness, or woke it. A wake starts in the folder
   the harness named when it proposed the script, and changes files there only when the person allowed it. */
import type { MigrationStep } from "./migrations.js";
export const migrationV122: MigrationStep = { version: 122, statements: [
  "ALTER TABLE schedules ADD COLUMN script_code TEXT CHECK (script_code IS NULL OR length(script_code) BETWEEN 1 AND 16384)",
  "ALTER TABLE schedules ADD COLUMN script_tools TEXT CHECK (script_tools IS NULL OR length(script_tools) <= 16384)",
  "ALTER TABLE schedules ADD COLUMN state_json TEXT CHECK (state_json IS NULL OR length(state_json) <= 16384)",
  "ALTER TABLE schedules ADD COLUMN wake_folder TEXT CHECK (wake_folder IS NULL OR length(wake_folder) BETWEEN 1 AND 4096)",
  "ALTER TABLE schedules ADD COLUMN wake_writes INTEGER NOT NULL DEFAULT 0 CHECK (wake_writes IN (0, 1))",
  "ALTER TABLE schedule_runs ADD COLUMN outcome TEXT CHECK (outcome IS NULL OR outcome IN ('quiet', 'waking', 'woke'))",
] };
