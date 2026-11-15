/* Closing the Herdr tabs Connect made for saved workspaces once nothing runs in them. */
import type { WorkspaceRecord } from "../persistence/workspace-store.js";
import { isRecord, type JsonRecord, responseResult, runHerdr, text } from "./herdr-command.js";
import { paneAgent, paneId, recordsFrom, sameFolder } from "./herdr-panes.js";
import { processTable, type ProcessRow } from "./herdr-server.js";

type Recorded = Pick<WorkspaceRecord, "herdrWorkspace" | "folderPath" | "panes">;

/** Whether the pane holds its shell alone: no harness, no process under the shell and nothing else on its terminal. */
const bareShell = async (binaryPath: string, pane: JsonRecord, environment: Readonly<Record<string, string>>, table: ReadonlyMap<number, ProcessRow>): Promise<boolean> => {
  const target = paneId(pane);
  if (target === undefined || paneAgent(pane) !== undefined) return false;
  const info = responseResult(await runHerdr(binaryPath, ["pane", "process-info", "--pane", target], environment))?.process_info;
  if (!isRecord(info) || info.pane_id !== target || typeof info.shell_pid !== "number" || info.foreground_process_group_id !== info.shell_pid) return false;
  const shellPid = info.shell_pid;
  const shell = table.get(shellPid);
  if (shell === undefined || !/^ttys\d+$/.test(shell.tty)) return false;
  const under = (pid: number): boolean => { for (let row = table.get(pid), hops = 0; row !== undefined && hops < 64; row = table.get(row.parent), hops += 1) if (row.parent === shellPid) return true; return false; };
  return [...table].every(([pid, row]) => pid === shellPid || (row.tty !== shell.tty && !under(pid)));
};

/**
 * Closes a tab Connect itself recorded for a saved workspace when nothing
 * runs in it any more. The tab must carry the Herdr id the record holds, still
 * hold a pane the record names, and have every pane in the workspace folder.
 * Each pane must be its shell alone: no harness, no job under the shell and
 * no other process on its terminal. A tab Connect did not record, whatever its
 * label, the tab this open is about to use, and any tab Connect cannot read
 * fully are left as they are.
 */
export const closeDeadConnectTabs = async (binaryPath: string, environment: Readonly<Record<string, string>>, records: readonly Recorded[], keep: string | undefined): Promise<void> => {
  const owned = new Map(records.flatMap((record) => record.herdrWorkspace === undefined || record.herdrWorkspace === keep ? [] : [[record.herdrWorkspace, record] as const]));
  if (owned.size === 0) return;
  let tabs: readonly JsonRecord[];
  let table: ReadonlyMap<number, ProcessRow>;
  try { tabs = recordsFrom(await runHerdr(binaryPath, ["workspace", "list"], environment), "workspaces"); table = await processTable(); } catch { return; }
  for (const tab of tabs) {
    const id = text(tab.workspace_id) ? tab.workspace_id : undefined;
    const record = id === undefined ? undefined : owned.get(id);
    if (id === undefined || record === undefined) continue;
    try {
      const panes = recordsFrom(await runHerdr(binaryPath, ["pane", "list", "--workspace", id], environment), "panes");
      if (panes.length === 0 || !panes.some((pane) => record.panes.some((saved) => saved.paneId === paneId(pane)))) continue;
      let dead = true;
      for (const pane of panes) if (!await sameFolder(pane, record.folderPath) || !await bareShell(binaryPath, pane, environment, table)) { dead = false; break; }
      if (dead) await runHerdr(binaryPath, ["workspace", "close", id], environment);
    } catch { /* A tab Connect cannot read stays as it is. */ }
  }
};
