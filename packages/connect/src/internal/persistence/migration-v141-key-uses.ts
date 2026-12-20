/* Schema v141: each use of a key or a leased token from Enclavis, append only like phone_actions. Never a value. */
import type { MigrationStep } from "./migrations.js";

export const keyUsesColumns = ["seq", "at", "connection_id", "service", "said", "who", "action", "status"] as const;
const keyUses = `CREATE TABLE key_uses (
  seq           INTEGER PRIMARY KEY,
  at            TEXT NOT NULL CHECK (length(at) <= 64),
  connection_id TEXT NOT NULL CHECK (length(connection_id) BETWEEN 1 AND 128),
  service       TEXT NOT NULL CHECK (length(service) BETWEEN 1 AND 64),
  said          TEXT NOT NULL CHECK (length(said) BETWEEN 1 AND 300),
  who           TEXT NOT NULL CHECK (length(who) BETWEEN 1 AND 200),
  action        TEXT NOT NULL CHECK (length(action) BETWEEN 1 AND 300),
  status        TEXT NOT NULL CHECK (length(status) BETWEEN 1 AND 64)
) STRICT`;

export const keyUsesTriggers = [
  { name: "key_uses_no_update", table: "key_uses", statement: "CREATE TRIGGER key_uses_no_update BEFORE UPDATE ON key_uses BEGIN SELECT RAISE(ABORT, 'key uses are append only'); END" },
  { name: "key_uses_no_delete", table: "key_uses", statement: "CREATE TRIGGER key_uses_no_delete BEFORE DELETE ON key_uses BEGIN SELECT RAISE(ABORT, 'key uses are append only'); END" },
];

export const migrationV141: MigrationStep = { version: 141, statements: [keyUses, ...keyUsesTriggers.map((trigger) => trigger.statement)] };
