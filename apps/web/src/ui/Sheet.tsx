import { FocusScope } from "@radix-ui/react-focus-scope";
import { type ReactNode, useEffect, useRef } from "react";
import { createPortal } from "react-dom";

import { ICONS } from "./icons";

interface SheetProps {
  /** Named for the screen reader, since the panel inside writes its own title
   *  and printing it twice would have the dialog say it twice. */
  label: string;
  /** One question back, where the thing inside has questions. Escape takes
   *  this before it takes the way out, because a flow you are three answers
   *  into is not something you meant to throw away with one key. */
  onBack?: (() => void) | undefined;
  onClose: () => void;
  children: ReactNode;
}

/* Adding a service, managing one, or reading one is a thing you do to a row,
   not a place you travel to. Travelling took the catalogue off the screen and
   lost where you were standing in it, and you were standing three shelves
   down. So it opens over the catalogue instead: the list stays behind, at the
   same scroll, and closing puts you back on the row you pressed.

   It arrives the way everything else in Connect does, by settling rather than
   sliding: the scrim thickens, and the panel comes up out of focus and finds
   its edges. That last part is the liquid, done in a filter rather than in
   the goo, because the goo draws bodies and this is a sheet of paper.

   It opens on the page body, never inside the page that asked for it: a page
   panel keeps its rise animation's translate, and that would hold the scrim
   inside the panel's box and under the page header. */
export function Sheet({ label, onBack, onClose, children }: SheetProps) {
  const card = useRef<HTMLDivElement>(null);

  /* Escape stops here. The nearest open thing is the one you meant to close,
     and everything under this one has its own escape waiting behind it. */
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      /* An open list inside the sheet closes on its own first. */
      if (e.target instanceof Element && e.target.closest("[role=listbox],[role=menu]")) return;
      e.stopPropagation();
      if (onBack) onBack(); else onClose();
    };
    document.addEventListener("keydown", key, true);
    return () => document.removeEventListener("keydown", key, true);
  }, [onBack, onClose]);

  return createPortal(
    <div
      className="sheet-scrim"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      {/* The dialog takes the keyboard when it opens, so the first tab lands
          inside it rather than in the list it covers, Tab goes round inside it,
          and closing hands the keyboard back to whatever opened it. */}
      <FocusScope asChild loop trapped onMountAutoFocus={(e) => { e.preventDefault(); (card.current?.querySelector<HTMLElement>("[data-first]") ?? card.current?.querySelector<HTMLElement>("input:not([type=hidden]):not([readonly]):not([disabled]), textarea") ?? card.current)?.focus(); }}>
        <div className={`sheet${onBack ? " stepped" : ""}`} role="dialog" aria-modal={true} aria-label={label} tabIndex={-1} ref={card}>
          {onBack ? (
            <button type="button" className="sheet-back" title="Back" aria-label="Back" onClick={onBack}>
              {ICONS.back}
            </button>
          ) : null}
          <button type="button" className="sheet-shut" title="Close" aria-label="Close" onClick={onClose}>
            {ICONS.plus}
          </button>
          {children}
        </div>
      </FocusScope>
    </div>,
    document.body,
  );
}
