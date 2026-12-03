/* Schema v89: where the person answered an approval, when it was not the approval card in the window. */
import type { MigrationStep } from "./migrations.js";

/* One answer given from a macOS notification. A call with no row here was answered on its card, or not by the person. */
export const approvalAnswersTable = `CREATE TABLE approval_answers (
  invocation_id TEXT PRIMARY KEY CHECK (length(invocation_id) BETWEEN 1 AND 128),
  via           TEXT NOT NULL CHECK (via IN ('notification')),
  answered_at   TEXT NOT NULL CHECK (length(answered_at) <= 64)
) STRICT`;

export const approvalAnswersColumns = ["invocation_id", "via", "answered_at"] as const;

export const migrationV89: MigrationStep = { version: 89, statements: [approvalAnswersTable] };
