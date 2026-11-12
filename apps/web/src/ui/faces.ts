import { homeMarks } from "../data/world";
import type { SectionKey, World } from "../data/types";

/* What a circle has on its face: the marks themselves.

   Ruled on 2026-08-27, after both answers were built and looked at. A count
   says how many, which is a weak thing to know: "14" does not tell you whether
   the one you want is there. The marks say which, which is what somebody is
   actually looking for, and they are already recognisable without being read.

   How many fit before it stops being a glance: three, in one row across the
   middle of the circle, which is the widest line it has. */
export const FACE_MARKS = 3;

/* A face of marks is only worth anything when the marks are pictures. A set
   whose things have no logo falls back to two grey letters each, and four of
   those in a circle is a puzzle, not a glance. Those sets wear the count. */
export const wears = (world: World, key: SectionKey): boolean => {
  const shown = homeMarks(world, key).slice(0, FACE_MARKS);
  return shown.length > 0 && shown.every((item) => !!item.mark || !!item.logo);
};
