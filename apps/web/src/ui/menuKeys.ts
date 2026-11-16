import type { KeyboardEvent } from "react";

/* The corner menu is a column of pills in the goo and not a Radix surface, so
   it carries the keys a menu owes by itself. Up and down walk the rows and stop
   at the ends, Home and End jump to them, a letter jumps to the next row that
   starts with it. Escape and Tab both close it and hand the focus back to the
   button that opened it, so a keyboard never ends up on a row that has gone
   back into the button. A handled key goes no further, so the page behind does
   not answer it as well. */
export const menuKeys = (event: KeyboardEvent<HTMLElement>, close: () => void): void => {
  /* A list opened from a row is portalled out of the column, and its keys are its own. */
  if (!event.currentTarget.contains(event.target as Node)) return;
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>("[role=menuitem]")];
  const at = rows.indexOf(document.activeElement as HTMLElement);
  const to = (i: number) => rows[Math.max(0, Math.min(rows.length - 1, i))]?.focus({ preventScroll: true });
  const key = event.key;
  if (key === "ArrowDown") to(at + 1);
  else if (key === "ArrowUp") to(at < 0 ? rows.length - 1 : at - 1);
  else if (key === "Home") to(0);
  else if (key === "End") to(rows.length - 1);
  else if (key === "Escape" || key === "Tab") close();
  else if (key.length === 1 && key !== " " && !event.metaKey && !event.ctrlKey && !event.altKey) {
    const want = key.toLowerCase();
    const order = [...rows.slice(at + 1), ...rows.slice(0, at + 1)];
    order.find((row) => row.textContent?.trim().toLowerCase().startsWith(want))?.focus({ preventScroll: true });
  } else return;
  event.preventDefault();
  event.stopPropagation();
};
