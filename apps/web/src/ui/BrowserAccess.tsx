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
  readonly proof?: "link" | "ask";
  readonly app?: boolean;
  readonly leftMs?: number;
  readonly asked?: "waiting" | "approved" | "declined";
  readonly asks?: readonly { readonly askId: string; readonly asker?: "tab" | "program"; readonly lines: readonly string[]; readonly expiresAt: string }[];
  /** A program ask the window approved whose plan changed before it ran. */
  readonly changed?: string;
};

const COMMAND = "enclavis-connect link";
const read = (transport: Transport) => transport.action<AccessV1>({ schema: "connect.control.v1", actionId: "browser_access.read", operation: "query", input: {} });
const change = (transport: Transport, input: Record<string, string>) => transport.action<AccessV1>({ schema: "connect.control.v1", actionId: "browser_access.change", operation: "commit", input });
const pause = (ms: number) => new Promise((done) => window.setTimeout(done, ms));
/** What the ask will do, in Connect's own words from the plan it names, one line each, then Decline and the one ink Approve on one equal track. Only who asks differs. */
const asking = (who: string, lines: readonly string[], answer: (op: "approve" | "decline") => void) => (
  <>
    {lines.length === 1 ? `${who} on ${THIS_MAC} asks to ${lines[0]!.charAt(0).toLowerCase()}${lines[0]!.slice(1)}.` : `${who} on ${THIS_MAC} asks to:`}
    {lines.length === 1 ? null : lines.map((line) => <span className="toast-line" key={line}>{line}</span>)}
    <span className="ask-acts">
      <button type="button" data-button className="pill toast-act" onClick={() => answer("decline")}>Decline</button>
      <button type="button" data-button className="pill toast-act ink" onClick={() => answer("approve")}>Approve</button>
    </span>
  </>
);

/** Waits up to five minutes for the app to answer this tab's ask. */
const answered = async (transport: Transport): Promise<boolean> => {
  for (let tries = 0; tries < 200; tries += 1) {
    await pause(1500);
    const asked = await read(transport).then((value) => value.asked, () => undefined);
    if (asked !== "waiting") return asked === "approved";
  }
  return false;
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
              void change(transport, { op: "ask" }).then(() => answered(transport), () => false).then((yes) => { toast.dismiss(id); settle(yes); });
            },
          },
        });
      });
    });
  }, [tab, transport]);

  const inWindow = on && transport.kind === "tauri";
  useEffect(() => {
    if (!inWindow) return;
    // Each ask stays until this window answers it or it leaves Connect's list, which says why.
    const shown = new Map<string, number>();
    // A program ask this window approved, until Connect says whether its plan changed before it ran.
    const approved = new Set<string>();
    let stopped = false;
    const answer = (askId: string, program: boolean, op: "approve" | "decline") => {
      shown.delete(askId);
      if (program && op === "approve") approved.add(askId);
      toast.dismiss(askId);
      void change(transport, { op, askId }).catch(() => toast(program ? "That ask has ended. The program can ask again." : "That ask has ended. The tab can ask again."));
    };
    void (async () => {
      while (!stopped) {
        const value = await read(transport).catch(() => undefined);
        const asks = value === undefined ? undefined : value.asks ?? [];
        if (value?.changed !== undefined && approved.delete(value.changed)) toast("Something changed after the ask. Connect changed nothing.");
        for (const [askId, expiresAt] of asks === undefined ? [] : shown) {
          if (asks!.some((ask) => ask.askId === askId)) continue;
          shown.delete(askId);
          toast.dismiss(askId);
          toast(Date.now() >= expiresAt ? "That ask ran out of time." : "That ask has ended.");
        }
        for (const ask of asks ?? []) {
          if (shown.has(ask.askId) || ask.lines.length === 0) continue;
          shown.set(ask.askId, Date.parse(ask.expiresAt));
          const program = ask.asker === "program";
          toast(asking(program ? "A program" : "A browser tab", ask.lines, (op) => answer(ask.askId, program, op)), { id: ask.askId, duration: Infinity });
        }
        await pause(2000);
      }
    })();
    return () => { stopped = true; };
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
