/* Schema v88: events a built tool sends, harness subscriptions to signed events, and named tokens a person makes for one harness. */
import type { MigrationStep } from "./migrations.js";

/* One event a built tool sent from a run that finished, or one Connect noted itself (connect.run.finished and the like). seq orders them; event_id is the replay guard; agent_id is the harness the run was for. */
export const toolEventsTable = `CREATE TABLE tool_events (
  seq          INTEGER PRIMARY KEY,
  event_id     TEXT NOT NULL UNIQUE CHECK (length(event_id) BETWEEN 1 AND 128),
  tool_name    TEXT NOT NULL CHECK (length(tool_name) BETWEEN 1 AND 64),
  name         TEXT NOT NULL CHECK (length(name) BETWEEN 3 AND 160),
  data_json    TEXT NOT NULL CHECK (length(data_json) <= 262144 AND json_valid(data_json)),
  invocation_id TEXT CHECK (invocation_id IS NULL OR length(invocation_id) <= 128),
  agent_id     TEXT CHECK (agent_id IS NULL OR length(agent_id) BETWEEN 1 AND 128),
  occurred_at  TEXT NOT NULL CHECK (length(occurred_at) <= 64)
) STRICT`;
export const toolEventsByTool = "CREATE INDEX tool_events_by_tool ON tool_events (tool_name, name)";

/* A harness's subscription is an event address that names its harness and ends; the person's own addresses keep both empty. */
export const eventHooksAgentColumn = "ALTER TABLE event_hooks ADD COLUMN agent_id TEXT CHECK (agent_id IS NULL OR length(agent_id) BETWEEN 1 AND 128)";
export const eventHooksExpiresColumn = "ALTER TABLE event_hooks ADD COLUMN expires_at TEXT CHECK (expires_at IS NULL OR length(expires_at) <= 64)";

/* A tool's event may carry up to 256 KiB and a longer name, so the delivery table is made again with the same rows. */
export const eventDeliveriesTableV88 = `CREATE TABLE event_deliveries_v88 (
  delivery_id     INTEGER PRIMARY KEY,
  hook_id         TEXT NOT NULL CHECK (length(hook_id) BETWEEN 1 AND 64),
  event_id        TEXT NOT NULL CHECK (length(event_id) BETWEEN 1 AND 128),
  name            TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 160),
  body            TEXT NOT NULL CHECK (length(body) <= 300000 AND json_valid(body)),
  status          TEXT NOT NULL CHECK (status IN ('waiting', 'delivered', 'failed')),
  attempts        INTEGER NOT NULL CHECK (attempts BETWEEN 0 AND 100),
  next_try_at     TEXT CHECK (next_try_at IS NULL OR length(next_try_at) <= 64),
  response_status INTEGER CHECK (response_status IS NULL OR response_status BETWEEN 0 AND 999),
  error           TEXT CHECK (error IS NULL OR length(error) <= 600),
  created_at      TEXT NOT NULL CHECK (length(created_at) <= 64),
  updated_at      TEXT NOT NULL CHECK (length(updated_at) <= 64),
  UNIQUE (hook_id, event_id)
) STRICT`;
export const copyEventDeliveries = "INSERT INTO event_deliveries_v88 SELECT delivery_id, hook_id, event_id, name, body, status, attempts, next_try_at, response_status, error, created_at, updated_at FROM event_deliveries";
export const dropEventDeliveries = "DROP TABLE event_deliveries";
export const renameEventDeliveries = "ALTER TABLE event_deliveries_v88 RENAME TO event_deliveries";

/* A token the person made for one harness. Only its SHA-256 is kept; the token itself was shown once. No end time means it lasts until revoked. */
export const harnessTokensTable = `CREATE TABLE harness_tokens (
  token_id     TEXT PRIMARY KEY CHECK (length(token_id) BETWEEN 1 AND 64),
  agent_id     TEXT NOT NULL CHECK (length(agent_id) BETWEEN 1 AND 128),
  name         TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  token_sha256 TEXT NOT NULL UNIQUE CHECK (length(token_sha256) = 64),
  created_at   TEXT NOT NULL CHECK (length(created_at) <= 64),
  expires_at   TEXT CHECK (expires_at IS NULL OR length(expires_at) <= 64),
  last_used_at TEXT CHECK (last_used_at IS NULL OR length(last_used_at) <= 64),
  revoked_at   TEXT CHECK (revoked_at IS NULL OR length(revoked_at) <= 64)
) STRICT`;

export const toolEventsColumns = ["seq", "event_id", "tool_name", "name", "data_json", "invocation_id", "agent_id", "occurred_at"] as const;
export const eventHooksColumnsV88 = ["hook_id", "address", "events_json", "status", "created_at", "updated_at", "agent_id", "expires_at"] as const;
export const harnessTokensColumns = ["token_id", "agent_id", "name", "token_sha256", "created_at", "expires_at", "last_used_at", "revoked_at"] as const;
export const toolEventsIndexExpectation = { name: "tool_events_by_tool", table: "tool_events", columns: ["tool_name", "name"], unique: false, where: undefined } as const;

export const migrationV88: MigrationStep = { version: 88, statements: [toolEventsTable, toolEventsByTool, eventHooksAgentColumn, eventHooksExpiresColumn, eventDeliveriesTableV88, copyEventDeliveries, dropEventDeliveries, renameEventDeliveries, harnessTokensTable] };
