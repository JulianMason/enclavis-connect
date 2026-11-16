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

/* The owner's choice of Auto, Light or Dark, kept on this Mac so the window
   opens in it next time. It is set on the page before the first paint. */
const SAVED = "connect-appearance";
export const APPEARANCES = ["auto", "light", "dark"] as const;
export type Appearance = typeof APPEARANCES[number];
const isAppearance = (value: string | null | undefined): value is Appearance => APPEARANCES.some((choice) => choice === value);
export const restoreAppearance = (): void => {
  try { const saved = window.localStorage.getItem(SAVED); if (isAppearance(saved)) document.documentElement.dataset["theme"] = saved; } catch { /* A page with no storage opens in Auto. */ }
};
export function useAppearance(): readonly [Appearance, (value: Appearance) => void] {
  const [chosen, setChosen] = useState<Appearance>(() => { const set = document.documentElement.dataset["theme"]; return isAppearance(set) ? set : "auto"; });
  const choose = (value: Appearance) => {
    document.documentElement.dataset["theme"] = value;
    try { window.localStorage.setItem(SAVED, value); } catch { /* The choice holds for this window only. */ }
    setChosen(value);
  };
  return [chosen, choose] as const;
}
