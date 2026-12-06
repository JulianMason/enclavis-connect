import { LIMITS, LIMIT_NOTE, LIMIT_WORD, grantIn, mayUse, openIn, limitFor } from "../data/access";
import { accountOf, titleOf } from "../data/links";
import { listed } from "../data/say";
import type { Limit, Thing, World } from "../data/types";
import { marksOf } from "../data/world";
import type { Flow, FlowStep, Option, Values } from "./types";
import { THIS_MAC } from "../data/platform";

/* Two doors onto one answer.
 *
 * A connection asks which agents may use it. An agent asks which connections
 * it may use. Both write the same entry, so whichever one you opened, the
 * other is already right when you get to it.
 *
 * The limit is a second question rather than a fourth state on the tick,
 * because a tick that means three different things is a tick nobody reads
 * correctly, and the answer to "how far" is usually the same for everything
 * chosen in one sitting. Where it is not, the flow says so and leaves it
 * alone. */

const SAME = "Leave each as it is";

/** The three limits, and a fourth way out where the things chosen do not
 *  currently share one. Overwriting a mixed set with a single answer nobody
 *  typed is the quiet kind of permission change. */
const howFarStep = (title: string, now: Limit[]): FlowStep => {
  const first = now[0];
  const one = first && now.every((r) => r === first) ? first : null;
  return {
    id: "limit", kind: "pick", title,
    options: [
      ...LIMITS.map((r) => ({ name: LIMIT_WORD[r], note: LIMIT_NOTE[r], on: one === r })),
      ...(one ? [] : [{ name: SAME, note: "They do not share one limit today, and this keeps each as it is" }]),
    ] as Option[],
  };
};

const limitIn = (said: unknown): Limit | undefined =>
  LIMITS.find((r) => LIMIT_WORD[r] === String((said as { name?: string })?.name ?? ""));

/* ---------------- what you are about to do ---------------- */

/* The last screen before it is written, and it is the only screen that can
   say what the change is. Every screen before it says what the answer is,
   which is not the same thing: "Read only" over four accounts hides that one
   of them is losing access altogether.

   Both doors build it from the same four lists, so opening the question from
   the agent or from the account cannot produce two different accounts of one
   change. */

interface Move {
  /** What the row is called on screen. */
  said: string;
  had: boolean;
  has: boolean;
  from: Limit;
  to: Limit;
}

const movesIn = (world: World, thing: Thing, agentSide: boolean, v: Values): Move[] => {
  const chose: string[] = (agentSide ? v.links : v.agents) ?? [];
  const want = limitIn(v.limit);
  const rows = agentSide
    ? marksOf(world, "connections").filter((c) => !c.idle)
    : marksOf(world, "agents").filter((a) => !a.idle);
  return rows.map((row) => {
    const conn = agentSide ? row : thing;
    const agent = agentSide ? thing.name : row.name;
    const from = limitFor(conn, agent);
    return {
      said: agentSide ? `${titleOf(row)} · ${accountOf(row)}` : row.name,
      had: mayUse(conn, agent),
      has: chose.includes(row.name),
      from,
      to: want ?? from,
    };
  });
};

/** Whether this screen would write anything at all. */
const nothingIn = (world: World, thing: Thing, agentSide: boolean, v: Values): boolean => {
  const moves = movesIn(world, thing, agentSide, v);
  return !moves.some((m) => m.has !== m.had || (m.has && m.from !== m.to));
};

const reviewLines = (world: World, thing: Thing, agentSide: boolean) => (v: Values): string[] => {
  const moves = movesIn(world, thing, agentSide, v);
  const gained = moves.filter((m) => m.has && !m.had);
  const lost = moves.filter((m) => !m.has && m.had);
  const moved = moves.filter((m) => m.has && m.had && m.from !== m.to);
  /* Untouched is said out loud rather than left to be inferred from a gap.
     An account nobody mentions on a permission screen is an account the
     reader has to go and check for themselves. */
  const still = moves.filter((m) => m.has && m.had && m.from === m.to);
  const word = (m: Move) => `${m.said} · ${LIMIT_WORD[m.to]}`;
  /* Four sentences all saying no is a screen the reader has to parse before
     learning there was nothing to read. One sentence says it. */
  if (nothingIn(world, thing, agentSide, v)) {
    return [
      "You chose exactly what is already saved, so there is nothing to write.",
      agentSide
        ? `${thing.name} keeps the ${still.length} ${still.length === 1 ? "account" : "accounts"} it already reaches, each at the limit it already had.`
        : `${still.length} ${still.length === 1 ? "harness keeps" : "harnesses keep"} what they already had on ${titleOf(thing)}, each at the limit they already had.`,
    ];
  }
  return [
    gained.length
      ? `Access added: ${listed(gained.map(word))}.`
      : "No access is added.",
    lost.length
      ? `Access taken away: ${listed(lost.map((m) => m.said))}. It stops the moment you finish here.`
      : "No access is taken away.",
    /* Grouped by the change rather than by the account. Ten accounts each
       carrying "Ask before changes to Read only" is the same six words nine
       times over, and the names nobody could find in it are the only part
       that differs. */
    ...(moved.length
      ? Object.entries(moved.reduce<Record<string, string[]>>((all, m) => {
        const key = `${LIMIT_WORD[m.from]} to ${LIMIT_WORD[m.to]}`;
        return { ...all, [key]: [...(all[key] ?? []), m.said] };
      }, {})).map(([change, said]) => `Limit changed, ${change}: ${listed(said)}.`)
      : ["No limit changes."]),
    still.length
      ? `Left as it is: ${listed(still.map(word))}.`
      : "Nothing is left untouched.",
    agentSide
      ? `No pass is copied into ${thing.name}. It reaches each account through Connect, and the credential stays on ${THIS_MAC}.`
      : `No pass is copied into any harness. They reach ${titleOf(thing)} through Connect, and the credential stays on ${THIS_MAC}.`,
  ];
};

const reviewStep = (world: World, thing: Thing, agentSide: boolean): FlowStep => {
  const nothing = (v: Values) => nothingIn(world, thing, agentSide, v);
  return {
    id: "review", kind: "note",
    title: (v) => (nothing(v) ? "Nothing to change" : "Before it is written"),
    lines: reviewLines(world, thing, agentSide),
    /* The accounts nobody touched are folded away when nothing was touched.
       On a screen with no change, that list is the whole page and none of it
       is news. */
    more: (v) => (nothing(v)
      ? movesIn(world, thing, agentSide, v)
        .filter((m) => m.has)
        .map((m) => `${m.said} · ${LIMIT_WORD[m.to]}`)
      : []),
    moreWord: "What stays",
    cta: (v) => (nothing(v) ? "Close" : "Apply it"),
  };
};

/* ---------------- from the connection ---------------- */

/** Which agents may use this account. */
export const connAccessFlow = (world: World, thing: Thing): Flow => {
  const agents = marksOf(world, "agents");
  const picked = (v: string[]): Limit[] => v.map((n) => limitFor(thing, n));
  return {
    title: `${thing.name} · Harness access`,
    land: thing.name,
    steps: [{
      id: "agents", kind: "multi",
      title: `Which harnesses can use ${titleOf(thing)} for ${accountOf(thing)}?`,
      options: agents.map((a) => ({
        name: a.name, logo: a.logo, icon: a.icon,
        /* A limit is what a grant is worth, so it is only said where there is
           a grant. An agent that cannot reach this account at all was reading
           "Ask before changes", which describes a permission it does not have. */
        note: a.idle ? "Not attached"
          : mayUse(thing, a.name) ? `Attached · ${LIMIT_WORD[limitFor(thing, a.name)]}`
            : "Attached · No access to this account",
        /* An agent nobody attached starts unticked. Ticking it by default was
           a live pass handed out by a default rather than by a person. */
        off: !mayUse(thing, a.name),
        /* An agent nobody has attached cannot be handed access at all. It was
           merely unticked here, which made a grant look like something you had
           forgotten to give rather than something Connect cannot deliver. */
        shut: a.idle,
      })) as Option[],
      cta: "Next",
      then: (v) => [
        howFarStep(`How far may they go on ${titleOf(thing)}?`, picked(v)),
        reviewStep(world, thing, false),
      ],
    }],
    /* A screen that said nothing would be written writes nothing, not even
       the note of who asked. Running the ordinary write here turned access a
       package holds into access you granted, and the next removal would then
       keep a grant you never made. */
    end: (w, v) => ({
      world: nothingIn(w, thing, false, v)
        ? w
        : openIn(w, thing.name, (v.agents as string[]) ?? [], limitIn(v.limit)),
      land: thing.name,
    }),
  };
};

/* ---------------- from the agent ---------------- */

/** Which accounts this agent may use. */
export const agentAccessFlow = (world: World, thing: Thing): Flow => {
  const links = marksOf(world, "connections");
  const picked = (v: string[]): Limit[] =>
    links.filter((c) => v.includes(c.name)).map((c) => limitFor(c, thing.name));
  return {
    title: `${thing.name} · Tool access`,
    land: thing.name,
    steps: [{
      id: "links", kind: "multi",
      title: `Which connections may ${thing.name} use?`,
      options: links.map((c) => ({
        name: c.name,
        /* The stored name carries the account so a second account cannot
           overwrite the first. On the row the service and the address are
           read separately, because the key is a key. */
        show: titleOf(c),
        logo: c.logo, mark: c.mark, icon: c.icon,
        note: c.idle ? `${accountOf(c)} · ${c.state}`
          : mayUse(c, thing.name) ? `${accountOf(c)} · ${LIMIT_WORD[limitFor(c, thing.name)]}`
            : `${accountOf(c)} · No access yet`,
        /* A connection with no way in is not access anybody can be given.
           Offering it as a ticked box let the setup check go on to report
           that access as verified. */
        shut: c.idle,
        off: !mayUse(c, thing.name),
      })) as Option[],
      cta: "Next",
      then: (v) => [
        howFarStep(`How far may ${thing.name} go on them?`, picked(v)),
        reviewStep(world, thing, true),
      ],
    }],
    /* Same on this side, and for the same reason. */
    end: (w, v) => ({
      world: nothingIn(w, thing, true, v)
        ? w
        : grantIn(w, thing.name, (v.links as string[]) ?? [], limitIn(v.limit)),
      land: thing.name,
    }),
  };
};
