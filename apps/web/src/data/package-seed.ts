import { accountOf } from "./links";
import { forNeed } from "./needs";
import { packRow, partsFor, type PackPlan } from "./package-state";
import { packFacts } from "./packages";
import type { Limit, Thing, World } from "./types";

/* ==================== the packages already on this Mac ====================

   Written from the same facts and the same builder the install flow uses,
   rather than typed out beside them. They were typed out, and the cost was a
   detail page that said one thing on a seeded row and another on a row you had
   just installed: same package, two sets of numbers.

   The account each one reads is looked up rather than named here, so a seeded
   row cannot point at a connection that is not on the page. */

interface Seed { name: string; gave: Record<string, Limit>; want?: Record<string, string>; when: string }

const SEEDS: Seed[] = [
  { name: "Frontend Kit", gave: { "Claude Code": "read", Codex: "read" }, when: "12 June 2026" },
  /* Its one connection is a recipe nobody has filled in, so it holds nothing
     for PostgreSQL and the waiting line is worked out, not written. */
  { name: "Data Room", gave: { Pi: "read" }, when: "2 July 2026" },
  { name: "Support Desk", gave: { Pi: "ask", "Claude Code": "ask" }, want: { Gmail: "jay@enclavis.ai" }, when: "18 July 2026" },
  { name: "Security Review", gave: { Codex: "read", "Claude Code": "read" }, when: "6 August 2026" },
];

/** The exact connection a seeded package reads. Where a service has one
 *  account there is nothing to choose; where it has two, the seed names the
 *  address and this finds the row holding it. */
const useOf = (world: World, service: string, want?: string): string | undefined => {
  const rows = forNeed(world, service);
  if (!rows.length) return undefined;
  const found = want ? rows.find((r) => accountOf(r).includes(want)) : undefined;
  return (found ?? rows[0])?.name;
};

export const seedPacks = (world: World): Thing[] => SEEDS.map((seed) => {
  const f = packFacts(seed.name);
  if (!f) return null;
  const uses: Record<string, string> = {};
  for (const service of f.needs) {
    const found = useOf(world, service, seed.want?.[service]);
    if (found) uses[service] = found;
  }
  const plan: PackPlan = { gave: seed.gave, uses, on: true };
  return packRow(world, f, plan, partsFor(world, f, plan), seed.when);
}).filter((t): t is Thing => !!t);
