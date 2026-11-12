import { Liquid } from "liquid-gooey";

import type { Thing } from "../data/types";
import { MAX_DISCS } from "../data/world";
import { LAP, MORPH } from "./geometry";
import { markIn } from "./icons";

/* ======================== the logo clusters ========================
   One cluster sits under each circle: the things that section has
   connected, overlapping like a stack of shared faces.
   The liquid root IS the flex row. Every item wrapper is display:contents,
   so each disc is itself a flex child and a negative left margin makes the
   stack overlap. The goo behind them fuses into a single pill; the crisp
   discs on top keep their own edges, so you can still count them.
   Every mark is in the row at all times. A folded one is a 34px box shrunk
   to nothing, because a zero-width box paints no goo, while opacity would
   leave a solid blob with no logo in it. Under the pointer the folded boxes
   grow back and the pill stretches with them. The cluster is anchored by its
   centre, so it opens evenly to both sides. */

interface ClusterProps {
  all: Thing[];
  cx: number;
  top: number;
  shown: boolean;
  expanded: boolean;
  dimmed: boolean;
  shadow: string;
  onEnter: () => void;
  onLeave: () => void;
  onPick: (name: string) => void;
  onMore: () => void;
  /** No morph at all, rather than a faster one. */
  still?: boolean;
}

export function Cluster({ all, cx, top, shown, expanded, dimmed, shadow, still, onEnter, onLeave, onPick, onMore }: ClusterProps) {
  const morph = still ? { shape: false as const, bounce: 0, speed: 3 } : MORPH;
  /* Folding one mark behind a "+1" hides nothing and costs a disc, so a set
     only folds when at least two marks go behind the count. */
  const cap = all.length <= MAX_DISCS + 1 ? all.length : MAX_DISCS;
  const rest = all.length - cap;
  const lap = expanded ? LAP.open : LAP.rest;
  const folded = rest > 0 && !expanded;
  return (
    <div
      className="cluster"
      style={{
        left: cx, top,
        opacity: shown ? (dimmed ? 0.14 : 1) : 0,
        zIndex: expanded ? 4 : 2,
        pointerEvents: shown ? "auto" : "none",
      }}
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
      aria-hidden={shown ? undefined : true}
      /* Hidden, the marks still sit under the name of the circle, and the
         home layer gives every button its pointer back. Inert keeps a press
         there for the circle and keeps the marks out of the tab order. */
      inert={!shown}
    >
      <Liquid
        style={{ display: "flex", alignItems: "center" }}
        blur={9}
        contrast={20}
        fill="var(--liquid)"
        shadow={shadow}
        filterPadding={26}
      >
        {all.map((item, i) => {
          const out = folded && i >= cap;
          return (
            <Liquid.Item key={item.name} morph={morph}>
              <button
                type="button"
                tabIndex={out ? -1 : 0}
                className={`ava${item.warn ? " warn" : ""}${out ? " off" : ""}`}
                style={{ marginLeft: i && !out ? -lap : 0, zIndex: all.length - i }}
                title={`${item.name} settings`}
                onClick={() => onPick(item.name)}
                onKeyDown={(e) => { if (e.key === " ") e.preventDefault(); }}
              >
                {markIn(item)}
              </button>
            </Liquid.Item>
          );
        })}
        <Liquid.Item key="fold" morph={morph}>
          <button
            type="button"
            tabIndex={folded ? 0 : -1}
            className={`ava more${folded ? "" : " off"}`}
            style={{ marginLeft: folded ? -lap : 0, zIndex: all.length + 1 }}
            title={folded ? `${rest} more` : undefined}
            aria-hidden={folded ? undefined : true}
            onClick={onMore}
            onKeyDown={(e) => { if (e.key === " ") e.preventDefault(); }}
          >
            <span className="ava-text">+{rest}</span>
          </button>
        </Liquid.Item>
      </Liquid>
    </div>
  );
}

/* One mark, off the goo. A thing with no logo of its own wears two letters of
   its own name, and a thing with neither wears the icon of its section, so
   every row still starts with something to recognise. The mark never carries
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
