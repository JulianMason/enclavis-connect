import { borrowedSentence } from "../../../../packages/connect/src/contracts/harness-sign-in-policy";
import type { Thing } from "../data/types";
import { useRecheck } from "./ConnectionCheck";

type Row = NonNullable<Thing["signIns"]>[number];

/* A provider signed in to more than once, one line per sign in: its name,
   how it signs in, when it was added to the minute, which one is newest, its
   state, when its service last answered with a way to ask again, and its
   own way out. Removing one leaves the others in place, and the
   confirm says so. */
export function SignIns({ thing, onRemove, onSignInAgain }: { thing: Thing; onRemove?: (one: Thing, keeps: string) => void; onSignInAgain?: (one: Thing) => void }) {
  const rows = thing.signIns ?? [];
  if (rows.length < 2) return null;
  const keeps = (left: number) =>
    `${left === 1 ? `Your other ${thing.name} sign in stays` : `Your other ${left} ${thing.name} sign ins stay`}, so harnesses keep using ${thing.name} models.`;
  return <>
    <div>
      <dt>Sign ins</dt>
      <dd>{rows.length}</dd>
      <span></span>
    </div>
    <div className="keys">
      <ul aria-label={`${thing.name} sign ins`}>
        {rows.map((row) => <SignInRow key={row.control.connectionId} row={row} onSignInAgain={onSignInAgain && row.control.signsInAgain ? () => onSignInAgain({ ...thing, name: row.label, control: row.control, signIns: undefined }) : undefined} onRemove={onRemove ? (named) => onRemove({ ...thing, name: named, control: row.control, signIns: undefined }, keeps(rows.length - 1)) : undefined} />)}
      </ul>
    </div>
  </>;
}

function SignInRow({ row, onRemove, onSignInAgain }: { row: Row; onRemove?: (named: string) => void; onSignInAgain?: () => void }) {
  const named = `the ${row.way} sign in${row.added ? ` added ${row.added}` : ""}`;
  const local = row.control.authorityId === "local";
  const borrowed = row.control.borrowed;
  const { busy, said, check, when } = useRecheck(row.control.connectionId, row.label, row.control.lastChecked, row.control.lastCheckFailed);
  const tail = [row.way, row.added ? `added ${row.added}` : "", local ? (when ? `checked ${when}` : "not checked yet") : ""].filter(Boolean).join(", ");
  return (
    <li>
      <div className="k sign-in">
        <span className="k-face">
          <span className="k-said">{row.label}</span>
          <span className="k-tail" title={tail}>{tail}</span>
          {row.newest ? <span className="k-home">Newest</span> : null}
          <span className={`k-word state${row.state === "Ready" ? "" : row.state === "Disabled" ? " idle" : " warn"}`}>{row.state}</span>
        </span>
        {local ? (
          <button type="button" className="field-act" aria-label={`Check ${named} again`} aria-busy={busy} disabled={busy} onClick={() => void check()}>
            {busy ? "Checking…" : "Check"}
          </button>
        ) : null}
        {onSignInAgain ? <button type="button" className="field-act" aria-label={`${row.control.borrowed ? "Sign in properly" : "Sign in again"} for ${named}`} onClick={onSignInAgain}>{row.control.borrowed ? "Sign in properly" : "Sign in again"}</button> : null}
        {onRemove ? <button type="button" className="field-act" aria-label={`Remove ${named}`} onClick={() => onRemove(named)}>Remove</button> : null}
      </div>
      {borrowed?.problem ? <span className="check-said bad">{borrowedSentence(borrowed.harness, borrowed.problem)}</span> : null}
      {said ? <span className={`check-said${said.bad ? " bad" : ""}`} role="status">{said.text}</span> : null}
    </li>
  );
}
