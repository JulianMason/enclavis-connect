import type { SectionKey, Spot } from "../data/types";

/** The whole of what the window is showing: which page, which thing inside it,
 *  and which spot on the usage page. Going anywhere is going to one of these. */
export interface Place {
  open: string | null;
  detail: string | null;
  spot: Spot | null;
}

/** Which page a number key asks for. The three run in the order the nodes sit
 *  in, so the number under a finger is the node the eye is on. Packages are
 *  reached through Connections and have no key of their own. */
export const HITS: Record<string, SectionKey | "usage"> = {
  1: "models", 2: "agents", 3: "connections", 4: "usage", 5: "skills",
};
