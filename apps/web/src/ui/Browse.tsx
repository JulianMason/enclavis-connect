import { type ReactNode, useEffect, useRef, useState } from "react";

import { commas } from "../data/say";
import type { Option } from "../flows/types";
import { Face } from "./Cluster";
import { Deeds, type Deed } from "./Deeds";
import { ICONS } from "./icons";

interface BrowseProps {
  /** Every row that can be picked, in the order the list wants them. */
  options: Option[];
  /** The shelves the rows stand on, each with its own count. */
  shelves?: Array<{ name: string; held: number }> | undefined;
  /** What the search box says before you type at it. */
  seat?: string | undefined;
  /** What the search box holds when the list first shows. */
  start?: string | undefined;
  /** Rows that answer no search and stand on no shelf, kept under the list. */
  tail?: Option[] | undefined;
  /** How many rows a page holds. Unset means the whole list on one page. */
  page?: number | undefined;
  /** A grid of cards rather than one column of lines. */
  wide?: boolean | undefined;
  /** What the button on an unheld row says. */
  act?: string | undefined;
  /** The manage menu for a row, or nothing where a row has none. Given by the
   *  caller because what can be done to a thing is the caller's business, not
   *  the catalogue's. */
  menuFor?: ((o: Option) => Deed[] | null) | undefined;
  /** A section of its own to stand at the head of the shelves. It is shown
   *  only while you are looking around: once you type, the answer is the list
   *  and nothing above it. */
  head?: ReactNode;
  /** A control that stands under the list, above the tail. */
  foot?: ReactNode;
  onPick: (o: Option) => void;
}

/* A list of thousands, and the three ways anybody walks one: type the name,
   stand on a shelf, or look around. The first two give you a flat list, paged.
   The third is what most people are doing, and it is the one a flat list
   answers worst, so it gets the shape a shop has: each shelf says what it is,
   stands six things where you can see them, and keeps the rest behind one
   word.

   It lives here rather than in the flow panel because the catalogue is now
   read in two places, and a catalogue that behaves differently depending on
   which door you came through is two catalogues. */
export function Browse({ options, shelves, seat, start, tail, page: size, wide, act, menuFor, head, foot, onPick }: BrowseProps) {
  const [text, setText] = useState(start ?? "");
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [shown, setShown] = useState(false);
  const [page, setPage] = useState(0);
  const list = useRef<HTMLElement | null>(null);
  const pick = useRef<HTMLSpanElement>(null);

  /* A place is found by its own name, by its address, or by the words it uses
     about itself. */
  const hunt = text.trim().toLowerCase();
  /* A pasted address goes to the hand added row, which opens with it filled in. */
  const address = /^https?:\/\/\S+$/i.test(text.trim()) ? text.trim() : undefined;
  const door = tail?.find((o) => o.manual === true);
  const aisle = picked.size ? options.filter((o) => picked.has(String(o.aisle))) : options;
  /* The row named what you typed comes first, then names that start with it,
     then names with a word that starts with it, then any other match. */
  const rank = (o: Option): number => {
    const name = o.name.toLowerCase();
    if (name === hunt) return 0;
    if (name.startsWith(hunt)) return 1;
    if (name.split(/\s+/).some((word) => word.startsWith(hunt))) return 2;
    return name.includes(hunt) ? 3 : 4;
  };
  const met = hunt
    ? aisle.filter((o) => `${o.name} ${o.also || ""}`.toLowerCase().includes(hunt))
      .map((o) => [rank(o), o] as const).sort(([a], [b]) => a - b).map(([, o]) => o)
    : aisle;

  /* Nothing typed and no shelf ticked means you are not hunting a name, you
     are looking around. */
  const browsing = !!shelves && !hunt && !picked.size;
  /* Six is three rows of the two-column grid. More would push the next shelf
     name off the bottom, and a shelf you cannot see is a shelf you do not know
     is there, which is the whole thing this is fixing. */
  const FRONT = 6;
  /* What the head already lists is not shown again on a shelf below it. A
     search still finds it, because there the list is the answer. */
  const shelved = head ? options.filter((o) => !o.got) : options;
  /* A shelf's count is the rows it holds where the count stands: on the shelf
     below the head, the ones not already listed above it; in the shelf list,
     every row ticking it shows. */
  const onShelf = (name: string) => options.filter((o) => o.aisle === name).length;
  const onMac = browsing ? shelved.filter((o) => o.here) : [];

  const held = size || met.length || 1;
  const pages = Math.max(1, Math.ceil(met.length / held));
  const at = Math.min(page, pages - 1);
  const from = at * held;
  const seen = met.slice(from, from + held);

  /* A new page starts at its own top, not where the last one was left. */
  useEffect(() => { if (list.current) list.current.scrollTop = 0; }, [at, picked, hunt]);

  /* A list of shelves standing open is dismissed the way every other floating
     thing is: click away from it, or press escape. Escape stops here rather
     than carrying on, because the nearest open thing is the one you meant to
     close. */
  useEffect(() => {
    if (!shown) return;
    const away = (e: MouseEvent) => { if (pick.current && !pick.current.contains(e.target as Node)) setShown(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); setShown(false); } };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", key);
    };
  }, [shown]);

  /* What the button says it is holding: nothing, one shelf by name, or a count
     once naming them all would be longer than the button. */
  const pickedWord = picked.size === 0 ? "All"
    : picked.size === 1 ? [...picked][0]
      : `${picked.size} shelves`;

  /* Standing on one shelf is ticking that shelf and nothing else. */
  const openShelf = (name: string) => { setPicked(new Set([name])); setPage(0); };

  const tickShelf = (name: string) => {
    const next = new Set(picked);
    if (next.has(name)) next.delete(name); else next.add(name);
    setPicked(next);
    setPage(0);
  };

  /* The card says whose it is, what it is called, what it is for, and the one
     thing you would do to it. The line under the name is the registry's own
     words about itself, which is the only description in the building that was
     not written by us and does not have to be. */
  const row = (o: Option) => {
    const said = typeof o.said === "string" ? o.said : "";
    const list = menuFor ? menuFor(o) : null;
    /* A row may say its own word for the one thing you would do to it, because
       a catalogue can hold two kinds of row: one you have to fetch first, and
       one already sitting on the machine. Telling somebody to install what
       they have installed is the list not reading itself. */
    const word = typeof o.act === "string" ? o.act : act;
    return (
      /* The name is a button and the deed beside it is a button, standing
         side by side. They used to be one inside the other, which is a thing
         no keyboard and no screen reader can take apart, and both of them ran
         the same pick anyway. */
      <li key={o.name} className="go">
        <button type="button" className="row-face" onClick={() => onPick(o)}>
          <Face item={o} />
          <div className="row-say">
            <h4>{typeof o.show === "string" ? o.show : o.name}</h4>
            {wide && said ? <p title={said}>{said}</p> : null}
          </div>
        </button>
        {/* A row you already hold is managed. A row you do not is added. The
            two never stand in the same place saying different things. */}
        <div className="row-end">
          {list && list.length ? (
            <Deeds of={o.name} list={list} />
          ) : o.connected ? (
            <span className="note held">{ICONS.done}Connected</span>
          ) : o.on ? (
            <span className="beat" role="img" aria-label="Connected" />
          ) : word ? (
            <button type="button" className="get" onClick={() => onPick(o)}>{word}</button>
          ) : <span className="note">{o.note}</span>}
        </div>
      </li>
    );
  };

  return (
    <>
      {/* Typing is faster when you know the name, and most of the time you do
          not: you know the sort of thing. So the shelves stand folded beside
          the search rather than laid out across the window, each still
          carrying its own count. */}
      <div className="hunt">
        <input
          type="search" value={text}
          placeholder={seat || "Search"} spellCheck={false} autoComplete="off"
          onChange={(e) => { setText(e.target.value); setPage(0); }}
          onKeyDown={(e) => { if (e.key === "Enter" && address && door) { e.preventDefault(); onPick({ ...door, address }); } }}
        />
        {shelves ? (
          <span className="picker" ref={pick}>
            <button
              type="button" className={`shelf-pick${picked.size ? " on" : ""}`}
              aria-expanded={shown} aria-label="Shelves"
              onClick={() => setShown(!shown)}
            >
              <span>{pickedWord}</span>
            </button>
            {/* Shelves are not one answer, they are as many as you like, so
                each one is a tick you turn on and leave on. */}
            {shown ? (
              <div className="pick-list" role="group" aria-label="Shelves">
                <button
                  type="button" className={`pick-row${picked.size ? "" : " on"}`}
                  onClick={() => { setPicked(new Set()); setPage(0); }}
                >
                  <span className="tick" aria-hidden={true} />
                  <span>All</span><em>{commas(options.length)}</em>
                </button>
                {shelves.map((a) => (
                  <button
                    key={a.name} type="button"
                    className={`pick-row${picked.has(a.name) ? " on" : ""}`}
                    onClick={() => tickShelf(a.name)}
                  >
                    <span className="tick" aria-hidden={true} />
                    <span>{a.name}</span><em>{commas(onShelf(a.name))}</em>
                  </button>
                ))}
              </div>
            ) : null}
          </span>
        ) : null}
      </div>

      {browsing ? (
        <div className="shelves" ref={(n) => { list.current = n; }}>
          {head}
          {/* What this Mac already runs stands first, because it is the one
              thing you can add without leaving the room. */}
          {onMac.length ? (
            <section className="shelf">
              <div className="shelf-top">
                <h4>Local<span className="count num">{onMac.length}</span></h4>
              </div>
              <ul className="rows wide open">{onMac.map(row)}</ul>
            </section>
          ) : null}
          {shelves!.map((a) => {
            const stock = shelved.filter((o) => !o.here && o.aisle === a.name);
            if (!stock.length) return null;
            return (
              <section className="shelf" key={a.name}>
                {/* The name of a shelf is the way onto it. Nothing else on the
                    line, because a heading you can press and a button beside it
                    doing the same thing is one promise made twice. */}
                <div className="shelf-top">
                  <button type="button" className="shelf-name" onClick={() => openShelf(a.name)}>
                    <h4>{a.name}<span className="count num">{commas(stock.length)}</span></h4>
                  </button>
                </div>
                <ul className="rows wide open">
                  {stock.slice(0, FRONT).map((o) => row({ ...o, note: undefined }))}
                </ul>
                {/* The rest of the shelf stands under the shelf, where you run
                    out of it, rather than above it where you have not started.
                    It is not a fold: what it opens is the same list ticking the
                    shelf gives you, so there is one way back and it is the
                    control already on the screen. */}
                {stock.length > FRONT ? (
                  <button type="button" className="see-all" onClick={() => openShelf(a.name)}>
                    See all {commas(stock.length)}
                  </button>
                ) : null}
              </section>
            );
          })}
          {/* Shaping the shelves is the last thing in them, so the only row
              pinned under the list is the one door no list contains. */}
          {foot}
        </div>
      ) : seen.length
        ? (
          <ul ref={(n) => { list.current = n; }} className={`rows${wide ? " wide" : ""}`}>
            {/* One shelf ticked makes every row say the same word, so the
                column says nothing rather than say it a hundred times. */}
            {seen.map((o) => row(picked.size === 1 && !o.here ? { ...o, note: undefined } : o))}
          </ul>
        )
        : <p className="a-none">Nothing by that name.</p>}

      {!browsing && pages > 1 ? (
        <div className="pager">
          <p>{commas(from + 1)} to {commas(from + seen.length)} of {commas(met.length)}</p>
          <div>
            <button
              className="step" title="Previous page" aria-label="Previous page"
              disabled={at === 0} onClick={() => setPage(at - 1)}
            >{ICONS.back}</button>
            <button
              className="step" title="Next page" aria-label="Next page"
              disabled={at >= pages - 1} onClick={() => setPage(at + 1)}
            >{ICONS.twist}</button>
          </div>
        </div>
      ) : null}

      {/* The door that is never filtered away, because the thing it opens is
          the thing no list contains. */}
      {browsing ? null : foot}
      {tail ? <ul className="rows last">{tail.map((o) => row(o === door && address ? { ...o, address } : o))}</ul> : null}
    </>
  );
}
