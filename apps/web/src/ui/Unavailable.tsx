import { useEffect, useState } from "react";

import type { ControlTransport } from "../product-control/types";
import { ControlTransportFailure } from "../product-control/transport";
import { Confirm } from "./AccountSheets";
import { ICONS } from "./icons";
import { MAC, THIS_MAC } from "../data/platform";

/** What the window knows when a read of the service fails. */
export interface ServiceFailure { readonly code: string; readonly message: string }

type Act = "retry" | "start" | "restart" | "reset" | "log" | "relaunch" | "quit";
interface Said { readonly what: string; readonly todo: string; readonly code?: string; readonly wait?: boolean; readonly acts?: readonly Act[] }

/** A wait longer than this is not a wait. The window says what to do instead. */
const WAIT_LIMIT_MS = 60_000;

const ACT_WORDS: Record<Act, string> = { retry: "Try again", start: "Start the service", restart: "Restart the service", reset: "Reset data", log: "Open the log", relaunch: "Quit and reopen", quit: "Quit" };

/* A normal step shows no code: a person quotes a code only for a real failure. */
const WAITING: Readonly<Record<string, Said>> = {
  starting: { what: "The Connect service is starting.", todo: "Wait. This window shows Connect when the service is ready.", wait: true },
  crashed: { what: "The Connect service stopped because of an error.", todo: "Wait. The service starts again on its own in a few seconds.", code: "CONNECT_SVC_CRASH", wait: true },
  answering: { what: "The Connect service answers.", todo: "Wait. This window loads Connect on its own.", wait: true },
};

const LATE: Readonly<Record<string, Said>> = {
  starting: { what: "The Connect service did not finish starting in one minute.", todo: "Restart the service.", code: "CONNECT_SVC_SLOW", acts: ["restart"] },
  crashed: { what: "The Connect service stops each time it starts.", todo: "Open the log to see the error. Then restart the service.", code: "CONNECT_SVC_CRASH_LOOP", acts: ["restart", "log"] },
  answering: { what: "The Connect service runs, but this window cannot read it.", todo: "Quit Connect and open it again.", code: "CONNECT_APP_WINDOW", acts: ["relaunch"] },
};

const ACTION: Readonly<Record<string, Said>> = {
  stopped: { what: "The Connect service is not running.", todo: "Start the service.", code: "CONNECT_SVC_STOPPED", acts: ["start"] },
  not_answering: { what: "The Connect service runs, but it does not answer.", todo: "Restart the service.", code: "CONNECT_SVC_HUNG", acts: ["restart"] },
  socket_refused: { what: "The Connect service refuses the connection from this window.", todo: "Restart the service.", code: "CONNECT_SOCKET_REFUSED", acts: ["restart"] },
  version_mismatch: { what: "The Connect service is from a different version of Connect.", todo: "Restart the service to use the version of this app.", code: "CONNECT_SVC_VERSION", acts: ["restart"] },
  keychain_failed: { what: "The Connect service could not open its keys in the macOS keychain.", todo: "Unlock your keychain, or let Connect use it. Then restart the service.", code: "CONNECT_KEYCHAIN", acts: ["restart", "log"] },
  data_unreadable: { what: "The Connect service cannot read its data folder.", todo: "Your user must be able to read and change the Enclavis Connect folder in Application Support. Fix the access. Then restart the service.", code: "CONNECT_DATA_ACCESS", acts: ["restart"] },
  start_failed: { what: "The Connect service tried to start and then stopped.", todo: "Open the log to see the error. Then restart the service.", code: "CONNECT_SVC_START_FAILED", acts: ["restart", "log"] },
  app_damaged: { what: "Part of the Connect app is missing.", todo: "Install Connect again. Then quit and reopen it.", code: "CONNECT_APP_DAMAGED", acts: ["relaunch"] },
};

const UNKNOWN: Said = { what: "This window cannot reach the Connect service, and it cannot tell why.", todo: "Try again. If it does not come back, open the log to see what stopped it.", code: "CONNECT_UNKNOWN", acts: ["retry", "log"] };
const CHECKING: Said = { what: "Connect is not answering.", todo: "This window checks why.", wait: true };

const browserSaid = (failure: ServiceFailure): Said => failure.code === "unreachable" || failure.code === "timeout"
  ? { what: "This page lost its link to the Connect service.", todo: `Make sure Connect is open on ${THIS_MAC}. This page asks again on its own.`, code: "CONNECT_WEB_LOST", acts: ["retry"] }
  : { what: "Connect did not load in this page.", todo: failure.message, code: "CONNECT_WEB_ERROR", acts: ["retry"] };

/* The window cannot reach the service. It says why, what to do, and a short
   code to quote. The raw detail is in the service log, not here. */
export function Unavailable({ failure, transport, onRetry }: { failure: ServiceFailure; transport: ControlTransport; onRetry: () => Promise<void> }) {
  const service = transport.service;
  const [since] = useState(() => Date.now());
  const [cause, setCause] = useState<string | null>(null);
  const [busy, setBusy] = useState<Act | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [resetFailure, setResetFailure] = useState<Said | null>(null);

  /* Each failed read gives a new failure, so the cause is read again on the same beat. */
  useEffect(() => {
    if (!service) return;
    let current = true;
    service.diagnose().then((next) => { if (current) setCause(next); }, () => { if (current) setCause("unknown"); });
    return () => { current = false; };
  }, [failure, service]);

  const late = Date.now() - since >= WAIT_LIMIT_MS;
  const said = resetFailure ?? (!service ? browserSaid(failure)
    : cause === null ? CHECKING
    : WAITING[cause] ? (late ? LATE[cause]! : WAITING[cause]!)
    : ACTION[cause] ?? UNKNOWN);

  /* Never offer a second reset while the first result still needs review. */
  const acts: readonly Act[] = [...said.acts ?? [], ...(service && !said.wait && !resetFailure ? ["reset" as const] : []), ...(service ? ["quit" as const] : [])];

  const act = async (which: Act) => {
    setBusy(which); setNote(null);
    try {
      if (which === "log") await service?.openLog();
      else if (which === "relaunch") await service?.relaunch();
      else if (which === "quit") { await service?.quit(); return; }
      else if (which === "start") await service?.start();
      else if (which === "restart") await service?.restart();
      /* The last line of the preview tells a terminal how to apply it; here the dialog does that. */
      else if (which === "reset") { setPreview((await service!.resetPreview()).trimEnd().split("\n").slice(0, -1).join("\n")); return; }
      if (which !== "log") await onRetry();
    } catch {
      setNote(which === "log" ? MAC ? "Console could not open the log. Open Console from Applications, then search for Enclavis Connect." : "The log could not be opened. It is connectd.error.log in ~/.local/state/enclavis-connect." : which === "reset" ? "Connect could not prepare a reset. Check the data folder and any unfinished update or backup." : "The service did not start. Open the log to see why.");
    } finally { setBusy(null); }
  };

  const reset = async () => {
    setBusy("reset");
    try {
      await service!.reset();
      setResetFailure({ what: "Connect moved your data to a backup.", todo: "Wait for the service to answer or open the log.", acts: ["retry", "log"] });
      await onRetry().catch(() => undefined);
    } catch (error) {
      const known = error instanceof ControlTransportFailure && error.code.startsWith("reset_");
      setResetFailure({ what: known ? error.message : "Check the data and backup folders before continuing.", todo: "", acts: known && error.code === "reset_start_failed" ? ["log", "start"] : ["log"] });
    } finally { setPreview(null); setBusy(null); }
  };

  return (
    <>
      <p className="lifting alone unavailable" role="status" aria-live="polite">
        {said.wait ? <span className="well starting"><i></i></span> : <span className="unavailable-mark">{ICONS["warn"]}</span>}
        <span className="unavailable-what">{said.what}</span>
        {said.todo && <span className="lifting-why">{said.todo}</span>}
        {acts.length > 0 ? (
          <span className="unavailable-acts">
            {acts.map((which, index) => (
              <button key={which} className={index === 0 && which !== "quit" ? "add" : "add quiet"} type="button" disabled={busy !== null} onClick={() => void act(which)}>
                {busy === which && which !== "log" ? "Working…" : ACT_WORDS[which]}
              </button>
            ))}
          </span>
        ) : null}
        {note ? <span className="lifting-why unavailable-note">{note}</span> : null}
        {said.code ? <span className="unavailable-code">{said.code}</span> : null}
      </p>
      {preview !== null ? <Confirm title="Reset data?" say={`${preview}\nConnect stops, moves it, and starts again empty.`} act="Reset data" onConfirm={reset} onClose={() => setPreview(null)} /> : null}
    </>
  );
}
