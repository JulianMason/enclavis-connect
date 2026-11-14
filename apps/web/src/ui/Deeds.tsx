import { ICONS } from "./icons";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "./Menu";

/** One line of a manage menu. */
export interface Deed { name: string; run: () => void; danger?: boolean }

/* The short list of things you can do to something you already have, behind
   three dots. It lives on its own because two places carry it: the card in the
   catalogue and the pill in the row of what you are connected to. The same
   gesture on the same thing has to give the same menu, or the two are two
   different promises wearing one shape.

   The list is hung on the window rather than on the dots, because a row of
   pills you push sideways cuts off anything drawn inside it. */
export function Deeds({ of, list }: { of: string; list: Deed[] }) {
  return (
    <span className="deeds">
      <Menu modal={false}>
        <MenuTrigger asChild>
          <button
            type="button" className="dot" title="Manage" aria-label={`Manage ${of}`}
            onClick={(e) => e.stopPropagation()}
          >{ICONS.dots}</button>
        </MenuTrigger>
        <MenuContent align="end" onClick={(e) => e.stopPropagation()}>
          {list.map((d) => (
            <MenuItem key={d.name} danger={!!d.danger} onSelect={() => d.run()}>{d.name}</MenuItem>
          ))}
        </MenuContent>
      </Menu>
    </span>
  );
}
