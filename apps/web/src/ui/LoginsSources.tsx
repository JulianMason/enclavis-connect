import { useId, useState } from "react";

import type { LoginsSourceV1, LoginsStatusV1 } from "../../../../packages/connect/src/contracts/logins";
import { Checkbox } from "./Checkbox";
import { ICONS, Logo } from "./icons";
import { WarnNote } from "./Note";
import { Sheet } from "./Sheet";
import { Switch } from "./Switch";
import type { LoginsChange } from "./Logins";

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;
/* The flat mark of each browser Connect reads. A browser with none wears the browser icon. */
const MARKS: Record<string, string> = { Chrome: "googlechrome.svg", Edge: "microsoftedge.svg", Brave: "brave.svg", Arc: "arc.svg", Vivaldi: "vivaldi.svg", Opera: "opera.svg", Firefox: "firefoxbrowser.svg" };
const markOf = (browser: string) => MARKS[browser] ? <Logo file={MARKS[browser]} /> : ICONS.browser;
const CHROMIUM = new Set(["Chrome", "Chromium", "Edge", "Brave", "Arc", "Vivaldi", "Opera"]);

export const importedLine = (logins: number, duplicates: number, passkeys = 0) => `Imported ${plural(logins, "login")}${passkeys > 0 ? ` and ${plural(passkeys, "passkey")}` : ""}, skipped ${plural(duplicates, "duplicate")}.`;

type Change = (next: LoginsChange, done?: (answer: LoginsStatusV1) => string | undefined) => void;

/* Asks for the Firefox primary password for one import. The password lives only in this sheet and the one request. */
function PrimaryPassword({ label, onImport, onClose }: { label: string; onImport: (password: string) => void; onClose: () => void }) {
  const id = useId();
  const [password, setPassword] = useState("");
  return (
    <Sheet label="Firefox primary password" onClose={onClose}>
      <form className="panel acct-confirm" onSubmit={(event) => { event.preventDefault(); if (password) onImport(password); }}>
        <div className="body-top"><h3>Firefox primary password</h3></div>
        <p className="acct-say">{label} has a primary password. Connect uses it for this import only and does not keep it.</p>
        <div className="field"><label htmlFor={id}>Primary password</label><input id={id} type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="off" spellCheck={false} autoFocus /></div>
        <div className="note-acts"><button type="submit" className="cta" disabled={!password}>Import</button><button type="button" className="pill" onClick={onClose}>Cancel</button></div>
      </form>
    </Sheet>
  );
}

/**
 * Logins from the browsers on this computer and from Apple Passwords. Find
 * counts what each browser keeps; Import reads the ticked ones. Each imported
 * browser stays in sync until its switch goes off.
 */
export function LoginsSources({ status, working, change }: { status: LoginsStatusV1; working: boolean; change: Change }) {
  const sources = status.sources ?? [];
  // Ticked by default: a browser not yet imported. One already imported stays in sync, so it is not ticked again.
  const [flipped, setFlipped] = useState<ReadonlySet<string>>(new Set());
  const [found, setFound] = useState(false);
  const [asking, setAsking] = useState<{ label: string; id: string }>();
  const [result, setResult] = useState<string>();
  const ticked = (source: LoginsSourceV1) => flipped.has(source.id) ? source.imported : !source.imported;
  const chosen = sources.filter(ticked).map((source) => source.id);
  const flip = (id: string) => setFlipped((was) => { const next = new Set(was); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const importChosen = (ids: readonly string[], primaryPassword?: string) => change({ op: "import_sources", ids: [...ids], ...(primaryPassword === undefined ? {} : { primaryPassword }) }, (answer) => {
    setFlipped(new Set());
    const line = answer.imported ? importedLine(answer.imported.logins, answer.imported.duplicates ?? 0) : undefined;
    setResult(line);
    return line;
  });
  const sourceOf = (label: string) => sources.find((source) => source.label === label);
  const waiting = status.exportWait;

  return (<>
    <section className="act-col">
      <h2>Browsers</h2>
      <p className="line">Connect looks for logins saved in Chrome, Edge, Brave, Arc, Firefox and other browsers on this computer. It counts them, and reads them only when you choose Import.</p>
      {sources.length > 0 ? (
        <div className="list logins-sources">
          {sources.map((source) => (
            <label key={source.id} className="set">
              <Checkbox checked={ticked(source)} disabled={working} onCheckedChange={() => flip(source.id)} aria-label={`Import ${source.label}`} />
              {markOf(source.browser)}
              <span>{source.label}<small className={source.problem ? "warn" : undefined}>{source.problem ?? `${plural(source.count, "login")}${source.imported ? (source.sync ? ". Kept in sync." : ". Imported.") : ""}`}</small></span>
              {source.imported ? <Switch checked={source.sync} disabled={working} aria-label={`Keep ${source.label} in sync`} onCheckedChange={(on) => change({ op: "sync", id: source.id, on }, () => on ? `${source.label} is kept in sync.` : `${source.label} is no longer kept in sync.`)} /> : null}
            </label>
          ))}
        </div>
      ) : found && !working ? <p className="line" role="status">Connect found no browser with saved logins.</p> : null}
      {(status.sourceProblems ?? []).map((problem) => {
        const source = sourceOf(problem.label);
        const fix = problem.primaryPassword && source ? <button type="button" className="btn" onClick={() => setAsking({ label: problem.label, id: source.id })}>Enter password</button>
          : source && CHROMIUM.has(source.browser) ? <button type="button" className="btn" disabled={working} onClick={() => change({ op: "export", app: "chrome" })}>Export from Chrome</button> : undefined;
        return <WarnNote key={problem.label} role="status" fix={fix}>{problem.label}: {problem.reason}.</WarnNote>;
      })}
      <div className="logins-acts">
        <span className="act-row">
          <button type="button" className="btn" disabled={working} onClick={() => { setFound(true); change({ op: "find" }); }}>{sources.length > 0 ? "Find again" : "Find my logins"}</button>
          {sources.length > 0 ? <button type="button" className="btn main" disabled={working || chosen.length === 0} onClick={() => importChosen(chosen)}>Import</button> : null}
        </span>
      </div>
      {result ? <p className="line logins-note" role="status">{result}</p> : null}
      <p className="line logins-note">On a Mac, macOS asks once for each browser before Connect reads its logins. Choose Allow. Connect keeps the browser key, so it does not ask again.</p>
    </section>
    <section className="act-col">
      <h2>Apple Passwords</h2>
      {waiting ? (
        <div className="made logins-wait" role="status">
          <span>Waiting for the export file. {waiting.steps} Connect imports it, then deletes it.</span>
          <div className="act-row"><button type="button" className="btn" disabled={working} onClick={() => change({ op: "export_cancel" })}>Cancel</button></div>
        </div>
      ) : (
        <div className="list act-col">
          <div className="set"><Logo file="apple.svg" /><span>Passwords and Safari<small>{status.exported ? `${importedLine(status.exported.logins, status.exported.duplicates)} Connect deleted the export file.` : "Connect opens Passwords at its export step and imports the file you save."}</small></span>
            <span className="act-row"><button type="button" className="btn" disabled={working} onClick={() => change({ op: "export", app: "passwords" })}>Export from Passwords</button></span>
          </div>
        </div>
      )}
      <p className="line logins-note">{status.appleNote}</p>
    </section>
    {asking ? <PrimaryPassword label={asking.label} onClose={() => setAsking(undefined)} onImport={(password) => { const id = asking.id; setAsking(undefined); importChosen([id], password); }} /> : null}
  </>);
}
