import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import { THIS_MAC } from "../data/platform";
import { createControlTransport, onBrowserProof, onLan } from "../product-control";
import { CopyName } from "./Note";

/* Setup from a browser tab (browser-access.ts in connectd). Where Connect runs with no window, a
   tab opened from `enclavis-connect link` may add and attach for a short time; the sidebar says how
   long, and how to get more. Where the app runs, a refused tab asks it, and the app answers with one
   Approve. A tab on the local network never gets either. */

type Transport = ReturnType<typeof createControlTransport>;
type AccessV1 = {
  readonly askId?: string;
  readonly proof?: "link" | "ask";
  readonly app?: boolean;
  readonly leftMs?: number;
  readonly asked?: "waiting" | "approved" | "declined" | "expired";
  readonly asks?: readonly { readonly askId: string; readonly asker?: "tab" | "program" | "room"; readonly who?: string; readonly lines: readonly string[]; readonly expiresAt: string }[];
  /** A program ask the window approved whose plan changed before it ran. */
  readonly changed?: string;
};

const COMMAND = "enclavis-connect link";
const read = (transport: Transport) => transport.action<AccessV1>({ schema: "connect.control.v1", actionId: "browser_access.read", operation: "query", input: {} });
const change = (transport: Transport, input: Record<string, string>) => transport.action<AccessV1>({ schema: "connect.control.v1", actionId: "browser_access.change", operation: "commit", input });
const ARMED_MS = 1000;
const pause = (ms: number) => new Promise((done) => window.setTimeout(done, ms));
/** What the ask will do, in Connect's own words from the plan it names, one line each, then Decline and the one ink Approve on one equal track. Only who asks, and from where, differs. */
const asking = (who: string, lines: readonly string[], answer: (op: "approve" | "decline") => void) => (
  <>
    {lines.length === 1 ? `${who} asks to ${lines[0]!.charAt(0).toLowerCase()}${lines[0]!.slice(1)}.` : `${who} asks to:`}
    {lines.length === 1 ? null : lines.map((line) => <span className="toast-line" key={line}>{line}</span>)}
    <span className="ask-acts">
      <button type="button" data-button className="pill toast-act" onClick={() => answer("decline")}>Decline</button>
      <button type="button" data-button className="pill toast-act ink" onClick={() => answer("approve")}>Approve</button>
    </span>
  </>
);

/** Waits up to five minutes for the app to answer this tab's ask. */
const answered = async (transport: Transport, askId: string): Promise<AccessV1["asked"]> => {
  for (const end = Date.now() + 300_000; Date.now() < end;) {
    await pause(1500);
    const value = await read(transport).catch(() => undefined);
    if (!value) continue;
    if (value.askId !== askId) return undefined;
    if (value.asked !== "waiting") return value.asked;
  }
  return "expired";
};

/** Offers the proof a refused setup change needs, in a toast, and in the window answers the asks. Draws nothing of its own. */
export function BrowserAccess({ on }: { on: boolean }) {
  const transport = useMemo(() => createControlTransport(), []);
  const tab = on && transport.kind === "browser";
  useEffect(() => {
    if (!tab) return;
    return onBrowserProof((event) => {
      if (onLan()) return;
      event.preventDefault();
      const { proof, settle } = event.detail;
      if (proof === "link") {
        settle(false);
        toast(`To add or attach here, run ${COMMAND} in a terminal and open the address it prints.`, { action: { label: "Copy the command", onClick: () => void navigator.clipboard?.writeText(COMMAND) } });
        return;
      }
      let asking = false;
      void read(transport).then((value) => value.app === true, () => false).then((open) => {
        toast(open ? `Only you can allow this, in the Connect app on ${THIS_MAC}.` : `Only you can allow this. Open the Connect app on ${THIS_MAC}, then ask it.`, {
          duration: 20_000,
          onDismiss: () => { if (!asking) settle(false); },
          onAutoClose: () => { if (!asking) settle(false); },
          action: {
            label: "Ask the app",
            onClick: () => {
              asking = true;
              const id = toast("Asked. Approve it in the Connect app.", { duration: Infinity });
              void change(transport, { op: "ask" }).then(({ askId }) => askId ? answered(transport, askId) : undefined, () => undefined).then((result) => {
                toast.dismiss(id);
                if (result === "declined") toast("The Connect app declined this request.");
                else if (result === "expired") toast("This request expired. Try again to send a new one.");
                else if (result !== "approved") toast("Connect could not confirm this request. Check the app before trying again.");
                settle(result === "approved");
              });
            },
          },
        });
      });
    });
  }, [tab, transport]);

  const inWindow = on && transport.kind === "tauri";
  useEffect(() => {
    if (!inWindow) return;
    // One ask at a time, oldest first. It stays until this window answers it or it leaves Connect's list, which says why.
    let shown: { readonly askId: string; readonly expiresAt: number } | undefined;
    // A program ask this window approved, until Connect says whether its plan changed before it ran.
    const approved = new Set<string>();
    // Asks this window answered, so a read that left before the answer cannot show one again.
    const answered = new Set<string>();
    let stopped = false;
    const answer = (askId: string, asker: "tab" | "program" | "room" | undefined, op: "approve" | "decline") => {
      if (stopped || shown?.askId !== askId || Date.now() >= shown.expiresAt) return;
      const program = asker === "program";
      if (shown?.askId === askId) shown = undefined;
      answered.add(askId);
      if (program && op === "approve") approved.add(askId);
      toast.dismiss(askId);
      void change(transport, { op, askId }).catch(() => {
        // A cancelled system prompt leaves the same request pending. Only a fresh read may show it again.
        answered.delete(askId);
        approved.delete(askId);
        if (!stopped) toast("Connect could not confirm your answer. Check whether the request is still waiting.");
      });
    };
    void (async () => {
      while (!stopped) {
        const value = await read(transport).catch(() => undefined);
        if (stopped) return;
        const asks = value === undefined ? undefined : value.asks ?? [];
        if (value?.changed !== undefined && approved.delete(value.changed)) toast("Something changed after the ask. Connect changed nothing.");
        if (shown !== undefined && (Date.now() >= shown.expiresAt || (asks !== undefined && !asks.some((ask) => ask.askId === shown!.askId)))) {
          toast.dismiss(shown.askId);
          toast(Date.now() >= shown.expiresAt ? "That ask ran out of time." : "That ask has ended.");
          shown = undefined;
        }
        // Every ask lives as long after it was made, so the one that ends first is the oldest.
        const next = shown === undefined ? [...asks ?? []].filter((ask) => ask.lines.length > 0 && !answered.has(ask.askId)).sort((left, right) => Date.parse(left.expiresAt) - Date.parse(right.expiresAt))[0] : undefined;
        if (next !== undefined) {
          shown = { askId: next.askId, expiresAt: Date.parse(next.expiresAt) };
          const where = next.asker === "room" ? `${next.who ?? "Someone"} in Enclavis` : next.who ?? `${next.asker === "program" ? "A program" : "A browser tab"} on ${THIS_MAC}`;
          // A press meant for what was there before lands on Approve of a new ask, so Approve waits a moment first.
          const from = Date.now();
          toast(asking(where, next.lines, (op) => { if (op === "decline" || Date.now() - from >= ARMED_MS) answer(next.askId, next.asker, op); }), { id: next.askId, duration: Infinity, dismissible: false });
        }
        await pause(2000);
      }
    })();
    return () => { stopped = true; if (shown) toast.dismiss(shown.askId); };
  }, [inWindow, transport]);
  return null;
}

/** The sidebar's quiet line where a link gives this tab its right: how long it lasts, and the command for more. */
export function BrowserAccessLine() {
  const transport = useMemo(() => createControlTransport(), []);
  const [until, setUntil] = useState<number | null | undefined>(undefined);
  const [now, setNow] = useState(() => Date.now());
  const [more, setMore] = useState(false);
  useEffect(() => {
    if (transport.kind !== "browser" || onLan()) return;
    const look = () => void read(transport).then((value) => { setNow(Date.now()); setUntil(value.proof !== "link" ? undefined : value.leftMs === undefined ? null : Date.now() + value.leftMs); }, () => setUntil(undefined));
    look();
    const beat = window.setInterval(look, 30_000);
    const tick = window.setInterval(() => setNow(Date.now()), 15_000);
    const off = onBrowserProof(look);
    return () => { window.clearInterval(beat); window.clearInterval(tick); off(); };
  }, [transport]);
  if (until === undefined) return null;
  const minutes = until === null ? 0 : Math.ceil((until - now) / 60_000);
  return (
    <div className="side-access" role="status">
      <small>{minutes > 0 ? `This tab can add and attach for ${minutes} more ${minutes === 1 ? "minute" : "minutes"}.` : "This tab can only look now."}</small>
      {more
        ? <><small>Run <code>{COMMAND}</code> in a terminal and open the address it prints.</small><CopyName name={COMMAND} label="Copy" className="quiet" /></>
        : <button type="button" className="quiet" onClick={() => setMore(true)}>Get more time</button>}
    </div>
  );
}
