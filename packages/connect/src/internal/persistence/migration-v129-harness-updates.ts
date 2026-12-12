/* Schema v129: harness updates. One row for the switch, and one row for each update Connect made or tried. */
import type { MigrationStep } from "./migrations.js";

/* One row. On until the owner turns it off in Settings. */
export const harnessUpdatesColumns = ["settings_id", "on_flag", "set_at"] as const;
const harnessUpdates = `CREATE TABLE harness_updates (
  settings_id INTEGER PRIMARY KEY CHECK (settings_id = 1),
  on_flag     INTEGER NOT NULL CHECK (on_flag IN (0, 1)),
  set_at      TEXT NOT NULL CHECK (length(set_at) <= 64)
) STRICT`;

/* What Connect did to a harness on its own, in the words Activity shows. */
export const harnessUpdateEventsColumns = ["seq", "at", "agent_id", "from_version", "to_version", "outcome", "said"] as const;
const harnessUpdateEvents = `CREATE TABLE harness_update_events (
  seq          INTEGER PRIMARY KEY,
  at           TEXT NOT NULL CHECK (length(at) <= 64),
  agent_id     TEXT NOT NULL CHECK (length(agent_id) BETWEEN 1 AND 64),
  from_version TEXT NOT NULL CHECK (length(from_version) BETWEEN 1 AND 64),
  to_version   TEXT NOT NULL CHECK (length(to_version) BETWEEN 1 AND 64),
  outcome      TEXT NOT NULL CHECK (outcome IN ('updated', 'failed')),
  said         TEXT NOT NULL CHECK (length(said) BETWEEN 1 AND 1024)
) STRICT`;

export const migrationV129: MigrationStep = { version: 129, statements: [harnessUpdates, harnessUpdateEvents, "INSERT INTO harness_updates (settings_id, on_flag, set_at) VALUES (1, 1, '1970-01-01T00:00:00.000Z')"] };
