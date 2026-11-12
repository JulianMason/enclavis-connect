import { useCallback, useEffect, useMemo, useState } from "react";
import { createControlTransport } from "../product-control";
import type { EnclavisAccountSnapshotV1 } from "../../../../packages/connect/src/contracts/types";

export type RoomWakeChange = Readonly<Record<string, string | boolean | null>>;
/** Commits a change through the window, which then refreshes everything that counts it. */
export type RoomWakeCommit = (change: RoomWakeChange) => Promise<EnclavisAccountSnapshotV1>;

type Invoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;
const invoke = (): Invoke | undefined => {
  const candidate = (window as Window & { __TAURI__?: { core?: { invoke?: Invoke } } }).__TAURI__?.core?.invoke;
  return typeof candidate === "function" ? candidate : undefined;
};
const said = (error: unknown, fallback: string): string => typeof error === "string" && error.length > 0 ? error : error instanceof Error && error.message ? error.message : fallback;

/** True inside the desktop window, where Finder and the native folder picker are reachable. */
export const onDesktop = (): boolean => invoke() !== undefined;

/** The native folder picker. Null when the owner closed it without choosing. */
export const chooseFolder = async (): Promise<string | null> => {
  try { const chosen = await invoke()?.("connect_choose_project_folder"); return typeof chosen === "string" ? chosen : null; }
  catch (error) { throw new Error(said(error, "The folder picker could not open.")); }
};

export const revealFolder = async (projectId: string): Promise<void> => {
  try { await invoke()?.("connect_reveal_project_folder", { projectId }); }
  catch (error) { throw new Error(said(error, "Finder could not show that folder.")); }
};

const SIGNED_IN = new Set(["ready", "reauth_required", "unavailable"]);
const POLL_MS = 5_000;

/** The account as the daemon has it now. App only refreshes after an action, so this screen
 *  keeps its own copy current while it is open, and changes go straight to the daemon so a
 *  refusal can be shown where it happened. */
export function useLiveAccount(account: EnclavisAccountSnapshotV1 | undefined, commit: RoomWakeCommit | undefined) {
  const live = commit !== undefined;
  const transport = useMemo(() => live ? createControlTransport() : undefined, [live]);
  const [held, setHeld] = useState<{ readonly base: EnclavisAccountSnapshotV1 | undefined; readonly snapshot: EnclavisAccountSnapshotV1 } | null>(null);
  const [lost, setLost] = useState(false);
  const signedIn = account !== undefined && SIGNED_IN.has(account.state);

  useEffect(() => {
    if (transport === undefined || !signedIn) return;
    let gone = false;
    const read = async () => {
      try {
        const snapshot = await transport.action<EnclavisAccountSnapshotV1>({ schema: "connect.control.v1", actionId: "enclavis.account", operation: "query", input: {} });
        if (!gone) { setHeld({ base: account, snapshot }); setLost(false); }
      } catch { if (!gone) setLost(true); }
    };
    void read();
    const timer = window.setInterval(() => void read(), POLL_MS);
    return () => { gone = true; window.clearInterval(timer); };
  }, [transport, signedIn, account]);

  const change = useCallback(async (input: RoomWakeChange): Promise<EnclavisAccountSnapshotV1> => {
    if (commit === undefined) throw new Error("Connect is not running, so nothing was changed.");
    const snapshot = await commit(input);
    setHeld({ base: account, snapshot });
    return snapshot;
  }, [commit, account]);

  const retry = useCallback(async (): Promise<void> => {
    if (transport === undefined) throw new Error("Connect is not running, so nothing was tried.");
    const snapshot = await transport.action<EnclavisAccountSnapshotV1>({ schema: "connect.control.v1", actionId: "enclavis.retry", operation: "commit", input: {} });
    setHeld({ base: account, snapshot });
  }, [transport, account]);

  const current = held !== null && held.base === account && held.snapshot.state === account?.state ? held.snapshot : account;
  return { account: current, lost: signedIn && lost, change, retry };
}
