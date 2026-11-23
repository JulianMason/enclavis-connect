import { SECTION_KEYS, type SectionKey } from "../data/types";

export const SHADOW = {
  light: "0 1px 2px rgba(16,17,16,.07), 0 10px 28px rgba(16,17,16,.09)",
  dark: "0 14px 34px rgba(0,0,0,.55)",
};

/* Every morph item on this page uses these. Critically damped, so the goo
   tracks the crisp layer instead of ringing after it. */
export const MORPH = { shape: true, bounce: 0, speed: 1.15 };

/* Every set still has a page of its own, including Packages, which has no
   circle. A page needs a title whether or not Home shows the way in. */
export const SECTION_LABEL: Record<SectionKey, string> = {
  models: "Models",
  agents: "Harnesses",
  skills: "Skills",
  connections: "Connections",
  packages: "Packages",
};

/** The name of a page, and the key it is a page of. */
export const sectionOf = (open: string | null): { key: SectionKey; label: string } => {
  const key = (SECTION_KEYS as readonly string[]).includes(open ?? "")
    ? (open as SectionKey)
    : "models";
  return { key, label: SECTION_LABEL[key] };
};
