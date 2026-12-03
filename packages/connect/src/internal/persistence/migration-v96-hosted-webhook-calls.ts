/* Schema v96: a call Enclavis forwarded may carry up to 1 MiB, so a waiting call holds up to 1 MiB of input. SQLite cannot change a CHECK in place, so the table is made again with the same rows. */
import type { MigrationStep } from "./migrations.js";
export const webhookCallsV96 = [
  `CREATE TABLE webhook_calls_v96 (
  schedule_id  TEXT NOT NULL CHECK (length(schedule_id) BETWEEN 1 AND 64),
  delivery_id  TEXT NOT NULL CHECK (length(delivery_id) BETWEEN 1 AND 128),
  input_json   TEXT NOT NULL CHECK (length(CAST(input_json AS BLOB)) <= 1048576 AND json_valid(input_json) AND json_type(input_json) = 'object'),
  received_at  TEXT NOT NULL CHECK (length(received_at) <= 64),
  run_id       INTEGER CHECK (run_id IS NULL OR run_id >= 1),
  PRIMARY KEY (schedule_id, delivery_id)
) STRICT`,
  "INSERT INTO webhook_calls_v96 SELECT schedule_id, delivery_id, input_json, received_at, run_id FROM webhook_calls",
  "DROP TABLE webhook_calls",
  "ALTER TABLE webhook_calls_v96 RENAME TO webhook_calls",
] as const;

export const migrationV96: MigrationStep = { version: 96, statements: [...webhookCallsV96] };
