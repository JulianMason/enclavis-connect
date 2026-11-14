import { SECTION_KEYS, type SectionKey } from "../data/types";

/* ============================ geometry =============================
   Every number here is a real pixel, because the liquid engine morphs between
   measured rectangles and cannot be given a percentage. What it is a pixel of
   is the window as it actually is, not a drawing of a window.

   Two things therefore scale, and they scale differently. The pages take all
   the room they are given, because a longer list and a wider chart are simply
   better. The inventory does not: five circles spread across a large display
   stop being one set the eye can take in and become five separate things. So
   the circles grow to a ceiling and then stop, centred, and the extra room
   becomes air around them. */

export interface Box {
  w: number;
  h: number;
}

/** Under this nothing shrinks. Three circles with their marks and their action
 *  labels have a size below which they stop being readable. It sits under the
 *  desktop window, 980 by 760 less the bar, so the corner controls are never
 *  scrolled out of a window somebody did not resize. */
export const MIN = { w: 800, h: 600 };

/** The size at which the inventory is drawn at its natural size. Bigger
 *  windows grow it; smaller ones only take away air. */
const BASE = { w: 980, h: 780 };

/** Where the inventory stops growing. A big display should make the circles
 *  bigger, not push them apart: past about half again over the minimum the five
 *  stop reading as one set and start reading as five separate things. */
export const GROW_MAX = 1.4;

/** How much wider a page is allowed to get. Past this a line of text is
 *  crossed rather than read. */
export const PAGE_MAX = 1180;

/** What a page may take when it holds no prose. The catalogue is a grid of
 *  short rows, and a grid answers a wider window with another column rather
 *  than a longer line, so the reason to stop at PAGE_MAX does not apply. */
export const PAGE_WIDE = 1460;

/** How much the inventory has grown, between 1 and GROW_MAX. Height and width
 *  both hold it back, so a short wide window does not push the bottom row off
 *  the floor. */
export const growth = (box: Box): number =>
  Math.min(GROW_MAX, Math.max(1, Math.min(box.w / BASE.w, box.h / BASE.h)));

/** The centre line. The mark, the wordmark and the two sentences all hang off
 *  it, and it is the only horizontal anchor Home has. */
export const cx = (box: Box): number => Math.round(box.w / 2);

/* Where the mark sits before the composition is settled on the window. Home is
   one group, from the mark at the top to the floor under the lowest node, and a
   group that stays glued to the top of a tall window leaves a dead band under
   it. So the whole group is dropped by the same amount, a little above optical
   centre, and the mark moves with everything else it belongs to.

   It is a scaled number like every other vertical in the group. Home is a
   diamond: the mark at the point, the three circles across the middle, the plus
   at the bottom, all on one centre line. A diamond only stays a diamond if the
   gap above the middle row and the gap below it grow at the same rate, so the
   mark cannot sit at a fixed height while the rows move with the window. */
export const CORE_Y = 76;

/* The floor at its fullest: the two quiet ways in, one thing that needs you
   with its heading and the way to the rest, the one action, and air under it. */
const FLOOR_NEED = 196;
const liftBy = (box: Box, floor: number): number =>
  Math.round(Math.max(0, box.h - floor - FLOOR_NEED) * 0.45);
/* A window too short for the floor takes the difference out of the air, never
   out of the circles: a quarter from over the mark, most of the rest from
   between the words and the row, the remainder from over the floor. */
const shortBy = (box: Box, floor: number): number => Math.max(0, floor + FLOOR_NEED - box.h);
export const RAIL = 84;
export const BEAD = { width: 9, height: 9, borderRadius: 5 };

/** Where the mark, and everything that hangs off it, actually sits. */
export const coreY = (box: Box, layout: Layout): number =>
  Math.round(CORE_Y * growth(box)) + layout.lift(box);

export const bead = (box: Box, layout: Layout) =>
  ({ left: cx(box) - 4.5, top: coreY(box, layout) - 4.5, ...BEAD });

/* ---------------- the five inventory nodes ---------------- */

/* Five nodes, not three. Models, Agents, Skills, Apps & data and Packages are
   the same kind of thing: a set you own, and the one action that adds to it.
   Giving two of them a different shape would say they were a different kind of
   thing, and they are not. So they share one component, one motion and one
   geometry, and only their places differ.

   Two arrangements are kept because five circles do not obviously want one
   shape. They are switched live rather than argued about, since an arc reads
   very differently moving than it does sitting still. */

export interface Seat {
  left: number;
  top: number;
  size: number;
}

export interface Layout {
  key: string;
  title: string;
  /** Where the node itself sits, in the window as it is. */
  seat: (i: number, box: Box) => Seat;
  /** The line the attention band and the hint stand on, under the lowest node. */
  floor: (box: Box) => number;
  /** How far the whole group is dropped to sit in the window it is given, or raised in one too short for it. */
  lift: (box: Box) => number;
}

/* Three circles and nothing else. Models, Agents and Connections are the whole
   of what somebody sets up, and Connections holds the apps, the skills and the
   packages, because all three are the same answer to the same question: what
   else may an agent reach. A fourth control that opened two more circles was
   asking somebody to find the set before they could use it.

   The three sit on one row under the mark, on the one centre line Home has. */
const ROW = Math.round((CORE_Y + 508) / 2) - 56;
const TRIO = [-320, 0, 320];
/* The line under the lowest thing on the canvas: the circles, the name under
   them and the action under that. Everything below is the floor. */
const FLOOR = 452;
const ROWS: Layout = {
  key: "row",
  title: "Three across",
  seat: (i, box) => {
    const k = growth(box);
    const size = Math.round(112 * k);
    return {
      left: Math.round(cx(box) + TRIO[i]! * k - size / 2),
      top: Math.round(ROW * k) + ROWS.lift(box) - Math.round(shortBy(box, Math.round(FLOOR * k)) * 0.45),
      size,
    };
  },
  floor: (box) => {
    const floor = Math.round(FLOOR * growth(box));
    return floor + ROWS.lift(box) - Math.round(shortBy(box, floor) * 0.75);
  },
  lift: (box) => {
    const floor = Math.round(FLOOR * growth(box));
    return liftBy(box, floor) - Math.round(shortBy(box, floor) * 0.25);
  },
};

export const LAYOUTS: Layout[] = [ROWS];

/* Under the circle: the marks the section holds, then the one action that adds
   to it. Both hang off the seat, so moving a node moves everything it carries. */
export const clusterTop = (seat: Seat): number => seat.top + seat.size + 10;
export const actTop = (seat: Seat): number => seat.top + seat.size + 48;

/* How far each disc rides over the one before it. The disc itself is 34px,
   sized in the stylesheet. At rest the stack laps by 8px, which still clears
   the 17px glyph inside. Under the pointer the stack opens to a 4px lap: far
   enough apart to count, close enough that the goo stays one pill. */
export const LAP = { rest: 8, open: 4 };

export const SHADOW = {
  light: "0 1px 2px rgba(16,17,16,.07), 0 10px 28px rgba(16,17,16,.09)",
  dark: "0 14px 34px rgba(0,0,0,.55)",
};

/* Every morph item on this page uses these. Critically damped, so the goo
   tracks the crisp layer instead of ringing after it. */
export const MORPH = { shape: true, bounce: 0, speed: 1.15 };

/* The three circles on Home, and the three rail buttons under them. Skills and
   Packages are not here: they live inside Connections, which is the one page
   that answers what an agent may reach beyond a model. */
export const NAV = [
  { key: "models", label: "Models" },
  { key: "agents", label: "Harnesses" },
  { key: "connections", label: "Connections" },
] as const;

/* Every set still has a page of its own, including the two that no longer have
   a circle. A page needs a title whether or not Home shows the way in, so the
   name of a set is written once here rather than found through NAV. */
export const SECTION_LABEL: Record<SectionKey, string> = {
  models: "Models",
  agents: "Harnesses",
  skills: "Skills",
  connections: "Connections",
  packages: "Packages",
};

/** The name of a page, and the key it is a page of. */
export const sectionOf = (open: string | null): { key: SectionKey; label: string } => {
  const key = (SECTION_KEYS as readonly string[]).includes(open ?? "")
    ? (open as SectionKey)
    : "models";
  return { key, label: SECTION_LABEL[key] };
};
