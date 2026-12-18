import type { DatabaseSync } from "node:sqlite";
import { revokeSessionScope } from "../agents/session-settings.js";
import { type WireValue, isWireArray, isWireObject, isWireText } from "../agents/wire-value.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import { ProjectRefusal, addProject, chooseConnection, readProjects, removeProject, renameProject, scopeItem } from "../persistence/project-store.js";
import type { CommandResponse } from "./connection-commands.js";

/** One change to the person's projects, or to where one skill, connection, built tool, model connection or model route is available. Only the person makes these. */
export type ProjectChangeV1 =
  | { readonly op: "add"; readonly name: string; readonly folder: string }
  | { readonly op: "rename"; readonly project: string; readonly name: string }
  | { readonly op: "remove"; readonly project: string }
  | { readonly op: "scope"; readonly kind: "skill" | "connection" | "built_tool" | "model_connection" | "model_route"; readonly item: string; readonly projects: readonly string[] | null }
  | { readonly op: "choose"; readonly project: string; readonly connectionId: string; readonly clear?: boolean };

const text = (value: WireValue | undefined, most: number): value is string => isWireText(value) && value.length > 0 && value.length <= most;
const only = (item: { [key: string]: WireValue | undefined }, keys: readonly string[]): boolean => Object.keys(item).every((key) => keys.includes(key));

export const parseProjectChange = (value: WireValue | undefined): ProjectChangeV1 | undefined => {
  if (!isWireObject(value)) return undefined;
  const item = value;
  if (item.op === "add" && only(item, ["op", "name", "folder"]) && text(item.name, 128) && text(item.folder, 4096)) return { op: "add", name: item.name, folder: item.folder };
  if (item.op === "rename" && only(item, ["op", "project", "name"]) && text(item.project, 128) && text(item.name, 128)) return { op: "rename", project: item.project, name: item.name };
  if (item.op === "remove" && only(item, ["op", "project"]) && text(item.project, 128)) return { op: "remove", project: item.project };
  if (item.op === "scope" && only(item, ["op", "kind", "item", "projects"]) && (item.kind === "skill" || item.kind === "connection" || item.kind === "built_tool" || item.kind === "model_connection" || item.kind === "model_route") && text(item.item, 512)
    && (item.projects === null || isWireArray(item.projects) && item.projects.length >= 1 && item.projects.length <= 256 && item.projects.every((name) => text(name, 128))))
    return { op: "scope", kind: item.kind, item: item.item, projects: item.projects === null ? null : item.projects as string[] };
  if (item.op === "choose" && only(item, ["op", "project", "connectionId", "clear"]) && text(item.project, 128) && text(item.connectionId, 128) && (item.clear === undefined || typeof item.clear === "boolean"))
    return { op: "choose", project: item.project, connectionId: item.connectionId, ...(item.clear === undefined ? {} : { clear: item.clear }) };
  return undefined;
};

/** Projects: read them, add, rename and remove one, say where an item is available, and choose a connection inside a project. */
export const handleProjects = (path: string, raw: string, database: DatabaseSync | undefined): CommandResponse | undefined => {
  if (path !== "/projects/read" && path !== "/projects/change") return undefined;
  if (database === undefined) return { status: 503, body: JSON.stringify({ error: "projects_unavailable" }) };
  try {
    if (path === "/projects/change") {
      const change = JSON.parse(raw) as ProjectChangeV1;
      const at = new Date().toISOString();
      if (change.op === "add" || change.op === "remove") {
        database.exec("SAVEPOINT project_consent");
        try {
          const project = change.op === "add" ? addProject(database, change.name, change.folder, at) : removeProject(database, change.project);
          revokeSessionScope(database, project, change.op === "add");
          database.exec("RELEASE project_consent");
        } catch (error) { database.exec("ROLLBACK TO project_consent; RELEASE project_consent"); throw error; }
      } else if (change.op === "rename") renameProject(database, change.project, change.name, at);
      else if (change.op === "scope") scopeItem(database, change.kind, change.item, change.projects);
      else chooseConnection(database, change.project, change.connectionId, change.clear === true);
      projectionChanged(database);
    }
    return { status: 200, body: JSON.stringify(readProjects(database)) };
  } catch (error) {
    if (error instanceof ProjectRefusal) return { status: 409, body: JSON.stringify({ error: "project_refused", message: error.message }) };
    throw error;
  }
};
