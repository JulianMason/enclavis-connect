import type { Thing } from "../data/types";

/* A provider signed in to more than once, one line per sign in: its name,
   how it signs in, when it was added to the minute, which one is newest, its
   state, and its own way out. Removing one leaves the others in place, and the
   confirm says so. */
export function SignIns({ thing, onRemove }: { thing: Thing; onRemove?: (one: Thing, keeps: string) => void }) {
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
        {rows.map((row) => {
          const named = `the ${row.way} sign in${row.added ? ` added ${row.added}` : ""}`;
          return (
            <li key={row.control.connectionId} className="k sign-in">
              <span className="k-face">
                <span className="k-said">{row.label}</span>
                <span className="k-tail">{row.added ? `${row.way}, added ${row.added}` : row.way}</span>
                {row.newest ? <span className="k-home">Newest</span> : null}
                <span className={`k-word state${row.state === "Ready" ? "" : " warn"}`}>{row.state}</span>
              </span>
              {onRemove ? (
                <button
                  type="button" className="field-act" aria-label={`Remove ${named}`}
                  onClick={() => onRemove({ ...thing, name: named, control: row.control, signIns: undefined }, keeps(rows.length - 1))}
                >Remove</button>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  </>;
}
