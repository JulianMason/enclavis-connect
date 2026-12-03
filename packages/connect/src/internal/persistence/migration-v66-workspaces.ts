/* Schema v66: the workspaces the owner opened in the Harness Orchestration Pane, so one can be resumed. */
import type { MigrationStep } from "./migrations.js";

/** At most this many workspaces are kept; opening one more drops the oldest. */
export const WORKSPACES_KEPT = 30;

export const workspacesTable = `CREATE TABLE workspaces (
  workspace_id    TEXT NOT NULL PRIMARY KEY CHECK (length(workspace_id) BETWEEN 1 AND 64),
  name            TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  folder_path     TEXT NOT NULL CHECK (substr(folder_path, 1, 1) = '/' AND length(folder_path) <= 4096),
  harnesses_json  TEXT NOT NULL CHECK (json_valid(harnesses_json) AND json_type(harnesses_json) = 'array' AND length(harnesses_json) <= 8192),
  herdr_workspace TEXT CHECK (herdr_workspace IS NULL OR length(herdr_workspace) BETWEEN 1 AND 256),
  panes_json      TEXT NOT NULL CHECK (json_valid(panes_json) AND json_type(panes_json) = 'array' AND length(panes_json) <= 16384),
  last_opened_at  TEXT NOT NULL
) STRICT`;

export const workspacesColumns = ["workspace_id", "name", "folder_path", "harnesses_json", "herdr_workspace", "panes_json", "last_opened_at"] as const;

export const migrationV66: MigrationStep = { version: 66, statements: [workspacesTable] };
