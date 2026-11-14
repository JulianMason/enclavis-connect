import { Liquid } from "liquid-gooey";

import { MORPH } from "./geometry";
import { markIn } from "./icons";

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
