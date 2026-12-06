import { serviceOf } from "./links";
import type { SectionKey, Thing, World } from "./types";
import { marksOf, reworld } from "./world";
import { THIS_MAC } from "./platform";

/* What a package or an agent is still waiting on.
 *
 * A skill says this already, and it used to be the only thing that could. But
 * a package carrying a connection recipe nobody has filled in, and an agent
 * pointed at a source that was never connected, are the same sentence about
 * the same missing door. Saying it twice more would have been two more places
 * to get it wrong. */

/** Every working connection to one service. A need names a service; a
 *  connection is one account on it, stored under a name carrying that account,
 *  so the row for Google Drive is called "Google Drive · jay@enclavis.ai" and
 *  comparing that string to "Google Drive" says it is missing. It is not
 *  missing. That comparison is why a skill offered to connect a service the
 *  reader was already connected to. */
export const forNeed = (world: World, service: string): Thing[] =>
  marksOf(world, "connections").filter((c) => serviceOf(c) === service && !c.idle);

/** The exact connection this thing reads a service through.
 *
 *  Written down where there was a choice to make, and worked out where there
 *  was not. A service with one account has nothing to ask about; a service
 *  with two is a question, and answering it for somebody is Connect deciding
 *  which mailbox an agent reads. */
export const boundTo = (
  world: World,
  thing: Pick<Thing, "uses">,
  service: string,
): Thing | undefined => {
  const able = forNeed(world, service);
  const said = thing.uses?.[service];
  const named = said ? able.find((t) => t.name === said) : undefined;
  return named ?? (able.length === 1 ? able[0] : undefined);
};

/** What still stands between a thing and the service it names.
 *
 *  "none" is no way in at all, and the answer is the connection journey.
 *  "pick" is several ways in and no word on which, and the answer is a
 *  question, never another connection. */
export interface Gap { service: string; kind: "none" | "pick" }

export const gapOf = (
  world: World,
  thing: Pick<Thing, "uses">,
  needs: string[] | undefined,
): Gap | null => {
  for (const service of needs ?? []) {
    if (boundTo(world, thing, service)) continue;
    return { service, kind: forNeed(world, service).length ? "pick" : "none" };
  }
  return null;
};

/** The first service on the list that cannot be read yet, whichever reason. */
export const missingOf = (
  world: World,
  needs: string[] | undefined,
  thing: Pick<Thing, "uses"> = {},
): string | null => gapOf(world, thing, needs)?.service ?? null;

/** The line and the button for a gap, in one place, so a skill's row and a
 *  package's row cannot word the same gap two ways. */
export const gapField = (world: World, gap: Gap): [string, string, string] =>
  gap.kind === "none"
    ? ["Waiting on", `${gap.service}, which has no way in on ${THIS_MAC} yet`, `Connect ${gap.service}`]
    : ["Waiting on", `${gap.service}, and you have ${forNeed(world, gap.service).length} accounts on it. Say which one this should read.`, `Choose ${gap.service}`];

/** The line, and the button beside it. The button is the ordinary connection
 *  journey with the name already answered, so nobody is asked twice which
 *  service they meant. */
export const waitingField = (world: World, thing: Thing, key?: SectionKey): [string, string, string?] | null => {
  const gap = gapOf(world, thing, key === "agents" ? thing.sources : thing.needs);
  return gap ? gapField(world, gap) : null;
};

const KINDS: SectionKey[] = ["packages", "agents"];

/** Every one of them read again against the world as it now is. Connecting a
 *  service settles the package that was waiting on it as well as the skill. */
export const settleNeeds = (world: World): World => {
  let next = world;
  for (const key of KINDS) {
    for (const t of marksOf(next, key)) {
      const list = key === "agents" ? t.sources : t.needs;
      if (!list?.length) continue;
      const field = waitingField(next, t, key);
      const had = t.fields.some((f) => f[0] === "Waiting on");
      if (!field && !had) continue;
      const fields = field
        ? (had
          ? t.fields.map((f) => (f[0] === "Waiting on" ? (field as typeof f) : f))
          : [...t.fields, field as Thing["fields"][number]])
        : t.fields.filter((f) => f[0] !== "Waiting on");
      next = reworld(next, key, t.name, { fields });
    }
  }
  return next;
};
