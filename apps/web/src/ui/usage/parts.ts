import { tokens } from "../../data/say";

/* Tokens are priced by kind, so a count is always said in its parts and never as one blended number.
   The daemon reports input whole, with cache reads and cache writes as parts of it, and no fresh input
   of its own: fresh input is what is left of the input once both are taken out. */
export type PartKey = "cached" | "fresh" | "writes" | "output";
export type Parts = Readonly<Record<PartKey, number>>;
const toward = (part: number, end: "liquid" | "ink"): string => `color-mix(in srgb, var(--accent) ${part}%, var(--${end}))`;
/** The parts bottom up, as a column stacks them. Two parts that touch never share a shade in either theme. */
export const PARTS: readonly { readonly key: PartKey; readonly label: string; readonly tone: string }[] = [
  { key: "cached", label: "Cached input", tone: toward(58, "liquid") },
  { key: "fresh", label: "Fresh input", tone: "var(--accent)" },
  { key: "writes", label: "Cache writes", tone: toward(30, "liquid") },
  { key: "output", label: "Output", tone: toward(40, "ink") },
];
export const partsOf = (input = 0, cached = 0, writes = 0, output = 0): Parts => ({ cached, fresh: Math.max(0, input - cached - writes), writes, output });
export const partsSum = (parts: Parts): number => parts.cached + parts.fresh + parts.writes + parts.output;
/** The parts in a line, fresh input first: "12k fresh in · 150k cached · 10k out". A part with nothing in it is left out. */
export const partsWords = (parts: Parts): string => [parts.fresh ? `${tokens(parts.fresh)} fresh in` : "", parts.cached ? `${tokens(parts.cached)} cached` : "", parts.writes ? `${tokens(parts.writes)} cache writes` : "", parts.output ? `${tokens(parts.output)} out` : ""].filter(Boolean).join(" · ") || "No tokens";
