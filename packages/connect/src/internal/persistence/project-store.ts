import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { ResourceAddressV1 } from "../../contracts/types.js";
import { isBuiltToolsConnection, toolNameOf } from "./built-tool-store.js";

/*
 * Projects: folders on this Mac the person registered. An item is available everywhere until
 * the person names the projects it is available in. A caller's project comes only from the
 * pass Connect issued to `enclavis-connect run`; nothing a caller sends and no file in a
 * folder is read here. Project scope only narrows what the Toolkit and trust rules allow.
 */
export type ProjectItemKind = "skill" | "connection" | "built_tool" | "model_connection" | "model_route";
export interface ProjectV1 { readonly projectId: string; readonly name: string; readonly folder: string }
export class ProjectRefusal extends Error {}

const rowOf = (row: Record<string, unknown> | undefined): ProjectV1 | undefined => row === undefined ? undefined : { projectId: String(row.project_id), name: String(row.name), folder: String(row.folder) };
export const listProjects = (db: DatabaseSync): readonly ProjectV1[] => (db.prepare("SELECT project_id, name, folder FROM projects ORDER BY name").all() as Record<string, unknown>[]).map((row) => rowOf(row)!);
export const projectById = (db: DatabaseSync, projectId: string): ProjectV1 | undefined => rowOf(db.prepare("SELECT project_id, name, folder FROM projects WHERE project_id = ?").get(projectId) as Record<string, unknown> | undefined);
const named = (db: DatabaseSync, name: string): ProjectV1 => {
  const found = rowOf(db.prepare("SELECT project_id, name, folder FROM projects WHERE name = ?").get(name) as Record<string, unknown> | undefined);
  if (found === undefined) throw new ProjectRefusal(`There is no project named ${name}.`);
  return found;
};

/** The real folder for a path, or undefined when it is not a folder on this Mac. */
const realFolder = (folder: string): string | undefined => {
  try { return isAbsolute(folder) && statSync(folder).isDirectory() ? realpathSync(folder) : undefined; } catch { return undefined; }
};
export const insideProject = (folder: string, root: string): boolean => folder === root || folder.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
export const registrationFor = (projects: readonly ProjectV1[], real: string): ProjectV1 | undefined =>
  projects.filter(project => insideProject(real, project.folder)).sort((a, b) => b.folder.length - a.folder.length)[0];
/** The registered project that holds this folder: the deepest one when projects nest. */
export const projectContaining = (db: DatabaseSync, folder: string): ProjectV1 | undefined => {
  const real = realFolder(folder);
  return real === undefined ? undefined : registrationFor(listProjects(db), real);
};

const cleanName = (name: string): string => {
  const trimmed = name.trim();
  if (trimmed.length < 1 || trimmed.length > 128 || /[\u0000-\u001f]/.test(trimmed)) throw new ProjectRefusal("A project name is 1 to 128 characters on one line.");
  return trimmed;
};
export const addProject = (db: DatabaseSync, name: string, folder: string, at: string): ProjectV1 => {
  const real = realFolder(folder);
  if (real === undefined) throw new ProjectRefusal(`${folder} is not a folder on this Mac.`);
  const clean = cleanName(name);
  if (listProjects(db).some((project) => project.name === clean)) throw new ProjectRefusal(`A project named ${clean} already exists.`);
  const same = listProjects(db).find((project) => project.folder === real);
  if (same !== undefined) throw new ProjectRefusal(`That folder is already the project ${same.name}.`);
  const project = { projectId: randomUUID(), name: clean, folder: real };
  db.prepare("INSERT INTO projects (project_id, name, folder, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(project.projectId, project.name, project.folder, at, at);
  return project;
};
export const renameProject = (db: DatabaseSync, name: string, to: string, at: string): ProjectV1 => {
  const project = named(db, name);
  const clean = cleanName(to);
  if (clean !== project.name && listProjects(db).some((each) => each.name === clean)) throw new ProjectRefusal(`A project named ${clean} already exists.`);
  db.prepare("UPDATE projects SET name = ?, updated_at = ? WHERE project_id = ?").run(clean, at, project.projectId);
  return { ...project, name: clean };
};
/** Its scope rows stay, so an item that was only in this project is available nowhere until the person changes it. */
export const removeProject = (db: DatabaseSync, name: string): ProjectV1 => {
  const project = named(db, name);
  db.prepare("DELETE FROM project_connection_choices WHERE project_id = ?").run(project.projectId);
  db.prepare("DELETE FROM projects WHERE project_id = ?").run(project.projectId);
  return project;
};

/** Where one item is available: `null` is everywhere, a list is only those projects. */
export const scopeItem = (db: DatabaseSync, kind: ProjectItemKind, itemId: string, projectNames: readonly string[] | null): void => {
  const ids = projectNames === null ? [] : projectNames.map((name) => named(db, name).projectId);
  if (projectNames !== null && ids.length === 0) throw new ProjectRefusal("Name at least one project, or make it available everywhere.");
  db.exec("SAVEPOINT project_scope");
  try {
    db.prepare("DELETE FROM project_scopes WHERE item_kind = ? AND item_id = ?").run(kind, itemId);
    for (const id of ids) db.prepare("INSERT OR IGNORE INTO project_scopes (item_kind, item_id, project_id) VALUES (?, ?, ?)").run(kind, itemId, id);
    db.exec("RELEASE project_scope");
  } catch (error) { db.exec("ROLLBACK TO project_scope"); db.exec("RELEASE project_scope"); throw error; }
};

/** Inside one project, use this connection to its source and hide the others to the same source; `undefined` clears the choice. */
export const chooseConnection = (db: DatabaseSync, projectName: string, connectionId: string, clear = false): void => {
  const project = named(db, projectName);
  const connection = db.prepare("SELECT protocol, source FROM tool_connections WHERE connection_id = ? AND lifecycle_state <> 'disconnected'").get(connectionId) as { protocol: string; source: string } | undefined;
  if (connection === undefined) throw new ProjectRefusal("There is no such connection.");
  db.prepare("DELETE FROM project_connection_choices WHERE project_id = ? AND protocol = ? AND source = ?").run(project.projectId, connection.protocol, connection.source);
  if (!clear) db.prepare("INSERT INTO project_connection_choices (project_id, protocol, source, connection_id) VALUES (?, ?, ?, ?)").run(project.projectId, connection.protocol, connection.source, connectionId);
};

/** No scope rows: everywhere. Otherwise only inside a named project that still exists. */
export const availableIn = (db: DatabaseSync, kind: ProjectItemKind, itemId: string, projectId: string | undefined): boolean => {
  const rows = (db.prepare("SELECT project_id FROM project_scopes WHERE item_kind = ? AND item_id = ?").all(kind, itemId) as { project_id: string }[]).map((row) => row.project_id);
  return rows.length === 0 || projectId !== undefined && rows.includes(projectId) && projectById(db, projectId) !== undefined;
};

/** Whether a tool's connection, and for a built tool the tool itself, is available in this project, with the project's choice of connection. */
export const toolHere = (db: DatabaseSync, address: Pick<ResourceAddressV1, "connectionId" | "operationKey">, projectId: string | undefined): boolean => {
  if (!availableIn(db, "connection", address.connectionId, projectId)) return false;
  const connection = db.prepare("SELECT protocol, source FROM tool_connections WHERE connection_id = ?").get(address.connectionId) as { protocol: string; source: string } | undefined;
  if (connection === undefined) return true;
  if (isBuiltToolsConnection(connection as Parameters<typeof isBuiltToolsConnection>[0]) && !availableIn(db, "built_tool", toolNameOf(address.operationKey), projectId)) return false;
  if (projectId === undefined) return true;
  const chosen = db.prepare("SELECT connection_id FROM project_connection_choices WHERE project_id = ? AND protocol = ? AND source = ?").get(projectId, connection.protocol, connection.source) as { connection_id: string } | undefined;
  return chosen === undefined || chosen.connection_id === address.connectionId;
};

/** What a caller is told when a project keeps a tool or skill from it, naming the project and where the person changes it. */
export const projectRefusal = (db: DatabaseSync, projectId: string | undefined): string => {
  const where = "The person can change where it is available in Connect under Projects, or with enclavis-connect projects. Do not retry.";
  if (projectId === undefined) return `project_scope: this is available only inside certain projects, and this harness was not started in one with enclavis-connect run, so this call did not run. ${where}`;
  const project = projectById(db, projectId);
  return project === undefined
    ? `project_scope: the project this harness was started in has been removed, so this call did not run. ${where}`
    : `project_scope: this is not available in the project ${project.name}, so this call did not run. ${where}`;
};

/** The project's name for the ledger and for people, or plain words when it is gone. */
export const projectLabel = (db: DatabaseSync, projectId: string): string => projectById(db, projectId)?.name ?? "a removed project";

/** Every project, and every item that is not available everywhere, in the person's words. */
export const readProjects = (db: DatabaseSync): object => {
  const projects = listProjects(db);
  const nameOf = (id: string): string => projects.find((project) => project.projectId === id)?.name ?? "a removed project";
  const scopes = db.prepare("SELECT item_kind, item_id, project_id FROM project_scopes ORDER BY item_kind, item_id").all() as { item_kind: ProjectItemKind; item_id: string; project_id: string }[];
  const items = new Map<string, { kind: ProjectItemKind; item: string; onlyIn: string[] }>();
  for (const row of scopes) {
    const key = `${row.item_kind}\u0000${row.item_id}`;
    const entry = items.get(key) ?? { kind: row.item_kind, item: row.item_id, onlyIn: [] };
    entry.onlyIn.push(nameOf(row.project_id));
    items.set(key, entry);
  }
  const labels = new Map((db.prepare("SELECT connection_id, label FROM tool_connections").all() as { connection_id: string; label: string }[]).map((row) => [row.connection_id, row.label]));
  const modelLabel = (kind: ProjectItemKind, id: string): string | undefined => kind === "model_connection" || kind === "model_route"
    ? (db.prepare(kind === "model_connection" ? "SELECT label FROM model_connections WHERE connection_id = ? ORDER BY generation DESC LIMIT 1" : "SELECT label FROM model_route_generations WHERE route_id = ? ORDER BY generation DESC LIMIT 1").get(id) as { label: string } | undefined)?.label ?? "a removed model setting"
    : undefined;
  const choices = db.prepare("SELECT project_id, connection_id FROM project_connection_choices").all() as { project_id: string; connection_id: string }[];
  return {
    projects: projects.map((project) => ({ ...project, uses: choices.filter((choice) => choice.project_id === project.projectId).map((choice) => ({ connectionId: choice.connection_id, label: labels.get(choice.connection_id) ?? "a removed connection" })) })),
    onlyInProjects: [...items.values()].map((entry) => { const label = entry.kind === "connection" ? labels.get(entry.item) ?? "a removed connection" : modelLabel(entry.kind, entry.item); return { ...entry, ...(label === undefined ? {} : { label }) }; }),
  };
};
