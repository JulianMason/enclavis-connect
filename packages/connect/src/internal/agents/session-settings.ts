import { isAbsolute } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { MemoryReadV1 } from "../../contracts/memory-types.js";
import { insideProject, listProjects, projectById, projectContaining, registrationFor, type ProjectV1 } from "../persistence/project-store.js";
import { projectKeyOf, projectLabelOf, registeredMemoryFolder, registeredMemoryKey, sessionKeyOf, sessionScope } from "./memory-project.js";
import { cancelProjectWaits } from "./project-wait.js";

/** Only an explicit owner grant creates a row. Brain's modes and history never grant access. */
const sessionProjects = (database: DatabaseSync): string[] =>
  database.prepare("SELECT project FROM session_projects ORDER BY project").all().map((row) => String(row.project));

// Unregistered imports and shared conversations have only exact-folder scope.
// A nested registration or a different repository must never inherit a grant.
export const sessionKeyFor = (db: DatabaseSync, folder: string, requiredId?: string): string | undefined => {
  const registered = projectContaining(db, folder);
  if (requiredId !== undefined && registered?.projectId !== requiredId) return undefined;
  return sessionKeyOf(folder, registered);
};

const currentKey = (db: DatabaseSync, key: string): boolean => {
  const scope = sessionScope(key);
  const folder = scope && (registeredMemoryFolder(scope) ?? scope);
  return !!folder && isAbsolute(folder) && sessionKeyFor(db, folder) === key;
};

const saved = (db: DatabaseSync, key: string): boolean => !!db.prepare("SELECT 1 FROM session_projects WHERE project = ?").get(key);
export const grantedSession = (db: DatabaseSync, key: string): boolean => currentKey(db, key) && saved(db, key);

export const projectGrant = (db: DatabaseSync, projectId: string): string | undefined => {
  const project = projectById(db, projectId);
  const key = project && sessionKeyFor(db, project.folder, projectId);
  return key && saved(db, key) ? key : undefined;
};

export const sessionSettings = (database: DatabaseSync): MemoryReadV1["sessionReading"] => {
  const enabled = new Set(sessionProjects(database));
  const folders = new Map<string, string>();
  const registrations = listProjects(database);
  for (const registration of registrations) {
    const key = sessionKeyOf(registration.folder, registration);
    if (key) folders.set(key, registration.folder);
  }
  // A stored repository key alone cannot identify the folder to offer. Only
  // use an old absolute path when it still identifies that exact non-Git folder.
  for (const { folder, scanned } of database.prepare(`SELECT DISTINCT folder, 1 AS scanned FROM memory_backfill_sources
    WHERE folder IS NOT NULL AND project IS NOT NULL AND folder_gone = 0 AND skip IS NULL
    UNION SELECT project, 0 FROM memory_sessions WHERE project LIKE '/%'
    UNION SELECT project, 0 FROM memory_items WHERE state = 'active' AND project LIKE '/%'`).all()) {
    if (typeof folder !== "string" || registrationFor(registrations, folder)) continue;
    if (!scanned && (/\/\.git$/i.test(folder) || projectKeyOf(folder) !== folder)) continue;
    const key = sessionKeyOf(folder);
    if (key) folders.set(key, folder);
  }
  const rows: MemoryReadV1["sessionReading"][number][] = [];
  for (const project of enabled) {
    if (folders.has(project)) continue;
    const scope = sessionScope(project);
    if (scope && currentKey(database, project)) folders.set(project, registeredMemoryFolder(scope) ?? scope);
    else rows.push({ project, label: "Previous permission (inactive)", enabled: false });
  }
  for (const [project, folder] of folders) {
    const label = registrations.find(row => row.folder === folder)?.name ?? `${projectLabelOf(folder)} (folder only)`;
    rows.push({ project, folder, label, enabled: enabled.has(project) });
  }
  return rows;
};

const grants = new WeakMap<DatabaseSync, Map<string, number>>();
export const grantRevision = (database: DatabaseSync, project: string) => grants.get(database)?.get(project) ?? 0;
const revoke = (database: DatabaseSync, keys: string[]): void => {
  if (!keys.length) return;
  database.prepare("DELETE FROM session_projects WHERE project IN (SELECT value FROM json_each(?))").run(JSON.stringify(keys));
  const revisions = grants.get(database) ?? new Map<string, number>();
  grants.set(database, revisions);
  for (const key of keys) {
    revisions.set(key, grantRevision(database, key) + 1);
    cancelProjectWaits(database, "key", key);
  }
};

export const setSessionReading = (database: DatabaseSync, project: string, enabled: boolean): boolean => {
  if (enabled) {
    if (!currentKey(database, project)) return false;
    database.prepare("INSERT INTO session_projects (project) VALUES (?) ON CONFLICT DO NOTHING").run(project);
  } else {
    // Turning a current folder off must stick even if its old origin returns.
    // A stale or legacy row can only revoke itself, never a replacement.
    const scope = sessionScope(project);
    revoke(database, scope && currentKey(database, project)
      ? sessionProjects(database).filter(key => sessionScope(key) === scope) : [project]);
  }
  return true;
};

// Registering a folder supersedes standalone consent there. Removing a
// registration also removes its links, claims and mail, even if the folder moved.
export const revokeSessionScope = (db: DatabaseSync, registration: ProjectV1, adding: boolean): void => {
  revoke(db, sessionProjects(db).filter(key => {
    const scope = sessionScope(key);
    return adding ? !!scope && insideProject(scope, registration.folder) : scope === registeredMemoryKey(registration);
  }));
};
