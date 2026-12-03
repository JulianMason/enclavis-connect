/* Schema v90 to v93: a trust setting reset, two invocation columns and a schedule action name. */
import type { MigrationStep } from "./migrations.js";

export const migrationsV90ToV93: readonly MigrationStep[] = [
  // "A yes needs your own click or key" is off unless the person turns it on; a yes kept from when it was on by default goes.
  { version: 90, statements: ["DELETE FROM trust_settings WHERE scope = 'home' AND key = 'press_for_yes' AND value_json = 'true'"] },
  { version: 91, statements: ["ALTER TABLE invocations ADD COLUMN connection_check INTEGER NOT NULL DEFAULT 0 CHECK (connection_check IN (0, 1))"] },
  { version: 92, statements: ["ALTER TABLE invocations ADD COLUMN upstream_ms INTEGER CHECK (upstream_ms IS NULL OR upstream_ms >= 0)"] },
  { version: 93, statements: ["ALTER TABLE schedules ADD COLUMN action_name TEXT CHECK (action_name IS NULL OR length(action_name) BETWEEN 1 AND 64)"] },
];
