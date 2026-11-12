import { homeMarks } from "../data/world";
import type { SectionKey, World } from "../data/types";

/* What a circle has on its face: the marks themselves, over the count and
   the name, so all three circles read as one stack.

   Ruled on 2026-08-27, after both answers were built and looked at: a count
   alone says how many, the marks say which, which is what somebody is looking
   for. Since 2026-11-12 the count stays under the marks, so a circle with
   marks and a circle without them still read the same way.

   How many fit before it stops being a glance: three, in one row across the
   middle of the circle, which is the widest line it has. */
export const FACE_MARKS = 3;

/* A face of marks is only worth anything when the marks are pictures. A set
   whose things have no logo falls back to two grey letters each, and four of
   those in a circle is a puzzle, not a glance. Those sets wear the icon. */
export const wears = (world: World, key: SectionKey): boolean => {
  const shown = homeMarks(world, key).slice(0, FACE_MARKS);
  return shown.length > 0 && shown.every((item) => !!item.mark || !!item.logo);
};
