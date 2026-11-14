import { AISLES, SERVICES } from "../../vendor/integrations.js";
import { CATALOGUE, type Service } from "./catalogue";
import { hostOf } from "./say-more";
import { catalogueAddress } from "./catalogue-address";
import { SPEAKS } from "./doors";
import { shapeOf } from "./acts";
import type { Area } from "./types";
import type { ServiceRow } from "../../vendor/integrations.js";

/** One pickable row of the registry: what it is called, where it answers, how
 *  many specs of each kind it holds, and which shelf it stands on. */
export interface Row {
  name: string;
  dom: string;
  counts: number[];
  mark?: string | undefined;
  logo?: string | undefined;
  letters?: string | undefined;
  known?: Service | undefined;
  hint?: string;
  /** The one line a row says about itself, tidied for reading. */
  said?: string;
  aisle?: string;
  also?: string;
  note?: string;
  acts?: Area[];
  address?: string | null;
  kind?: string;
  sign?: boolean;
  own?: boolean;
  open?: boolean;
  icon?: string;
}

/* A row in the catalogue no longer promises a door. Which door a service
   opens is a thing Connect finds out by asking it, and a list of thousands
   that has asked none of them can only guess. So the row says what the thing
   is for, and the next screen says how you get in, once Connect knows. */

/* Most of the registry has no mark anyone drew. Two letters of its own name
   sit better in the row than three thousand copies of the same plug. */
export const initial = (name: string): string => {
  const words: string[] = String(name).replace(/[^A-Za-z0-9 ]/g, " ").split(/\s+/).filter(Boolean);
  const [first = "?", second] = words;
  const two = second ? first.slice(0, 1) + second.slice(0, 1) : first.slice(0, 2);
  return two.toUpperCase();
};

/* Guessing the shape of all 2,813 at once would cost the window its first
   paint for a list nobody has opened yet, so a row is only ever guessed at
   the moment it is picked, and then kept. */
const GUESSED = new Map<string, Area[]>();
export const actsFor = (w: Row): Area[] => {
  if (w.acts) return w.acts;
  if (w.known) return w.known.acts;
  if (!GUESSED.has(w.name)) GUESSED.set(w.name, shapeOf(`${w.name} ${w.hint || ""}`.toLowerCase()));
  return GUESSED.get(w.name)!;
};

/* The services Connect already knows something about stand in front of their
   own registry rows: same place, but with the areas it holds and the address it
   answers on written down rather than guessed. */
const KNOWN = new Map<string, Service>(CATALOGUE.map((s) => [s.name, s]));

/* A service wears its own mark first, in its own colours, because that is what
   the eye finds in a list of thousands. Where the registry published none,
   Connect falls back to the flat mark it already carries, and then to two
   letters, so no row is ever blank. */
/* The registry writes its own line about every service, in lower case, cut
   back to a whole word at 76 characters, so most lines of 60 or more end mid
   clause on "and" or "to". Where a sentence ended inside the line, the whole
   sentences are kept. Where none did, a long line was cut: its hanging word is
   dropped and it ends on an ellipsis, because a full stop there claims the
   sentence ended. A short line is whole and gets its full stop. Nothing is
   rewritten, and the first letter is raised. */
const CUT_AT = 60;
const HANGS = /\s+(?:and|or|to|the|a|an|of|in|on|for|with|from|by|as|at|that|which|you|your|so|but|it|its|is|are|be|can|will|then|into|across|about|over|under|via|per|if|when|while|there|their|this|these|those|has|have|had|was|were|s)$/i;

const ACRONYMS = /\b(mcp|api|ai|crm|sql|url|ui|sdk|cli|llm|aws|gcp|seo|pdf|csv|json|http)(s?)\b/g;
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const oneLine = (hint?: string, name?: string): string | undefined => {
  let raw = (hint || "").trim().replace(ACRONYMS, (_, word: string, plural: string) => word.toUpperCase() + plural).replace(/\b(\w+) s\b/g, "$1's");
  if (name) raw = raw.replace(new RegExp(`\\b${escaped(name)}\\b`, "gi"), name);
  if (!raw) return undefined;
  /* A full stop with words after it means the line held more than one
     sentence and the last one was cut. Keep the whole ones. */
  const stop = [...raw.matchAll(/\.(?=\s|$)/g)].at(-1)?.index ?? -1;
  const whole = stop > 20;
  let said = whole ? raw.slice(0, stop) : raw.replace(/[.,;:]+$/, "");
  const cut = !whole && raw.length >= CUT_AT;
  if (cut) while (HANGS.test(said)) said = said.replace(HANGS, "");
  said = said.replace(/[.,;:]+$/, "").trim();
  if (said.length < 12) return undefined;
  return said[0]!.toUpperCase() + said.slice(1) + (cut ? "…" : ".");
};

/* The address the registry itself gives for a service, carried over by
   scripts/catalogue-addresses.mjs. It wins over a hand written entry, because
   the registry is where the address was published. The catalogue rule runs
   again here, so a row whose address fails it carries none and is added by
   hand. An OpenAPI row names its exact version. */
const DOOR_KIND = { mcp: "MCP over HTTP", "openapi-3.0": "OpenAPI 3.0", "openapi-3.1": "OpenAPI 3.1", graphql: "GraphQL" } satisfies Record<NonNullable<ServiceRow[6]>[0], string>;
const doorOf = (door: ServiceRow[6]): { kind: string; address: string } | undefined => {
  const kind = door && Object.hasOwn(DOOR_KIND, door[0]) ? DOOR_KIND[door[0]] : undefined;
  const address = door ? catalogueAddress(door[1]) : undefined;
  return kind && address ? { kind, address } : undefined;
};

const placeRow = ([name, dom, counts, mark, hint, aisle, door]: ServiceRow): Row => {
  const known = KNOWN.get(name);
  const logo = known ? known.logo ?? undefined : undefined;
  const shelf = AISLES[aisle] ?? "Everything else";
  return {
    name, mark: mark || undefined, logo, dom, counts, known, hint, aisle: shelf,
    said: oneLine(hint, name),
    letters: mark || logo ? undefined : initial(name),
    also: `${dom} ${hint} ${(known && known.also) || ""}`,
    note: shelf,
    ...doorOf(door),
  };
};

/* The whole registry, plus the handful Connect knows by name that the registry
   files under a parent: Confluence is Atlassian to a spec and its own thing to
   a person looking for it. */
export const REGISTRY: Row[] = SERVICES.map(placeRow);
const countsFor = (kind: string): number[] => {
  const said = SPEAKS.map((s) => (kind.startsWith(s.kind) ? 1 : 0));
  return said.some(Boolean) ? said : [1, 0, 0, 0];
};
const OFF_LIST: Row[] = CATALOGUE.filter((s) => !REGISTRY.some((r) => r.name === s.name))
  .map((s) => {
    const counts = countsFor(s.kind);
    const row = {
      ...s, dom: s.address ? hostOf(s.address) : "", counts, known: s,
      said: oneLine(s.also, s.name),
      aisle: s.aisle || AISLES[AISLES.length - 1],
    };
    row.note = row.aisle;
    return row;
  });
export const EVERYTHING: Row[] = [...REGISTRY, ...OFF_LIST];

/* Seventeen shelves and the leftovers, each carrying its own count, so the
   size of the thing is on the screen before you have typed a word. Counted
   over the list actually offered, never over the registry, so the number on a
   shelf is the number of rows behind it. A shelf nobody stands on is not
   offered at all. */
export const standsIn = (list: Row[]): Array<{ name: string; held: number }> => AISLES
  .map((name) => ({ name, held: list.filter((s) => s.aisle === name).length }))
  .filter((a) => a.held);

/* Thousands is a number nobody pictures, so the count is written the way it
   would be said out loud. */
