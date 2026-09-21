import { useEffect } from "react";

/* The goo is drawn into an SVG the library owns. It marks the outer <svg> as
   hidden from assistive tech, but the silhouette group inside it is left plain,
   and a plain SVG group inside a filtered tree takes keyboard focus in Chromium.
   The result is a dead tab stop on Home for every liquid body on screen: the
   focus ring lands on a shape with no name and nothing to press.
   The group is decoration, so it is marked as decoration. Watched rather than
   set once, because a layout or scenario change builds new groups. */
export function useInertGoo(): void {
  useEffect(() => {
    const hide = () => {
      document.querySelectorAll<SVGElement>('g[id$="-sil"]').forEach((g) => {
        if (g.getAttribute("focusable") === "false") return;
        g.setAttribute("focusable", "false");
        g.setAttribute("aria-hidden", "true");
        g.setAttribute("tabindex", "-1");
      });
    };
    hide();
    const watch = new MutationObserver(hide);
    watch.observe(document.body, { childList: true, subtree: true });
    return () => watch.disconnect();
  }, []);
}
