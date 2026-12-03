/* Schema v82: which tools of each connection a harness may use, and when it last used one. */
import type { MigrationStep } from "./migrations.js";
export const toolScopesTable = `CREATE TABLE tool_scopes (
  agent_id      TEXT NOT NULL CHECK (length(agent_id) BETWEEN 1 AND 256),
  connection_id TEXT NOT NULL CHECK (length(connection_id) BETWEEN 1 AND 256),
  kind          TEXT NOT NULL CHECK (kind IN ('all', 'read', 'selected')),
  names_json    TEXT NOT NULL CHECK (length(names_json) <= 65536 AND json_valid(names_json) AND json_type(names_json) = 'array'),
  used_at       TEXT NOT NULL CHECK (length(used_at) <= 64),
  PRIMARY KEY (agent_id, connection_id)
) STRICT`;

/* Every harness keeps every tool it has today, and its idle clock starts now. */
export const toolScopesBackfill = `INSERT INTO tool_scopes (agent_id, connection_id, kind, names_json, used_at)
  SELECT DISTINCT attachments.agent_id, tool_connections.connection_id, 'all', '[]', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM attachments CROSS JOIN tool_connections WHERE attachments.lifecycle_state <> 'detached'`;

export const toolScopesColumns = ["agent_id", "connection_id", "kind", "names_json", "used_at"] as const;

export const migrationV82: MigrationStep = { version: 82, statements: [toolScopesTable, toolScopesBackfill] };
