import { useMemo, useState } from "react";

import { packDeed } from "../flows/package-manage";
import { PACKS, packFacts } from "../data/packages";
import type { Thing, World } from "../data/types";
import { listOf } from "../data/world";
import { Face } from "./Cluster";

/* ==================== every package, sorted by what it wants ==============

   A flat list of packages answers the wrong question. Nobody opens this page
   to read an inventory; they open it because something is not working, or
   because they were sent a link. So the list is grouped by what each row
   needs somebody to do, and the two ways in from outside stand at the top
   rather than behind an Add button.

   A package waiting on a connection is not broken and is not finished, so it
   is neither red nor quiet: it is its own shelf, with the exact missing
   thing on the row. */

const DEED_CLASS: Record<string, string> = {
  "Needs recovery": " bad",
  "Update asks for more": " now",
};

const waitWord = (t: Thing): string | null =>
  t.fields.find((x) => x[0] === "Waiting on")?.[1] ?? null;

export function PackageList({ world, onPack, onDeed, onAdd, onLink, onFile }: {
  world: World;
  onPack: (name: string) => void;
  onDeed: (thing: Thing) => void;
  /** One from the catalogue, chosen by name. */
  onAdd: (name: string) => void;
  onLink: () => void;
  onFile: () => void;
}) {
  const [text, setText] = useState("");
  const rows = listOf(world, "packages");
  const held = useMemo(() => new Set(rows.map((r) => r.name)), [rows]);

  const hunt = text.trim().toLowerCase();
  const met = (name: string, said: string) => !hunt || `${name} ${said}`.toLowerCase().includes(hunt);
  const saidOf = (t: Thing) => packFacts(t.name)?.said ?? t.fields[0]?.[1] ?? "";

  const mine = rows.filter((r) => met(r.name, saidOf(r)));
  const sore = mine.filter((r) => r.warn);
  const held_up = mine.filter((r) => !r.warn && waitWord(r));
  const fine = mine.filter((r) => !r.warn && !waitWord(r));
  const more = PACKS.filter((p) => !held.has(p.name) && met(p.name, p.said));

  const shelf = (title: string, list: Thing[]) => (list.length ? (
    <section className="shelf" key={title}>
      <div className="shelf-top">
        <h4>{title}<span className="count num">{list.length}</span></h4>
      </div>
      <ul className="rows wide open">
        {list.map((row) => {
          const deed = packDeed(row);
          return (
            <li key={row.name} className="go">
              <button type="button" className="row-face" onClick={() => onPack(row.name)}>
                <Face item={row} />
                <div className="row-say">
                  <h4>{row.name}</h4>
                  <p>{saidOf(row)}</p>
                  {/* What it is waiting for, on the row. It used to be two
                      clicks inside the package, which is nowhere for somebody
                      scanning a list to find the one thing that is stuck. */}
                  <p className="row-sub">{waitWord(row) ?? row.meta ?? row.who ?? ""}</p>
                </div>
              </button>
              <div className="row-end">
                <span className={`state${row.warn ? " warn" : row.on === false ? " idle" : ""}`}>{row.state}</span>
                {deed ? (
                  <button
                    type="button" className={`get${DEED_CLASS[row.state] ?? ""}`}
                    onClick={() => onDeed(row)}
                  >{deed.word}</button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  ) : null);

  return (
    <>
      <div className="hunt">
        <input
          type="search" value={text}
          placeholder="Search packages" spellCheck={false} autoComplete="off"
          onChange={(e) => setText(e.target.value)}
        />
      </div>
      {/* Somebody sent a link is the commonest way a package arrives, and it
          is the one thing the catalogue cannot answer. */}
      <div className="hunt-ways">
        <button type="button" className="get" onClick={onLink}>Add from a link</button>
        <button type="button" className="get" onClick={onFile}>Choose a file</button>
      </div>
      <div className="shelves agents">
        {shelf("Needs attention", sore)}
        {shelf("Waiting for a connection", held_up)}
        {shelf("Installed", fine)}
        {more.length ? (
          <section className="shelf">
            <div className="shelf-top">
              <h4>Available to install<span className="count num">{more.length}</span></h4>
            </div>
            <ul className="rows wide open">
              {more.map((p) => (
                <li key={p.name} className="go">
                  <button type="button" className="row-face" onClick={() => onAdd(p.name)}>
                    <Face item={{ icon: "packages", letters: p.letters }} />
                    <div className="row-say">
                      <h4>{p.name}</h4>
                      <p>{p.said}</p>
                      <p className="row-sub">From {p.who} · version {p.version} · not on this Mac</p>
                    </div>
                  </button>
                  <div className="row-end">
                    <button type="button" className="get" onClick={() => onAdd(p.name)}>Review it</button>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {!mine.length && !more.length ? <p className="a-none">Nothing by that name.</p> : null}
      </div>
    </>
  );
}
