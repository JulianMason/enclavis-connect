import { AISLES, SERVICES } from "../../vendor/integrations.js";
import { CATALOGUE, type Service } from "./catalogue";
import { hostOf } from "./say-more";
import { atOwnDomain, catalogueAddress, hostOfAddress } from "./catalogue-address";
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
  /** What the address reaches, where that is one product of the row's brand:
   *  the Microsoft row opens Microsoft Learn. */
  reaches?: string;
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
/* The line a row says about itself is the registry's own, in its own letter
   case, already tidied by scripts/catalogue-words.mjs: whole sentences, or a
   long first sentence cut at a word with an ellipsis, and two lines at most on
   screen. Where the registry wrote nothing worth showing, the row says plainly
   how the service speaks and where it lives. */
const PLAIN_KIND = ["MCP", "OpenAPI", "GraphQL", "Command line"];
const plainLine = (counts: number[], door: string | undefined, dom: string): string => {
  const kind = door?.startsWith("OpenAPI") ? "OpenAPI" : door?.startsWith("MCP") ? "MCP" : door ?? PLAIN_KIND[counts.findIndex((n) => n > 0)];
  return dom ? `${kind ?? "A"} service at ${dom}` : `${kind ?? "A"} service`;
};

/* The address the registry itself gives for a service, carried over by
   scripts/catalogue-addresses.mjs. It wins over a hand written entry, because
   the registry is where the address was published. The catalogue rule runs
   again here, so a row whose address fails it carries none and is added by
   hand. An OpenAPI row names its exact version. */
const DOOR_KIND = { mcp: "MCP over HTTP", "openapi-3.0": "OpenAPI 3.0", "openapi-3.1": "OpenAPI 3.1", graphql: "GraphQL" } satisfies Record<NonNullable<ServiceRow[6]>[0], string>;
const doorOf = (door: ServiceRow[6]): Pick<Row, "kind" | "address" | "reaches"> | undefined => {
  const kind = door && Object.hasOwn(DOOR_KIND, door[0]) ? DOOR_KIND[door[0]] : undefined;
  const address = door ? catalogueAddress(door[1]) : undefined;
  return kind && address ? { kind, address, ...(door?.[2] ? { reaches: door[2] } : {}) } : undefined;
};

const placeRow = ([name, dom, counts, mark, hint, aisle, door]: ServiceRow): Row => {
  const known = KNOWN.get(name);
  const logo = known ? known.logo ?? undefined : undefined;
  const shelf = AISLES[aisle] ?? "Everything else";
  const opens = doorOf(door);
  return {
    name, mark: mark || undefined, logo, dom, counts, known, hint, aisle: shelf,
    said: hint || plainLine(counts, opens?.kind, dom),
    letters: mark || logo ? undefined : initial(name),
    also: `${dom} ${hint} ${(known && known.also) || ""}`,
    note: shelf,
    ...opens,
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
    const dom = s.address ? hostOf(s.address) : "";
    const row = {
      ...s, dom, counts, known: s,
      said: plainLine(counts, undefined, dom),
      aisle: s.aisle || AISLES[AISLES.length - 1],
    };
    row.note = row.aisle;
    return row;
  });
export const EVERYTHING: Row[] = [...REGISTRY, ...OFF_LIST];

/** The catalogue row a connection to `address` stands for: the row that
 *  opens that very address, or else the row whose domain the address lives
 *  at, so a connection wears the mark it was picked by. Only the row that
 *  opens the address says which product the address reaches. */
export const rowAt = (address: string): Row | undefined => {
  const exact = EVERYTHING.find((row) => row.address === address);
  if (exact !== undefined) return exact;
  const host = hostOfAddress(address);
  const brand = host === undefined ? undefined : EVERYTHING.find((row) => row.dom !== "" && atOwnDomain(host, row.dom));
  if (brand === undefined) return undefined;
  const { reaches: _anotherAddress, ...rest } = brand;
  return rest;
};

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
