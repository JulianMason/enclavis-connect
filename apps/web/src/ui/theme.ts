import { useEffect, useState } from "react";

/* The window is poured in a colour, and the goo has to be poured in the same
   one. "auto" is not a colour, so it is resolved here into the one the machine
   is actually showing, and it is watched from both sides: the switch on the
   page, and the setting on the machine. */
export function useResolvedTheme(): string {
  const read = () => {
    const set = document.documentElement.dataset["theme"] || "auto";
    if (set !== "auto") return set;
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  };
  const [theme, setTheme] = useState(read);
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const sync = () => setTheme(read());
    media.addEventListener("change", sync);
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => { media.removeEventListener("change", sync); observer.disconnect(); };
  }, []);
  return theme;
}
