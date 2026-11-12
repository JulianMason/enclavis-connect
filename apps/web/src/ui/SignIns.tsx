import type { Thing } from "../data/types";

/* A provider signed in to more than once, one line per sign in: its name,
   how it signs in, when it was added, its state, and its own way out. Removing one leaves the
   others in place. */
export function SignIns({ thing, onRemove }: { thing: Thing; onRemove?: (one: Thing) => void }) {
  const rows = thing.signIns ?? [];
  if (rows.length < 2) return null;
  return <>
    <div>
      <dt>Sign ins</dt>
      <dd>{rows.length}</dd>
      <span></span>
    </div>
    <div className="keys">
      <ul aria-label={`${thing.name} sign ins`}>
        {rows.map((row) => (
          <li key={row.control.connectionId} className="k sign-in">
            <span className="k-face">
              <span className="k-said">{row.label}</span>
              <span className="k-tail">{row.added ? `${row.way}, added ${row.added}` : row.way}</span>
              <span className={`k-word state${row.state === "Ready" ? "" : " warn"}`}>{row.state}</span>
            </span>
            {onRemove ? (
              <button
                type="button" className="field-act" aria-label={`Remove ${row.label}`}
                onClick={() => onRemove({ ...thing, name: row.label, control: row.control, signIns: undefined })}
              >Remove</button>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  </>;
}
