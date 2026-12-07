import { useMemo, useState } from "react";

import { packDeed } from "../flows/package-manage";
import { PACKS, packFacts } from "../data/packages";
import type { Thing, World } from "../data/types";
import { listOf } from "../data/world";
import { plain } from "../product-control/plain";
import { Face } from "./Cluster";
import type { PackageSourceInputV1 } from "../../../../packages/connect/src/contracts/types";
import { THIS_MAC } from "../data/platform";

export interface PackageCatalogueItem {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly status: "ready" | "setup_required" | "unsupported";
  readonly reason?: string;
  readonly install?: { readonly source: PackageSourceInputV1; readonly label: string; readonly license: string };
  readonly attribution?: Readonly<Record<string, string>>;
}

/** Where a catalogue row came from, named as its source repository or registry host. */
const fromWhom = (item: PackageCatalogueItem): string => {
  const name = item.attribution?.repository?.split("/").pop() ?? item.attribution?.registry?.replace(/^https?:\/\/([^/]+).*$/, "$1");
  return name ? `From ${name.charAt(0).toUpperCase()}${name.slice(1)} · ` : "";
};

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

export function PackageList({ world, onPack, onDeed, onTool, onAdd, onCatalogue, catalogue, catalogueFailure, allowLocalSources = true, onLink, onFile }: {
  world: World;
  onPack: (name: string) => void;
  onDeed: (thing: Thing) => void;
  /** Connects the program an installed package runs as a tool source. */
  onTool?: (thing: Thing) => void;
  /** One from the catalogue, chosen by name. */
  onAdd: (name: string) => void;
  onCatalogue?: (item: PackageCatalogueItem) => void;
  /** Production passes the Packages owner query. Undefined retains scenario data. */
  catalogue?: readonly PackageCatalogueItem[];
  catalogueFailure?: string;
  allowLocalSources?: boolean;
  onLink: () => void;
  onFile: () => void;
}) {
  const [text, setText] = useState("");
  const rows = listOf(world, "packages");
  const held = useMemo(() => new Set(rows.map((r) => r.name)), [rows]);

  const hunt = text.trim().toLowerCase();
  const met = (name: string, said: string) => !hunt || `${name} ${said}`.toLowerCase().includes(hunt);
  const saidOf = (t: Thing) => {
    const brings = t.fields.find(([label]) => label === "Brings")?.[1];
    return packFacts(t.name)?.said ?? (brings ? `Brings ${brings}` : "");
  };

  const mine = rows.filter((r) => met(r.name, saidOf(r)));
  const sore = mine.filter((r) => r.warn);
  const held_up = mine.filter((r) => !r.warn && waitWord(r));
  const fine = mine.filter((r) => !r.warn && !waitWord(r));
  const more = catalogue === undefined
    ? PACKS.filter((p) => !held.has(p.name) && met(p.name, p.said)).map((item) => ({ id: item.name, name: item.name, description: item.said, status: "ready" as const, sub: `From ${item.who} · version ${item.version} · not on ${THIS_MAC}`, install: undefined }))
    : catalogue.filter((item) => !held.has(item.name) && met(item.name, item.description)).map((item) => ({ ...item, sub: fromWhom(item) + (item.status === "ready" ? "Ready to install" : item.status === "setup_required" ? "May ask you to sign in once it is added" : plain(item.reason ?? "unsupported_in_c0")) }));

  const shelf = (title: string, list: Thing[]) => (list.length ? (
    <section className="shelf act-col" key={title}>
      <div className="shelf-top">
        <h4>{title}<span className="count num">{list.length}</span></h4>
      </div>
      <ul className="rows wide open act-col">
        {list.map((row) => {
          const deed = packDeed(row);
          return (
            <li key={row.name} className="go">
              <button type="button" className="row-face" onClick={() => onPack(row.name)}>
                <Face item={row} />
                <div className="row-say">
                  <h4>{row.name}</h4>
                  {saidOf(row) ? <p>{saidOf(row)}</p> : null}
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
                ) : onTool && row.packageControl?.toolSource ? (
                  <button type="button" className="get" onClick={() => onTool(row)}>Use as tool</button>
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
      {allowLocalSources ? <div className="hunt-ways">
        <button type="button" className="get" onClick={onLink}>Add from a link</button>
        <button type="button" className="get" onClick={onFile}>Choose a file</button>
      </div> : null}
      <div className="shelves agents act-col">
        {shelf("Needs attention", sore)}
        {shelf("Needs a connection", held_up)}
        {shelf("Installed", fine)}
        {more.length ? (
          <section className="shelf act-col">
            <div className="shelf-top">
              <h4>Available to install<span className="count num">{more.length}</span></h4>
            </div>
            <ul className="rows wide open act-col">
              {more.map((p) => (
                <li key={p.id} className="go">
                  <button type="button" className="row-face" disabled={p.status === "unsupported"} onClick={() => catalogue === undefined ? onAdd(p.name) : onCatalogue?.(p)}>
                    <Face item={{ icon: "packages" }} />
                    <div className="row-say">
                      <h4>{p.name}</h4>
                      <p>{p.description}</p>
                      <p className="row-sub">{p.sub}</p>
                    </div>
                  </button>
                  <div className="row-end">
                    <button type="button" className="get" disabled={p.status === "unsupported" || catalogue !== undefined && p.install === undefined} onClick={() => catalogue === undefined ? onAdd(p.name) : onCatalogue?.(p)}>Install</button>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {catalogueFailure ? <p className="a-none">{catalogueFailure}</p> : null}
        {!mine.length && !more.length && !catalogueFailure ? <p className="a-none">{hunt ? "Nothing by that name." : "No packages to show yet. Packages that Connect can install show here."}</p> : null}
      </div>
    </>
  );
}
