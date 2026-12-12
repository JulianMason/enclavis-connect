/* Schema v134: a harness's own ask that the owner's trust setting allowed, with no card, is noted
   beside the answers given outside the Connect window, so Activity says it was allowed by the setting. */
import type { MigrationStep } from "./migrations.js";

export const migrationV134: MigrationStep = { version: 134, statements: [
  `CREATE TABLE approval_answers_v134 (
    invocation_id TEXT PRIMARY KEY CHECK (length(invocation_id) BETWEEN 1 AND 128),
    via           TEXT NOT NULL CHECK (via IN ('notification', 'harness', 'model', 'press', 'setting')),
    answered_at   TEXT NOT NULL CHECK (length(answered_at) <= 64)
  ) STRICT`,
  "INSERT INTO approval_answers_v134 (invocation_id, via, answered_at) SELECT invocation_id, via, answered_at FROM approval_answers",
  "DROP TABLE approval_answers",
  "ALTER TABLE approval_answers_v134 RENAME TO approval_answers",
] };
