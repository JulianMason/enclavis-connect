/* The saved workspaces: a folder and its harnesses, opened side by side, kept to resume. */
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { basename } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { WorkspaceHarnessV1, WorkspaceListV1, WorkspaceOpenResultV1, WorkspacePaneOutcomeV1, WorkspaceV1 } from "../../contracts/workbench-types.js";
import { listWorkspaceRecords, readWorkspaceRecord, removeWorkspaceRecord, renameWorkspaceRecord, saveWorkspaceRecord, type WorkspaceRecord } from "../persistence/workspace-store.js";
import { shownPath } from "../agents/adapters/owned-file.js";
import type { HerdrHost, HerdrRefusal, PreparedPane } from "./herdr-host.js";
import { closeDeadConnectTabs } from "./herdr-tab-cleanup.js";
import { fillWorkspace, type WorkspaceSlot } from "./herdr-workspace.js";

/** An input bound, not a product limit: one Herdr tab stays usable up to this many panes. */
export const WORKSPACE_PANE_BOUND = 16;

export type WorkspaceOpenInput =
  | { readonly kind: "new"; readonly folderHandle: string; readonly name?: string; readonly harnesses: readonly WorkspaceHarnessV1[] }
  | { readonly kind: "resume"; readonly workspaceId: string; readonly ordinals?: readonly number[] };

export interface Workspaces {
  list(): Promise<WorkspaceListV1>;
  open(input: WorkspaceOpenInput): Promise<WorkspaceOpenResultV1>;
  rename(workspaceId: string, name: string): Promise<WorkspaceListV1 | undefined>;
  remove(workspaceId: string): Promise<WorkspaceListV1>;
}

const folderPresent = async (path: string): Promise<boolean> => {
  try { return await realpath(path) === path && (await stat(path)).isDirectory() && (await access(path, constants.R_OK | constants.X_OK), true); }
  catch { return false; }
};
const view = async (record: WorkspaceRecord): Promise<WorkspaceV1> => ({
  workspaceId: record.workspaceId, name: record.name, folder: shownPath(record.folderPath),
  folderState: await folderPresent(record.folderPath) ? "present" : "missing", harnesses: record.harnesses, lastOpenedAt: record.lastOpenedAt,
});
/** A name is a short line of plain text. */
export const workspaceName = (value: string): string | undefined => {
  const name = value.replace(/\s+/g, " ").trim();
  return name.length >= 1 && name.length <= 120 && !/\p{Cc}/u.test(name) ? name : undefined;
};
const slotsOf = (harnesses: readonly WorkspaceHarnessV1[]): readonly { readonly ordinal: number; readonly agentId: string }[] =>
  harnesses.flatMap((harness) => Array.from({ length: harness.count }, () => harness.agentId)).map((agentId, ordinal) => ({ ordinal, agentId }));

/** Why a harness could not be readied for its pane, said for the owner. */
const refusal = (ordinal: number, agentId: string, refused: HerdrRefusal): WorkspacePaneOutcomeV1 => {
  if ("cause" in refused && refused.cause !== undefined && refused.fix !== undefined) return { ordinal, agentId, status: "failed", cause: refused.cause, fix: refused.fix };
  if (refused.reason === "attachment_not_active") return { ordinal, agentId, status: "skipped", cause: "This harness is not attached to Connect now.", fix: "Attach it, then open the workspace again.", next: "attach" };
  if (refused.reason === "agent_or_herdr_version_drift") return { ordinal, agentId, status: "skipped", cause: "This harness changed since Connect attached it.", fix: "Attach it again, then open the workspace again.", next: "attach" };
  if (refused.reason === "native_session_incompatible") return { ordinal, agentId, status: "failed", cause: "The pane window cannot follow this harness yet.", fix: "Repair the pane window from its setup in Connect, then retry.", next: "retry" };
  if (refused.reason.startsWith("herdr_")) return { ordinal, agentId, status: "failed", cause: "The pane window is not ready on this Mac.", fix: "Install or repair it from Connect, then retry.", next: "retry" };
  return { ordinal, agentId, status: "failed", cause: "Connect could not get this harness ready for its pane.", fix: "Retry this harness.", next: "retry" };
};
/* The saved record stays as it was, so the next open finds the same tab. */
const WINDOW_FAILED = { cause: "Terminal did not open the pane window, so Connect started no harness.", fix: "Check that Terminal opens on this Mac, then open the workspace again." } as const;
const FOLDER_GONE = "Connect cannot find that folder. It was moved or deleted, or Connect cannot read it. Choose the folder again.";
/* A saved workspace names where its folder was, so the owner knows what to put back. */
const savedFolderGone = (path: string): string => `Connect cannot find ${shownPath(path)}. It was moved or deleted, or Connect cannot read it. Put the folder back there and open the workspace again, or remove the workspace from the list. Removing it leaves your files as they are.`;

export const createWorkspaces = (options: { readonly database: DatabaseSync; readonly herdr: HerdrHost }): Workspaces => {
  const { database, herdr } = options;
  let queue: Promise<unknown> = Promise.resolve();
  /* One open at a time, so two clicks cannot each make a tab for one workspace. */
  const serial = <T>(work: () => Promise<T>): Promise<T> => { const next = queue.then(work, work); queue = next.catch(() => undefined); return next; };
  const list = async (): Promise<WorkspaceListV1> => {
    const records = listWorkspaceRecords(database);
    const workspaces = await Promise.all(records.map(view));
    const last = records.find((record, index) => workspaces[index].folderState === "present");
    return { schema: "WorkspaceListV1", workspaces, ...(last === undefined ? {} : { lastFolderPath: last.folderPath }) };
  };

  const run = async (folder: string, name: string, harnesses: readonly WorkspaceHarnessV1[], workspaceId: string, prior: Pick<WorkspaceRecord, "herdrWorkspace" | "panes">, only?: readonly number[]): Promise<WorkspaceOpenResultV1> => {
    const wanted = slotsOf(harnesses).filter((slot) => only === undefined || only.includes(slot.ordinal));
    const prepared = new Map<string, PreparedPane | HerdrRefusal>();
    for (const agentId of new Set(wanted.map((slot) => slot.agentId))) prepared.set(agentId, await herdr.preparePane(agentId, folder));
    const ready: WorkspaceSlot[] = [];
    const refused: WorkspacePaneOutcomeV1[] = [];
    for (const slot of wanted) {
      const pane = prepared.get(slot.agentId)!;
      if ("binaryPath" in pane) ready.push({ ...slot, prepared: pane }); else refused.push(refusal(slot.ordinal, slot.agentId, pane));
    }
    if (ready.length > 0) await closeDeadConnectTabs(ready[0].prepared.binaryPath, ready[0].prepared.environment, listWorkspaceRecords(database), prior.herdrWorkspace);
    const filled = await fillWorkspace(folder, name, ready, prior);
    const outcomes = [...refused, ...filled.outcomes.map(({ pane: _pane, ...outcome }) => outcome)].sort((a, b) => a.ordinal - b.ordinal);
    if (filled.windowFailed) return { schema: "WorkspaceOpenResultV1", status: "refused", reason: "pane_window_failed", ...WINDOW_FAILED, message: `${WINDOW_FAILED.cause} ${WINDOW_FAILED.fix}`, panes: outcomes };
    if (filled.herdrWorkspace === undefined) return { schema: "WorkspaceOpenResultV1", status: "refused", message: "No harness in this workspace could start.", panes: outcomes };
    /* A skipped harness keeps its pane record, so the open after it is attached
       again uses the shell it left instead of adding a pane. */
    const touched = new Set(ready.map((slot) => slot.ordinal));
    const kept = filled.herdrWorkspace === prior.herdrWorkspace ? prior.panes.filter((pane) => !touched.has(pane.ordinal)) : [];
    const panes = [...kept, ...filled.outcomes.flatMap((outcome) => outcome.pane === undefined ? [] : [outcome.pane])].sort((a, b) => a.ordinal - b.ordinal);
    const record: WorkspaceRecord = { workspaceId, name, folderPath: folder, harnesses, herdrWorkspace: filled.herdrWorkspace, panes, lastOpenedAt: new Date().toISOString() };
    saveWorkspaceRecord(database, record);
    /* The panes started, but another open is still starting the window that shows them. */
    if (filled.windowOpening) return { schema: "WorkspaceOpenResultV1", status: "refused", message: "The pane window is still opening. Wait a few seconds, then open this workspace again.", panes: outcomes };
    return { schema: "WorkspaceOpenResultV1", status: "opened", workspace: await view(record), panes: outcomes, ...(filled.terminalPid === undefined ? {} : { terminalPid: filled.terminalPid }) };
  };

  return {
    list,
    open: (input) => serial(async () => {
      if (input.kind === "new") {
        const total = input.harnesses.reduce((sum, harness) => sum + harness.count, 0);
        if (total < 1) return { schema: "WorkspaceOpenResultV1", status: "refused", message: "Choose at least one harness.", panes: [] };
        if (total > WORKSPACE_PANE_BOUND) return { schema: "WorkspaceOpenResultV1", status: "refused", message: `One workspace holds up to ${WORKSPACE_PANE_BOUND} panes.`, panes: [] };
        const folder = await herdr.takeFolder(input.folderHandle);
        if (typeof folder !== "string") return { schema: "WorkspaceOpenResultV1", status: "refused", message: folder.reason === "folder_handle_expired" ? "That folder choice ran out. Choose the folder again." : FOLDER_GONE, panes: [] };
        const name = (input.name === undefined ? undefined : workspaceName(input.name)) ?? workspaceName(basename(folder)) ?? "Workspace";
        return run(folder, name, input.harnesses, randomUUID(), { panes: [] });
      }
      const record = readWorkspaceRecord(database, input.workspaceId);
      if (record === undefined) return { schema: "WorkspaceOpenResultV1", status: "refused", message: "That workspace is no longer saved. Choose New workspace to make it again.", panes: [] };
      if (!await folderPresent(record.folderPath)) return { schema: "WorkspaceOpenResultV1", status: "refused", message: savedFolderGone(record.folderPath), panes: [] };
      return run(record.folderPath, record.name, record.harnesses, record.workspaceId, record, input.ordinals);
    }),
    rename: async (workspaceId, name) => {
      const clean = workspaceName(name);
      if (clean === undefined || !renameWorkspaceRecord(database, workspaceId, clean)) return undefined;
      return list();
    },
    remove: async (workspaceId) => { removeWorkspaceRecord(database, workspaceId); return list(); },
  };
};
