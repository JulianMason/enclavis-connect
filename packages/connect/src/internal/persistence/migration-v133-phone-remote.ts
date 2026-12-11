/* Schema v133: the phone remote. Which paired devices are phones, the switch, and the record of every phone action. */
import type { MigrationStep } from "./migrations.js";
import { pairedDevicesV119Columns } from "./migration-v119-governance.js";

export const pairedDevicesV133Columns = [...pairedDevicesV119Columns, "kind"] as const;

/* One row. Off until the owner turns it on in the Connect window. */
export const phoneRemoteColumns = ["settings_id", "on_flag", "set_at"] as const;
const phoneRemote = `CREATE TABLE phone_remote (
  settings_id INTEGER PRIMARY KEY CHECK (settings_id = 1),
  on_flag     INTEGER NOT NULL CHECK (on_flag IN (0, 1)),
  set_at      TEXT NOT NULL CHECK (length(set_at) <= 64)
) STRICT`;

/* Two rows per phone request: asked before the Mac acts, answered after. Never the body, only its digest and length. */
export const phoneActionsColumns = ["seq", "at", "device_id", "stage", "operation", "target", "body_sha256", "body_bytes", "status"] as const;
const phoneActions = `CREATE TABLE phone_actions (
  seq         INTEGER PRIMARY KEY,
  at          TEXT NOT NULL CHECK (length(at) <= 64),
  device_id   TEXT NOT NULL CHECK (length(device_id) BETWEEN 1 AND 64),
  stage       TEXT NOT NULL CHECK (stage IN ('asked', 'answered')),
  operation   TEXT NOT NULL CHECK (length(operation) BETWEEN 1 AND 128),
  target      TEXT NOT NULL CHECK (length(target) <= 512),
  body_sha256 TEXT NOT NULL CHECK (length(body_sha256) = 64),
  body_bytes  INTEGER NOT NULL CHECK (body_bytes >= 0),
  status      INTEGER CHECK (status IS NULL OR status BETWEEN 100 AND 599)
) STRICT`;

export const phoneActionsNoUpdateTrigger = "CREATE TRIGGER phone_actions_no_update BEFORE UPDATE ON phone_actions BEGIN SELECT RAISE(ABORT, 'phone actions are append only'); END";
export const phoneActionsNoDeleteTrigger = "CREATE TRIGGER phone_actions_no_delete BEFORE DELETE ON phone_actions BEGIN SELECT RAISE(ABORT, 'phone actions are append only'); END";

export const migrationV133: MigrationStep = {
  version: 133,
  statements: [
    "ALTER TABLE paired_devices ADD COLUMN kind TEXT NOT NULL DEFAULT 'device' CHECK (kind IN ('device', 'phone'))",
    phoneRemote,
    "INSERT INTO phone_remote (settings_id, on_flag, set_at) VALUES (1, 0, '1970-01-01T00:00:00.000Z')",
    phoneActions,
    phoneActionsNoUpdateTrigger,
    phoneActionsNoDeleteTrigger,
  ],
};
