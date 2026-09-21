/* What a connection row offers when you press it.
 *
 * These belong to the connections surface and to nothing else, so they are
 * built here rather than in the shell. The shell hands in the world it is
 * holding and the three ways it has of opening something, and gets back the
 * rows. Keeping them out of the shell keeps the shell about travel and state.
 */
import { dropGroupFlow, dropLinkFlow, nameGroupFlow, readGroupFlow } from "../flows/link-group";
import { addConnectionFlow } from "../flows/add-connection";
import { findThing, leaveWord } from "../data/world";
import { housePicks } from "../data/links";
import type { Thing, World } from "../data/types";
import type { Deed } from "./Deeds";
import type { Flow, Option } from "../flows/types";

export interface DeedHands {
  world: World;
  /* Reading a connection you already hold, on its own panel. */
  openSheet: (name: string) => void;
  /* Holding the sheet open while a flow asks its questions inside it. */
  holdSheet: () => void;
  start: (built: Flow | Promise<Flow>) => void;
}

/* What can be done to a connection you already hold. Read it, or give it
   back. Everything finer than that lives on the thing's own panel, which is
   what the first line opens. */
export const deedsOnLink = (h: DeedHands, name: string): Deed[] | null => {
  const held = findThing(h.world, "connections", name);
  if (!held) return null;
  return [
    { name: "Manage", run: () => h.openSheet(name) },
    {
      name: leaveWord(h.world, "connections", held), danger: true,
      run: () => { h.holdSheet(); h.start(dropLinkFlow(h.world, held)); },
    },
  ];
};

export const deedsForOption = (h: DeedHands, o: Option): Deed[] | null =>
  (o.got ? deedsOnLink(h, o.name) : null);

/* What a whole account heading offers. One account can hold many services,
   so the group is where adding another one belongs. */
export const deedsForGroup = (h: DeedHands, head: string, rows: Thing[]): Deed[] => {
  const mail = head.slice(0, head.lastIndexOf(" · "));
  const house = head.slice(head.lastIndexOf(" · ") + 3);
  const more = housePicks(house).length > rows.length;
  return [
    ...(more ? [{
      name: `Add another ${house} service`,
      run: () => h.start(addConnectionFlow(h.world, {
        house, mail, title: `Add a ${house} service for ${mail}`,
      })),
    }] : []),
    {
      name: `Add another ${house} account`,
      run: () => h.start(addConnectionFlow(h.world, {
        house, title: `Add another ${house} account`,
      })),
    },
    { name: "See every service on this account", run: () => h.start(readGroupFlow(head, rows)) },
    { name: "Rename this heading", run: () => h.start(nameGroupFlow(head, rows)) },
    { name: "Remove connections", danger: true, run: () => h.start(dropGroupFlow(head, rows)) },
  ];
};
