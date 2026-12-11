import type { DatabaseSync } from "node:sqlite";
import type { MemoryReadV1 } from "../../contracts/memory-types.js";
import { projectKeyOf, projectLabelOf } from "./memory-project.js";

/** Only an explicit owner grant creates a row. Brain's modes and history never grant access. */
export const sessionProjects = (database: DatabaseSync): string[] =>
  database.prepare("SELECT project FROM session_projects ORDER BY project").all().map((row) => String(row.project));

export const sessionSettings = (database: DatabaseSync): MemoryReadV1["sessionReading"] => {
  const enabled = new Set(sessionProjects(database));
  const projects = new Set(enabled);
  for (const row of database.prepare("SELECT folder FROM projects").all()) {
    const project = projectKeyOf(String(row.folder));
    if (project !== null) projects.add(project);
  }
  for (const row of database.prepare(`SELECT project FROM memory_sessions WHERE project IS NOT NULL
    UNION SELECT project FROM memory_items WHERE state = 'active' AND project IS NOT NULL
    UNION SELECT project FROM memory_backfill_sources WHERE project IS NOT NULL AND folder_gone = 0 AND skip IS NULL`).all()) projects.add(String(row.project));
  return [...projects].sort().map((project) => ({ project, label: projectLabelOf(project), enabled: enabled.has(project) }));
};

export const setSessionReading = (database: DatabaseSync, project: string, enabled: boolean): void => {
  if (enabled) database.prepare("INSERT INTO session_projects (project) VALUES (?) ON CONFLICT DO NOTHING").run(project);
  else database.prepare("DELETE FROM session_projects WHERE project = ?").run(project);
};
