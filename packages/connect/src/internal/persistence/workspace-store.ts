import type { DatabaseSync } from "node:sqlite";
import type { WorkspaceHarnessV1 } from "../../contracts/workbench-types.js";
import { isWireArray, isWireNumber, isWireObject, isWireText, parseWireValue } from "../agents/wire-value.js";
import { WORKSPACES_KEPT } from "./migration-v66-workspaces.js";

/** One pane a workspace open made, so a resume can find the harness running in it. */
export interface WorkspacePaneRecord { readonly ordinal: number; readonly agentId: string; readonly paneId: string; readonly agentName: string }
export interface WorkspaceRecord {
  readonly workspaceId: string;
  readonly name: string;
  readonly folderPath: string;
  readonly harnesses: readonly WorkspaceHarnessV1[];
  readonly herdrWorkspace?: string;
  readonly panes: readonly WorkspacePaneRecord[];
  readonly lastOpenedAt: string;
}
type Row = { workspace_id: string; name: string; folder_path: string; harnesses_json: string; herdr_workspace: string | null; panes_json: string; last_opened_at: string };

const array = (json: string): readonly unknown[] => { const value = parseWireValue(JSON.parse(json)); return isWireArray(value) ? value : []; };
const harnessesFrom = (json: string): readonly WorkspaceHarnessV1[] => array(json).flatMap((item) => {
  const value = parseWireValue(item);
  return isWireObject(value) && isWireText(value.agentId) && isWireNumber(value.count) && Number.isSafeInteger(value.count) && value.count >= 1 ? [{ agentId: value.agentId, count: value.count }] : [];
});
const panesFrom = (json: string): readonly WorkspacePaneRecord[] => array(json).flatMap((item) => {
  const value = parseWireValue(item);
  return isWireObject(value) && isWireNumber(value.ordinal) && Number.isSafeInteger(value.ordinal) && isWireText(value.agentId) && isWireText(value.paneId) && isWireText(value.agentName) ? [{ ordinal: value.ordinal, agentId: value.agentId, paneId: value.paneId, agentName: value.agentName }] : [];
});
const record = (row: Row): WorkspaceRecord => ({
  workspaceId: row.workspace_id, name: row.name, folderPath: row.folder_path, harnesses: harnessesFrom(row.harnesses_json),
  ...(row.herdr_workspace === null ? {} : { herdrWorkspace: row.herdr_workspace }), panes: panesFrom(row.panes_json), lastOpenedAt: row.last_opened_at,
});

/** The kept workspaces, newest first. */
export const listWorkspaceRecords = (db: DatabaseSync): readonly WorkspaceRecord[] =>
  (db.prepare("SELECT * FROM workspaces ORDER BY last_opened_at DESC, workspace_id").all() as Row[]).map(record);

export const readWorkspaceRecord = (db: DatabaseSync, workspaceId: string): WorkspaceRecord | undefined => {
  const row = db.prepare("SELECT * FROM workspaces WHERE workspace_id = ?").get(workspaceId) as Row | undefined;
  return row === undefined ? undefined : record(row);
};

/** Writes a workspace as it opened and drops the oldest past the kept number. */
export const saveWorkspaceRecord = (db: DatabaseSync, workspace: WorkspaceRecord): void => {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(`INSERT INTO workspaces (workspace_id, name, folder_path, harnesses_json, herdr_workspace, panes_json, last_opened_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id) DO UPDATE SET name = excluded.name, folder_path = excluded.folder_path, harnesses_json = excluded.harnesses_json, herdr_workspace = excluded.herdr_workspace, panes_json = excluded.panes_json, last_opened_at = excluded.last_opened_at`)
      .run(workspace.workspaceId, workspace.name, workspace.folderPath, JSON.stringify(workspace.harnesses), workspace.herdrWorkspace ?? null, JSON.stringify(workspace.panes), workspace.lastOpenedAt);
    db.prepare("DELETE FROM workspaces WHERE workspace_id NOT IN (SELECT workspace_id FROM workspaces ORDER BY last_opened_at DESC, workspace_id LIMIT ?)").run(WORKSPACES_KEPT);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
};

export const renameWorkspaceRecord = (db: DatabaseSync, workspaceId: string, name: string): boolean =>
  Number(db.prepare("UPDATE workspaces SET name = ? WHERE workspace_id = ?").run(name, workspaceId).changes) === 1;

/** Forgets a workspace. The folder itself is never touched. */
export const removeWorkspaceRecord = (db: DatabaseSync, workspaceId: string): boolean =>
  Number(db.prepare("DELETE FROM workspaces WHERE workspace_id = ?").run(workspaceId).changes) === 1;
