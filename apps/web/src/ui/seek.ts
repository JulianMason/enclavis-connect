/** Lands on the row a search picked: waits for its page to draw it, brings it
 *  into view and marks it for a moment. With press, it presses the row's own
 *  button, so the search does what that button does and nothing more. */
export const seek = (find: string, press = false): void => {
  const until = Date.now() + 4000;
  const look = () => {
    const row = document.querySelector<HTMLElement>(`[data-find="${CSS.escape(find)}"]`);
    if (!row) { if (Date.now() < until) window.setTimeout(look, 80); return; }
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    row.scrollIntoView({ block: "center", behavior: still ? "auto" : "smooth" });
    if (press) { if (row.getAttribute("aria-expanded") !== "true") row.click(); return; }
    row.setAttribute("data-found", "");
    (row.querySelector<HTMLElement>("[role=switch]:not([disabled])") ?? row.querySelector<HTMLElement>("button:not([disabled]), input, a[href]"))?.focus({ preventScroll: true });
    window.setTimeout(() => row.removeAttribute("data-found"), 2400);
  };
  /* The search dialog hands the keyboard back as it closes; the row takes it after. */
  window.setTimeout(look, 60);
};
