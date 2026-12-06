/* Schema v123: the dashboard on the local network. One row for the switch and its port, and one row per paired device. */
import type { MigrationStep } from "./migrations.js";

/* One row. Off until the owner turns it on in the Connect window. */
export const lanDashboardColumns = ["settings_id", "on_flag", "port", "set_at"] as const;
const lanDashboard = `CREATE TABLE lan_dashboard (
  settings_id INTEGER PRIMARY KEY CHECK (settings_id = 1),
  on_flag     INTEGER NOT NULL CHECK (on_flag IN (0, 1)),
  port        INTEGER CHECK (port IS NULL OR port BETWEEN 1 AND 65535),
  set_at      TEXT NOT NULL CHECK (length(set_at) <= 64)
) STRICT`;

/* A device that redeemed a pairing code. Only the digest of its secret is kept. Removing a device deletes its row. */
export const lanDevicesColumns = ["device_id", "name", "secret_sha256", "paired_at", "last_seen_at"] as const;
const lanDevices = `CREATE TABLE lan_devices (
  device_id     TEXT PRIMARY KEY CHECK (length(device_id) BETWEEN 8 AND 64),
  name          TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  secret_sha256 TEXT NOT NULL UNIQUE CHECK (length(secret_sha256) = 64),
  paired_at     TEXT NOT NULL CHECK (length(paired_at) <= 64),
  last_seen_at  TEXT NOT NULL CHECK (length(last_seen_at) <= 64)
) STRICT`;

export const migrationV123: MigrationStep = { version: 123, statements: [lanDashboard, lanDevices, "INSERT INTO lan_dashboard (settings_id, on_flag, set_at) VALUES (1, 0, '1970-01-01T00:00:00.000Z')"] };
