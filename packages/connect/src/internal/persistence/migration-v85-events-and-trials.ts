/* Schema v85: trial runs of a version waiting for review, webhook calls that start a schedule, addresses that receive signed events and each delivery to them, what the person tells agents about a connection, and the person's trust choices, which now also keep Hold before sending. *

/* A trial the person started from the review sheet. The window writes the row before the call, so a harness cannot pass its own call off as a trial. */
import type { MigrationStep } from "./migrations.js";
export const trialRunsTable = `CREATE TABLE trial_runs (
  client_request_id TEXT PRIMARY KEY CHECK (length(client_request_id) BETWEEN 1 AND 128),
  attachment_id     TEXT NOT NULL CHECK (length(attachment_id) BETWEEN 1 AND 256),
  tool_name         TEXT NOT NULL CHECK (length(tool_name) BETWEEN 1 AND 64),
  version           INTEGER NOT NULL CHECK (version >= 1),
  invocation_id     TEXT CHECK (invocation_id IS NULL OR length(invocation_id) <= 128),
  started_at        TEXT NOT NULL CHECK (length(started_at) <= 64)
) STRICT`;

/* Each signed webhook call a trigger accepted. The delivery id is the replay guard: the same id is never run twice. */
export const webhookCallsTable = `CREATE TABLE webhook_calls (
  schedule_id  TEXT NOT NULL CHECK (length(schedule_id) BETWEEN 1 AND 64),
  delivery_id  TEXT NOT NULL CHECK (length(delivery_id) BETWEEN 1 AND 128),
  input_json   TEXT NOT NULL CHECK (length(input_json) <= 65536 AND json_valid(input_json) AND json_type(input_json) = 'object'),
  received_at  TEXT NOT NULL CHECK (length(received_at) <= 64),
  run_id       INTEGER CHECK (run_id IS NULL OR run_id >= 1),
  PRIMARY KEY (schedule_id, delivery_id)
) STRICT`;

/* An address the person added to receive signed events. Its signing secret is in the credential store, never here. */
export const eventHooksTable = `CREATE TABLE event_hooks (
  hook_id     TEXT PRIMARY KEY CHECK (length(hook_id) BETWEEN 1 AND 64),
  address     TEXT NOT NULL CHECK (length(address) BETWEEN 1 AND 2048),
  events_json TEXT NOT NULL CHECK (length(events_json) <= 1024 AND json_valid(events_json) AND json_type(events_json) = 'array'),
  status      TEXT NOT NULL CHECK (status IN ('on', 'paused', 'removed')),
  created_at  TEXT NOT NULL CHECK (length(created_at) <= 64),
  updated_at  TEXT NOT NULL CHECK (length(updated_at) <= 64)
) STRICT`;

/* One event sent, or still to send, to one address. A failed try waits with backoff and is tried again until it is delivered or gives up. */
export const eventDeliveriesTable = `CREATE TABLE event_deliveries (
  delivery_id     INTEGER PRIMARY KEY,
  hook_id         TEXT NOT NULL CHECK (length(hook_id) BETWEEN 1 AND 64),
  event_id        TEXT NOT NULL CHECK (length(event_id) BETWEEN 1 AND 64),
  name            TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  body            TEXT NOT NULL CHECK (length(body) <= 16384 AND json_valid(body)),
  status          TEXT NOT NULL CHECK (status IN ('waiting', 'delivered', 'failed')),
  attempts        INTEGER NOT NULL CHECK (attempts BETWEEN 0 AND 100),
  next_try_at     TEXT CHECK (next_try_at IS NULL OR length(next_try_at) <= 64),
  response_status INTEGER CHECK (response_status IS NULL OR response_status BETWEEN 0 AND 999),
  error           TEXT CHECK (error IS NULL OR length(error) <= 600),
  created_at      TEXT NOT NULL CHECK (length(created_at) <= 64),
  updated_at      TEXT NOT NULL CHECK (length(updated_at) <= 64),
  UNIQUE (hook_id, event_id)
) STRICT`;

/* A line the person wrote for agents about one connection, shown with its tools in search. */
export const connectionNotesTable = `CREATE TABLE connection_notes (
  connection_id TEXT PRIMARY KEY CHECK (length(connection_id) BETWEEN 1 AND 256),
  description   TEXT NOT NULL CHECK (length(description) BETWEEN 1 AND 300),
  updated_at    TEXT NOT NULL CHECK (length(updated_at) <= 64)
) STRICT`;

/* One trust choice at one level: home, a harness, a connection or a schedule. A harness's own setting, as Connect read it, is a row of its own beside the person's, so the person's never gets overwritten. */
export const trustSettingsTable = `CREATE TABLE trust_settings (
  scope      TEXT NOT NULL CHECK (scope = 'home' OR (length(scope) BETWEEN 6 AND 300 AND (scope LIKE 'harness:%' OR scope LIKE 'connection:%' OR scope LIKE 'schedule:%'))),
  key        TEXT NOT NULL CHECK (length(key) BETWEEN 1 AND 64),
  origin     TEXT NOT NULL CHECK (origin IN ('person', 'harness')),
  value_json TEXT NOT NULL CHECK (length(value_json) <= 64 AND json_valid(value_json)),
  note       TEXT CHECK (note IS NULL OR length(note) <= 300),
  updated_at TEXT NOT NULL CHECK (length(updated_at) <= 64),
  PRIMARY KEY (scope, key, origin)
) STRICT`;

/* Each change to a trust choice, for Activity: the person's, a preset's, or a harness's own setting Connect followed. */
export const trustChangesTable = `CREATE TABLE trust_changes (
  seq        INTEGER PRIMARY KEY,
  scope      TEXT NOT NULL CHECK (length(scope) BETWEEN 1 AND 300),
  key        TEXT NOT NULL CHECK (length(key) BETWEEN 1 AND 64),
  value_json TEXT NOT NULL CHECK (length(value_json) <= 64 AND json_valid(value_json)),
  origin     TEXT NOT NULL CHECK (origin IN ('person', 'preset', 'harness')),
  note       TEXT CHECK (note IS NULL OR length(note) <= 300),
  at         TEXT NOT NULL CHECK (length(at) <= 64)
) STRICT`;

/* Hold before sending moved into the trust settings: each connection that held sends keeps holding them, as the person's own choice for that connection. */
export const holdSendsIntoTrust = "INSERT INTO trust_settings (scope, key, origin, value_json, note, updated_at) SELECT 'connection:' || connection_id, 'hold_sends', 'person', 'true', NULL, set_at FROM connections_holding_sends";
export const dropConnectionsHoldingSends = "DROP TABLE connections_holding_sends";

export const trustSettingsColumns = ["scope", "key", "origin", "value_json", "note", "updated_at"] as const;
export const trustChangesColumns = ["seq", "scope", "key", "value_json", "origin", "note", "at"] as const;
export const connectionNotesColumns = ["connection_id", "description", "updated_at"] as const;
export const trialRunsColumns = ["client_request_id", "attachment_id", "tool_name", "version", "invocation_id", "started_at"] as const;
export const webhookCallsColumns = ["schedule_id", "delivery_id", "input_json", "received_at", "run_id"] as const;
export const eventHooksColumns = ["hook_id", "address", "events_json", "status", "created_at", "updated_at"] as const;
export const eventDeliveriesColumns = ["delivery_id", "hook_id", "event_id", "name", "body", "status", "attempts", "next_try_at", "response_status", "error", "created_at", "updated_at"] as const;

export const migrationV85: MigrationStep = { version: 85, statements: [trialRunsTable, webhookCallsTable, eventHooksTable, eventDeliveriesTable, connectionNotesTable, trustSettingsTable, trustChangesTable, holdSendsIntoTrust, dropConnectionsHoldingSends] };
