import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createControlTransport, onLan } from "../product-control";
import type { EnclavisAccountSnapshotV1 } from "../../../../packages/connect/src/contracts/types";
import { FINDER } from "../data/platform";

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
  catch (error) { throw new Error(said(error, "The folder picker did not open. Try again. If it happens again, quit and reopen Connect.")); }
};

export const revealFolder = async (projectId: string): Promise<void> => {
  try { await invoke()?.("connect_reveal_project_folder", { projectId }); }
  catch (error) { throw new Error(said(error, `${FINDER} could not show that folder. It may have moved. Choose Change to link it again.`)); }
};

/** Shows the folder a harness reads Skills from in Finder. The host looks the folder up itself. */
export const revealSkillFolder = async (agentId: string): Promise<void> => {
  try { await invoke()?.("connect_reveal_skill_folder", { agentId }); }
  catch (error) { throw new Error(said(error, `${FINDER} could not show that folder. It may have moved.`)); }
};

/** Where an enclavis-connect:// link asked the window to go. The host already checked the link and keeps only this. */
type DesktopLink = { readonly harness?: unknown; readonly wake?: unknown; readonly connect?: unknown };
const takeLink = async (): Promise<DesktopLink | null> => {
  try { const got = await invoke()?.("connect_take_link"); return typeof got === "object" && got !== null ? got : null; }
  catch { return null; }
};

/** Follows a link to one harness's levels on Account, or to a service a harness asked the owner to connect. A harness this Mac does not have, or no harness, opens Home.
 *  Answers the run the last link named, so its list shows it even when it is older than the rows shown. */
export function useDesktopLink(account: EnclavisAccountSnapshotV1 | undefined, open: string | null, go: (open: string | null) => void, connect: (service: string) => void): string | undefined {
  const [link, setLink] = useState<DesktopLink | null>(null);
  const [linked, setLinked] = useState<string>();
  useEffect(() => {
    if (invoke() === undefined) return;
    const take = () => void takeLink().then((got) => { if (got !== null) setLink(got); });
    take();
    window.addEventListener("connect-link", take);
    return () => window.removeEventListener("connect-link", take);
  }, []);
  useEffect(() => {
    if (link === null) return;
    if (typeof link.connect === "string") { setLink(null); connect(link.connect); return; }
    const harness = typeof link.harness === "string" ? link.harness : undefined;
    if (harness !== undefined && account === undefined) return;
    if (harness === undefined || !account?.roomWake?.agents.some((agent) => agent.agentKey === harness)) { setLink(null); if (open !== null) go(null); return; }
    if (open !== "account") { go("account"); return; }
    document.querySelector(`[data-harness="${CSS.escape(harness)}"]`)?.scrollIntoView({ block: "start" });
    /* A link to one run brings that run into view with the focus ring. A run no longer listed leaves the harness in view. */
    const wake = typeof link.wake === "string" ? link.wake : undefined;
    if (wake !== linked) { setLinked(wake); return; }
    const run = wake === undefined ? null : document.querySelector<HTMLElement>(`[data-wake="${CSS.escape(wake)}"]`);
    if (run !== null) {
      run.dataset.linked = "";
      run.addEventListener("blur", () => { delete run.dataset.linked; }, { once: true });
      run.scrollIntoView({ block: "center" });
      run.focus({ preventScroll: true });
    }
    setLink(null);
  });
  return linked;
}

const SIGNED_IN = new Set(["ready", "reauth_required", "unavailable"]);
const POLL_MS = 5_000;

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
  // App hands a fresh copy every few seconds; reading it through a ref keeps one timer, so one call per tick.
  const base = useRef(account);
  base.current = account;
  const signedIn = account !== undefined && SIGNED_IN.has(account.state);

  useEffect(() => {
    // A device on the local network may not read the account; the status still carries what it shows.
    if (transport === undefined || !signedIn || onLan()) return;
    let gone = false;
    let reading = false;
    const read = async () => {
      if (reading) return;
      reading = true;
      try {
        // After Allow the daemon asks Enclavis again on its own, so this only reads.
        const snapshot = await transport.action<EnclavisAccountSnapshotV1>({ schema: "connect.control.v1", actionId: "enclavis.account", operation: "query", input: {} });
        if (!gone) { setHeld({ base: base.current, snapshot }); setLost(false); }
      } catch { if (!gone) setLost(true); } finally { reading = false; }
    };
    const back = () => { if (document.visibilityState === "visible") void read(); };
    void read();
    const timer = window.setInterval(() => void read(), POLL_MS);
    window.addEventListener("focus", back); document.addEventListener("visibilitychange", back);
    return () => { gone = true; window.clearInterval(timer); window.removeEventListener("focus", back); document.removeEventListener("visibilitychange", back); };
  }, [transport, signedIn]);

  const change = useCallback(async (input: RoomWakeChange): Promise<EnclavisAccountSnapshotV1> => {
    if (commit === undefined) throw new Error("Connect is not running, so nothing was changed. Start Connect, then try again.");
    const snapshot = await commit(input);
    setHeld({ base: account, snapshot });
    return snapshot;
  }, [commit, account]);

  const retry = useCallback(async (): Promise<void> => {
    if (transport === undefined) throw new Error("Connect is not running, so nothing was tried. Start Connect, then try again.");
    const snapshot = await transport.action<EnclavisAccountSnapshotV1>({ schema: "connect.control.v1", actionId: "enclavis.retry", operation: "commit", input: {} });
    setHeld({ base: account, snapshot });
  }, [transport, account]);

  /** Allows every refused agent. True when Enclavis wants the owner on its page, which then opens; otherwise the account is read again so the note clears. */
  const allow = useCallback(async (): Promise<boolean> => {
    if (transport === undefined) throw new Error("Connect is not running, so nothing was asked. Start Connect, then try again.");
    const result = await transport.action<{ readonly url: string | null }>({ schema: "connect.control.v1", actionId: "enclavis.allow", operation: "commit", input: {} });
    if (result.url === null) {
      const snapshot = await transport.action<EnclavisAccountSnapshotV1>({ schema: "connect.control.v1", actionId: "enclavis.account", operation: "query", input: {} });
      // A slow allow outlives the copy of the account it started from, so the answer replaces the copy shown now.
      setHeld({ base: base.current, snapshot });
      return false;
    }
    const page = allowPage(result.url, account?.signInOrigin);
    if (page === undefined) throw new Error("Enclavis sent back an address Connect does not trust, so nothing was opened. Try again. If it happens again, sign in to Enclavis again from Account.");
    await transport.openAuthorization(page);
    return true;
  }, [transport, account]);

  const current = held !== null && held.base === account && held.snapshot.state === account?.state ? held.snapshot : account;
  return { account: current, lost: signedIn && lost, change, retry, allow };
}
