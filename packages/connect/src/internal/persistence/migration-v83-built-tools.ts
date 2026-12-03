/* Schema v83: tools a harness built for itself, one row per version, and what happened to each. */
import type { MigrationStep } from "./migrations.js";
export const builtToolVersionsTable = `CREATE TABLE built_tool_versions (
  name             TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  version          INTEGER NOT NULL CHECK (version >= 1),
  description      TEXT NOT NULL CHECK (length(description) BETWEEN 1 AND 200),
  input_schema     TEXT NOT NULL CHECK (length(input_schema) <= 65536 AND json_valid(input_schema) AND json_type(input_schema) = 'object'),
  source           TEXT NOT NULL CHECK (length(CAST(source AS BLOB)) BETWEEN 1 AND 32768),
  source_sha256    TEXT NOT NULL CHECK (length(source_sha256) = 64),
  hosts_json       TEXT NOT NULL CHECK (length(hosts_json) <= 65536 AND json_valid(hosts_json) AND json_type(hosts_json) = 'array'),
  connections_json TEXT NOT NULL CHECK (length(connections_json) <= 65536 AND json_valid(connections_json) AND json_type(connections_json) = 'array'),
  class            TEXT NOT NULL CHECK (class IN ('read', 'write')),
  proposer_agent   TEXT NOT NULL CHECK (length(proposer_agent) BETWEEN 1 AND 256),
  status           TEXT NOT NULL CHECK (status IN ('proposed', 'live', 'declined', 'retired')),
  proposed_at      TEXT NOT NULL CHECK (length(proposed_at) <= 64),
  decided_at       TEXT CHECK (decided_at IS NULL OR length(decided_at) <= 64),
  PRIMARY KEY (name, version)
) STRICT`;

/* One live version per tool, so a promotion and a rollback each replace the one before. */
export const builtToolLiveIndex = "CREATE UNIQUE INDEX built_tool_versions_live ON built_tool_versions (name) WHERE status = 'live'";

export const builtToolEventsTable = `CREATE TABLE built_tool_events (
  seq           INTEGER PRIMARY KEY,
  kind          TEXT NOT NULL CHECK (kind IN ('proposed', 'made_live', 'declined', 'rolled_back', 'retired', 'ran', 'allow_ended')),
  name          TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  version       INTEGER NOT NULL CHECK (version >= 1),
  actor         TEXT NOT NULL CHECK (length(actor) BETWEEN 1 AND 256),
  invocation_id TEXT CHECK (invocation_id IS NULL OR length(invocation_id) <= 128),
  at            TEXT NOT NULL CHECK (length(at) <= 64)
) STRICT`;

export const builtToolVersionsColumns = ["name", "version", "description", "input_schema", "source", "source_sha256", "hosts_json", "connections_json", "class", "proposer_agent", "status", "proposed_at", "decided_at"] as const;
export const builtToolEventsColumns = ["seq", "kind", "name", "version", "actor", "invocation_id", "at"] as const;
export const builtToolLiveIndexExpectation = { name: "built_tool_versions_live", table: "built_tool_versions", columns: ["name"], unique: true, where: "status = 'live'" } as const;

export const migrationV83: MigrationStep = { version: 83, statements: [builtToolVersionsTable, builtToolLiveIndex, builtToolEventsTable] };
