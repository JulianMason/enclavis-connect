/* Schema v97: a stored request body lives beside its invocation, so reading invocation rows never pages through up to 1 MiB of request each. SQLite rewrites the invocations table to drop the column; owner-database-compaction.ts gives the freed pages back to disk during the next start. */
import type { MigrationStep } from "./migrations.js";
export const invocationRequestsV97 = [
  `CREATE TABLE invocation_requests (
  invocation_id  TEXT NOT NULL PRIMARY KEY REFERENCES invocations (invocation_id),
  request_inline TEXT NOT NULL CHECK (length(CAST(request_inline AS BLOB)) <= 1048576)
) STRICT`,
  "INSERT INTO invocation_requests SELECT invocation_id, request_inline FROM invocations WHERE request_inline IS NOT NULL",
  "ALTER TABLE invocations DROP COLUMN request_inline",
] as const;

export const invocationRequestsColumns = ["invocation_id", "request_inline"] as const;

export const migrationV97: MigrationStep = { version: 97, statements: [...invocationRequestsV97] };
