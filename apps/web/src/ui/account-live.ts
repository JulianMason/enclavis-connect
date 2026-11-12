import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
// ponytail: ten minutes of one ask per tick covers an owner who confirms; Allow or Try again asks afresh after that.
const ALLOW_WAIT_MS = 10 * 60_000;

/** The Enclavis page where the owner allows waiting agents, or undefined for any other address. */
const allowPage = (value: string, signInOrigin: string | undefined): string | undefined => {
  if (signInOrigin === undefined) return undefined;
  try {
    const url = new URL(value);
    const keys = [...url.searchParams.keys()];
    if (url.origin !== signInOrigin || url.pathname !== "/connect/agents/allow" || keys.length === 0 || keys.some((key) => key !== "approval") || url.searchParams.getAll("approval").some((id) => !id) || url.username || url.password || url.hash) return undefined;
    return url.toString();
  } catch { return undefined; }
};

/** The account as the daemon has it now. App only refreshes after an action, so this screen
 *  keeps its own copy current while it is open, and changes go straight to the daemon so a
 *  refusal can be shown where it happened. */
export function useLiveAccount(account: EnclavisAccountSnapshotV1 | undefined, commit: RoomWakeCommit | undefined) {
  const live = commit !== undefined;
  const transport = useMemo(() => live ? createControlTransport() : undefined, [live]);
  const [held, setHeld] = useState<{ readonly base: EnclavisAccountSnapshotV1 | undefined; readonly snapshot: EnclavisAccountSnapshotV1 } | null>(null);
  const [lost, setLost] = useState(false);
  // After the owner opens the allow page, each poll asks Enclavis again so the line clears on its own.
  const askedAt = useRef(0);
  // App hands a fresh copy every few seconds; reading it through a ref keeps one timer, so one call per tick.
  const base = useRef(account);
  base.current = account;
  const signedIn = account !== undefined && SIGNED_IN.has(account.state);

  useEffect(() => {
    if (transport === undefined || !signedIn) return;
    let gone = false;
    let reading = false;
    const read = async () => {
      if (reading) return;
      reading = true;
      try {
        const asking = Date.now() - askedAt.current < ALLOW_WAIT_MS;
        const snapshot = await transport.action<EnclavisAccountSnapshotV1>(asking
          ? { schema: "connect.control.v1", actionId: "enclavis.retry", operation: "commit", input: {} }
          : { schema: "connect.control.v1", actionId: "enclavis.account", operation: "query", input: {} });
        if (asking && snapshot.channel?.state === "ready" && snapshot.channel.refusal === undefined) askedAt.current = 0;
        if (!gone) { setHeld({ base: base.current, snapshot }); setLost(false); }
      } catch { if (!gone) setLost(true); } finally { reading = false; }
    };
    const back = () => { if (document.visibilityState === "visible" && askedAt.current > 0) void read(); };
    void read();
    const timer = window.setInterval(() => void read(), POLL_MS);
    window.addEventListener("focus", back); document.addEventListener("visibilitychange", back);
    return () => { gone = true; window.clearInterval(timer); window.removeEventListener("focus", back); document.removeEventListener("visibilitychange", back); };
  }, [transport, signedIn]);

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

  /** Asks Enclavis for every refused agent and opens the page where the owner allows them. */
  const allow = useCallback(async (): Promise<void> => {
    if (transport === undefined) throw new Error("Connect is not running, so nothing was asked.");
    const result = await transport.action<{ readonly url: string | null }>({ schema: "connect.control.v1", actionId: "enclavis.allow", operation: "commit", input: {} });
    askedAt.current = Date.now();
    if (result.url === null) return;
    const page = allowPage(result.url, account?.signInOrigin);
    if (page === undefined) throw new Error("Enclavis returned an address Connect does not trust. Nothing was opened.");
    await transport.openAuthorization(page);
  }, [transport, account]);

  const current = held !== null && held.base === account && held.snapshot.state === account?.state ? held.snapshot : account;
  return { account: current, lost: signedIn && lost, change, retry, allow };
}
