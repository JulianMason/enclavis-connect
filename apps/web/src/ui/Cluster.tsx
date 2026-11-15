import { Liquid } from "liquid-gooey";

import type { Thing } from "../data/types";
import { LAP, MORPH } from "./geometry";
import { markIn } from "./icons";
import { hasReal, realLogo } from "./logos";

/* ======================== the marks on a circle ========================
   A circle's marks sit in their own liquid row where the icon stands: the
   things the set holds, the ones used last first, overlapping like a stack of
   shared faces.
   The liquid root IS the flex row. Every item wrapper is display:contents,
   so each disc is itself a flex child and a negative left margin makes the
   stack overlap. The goo behind them fuses into a single pill; the crisp
   marks on top keep their own edges, so you can still count them.
   Every mark is in the row at all times. A folded one is a disc shrunk to
   nothing, because a zero-width box paints no goo, while opacity would leave
   a solid blob with no logo in it. Under the pointer the folded discs grow
   back, the count folds away and the pill stretches with them. The marks are
   part of the circle's own button, so they are pictures here and not buttons
   of their own.
   The pill is poured in the chip tone and not in the liquid white of the
   canvas, because it now stands on the circle, which is that white already:
   a white pill there shows only as a shadow, in the dark theme not at all. */

interface ClusterProps {
  all: readonly Thing[];
  /** How many marks show at rest; the rest fold behind "+N". */
  cap: number;
  expanded: boolean;
  shadow: string;
  /** No morph at all, rather than a faster one. */
  still?: boolean;
}

export function Cluster({ all, cap, expanded, shadow, still }: ClusterProps) {
  const morph = still ? { shape: false as const, bounce: 0, speed: 3 } : MORPH;
  const rest = all.length - cap;
  const lap = expanded ? LAP.open : LAP.rest;
  const folded = rest > 0 && !expanded;
  return (
    <Liquid
      className="sat-goo"
      style={{ display: "flex", alignItems: "center" }}
      blur={9}
      contrast={20}
      fill="var(--chip)"
      shadow={shadow}
      filterPadding={26}
    >
      {all.map((item, i) => {
        const out = folded && i >= cap;
        return (
          <Liquid.Item key={item.name} morph={morph}>
            {/* Colour is the signal, and it says one thing: this is connected
                and approved. Anything found but not attached, or still
                waiting on your answer, keeps its shape and loses its colour. */}
            <span
              className={`ava${item.warn ? " warn" : ""}${item.idle || item.warn ? " off-colour" : ""}${out ? " off" : ""}`}
              style={{ marginLeft: i && !out ? -lap : 0, zIndex: all.length - i }}
            >
              {hasReal(item.name) ? realLogo(item.name) : markIn(item)}
            </span>
          </Liquid.Item>
        );
      })}
      <Liquid.Item key="fold" morph={morph}>
        <span
          className={`ava more${folded ? "" : " off"}`}
          style={{ marginLeft: folded ? -lap : 0, zIndex: all.length + 1 }}
        >
          <span className="ava-text">+{rest}</span>
        </span>
      </Liquid.Item>
    </Liquid>
  );
}

/* One mark, off the goo. A thing with no logo of its own wears the icon of its
   section, so every row still starts with something to recognise. The mark never carries
   the state: the word on the right says it once. */
export const Face = ({ item }: { item: Parameters<typeof markIn>[0] }) => (
  <span className="ava solo">{markIn(item)}</span>
);

/* The wait, made of the same stuff as the rest of the window. Three beads swim
   apart while your browser has you, and fall back into one the moment it hands
   you back. The engine measures each box every frame, so a plain CSS animation
   on the child carries the goo with it and nothing has to be kept here.

   It is poured in the accent and not in the liquid white the canvas uses,
   because this is the one shape on the page that is telling you something is
   happening, and it wears the same green as the pulse that says so. */
export const Waiting = ({ shadow, home }: { shadow: string; home?: boolean }) => (
  <Liquid
    className={`swim${home ? " home" : ""}`}
    blur={8} contrast={18} fill="var(--accent)" shadow={shadow} filterPadding={30}
  >
    {[0, 1, 2].map((i) => (
      <Liquid.Item key={i} morph={MORPH}>
        <span className={`bead b${i}`} />
      </Liquid.Item>
    ))}
  </Liquid>
);
