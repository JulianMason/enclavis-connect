/* Schema v117: projects. A project is a folder on this Mac the person registered. An item with
   no scope rows is available everywhere, as every item was before; scope rows name the only
   projects it is available in. Scope rows outlive their project, so removing a project leaves
   its items available nowhere until the person changes them. A choice picks one connection to
   a source inside one project and hides the others to that source there. */
import type { MigrationStep } from "./migrations.js";
export const projectsColumns = ["project_id", "name", "folder", "created_at", "updated_at"] as const;
export const projectScopesColumns = ["item_kind", "item_id", "project_id"] as const;
export const projectChoicesColumns = ["project_id", "protocol", "source", "connection_id"] as const;
export const migrationV117: MigrationStep = {
  version: 117,
  statements: [
    `CREATE TABLE projects (
      project_id TEXT NOT NULL PRIMARY KEY CHECK (length(project_id) BETWEEN 1 AND 64),
      name TEXT NOT NULL UNIQUE CHECK (length(name) BETWEEN 1 AND 128),
      folder TEXT NOT NULL UNIQUE CHECK (length(folder) BETWEEN 1 AND 4096),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT`,
    `CREATE TABLE project_scopes (
      item_kind TEXT NOT NULL CHECK (item_kind IN ('skill', 'connection', 'built_tool')),
      item_id TEXT NOT NULL CHECK (length(item_id) BETWEEN 1 AND 1024),
      project_id TEXT NOT NULL CHECK (length(project_id) BETWEEN 1 AND 64),
      PRIMARY KEY (item_kind, item_id, project_id)
    ) STRICT`,
    `CREATE TABLE project_connection_choices (
      project_id TEXT NOT NULL CHECK (length(project_id) BETWEEN 1 AND 64),
      protocol TEXT NOT NULL CHECK (length(protocol) BETWEEN 1 AND 64),
      source TEXT NOT NULL CHECK (length(source) BETWEEN 1 AND 2048),
      connection_id TEXT NOT NULL CHECK (length(connection_id) BETWEEN 1 AND 128),
      PRIMARY KEY (project_id, protocol, source)
    ) STRICT`,
  ],
};
