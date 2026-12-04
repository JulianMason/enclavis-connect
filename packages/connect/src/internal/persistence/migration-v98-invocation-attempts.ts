/* Schema v98: the figures usage counts for each model attempt, read out of the
   attempt JSON once, when the attempt is written, so no usage read parses JSON.
   Two triggers on invocations rewrite an invocation's rows inside the same
   statement that writes its model_attempts_json, so the rows cannot drift from
   the JSON they come from. The backfill and the triggers share one SELECT.
   Only attempts usage can read are kept: an attempt without its number,
   connection, generation, model or admission time is left out, as usage
   always left it out. An invocation whose attempts are not all kept is named
   in invocation_attempts_unreadable, so usage can say its totals may be low. */
import type { MigrationStep } from "./migrations.js";
export const attemptNumber = (path: string): string => `CASE WHEN json_type(attempt.value, '${path}') IN ('integer', 'real') AND attempt.value ->> '${path}' >= 0 THEN attempt.value ->> '${path}' END`;
const attemptMillis = (from: string, to: string): string => `CASE WHEN json_type(attempt.value, '${to}') = 'text' THEN nullif(max(-1, CAST(round((julianday(attempt.value ->> '${to}') - julianday(attempt.value ->> '${from}')) * 86400000) AS INTEGER)), -1) END`;
const ownFailure = (part: "reason" | "message"): string => `CASE WHEN json_type(attempt.value, '$.failure.${part}') = 'text' THEN attempt.value ->> '$.failure.${part}' END`;
const attemptsOf = (row: string): string => `json_each(CASE WHEN json_valid(${row}.model_attempts_json) AND json_type(${row}.model_attempts_json) = 'array' THEN ${row}.model_attempts_json ELSE '[]' END) AS attempt`;
const readable = `CASE WHEN attempt.type = 'object' THEN json_type(attempt.value, '$.attempt') = 'integer' AND json_type(attempt.value, '$.connectionId') = 'text' AND json_type(attempt.value, '$.connectionGeneration') = 'integer'
    AND json_type(attempt.value, '$.upstreamModelId') = 'text' AND json_type(attempt.value, '$.admittedAt') = 'text' ELSE 0 END`;
const attemptRows = (row: string, from: string, extra = ""): string => `SELECT ${row}.invocation_id, CAST(attempt.key AS INTEGER), CAST(attempt.key AS INTEGER) = json_array_length(${row}.model_attempts_json) - 1,
    attempt.value ->> '$.attempt', attempt.value ->> '$.connectionId', attempt.value ->> '$.connectionGeneration', attempt.value ->> '$.upstreamModelId', attempt.value ->> '$.admittedAt',
    attempt.value ->> '$.status', attempt.value ->> '$.terminalClass',
    ${attemptNumber("$.usage.inputTokens")}, ${attemptNumber("$.usage.outputTokens")},
    coalesce(${attemptNumber("$.usage.totalTokens")}, CASE WHEN ${attemptNumber("$.usage.inputTokens")} IS NOT NULL OR ${attemptNumber("$.usage.outputTokens")} IS NOT NULL THEN coalesce(${attemptNumber("$.usage.inputTokens")}, 0) + coalesce(${attemptNumber("$.usage.outputTokens")}, 0) END),
    ${attemptNumber("$.usage.cacheReadTokens")}, ${attemptNumber("$.usage.cacheWriteTokens")}, ${attemptNumber("$.usage.reasoningTokens")}, ${attemptNumber("$.usage.costUsd")},
    ${attemptMillis("$.admittedAt", "$.settledAt")}, ${attemptMillis("$.admittedAt", "$.outputStartedAt")}, ${ownFailure("reason")}, ${ownFailure("message")}${extra}
  FROM ${from}${attemptsOf(row)} WHERE ${readable}`;
const unreadable = (row: string): string => `NOT json_valid(${row}.model_attempts_json) OR json_type(${row}.model_attempts_json) <> 'array' OR EXISTS (SELECT 1 FROM ${attemptsOf(row)} WHERE NOT coalesce(${readable}, 0))`;

/** The triggers that write each attempt's row; a later schema appends its own figures to the row as extra. */
export const attemptsInsertTrigger = (extra: string): string => `CREATE TRIGGER invocation_attempts_insert AFTER INSERT ON invocations FOR EACH ROW BEGIN
  INSERT INTO invocation_attempts ${attemptRows("NEW", "", extra)};
  INSERT INTO invocation_attempts_unreadable SELECT NEW.invocation_id WHERE ${unreadable("NEW")};
END`;
export const attemptsUpdateTrigger = (extra: string): string => `CREATE TRIGGER invocation_attempts_update AFTER UPDATE OF model_attempts_json ON invocations FOR EACH ROW BEGIN
  DELETE FROM invocation_attempts WHERE invocation_id = NEW.invocation_id;
  DELETE FROM invocation_attempts_unreadable WHERE invocation_id = NEW.invocation_id;
  INSERT INTO invocation_attempts ${attemptRows("NEW", "", extra)};
  INSERT INTO invocation_attempts_unreadable SELECT NEW.invocation_id WHERE ${unreadable("NEW")};
END`;
export const invocationAttemptsInsertTrigger = attemptsInsertTrigger("");
export const invocationAttemptsUpdateTrigger = attemptsUpdateTrigger("");

/* Numbers and the status keep the JSON's own type (ANY), so a sum or a comparison reads exactly as it did from the JSON. */
export const invocationAttemptsV98 = [
  `CREATE TABLE invocation_attempts (
  invocation_id         TEXT    NOT NULL REFERENCES invocations (invocation_id) ON DELETE CASCADE,
  position              INTEGER NOT NULL,
  final                 INTEGER NOT NULL,
  attempt               ANY     NOT NULL,
  connection_id         TEXT    NOT NULL,
  connection_generation ANY     NOT NULL,
  upstream_model_id     TEXT    NOT NULL,
  admitted_at           TEXT    NOT NULL,
  status                ANY,
  terminal_class        ANY,
  input_tokens          ANY,
  output_tokens         ANY,
  total_tokens          ANY,
  cache_read_tokens     ANY,
  cache_write_tokens    ANY,
  reasoning_tokens      ANY,
  cost_usd              ANY,
  reply_ms              INTEGER,
  first_reply_ms        INTEGER,
  failure_reason        TEXT,
  failure_message       TEXT,
  PRIMARY KEY (invocation_id, position)
) STRICT`,
  "CREATE TABLE invocation_attempts_unreadable (invocation_id TEXT PRIMARY KEY REFERENCES invocations (invocation_id) ON DELETE CASCADE) STRICT",
  invocationAttemptsInsertTrigger,
  invocationAttemptsUpdateTrigger,
  `INSERT INTO invocation_attempts ${attemptRows("invocation", "invocations AS invocation, ")}`,
  `INSERT INTO invocation_attempts_unreadable SELECT invocation.invocation_id FROM invocations AS invocation WHERE ${unreadable("invocation")}`,
] as const;

export const invocationAttemptsColumns = ["invocation_id", "position", "final", "attempt", "connection_id", "connection_generation", "upstream_model_id", "admitted_at", "status", "terminal_class", "input_tokens", "output_tokens", "total_tokens", "cache_read_tokens", "cache_write_tokens", "reasoning_tokens", "cost_usd", "reply_ms", "first_reply_ms", "failure_reason", "failure_message"] as const;

export const migrationV98: MigrationStep = { version: 98, statements: [...invocationAttemptsV98] };
