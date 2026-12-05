/* Schema v120: governance. Rules on a tool's input, Toolkits whose harness may answer its own
   plain asks, feedback agents leave, skill library events, owner key handovers for shared sets,
   how far a paired device reaches, approvals answered outside the Connect window, and model
   routes and model connections kept to projects. */
import type { MigrationStep } from "./migrations.js";

/* One rule on one tool's input: allow when a field matches a pattern, ask when a number is above a limit, or block a value. */
export const toolInputRulesColumns = ["rule_id", "connection_id", "operation_key", "field", "kind", "value", "created_at"] as const;
/* A Toolkit whose harnesses may answer their own plain asks, which the owner turned on. */
export const toolkitAgentApprovalsColumns = ["toolkit_id", "turned_on_at"] as const;
/* What an agent told the owner about a tool, skill or connection. Kept here only, never sent anywhere. */
export const agentFeedbackColumns = ["feedback_id", "agent_id", "about_kind", "about", "text", "at"] as const;
/* What the owner did to the skill library, with a digest of the skill and never its content. */
export const skillLibraryEventsColumns = ["seq", "kind", "name", "digest", "at"] as const;
/* Each later shared set owner key and the handover the key before it signed. Key one is derived from the reach key and has no row. */
export const setOwnerKeysColumns = ["generation", "owner_key", "handover", "created_at"] as const;
export const pairedDevicesV120Columns = ["device_id", "name", "public_key", "paired_at", "removed_at", "reach"] as const;
export const approvalAnswersV120Columns = ["invocation_id", "via", "answered_at"] as const;
export const projectScopesV120Columns = ["item_kind", "item_id", "project_id"] as const;

export const migrationV120: MigrationStep = {
  version: 120,
  statements: [
    `CREATE TABLE tool_input_rules (
      rule_id TEXT NOT NULL PRIMARY KEY CHECK (length(rule_id) BETWEEN 1 AND 64),
      connection_id TEXT NOT NULL CHECK (length(connection_id) BETWEEN 1 AND 128),
      operation_key TEXT NOT NULL CHECK (length(operation_key) BETWEEN 1 AND 512),
      field TEXT NOT NULL CHECK (length(field) BETWEEN 1 AND 300),
      kind TEXT NOT NULL CHECK (kind IN ('allow_match', 'ask_above', 'block_value')),
      value TEXT NOT NULL CHECK (length(value) BETWEEN 1 AND 300),
      created_at TEXT NOT NULL CHECK (length(created_at) <= 64)
    ) STRICT`,
    `CREATE TABLE toolkit_agent_approvals (
      toolkit_id TEXT NOT NULL PRIMARY KEY CHECK (length(toolkit_id) BETWEEN 1 AND 128),
      turned_on_at TEXT NOT NULL CHECK (length(turned_on_at) <= 64)
    ) STRICT`,
    `CREATE TABLE agent_feedback (
      feedback_id INTEGER PRIMARY KEY,
      agent_id TEXT NOT NULL CHECK (length(agent_id) BETWEEN 1 AND 128),
      about_kind TEXT NOT NULL CHECK (about_kind IN ('tool', 'skill', 'connection')),
      about TEXT NOT NULL CHECK (length(about) BETWEEN 1 AND 200),
      text TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 2000),
      at TEXT NOT NULL CHECK (length(at) <= 64)
    ) STRICT`,
    `CREATE TABLE skill_library_events (
      seq INTEGER PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('source_add', 'install', 'make_live', 'decline', 'update', 'edit', 'roll_back', 'delete', 'source_remove')),
      name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
      digest TEXT CHECK (digest IS NULL OR length(digest) = 64),
      at TEXT NOT NULL CHECK (length(at) <= 64)
    ) STRICT`,
    `CREATE TABLE set_owner_keys (
      generation INTEGER NOT NULL PRIMARY KEY CHECK (generation BETWEEN 2 AND 1000000),
      owner_key TEXT NOT NULL UNIQUE CHECK (length(owner_key) = 43),
      handover TEXT NOT NULL CHECK (length(handover) = 86),
      created_at TEXT NOT NULL CHECK (length(created_at) <= 64)
    ) STRICT`,
    "ALTER TABLE paired_devices ADD COLUMN reach TEXT NOT NULL DEFAULT 'full' CHECK (reach IN ('reads', 'full'))",
    `CREATE TABLE approval_answers_v120 (
      invocation_id TEXT PRIMARY KEY CHECK (length(invocation_id) BETWEEN 1 AND 128),
      via           TEXT NOT NULL CHECK (via IN ('notification', 'harness', 'model')),
      answered_at   TEXT NOT NULL CHECK (length(answered_at) <= 64)
    ) STRICT`,
    "INSERT INTO approval_answers_v120 (invocation_id, via, answered_at) SELECT invocation_id, via, answered_at FROM approval_answers",
    "DROP TABLE approval_answers",
    "ALTER TABLE approval_answers_v120 RENAME TO approval_answers",
    `CREATE TABLE project_scopes_v120 (
      item_kind TEXT NOT NULL CHECK (item_kind IN ('skill', 'connection', 'built_tool', 'model_connection', 'model_route')),
      item_id TEXT NOT NULL CHECK (length(item_id) BETWEEN 1 AND 1024),
      project_id TEXT NOT NULL CHECK (length(project_id) BETWEEN 1 AND 64),
      PRIMARY KEY (item_kind, item_id, project_id)
    ) STRICT`,
    "INSERT INTO project_scopes_v120 (item_kind, item_id, project_id) SELECT item_kind, item_id, project_id FROM project_scopes",
    "DROP TABLE project_scopes",
    "ALTER TABLE project_scopes_v120 RENAME TO project_scopes",
  ],
};
