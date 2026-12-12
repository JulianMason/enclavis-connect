import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import type { LoginsStatusV1 } from "../../../../packages/connect/src/contracts/logins";
import { Confirm } from "./AccountSheets";
import { ICONS } from "./icons";
import { CopyName, WarnNote } from "./Note";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./Select";
import { Sheet } from "./Sheet";
import { importedLine, LoginsSources } from "./LoginsSources";
import { Switch } from "./Switch";
import { onLan } from "../product-control/transport";
import { ON_HOST_ONLY } from "../product-control/plain";

export type LoginsChange = { op: "create" | "unlock" | "lock" | "import" | "find" | "export_cancel" } | { op: "always" | "ask"; id: string } | { op: "allow_all"; on: boolean }
  | { op: "import_sources"; ids: string[]; primaryPassword?: string } | { op: "sync"; id: string; on: boolean } | { op: "export"; app: "passwords" | "chrome" };
/** Reads Logins and makes one change. Each answer is the status after it. A refusal throws with Connect's reason. */
export interface LoginsControl {
  read(): Promise<LoginsStatusV1>;
  change(change: LoginsChange): Promise<LoginsStatusV1>;
}

const said = (error: unknown): string => error instanceof Error && error.message ? error.message : typeof error === "string" && error ? error : "Connect did not answer. Try again.";
const minutes = (seconds: number) => seconds < 90 ? "less than 2 minutes" : `about ${Math.round(seconds / 60)} minutes`;

/* Shows the 24 words once. The words live only in this sheet; closing it drops them. */
function RecoveryKit({ words, onClose }: { words: string; onClose: () => void }) {
  return (
    <Sheet label="Recovery kit" onClose={onClose}>
      <div className="panel acct-confirm">
        <div className="body-top"><h3>Recovery kit</h3></div>
        <p className="acct-say">Save these words somewhere safe. Connect cannot show them again.</p>
        <ol className="kit-words">{words.trim().split(/\s+/).map((word, index) => <li key={index}>{word}</li>)}</ol>
        <div className="note-acts"><CopyName name={words} label="Copy" className="cta" /><button type="button" className="pill" data-first onClick={onClose}>Done</button></div>
      </div>
    </Sheet>
  );
}

/**
 * Logins: the vault Connect keeps through Deadbolt. Set up, unlock and lock,
 * import, and how each login may be used. Making the vault, importing,
 * unlocking and less asking take this window.
 */
export function Logins({ control, pulse }: { control?: LoginsControl; pulse?: unknown }) {
  const [status, setStatus] = useState<LoginsStatusV1>();
  const [kit, setKit] = useState<string>();
  const [working, setWorking] = useState(false);
  const [asking, setAsking] = useState(false);
  const reread = useCallback(() => { void control?.read().then(setStatus, (error: unknown) => toast(said(error))); }, [control]);
  useEffect(reread, [reread]);
  // A sync or an export finishes on its own. Connect's projection moves when it does, and the page reads again, at most every few seconds.
  const lastRead = useRef(Date.now());
  useEffect(() => {
    if (pulse === undefined) return;
    const timer = setTimeout(() => { lastRead.current = Date.now(); reread(); }, Math.max(0, lastRead.current + 4_000 - Date.now()));
    return () => clearTimeout(timer);
  }, [pulse, reread]);
  const change = (next: LoginsChange, done?: (answer: LoginsStatusV1) => string | undefined) => {
    setWorking(true);
    void control?.change(next).then(({ recoveryKit, ...answer }) => {
      setStatus(answer);
      if (recoveryKit) setKit(recoveryKit);
      const line = answer.problem ? undefined : done?.(answer);
      if (line) toast(line);
    }, (error: unknown) => toast(said(error))).finally(() => setWorking(false));
  };
  const top = (body: ReactNode) => <div className="panel logins act-col" key="logins"><div className="body-top"><h3 tabIndex={-1}>Logins</h3></div>{body}{kit ? <RecoveryKit words={kit} onClose={() => setKit(undefined)} /> : null}</div>;
  if (control === undefined) return top(<p className="a-none">{onLan() ? ON_HOST_ONLY : "Logins show when Connect is running."}</p>);
  if (status === undefined) return top(<p className="a-none" role="status">Reading Logins.</p>);

  const problem = status.problem ? <WarnNote role="status">{status.problem.reason}. {status.problem.cause}. {status.problem.fix}.</WarnNote> : null;
  if (status.state === "unavailable") return top(<>{problem ?? <p className="a-none">Logins is not available on this computer.</p>}</>);
  if (status.state === "not_set_up" || status.state === "setting_up") return top(<>
    {problem}
    <section>
      <h2>Set up</h2>
      <p className="line">Connect keeps your logins in a vault on this computer. A harness uses a login, but never sees it.</p>
      <div className="act-row"><button type="button" className="btn main" disabled={working || status.state === "setting_up"} onClick={() => change({ op: "create" })}>{status.state === "setting_up" ? "Setting up" : "Set up Logins"}</button></div>
    </section>
  </>);

  const open = status.state === "unlocked";
  const logins = status.logins ?? [];
  return top(<>
    {problem}
    <section className="act-col">
      <h2>Vault</h2>
      <div className="list act-col">
        <div className="set">{ICONS.key}<span>{open ? "Unlocked" : "Locked"}<small>{open ? (status.locksInSeconds === undefined ? "Harnesses can ask to use a login." : `Locks itself in ${minutes(status.locksInSeconds)} without use.`) : "Unlock to use or change your logins."}</small></span>
          <span className="act-row">
            {open ? <button type="button" className="btn" disabled={working} onClick={() => change({ op: "lock" }, () => "Logins is locked.")}>Lock</button>
              : <button type="button" className="btn main" disabled={working} onClick={() => change({ op: "unlock" }, () => "Logins is unlocked.")}>Unlock</button>}
            <button type="button" className="btn" disabled={working} onClick={() => change({ op: "import" }, (answer) => answer.imported ? importedLine(answer.imported.logins, answer.imported.duplicates ?? 0, answer.imported.passkeys) : undefined)}>Import a file</button>
          </span>
        </div>
      </div>
      <p className="line logins-note">Import a file takes a CSV, a Bitwarden JSON with passkeys, or a 1Password 1PUX file.</p>
    </section>
    <LoginsSources status={status} working={working} change={change} />
    <section>
      <h2>Saved logins</h2>
      {!open ? <p className="line">Unlock to see your logins.</p> : logins.length === 0 ? <p className="line">No logins yet. Find your browser logins, or import a file.</p> : (
        <div className="list">
          {logins.map((login) => (
            <div key={login.id} className="set">
              <span>{login.title}<small>{login.site ?? "No site saved, so it asks each time."}</small></span>
              <Select value={login.always ? "always" : "ask"} disabled={working || login.site === undefined} onValueChange={(next) => change(next === "always" ? { op: "always", id: login.id } : { op: "ask", id: login.id }, () => `${login.title}: ${next === "always" ? "Always allow" : "Ask each time"}.`)}>
                <SelectTrigger className="sel" aria-label={`Use of ${login.title}`}><SelectValue /></SelectTrigger>
                <SelectContent><SelectItem value="ask">Ask each time</SelectItem><SelectItem value="always">Always allow</SelectItem></SelectContent>
              </Select>
            </div>
          ))}
        </div>
      )}
    </section>
    <section>
      <h2>Access</h2>
      <div className="list">
        <div className="set"><span>Allow all logins<small>{status.allowAllHelp}</small></span>
          <Switch checked={status.allowAll} disabled={working} aria-label="Allow all logins" onCheckedChange={(on) => on ? setAsking(true) : change({ op: "allow_all", on: false }, () => "Each login asks again.")} />
        </div>
      </div>
    </section>
    <div className="banner quiet">{ICONS.info}<span>{status.network}</span></div>
    <div className="banner quiet">{ICONS.info}<span>{status.unlock}</span></div>
    {asking ? <Confirm title="Allow all logins?" say={status.allowAllHelp} act="Allow all" onConfirm={() => { setAsking(false); change({ op: "allow_all", on: true }, () => "Every login runs without asking."); }} onClose={() => setAsking(false)} /> : null}
  </>);
}
