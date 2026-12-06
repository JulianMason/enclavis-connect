import { useEffect, useMemo, useState } from "react";

import type { WorkspaceListV1 } from "../../../../packages/connect/src/contracts/workbench-types";
import { createControlTransport } from "../product-control";
import type { ControlTransport } from "../product-control";
import { FINDER } from "../data/platform";

/** Said on the window whenever a saved workspace is opened, renamed or removed. */
const CHANGED = "connect-workspaces-changed";
export const workspacesChanged = (): void => { window.dispatchEvent(new Event(CHANGED)); };

export const listWorkspaces = (transport: ControlTransport): Promise<WorkspaceListV1> =>
  transport.action<WorkspaceListV1>({ schema: "connect.control.v1", actionId: "workspaces.list", operation: "query", input: {} });

/** The saved workspaces, read when Home opens, when the window is shown again
 *  and after each change, not on every refresh. Off outside the desktop window. */
export function useWorkspaces(on: boolean): WorkspaceListV1 | undefined {
  const transport = useMemo(() => on ? createControlTransport() : undefined, [on]);
  const [list, setList] = useState<WorkspaceListV1 | undefined>(undefined);
  useEffect(() => {
    if (transport === undefined) { setList(undefined); return; }
    let gone = false;
    const read = () => { listWorkspaces(transport).then((value) => { if (!gone) setList(value); }, () => undefined); };
    read();
    window.addEventListener(CHANGED, read);
    window.addEventListener("connect-shown", read);
    return () => { gone = true; window.removeEventListener(CHANGED, read); window.removeEventListener("connect-shown", read); };
  }, [transport]);
  return list;
}

/** A folder the daemon checked, held as a handle the open spends. */
export type ChosenFolder = { readonly folderHandle: string; readonly folder: string; readonly name: string };

type Invoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;
const hostInvoke = (): Invoke | undefined => (window as Window & { __TAURI__?: { core?: { invoke?: Invoke } } }).__TAURI__?.core?.invoke;
const chosen = (value: unknown): ChosenFolder | null => {
  const item = typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
  return item !== undefined && typeof item.folderHandle === "string" && typeof item.folder === "string" && typeof item.name === "string" ? { folderHandle: item.folderHandle, folder: item.folder, name: item.name } : null;
};

/** The native folder picker, or with `pick` false the last used folder without
 *  a picker. Null when the owner closed the picker or there is no last folder. */
export const chooseWorkspaceFolder = async (pick: boolean): Promise<ChosenFolder | null> => {
  const invoke = hostInvoke();
  if (typeof invoke !== "function") return null;
  try { return chosen(await invoke("connect_workspace_folder", { pick })); }
  /* A bare code from the host is not a sentence, so it is not shown. */
  catch (error) { throw new Error(typeof error === "string" && error.includes(" ") ? error : "Connect could not use that folder. Choose a folder you can read."); }
};

/** Brings forward the Terminal that already shows the pane window. False when
 *  macOS refused; undefined outside the desktop window, which cannot. */
export const showTerminal = async (pid: number): Promise<boolean | undefined> => {
  const invoke = hostInvoke();
  if (typeof invoke !== "function") return undefined;
  try { return await invoke("connect_show_terminal", { pid }) === true; }
  catch { return false; }
};

/** Shows a saved workspace's folder in Finder. The host looks the folder up itself. */
export const revealWorkspaceFolder = async (workspaceId: string): Promise<void> => {
  const invoke = hostInvoke();
  if (typeof invoke !== "function") return;
  try { await invoke("connect_reveal_workspace_folder", { workspaceId }); }
  catch (error) { throw new Error(typeof error === "string" && error.includes(" ") ? error : `${FINDER} could not show that folder. It may have moved.`); }
};
