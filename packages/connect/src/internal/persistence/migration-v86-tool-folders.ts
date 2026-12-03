/* Schema v86: a built tool is a folder. Each version keeps main.js as its source and every other file beside it, with the message it was saved with; a trial row also says when the person ran a live tool by hand. */
import type { MigrationStep } from "./migrations.js";
import { builtToolLiveIndex } from "./migration-v83-built-tools.js";

/* Size is the Trust page's limit, checked when a version is saved. These caps only stop a row no limit could allow. */
export const builtToolVersionsTableV86 = `CREATE TABLE built_tool_versions_v86 (
  name             TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  version          INTEGER NOT NULL CHECK (version >= 1),
  description      TEXT NOT NULL CHECK (length(description) BETWEEN 1 AND 200),
  input_schema     TEXT NOT NULL CHECK (length(input_schema) <= 65536 AND json_valid(input_schema) AND json_type(input_schema) = 'object'),
  source           TEXT NOT NULL CHECK (length(CAST(source AS BLOB)) BETWEEN 1 AND 8388608),
  source_sha256    TEXT NOT NULL CHECK (length(source_sha256) = 64),
  hosts_json       TEXT NOT NULL CHECK (length(hosts_json) <= 65536 AND json_valid(hosts_json) AND json_type(hosts_json) = 'array'),
  connections_json TEXT NOT NULL CHECK (length(connections_json) <= 65536 AND json_valid(connections_json) AND json_type(connections_json) = 'array'),
  class            TEXT NOT NULL CHECK (class IN ('read', 'write')),
  proposer_agent   TEXT NOT NULL CHECK (length(proposer_agent) BETWEEN 1 AND 256),
  status           TEXT NOT NULL CHECK (status IN ('proposed', 'live', 'declined', 'retired')),
  proposed_at      TEXT NOT NULL CHECK (length(proposed_at) <= 64),
  decided_at       TEXT CHECK (decided_at IS NULL OR length(decided_at) <= 64),
  files_json       TEXT NOT NULL CHECK (length(CAST(files_json AS BLOB)) <= 25165824 AND json_valid(files_json) AND json_type(files_json) = 'object'),
  message          TEXT CHECK (message IS NULL OR length(message) BETWEEN 1 AND 500),
  PRIMARY KEY (name, version)
) STRICT`;
export const copyBuiltToolVersions = "INSERT INTO built_tool_versions_v86 SELECT name, version, description, input_schema, source, source_sha256, hosts_json, connections_json, class, proposer_agent, status, proposed_at, decided_at, '{}', NULL FROM built_tool_versions";
export const dropBuiltToolVersions = "DROP TABLE built_tool_versions";
export const renameBuiltToolVersions = "ALTER TABLE built_tool_versions_v86 RENAME TO built_tool_versions";
export const trialKindColumn = "ALTER TABLE trial_runs ADD COLUMN kind TEXT NOT NULL DEFAULT 'trial' CHECK (kind IN ('trial', 'hand'))";

export const builtToolVersionsColumnsV86 = ["name", "version", "description", "input_schema", "source", "source_sha256", "hosts_json", "connections_json", "class", "proposer_agent", "status", "proposed_at", "decided_at", "files_json", "message"] as const;
export const trialRunsColumnsV86 = ["client_request_id", "attachment_id", "tool_name", "version", "invocation_id", "started_at", "kind"] as const;

export const migrationV86: MigrationStep = { version: 86, statements: [builtToolVersionsTableV86, copyBuiltToolVersions, dropBuiltToolVersions, renameBuiltToolVersions, builtToolLiveIndex, trialKindColumn] };
