import type { Thing } from "../data/types";
import { Face } from "./Cluster";
import { Deeds, type Deed } from "./Deeds";

/* The providers you are already signed in to, as one line of marks above the
   catalogue. It is the same promise the connections catalogue makes at the top
   of its own page, so it reads the same way: what you have, then what you
   could have. */
export function PlaceStrip({ list, deedsFor, onOpen }: {
  list: Thing[];
  deedsFor: (name: string) => Deed[] | null;
  onOpen: (name: string) => void;
}) {
  if (!list.length) return null;
  return (
    <section className="shelf">
      <div className="shelf-top">
        <h4>Connected<span className="count num">{list.length}</span></h4>
      </div>
      <div className="strip">
        {list.map((row) => {
          const deeds = deedsFor(row.name);
          return (
            <span key={row.name} className="strip-app">
              <button
                type="button" className="strip-open" title={row.state}
                onClick={() => onOpen(row.name)}
              >
                <Face item={row} />
                <span>{row.name}</span>
              </button>
              {deeds?.length ? <Deeds of={row.name} list={deeds} /> : null}
            </span>
          );
        })}
      </div>
    </section>
  );
}
