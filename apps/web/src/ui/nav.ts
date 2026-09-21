import { useRef } from "react";

import type { SectionKey, Spot } from "../data/types";

/** The whole of what the window is showing: which page, which thing inside it,
 *  and which spot on the usage page. Going anywhere is going to one of these. */
export interface Place {
  open: string | null;
  detail: string | null;
  spot: Spot | null;
}

/* The fan has a gap between the button and the lenses, so the pointer is given
   a moment to cross it. Without the wait the menu closes under the hand that is
   reaching for it. */
export function useHold(set: (on: boolean) => void, wait = 240) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  return (on: boolean) => {
    if (timer.current) clearTimeout(timer.current);
    if (on) set(true);
    else timer.current = setTimeout(() => set(false), wait);
  };
}

/** Which page a number key asks for. The three run in the order the nodes sit
 *  in, so the number under a finger is the node the eye is on. Skills and
 *  packages are reached through Connections and have no key of their own. */
export const HITS: Record<string, SectionKey | "usage"> = {
  1: "models", 2: "agents", 3: "connections", 4: "usage",
};
