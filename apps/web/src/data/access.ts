import { titleOf } from "./links";
import type { Field, Limit, Thing, World } from "./types";
import { marksOf, reworld } from "./world";

/* Who may use an account, and how far they may go.
 *
 * This is one store read two ways. The connection page asks "which agents can
 * reach this account", the agent page asks "which accounts can this agent
 * reach", and they are the same fact turned round. They used to be two saved
 * sentences, one on each page, and editing either left the other one saying
 * something that was no longer true.
 *
 * A saved bundle of these answers used to exist as well, under its own tab.
 * It was a third place to write the same permission, and the third place is
 * the one nobody remembers to change. So the fact lives on the connection,
 * beside the pass it governs, and every screen reads it from there. */

/* Three limits, because a person asked about their own files answers read,
   ask, or go ahead. Anything finer is a policy language, and nobody manages a
   policy language on a Tuesday. */

export type { Limit };

export const LIMITS: Limit[] = ["read", "ask", "write"];

export const LIMIT_WORD: Record<Limit, string> = {
  read: "Read only",
  ask: "Ask before changes",
  write: "Allow changes",
};

export const LIMIT_NOTE: Record<Limit, string> = {
  read: "Nothing is written, sent or deleted",
  ask: "Reading runs. Anything that writes or sends stops and asks you first",
  write: "Writing and sending run without asking. Deleting still asks",
};

/* Asking before a change is the default because the cost of asking is a
   second of somebody's time and the cost of not asking is a sent email. */
export const DEFAULT_LIMIT: Limit = "ask";

/** Whether this agent may use this connection at all. */
export const mayUse = (conn: Thing, agent: string): boolean =>
  conn.offer === "all" ? true : Array.isArray(conn.offer) && conn.offer.includes(agent);

/** How far it may go, for the pair. */
export const limitFor = (conn: Thing, agent: string): Limit =>
  conn.rules?.[agent] ?? DEFAULT_LIMIT;

/** The attached agents this connection is open to. Agents that are not
 *  attached are left out, because access Connect cannot deliver is not
 *  access. */
export const agentsOn = (world: World, conn: Thing): Thing[] =>
  marksOf(world, "agents").filter((a) => !a.idle && mayUse(conn, a.name));

/** The connections one agent may use. */
export const connsFor = (world: World, agent: string): Thing[] =>
  marksOf(world, "connections").filter((c) => !c.idle && mayUse(c, agent));

/* ---------------- saying it ---------------- */

const listWord = (names: string[], many: string): string =>
  names.length < 3 ? names.join(" · ") : `${names.length} ${many}`;

/** One limit where they all share one. Where they do not, the line says so
 *  rather than picking a winner: a page reading "Read only" over one agent
 *  that may write is the failure this whole file exists to prevent. */
const limitWord = (rules: Limit[]): string => {
  const first = rules[0];
  return first && rules.every((r) => r === first) ? LIMIT_WORD[first] : "each with its own limit";
};

/** The Agent access line on a connection. */
export const accessLine = (world: World, conn: Thing): string => {
  const on = agentsOn(world, conn);
  if (!on.length) return "No harness yet";
  const attached = marksOf(world, "agents").filter((a) => !a.idle);
  const who = on.length === attached.length ? "Every attached harness" : listWord(on.map((a) => a.name), "harnesses");
  return `${who} · ${limitWord(on.map((a) => limitFor(conn, a.name)))}`;
};

/** The Tool access line on an agent. */
export const toolLine = (world: World, agent: string): string => {
  const live = marksOf(world, "connections").filter((c) => !c.idle);
  const mine = live.filter((c) => mayUse(c, agent));
  if (!mine.length) return "No connection yet";
  const who = mine.length === live.length ? "Every connection" : listWord(mine.map(titleOf), "connections");
  return `${who} · ${limitWord(mine.map((c) => limitFor(c, agent)))}`;
};

/* ---------------- who asked for it ---------------- */

/* Access can be asked for twice: once by you, once by a package that needs it
   to work. Storing only the answer loses the question, and then removing the
   package takes away the access you granted yourself. So each pair carries
   what each source asked for, and access lasts while one contribution does.

   Each contribution keeps its own limit. Two packages can need the same
   account at two different limits, and one shared limit with one remembered
   earlier value cannot hold both answers: removing either one then hands the
   pair a limit nobody standing there asked for. Keeping every answer means
   the limit can be worked out from the ones still standing, so the order the
   packages go in stops deciding what is left. */

/** The claim a person makes when they grant access themselves. */
export const YOU = "you";

/** What each source asked for on this pair. A pair with access and no record
 *  of why is yours, at the limit it already carries: that is every seeded
 *  grant, and every grant made before sources were written down. */
export const givenOn = (conn: Thing, agent: string): Record<string, Limit> =>
  conn.asked?.[agent] ?? (mayUse(conn, agent) ? { [YOU]: limitFor(conn, agent) } : {});

/** Who is asking for this pair. */
export const claimsOn = (conn: Thing, agent: string): string[] =>
  Object.keys(givenOn(conn, agent));

/** What the standing contributions add up to: the widest of them. Anything
 *  narrower would quietly break a package the person approved at that limit
 *  on its own screen. Your own answer is not beaten by this, because
 *  answering narrows every other contribution to what you said rather than
 *  standing beside them as one more opinion. */
const addsUp = (given: Record<string, Limit>): Limit => {
  const has = Object.values(given);
  return [...LIMITS].reverse().find((l) => has.includes(l)) ?? DEFAULT_LIMIT;
};

/** Your answer, put through everything standing behind the pair. A narrowing
 *  that left the others alone would be undone by the widest of them before
 *  the screen closed. */
const clamped = (given: Record<string, Limit>, limit: Limit): Record<string, Limit> => {
  const cap = LIMITS.indexOf(limit);
  const out: Record<string, Limit> = {};
  for (const [source, had] of Object.entries(given)) {
    out[source] = LIMITS.indexOf(had) > cap ? limit : had;
  }
  return out;
};

/* ---------------- writing it ---------------- */


const withField = (t: Thing, label: string, value: string): Field[] =>
  t.fields.map((f) => (f[0] === label ? ([label, value, f[2]] as Field) : f));

/** Both views written from the one store. Called after every change, and once
 *  over the seed, so neither page can hold a sentence the store disagrees
 *  with. */
export const settleAccess = (world: World): World => {
  let next = world;
  for (const c of marksOf(next, "connections")) {
    const line = accessLine(next, c);
    if (c.fields.some((f) => f[0] === "Harness access" && f[1] !== line)) {
      next = reworld(next, "connections", c.name, { fields: withField(c, "Harness access", line) });
    }
  }
  for (const a of marksOf(next, "agents")) {
    const held = a.fields.find((f) => f[0] === "Tool access");
    /* An agent nobody has attached says what has to happen first. That is not
       an answer about access and must not be overwritten with one. */
    if (!held || String(held[1]).startsWith("Nothing until")) continue;
    const line = toolLine(next, a.name);
    if (held[1] !== line) next = reworld(next, "agents", a.name, { fields: withField(a, "Tool access", line) });
  }
  return next;
};

const attachedNames = (world: World): string[] =>
  marksOf(world, "agents").filter((a) => !a.idle).map((a) => a.name);

/** Every attached agent, said as "all" rather than as a list, so attaching a
 *  new agent does not silently leave it out of a connection whose answer was
 *  everybody. */
const shrink = (names: string[], every: string[]): Thing["offer"] =>
  !names.length ? null
    : every.length && every.every((n) => names.includes(n)) ? "all"
      : names;

/** Write one pair's contributions, and the limit they add up to, in the one
 *  place that holds both. Every writer below goes through here, so package
 *  installation, disabling, agent removal and uninstalling share one rule for
 *  what a pair looks like afterwards instead of tidying up their own way. */
const setGiven = (
  world: World,
  conn: string,
  agent: string,
  given: Record<string, Limit>,
): World => {
  const c = marksOf(world, "connections").find((x) => x.name === conn);
  if (!c) return world;
  const every = attachedNames(world);
  const now = c.offer === "all" ? every : Array.isArray(c.offer) ? c.offer : [];
  const asked = { ...(c.asked ?? {}) };
  const rules = { ...(c.rules ?? {}) };
  const some = Object.keys(given).length > 0;
  if (some) {
    asked[agent] = given;
    rules[agent] = addsUp(given);
  } else {
    delete asked[agent];
    delete rules[agent];
  }
  const names = some
    ? (now.includes(agent) ? now : [...now, agent])
    : now.filter((n) => n !== agent);
  return reworld(world, "connections", conn, { offer: shrink(names, every), rules, asked });
};

/** Your own answer about one pair, from either of your two editors. A name
 *  left out is switched off for everybody: a person saying no is the last
 *  word, and access a package put straight back would be a lie. */
const answer = (
  world: World,
  conn: Thing,
  agent: string,
  want: boolean,
  rule?: Limit,
): World => {
  const had = givenOn(conn, agent);
  if (!want) return Object.keys(had).length ? setGiven(world, conn.name, agent, {}) : world;
  /* No limit was asked for, so none is answered. An account a package holds
     stays the package's rather than becoming yours for having been looked
     at, and a screen that changes nothing writes nothing. */
  if (!rule) {
    return Object.keys(had).length
      ? world
      : setGiven(world, conn.name, agent, { [YOU]: limitFor(conn, agent) });
  }
  return setGiven(world, conn.name, agent, { ...clamped(had, rule), [YOU]: rule });
};

/** Set which agents may use one connection, from the connection's own page. */
export const openIn = (world: World, conn: string, who: string[], rule?: Limit): World => {
  const t = marksOf(world, "connections").find((c) => c.name === conn);
  if (!t) return world;
  let next = world;
  const named = [...new Set([...attachedNames(world), ...Object.keys(t.asked ?? {}), ...who])];
  for (const agent of named) next = answer(next, t, agent, who.includes(agent), rule);
  return settleAccess(next);
};

/** The same store written from the agent's page. */
export const grantIn = (world: World, agent: string, conns: string[], rule?: Limit): World => {
  let next = world;
  for (const c of marksOf(world, "connections")) {
    next = answer(next, c, agent, conns.includes(c.name), rule);
  }
  return settleAccess(next);
};

/** Add a contribution without taking any away. A package asking for what it
 *  needs is not an answer about everything else the agent may already reach,
 *  and using the agent's own editor for it would have quietly withdrawn the
 *  rest. */
export const allowIn = (
  world: World,
  agents: string[],
  conns: string[],
  limit: Limit,
  /** Who is asking. A package names itself, so taking it away later withdraws
   *  its own contribution and leaves everybody else's. */
  source: string = YOU,
): World => {
  let next = world;
  for (const name of conns) {
    for (const agent of agents) {
      const c = marksOf(next, "connections").find((x) => x.name === name);
      if (!c) continue;
      const had = givenOn(c, agent);
      /* Yours narrows what the others are holding open. A package's answer is
         only ever its own, and cannot touch the limit you set. */
      const rest = source === YOU ? clamped(had, limit) : had;
      next = setGiven(next, name, agent, { ...rest, [source]: limit });
    }
  }
  return settleAccess(next);
};

/** Take back one contribution and no more. The access stays where somebody
 *  else is still asking for it, at whatever that somebody asked for, which is
 *  the whole point of writing down who asked: removing a package must not
 *  take away an account you opened yourself, or narrow one another package
 *  still needs. */
export const withdrawIn = (world: World, agent: string, conns: string[], source: string): World => {
  let next = world;
  for (const name of conns) {
    const c = marksOf(next, "connections").find((x) => x.name === name);
    if (!c) continue;
    const left = { ...givenOn(c, agent) };
    delete left[source];
    next = setGiven(next, name, agent, left);
  }
  return settleAccess(next);
};
