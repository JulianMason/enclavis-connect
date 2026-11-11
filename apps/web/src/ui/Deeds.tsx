import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { ICONS } from "./icons";

/** One line of a manage menu. */
export interface Deed { name: string; run: () => void; danger?: boolean }

/** Where the list hangs, in window coordinates. */
interface Seat { top: number; right: number }

/* The short list of things you can do to something you already have, behind
   three dots. It lives on its own because two places now carry it: the card in
   the catalogue and the pill in the row of what you are connected to. The same
   gesture on the same thing has to give the same menu, or the two are two
   different promises wearing one shape.

   The list is hung on the window rather than on the dots. The row of pills is
   a thing you push sideways, and a scroller cuts off anything that leaves it,
   so a menu drawn inside one arrives as a sliver. Measuring once on the way
   open costs a frame and is the only way the same menu can open anywhere. */
export function Deeds({ of, list }: { of: string; list: Deed[] }) {
  const [seat, setSeat] = useState<Seat | null>(null);
  const box = useRef<HTMLSpanElement>(null);
  const out = useRef<HTMLDivElement>(null);

  const show = (want: boolean) => {
    if (!want || !box.current) { setSeat(null); return; }
    const dot = box.current.getBoundingClientRect();
    setSeat({ top: dot.bottom + 6, right: window.innerWidth - dot.right });
  };

  /* Dismissed the way everything else on this page is: click away from it, or
     press escape. The key is stopped here so it settles the menu rather than
     travelling on and settling the page behind it. The list is no longer
     inside the dots, so both are asked whether the click was theirs. */
  useEffect(() => {
    if (!seat) return;
    const mine = (t: Node) => !!(box.current?.contains(t) || out.current?.contains(t));
    const away = (e: MouseEvent) => { if (!mine(e.target as Node)) setSeat(null); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); setSeat(null); } };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", key, true);
    /* Anything that moves the page moves the dots, and a list left behind
       points at nothing. */
    const gone = () => setSeat(null);
    window.addEventListener("scroll", gone, true);
    window.addEventListener("resize", gone);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("scroll", gone, true);
      window.removeEventListener("resize", gone);
    };
  }, [seat]);

  return (
    <span className="deeds" ref={box}>
      <button
        type="button" className="dot" title="Manage" aria-label={`Manage ${of}`}
        aria-expanded={!!seat}
        onClick={(e) => { e.stopPropagation(); show(!seat); }}
      >{ICONS.dots}</button>
      {seat ? createPortal(
        <div className="deed-list" role="menu" ref={out} style={{ top: seat.top, right: seat.right }}>
          {list.map((d) => (
            <button
              key={d.name} type="button" role="menuitem"
              className={d.danger ? "bad" : undefined}
              onClick={(e) => { e.stopPropagation(); setSeat(null); d.run(); }}
            >{d.name}</button>
          ))}
        </div>,
        document.body,
      ) : null}
    </span>
  );
}
