import { boundTo, forNeed, gapField, gapOf } from "./needs";
import type { Gap } from "./needs";
import type { Thing, World } from "./types";
import { findThing, listOf, reworld } from "./world";

/* ==================== what a skill is, on its own axes ====================

   A skill is a written way of working. It reaches for nothing an agent could
   not already reach, so nothing here is a permission: every axis is about
   where the writing is and whether it still says what Connect wrote.

   The word on the row is worked out from those axes and is never typed. A
   skill that said "Enabled" over an agent whose copy would not write was two
   claims about one file, and only one of them was true. */

/** Enabled or not. Kept apart from everything else, because a skill waiting on
 *  a connection is still a skill you turned on. */
export type SkillOn = boolean;

/** What happened to one agent's copy of a skill. Connect writes a copy per
 *  agent, so "enabled" is a fact per agent and not one fact for the skill. */
export type CopyState = "written" | "pending" | "edited" | "clash" | "failed" | "withdrawn";

export interface Copy {
  agent: string;
  state: CopyState;
  /** What is on disk, when the disk disagrees. Choosing between two copies
   *  needs both of them named, and the choice used to be offered with only
   *  Connect side of it written down. */
  edit?: string;
}

export const SKILL_STATES = [
  "Enabled", "Off", "Waiting on a connection", "Update available", "Needs attention",
] as const;
export type SkillState = (typeof SKILL_STATES)[number];

/** What one agent's copy says on the page. Plain words, because "projection
 *  conflict" names the mechanism and not the thing that happened to somebody's
 *  file. */
export const copyLine = (c: Copy): string => {
  switch (c.state) {
    case "written": return "Written · matches Connect";
    case "pending": return "Not written yet";
    case "edited": return "Its copy here was edited";
    case "clash": return "Another skill of that name is already here";
    case "failed": return "Connect could not write it";
    case "withdrawn": return "Withdrawn from this harness";
  }
};

/** A copy that wants somebody. Pending is not one of these: a copy waiting to
 *  be written is work in hand, not a fault. */
/** How many copies landed, out of how many were asked for. One line, worked
 *  out in one place: the seed wrote its own version of it and said three of
 *  three over a copy that had never been written. */
export const writtenLine = (copies: Copy[]): string => {
  const ok = copies.filter((c) => c.state === "written").length;
  return `${ok} of ${copies.length} ${copies.length === 1 ? "harness" : "harnesses"}`;
};

/** The harnesses that hold a copy of the skill in their folder, counted and
 *  named. An edited copy is still the one the harness reads. */
export const usingLine = (copies: Copy[]): string => {
  const names = copies.filter((c) => c.state === "written" || c.state === "edited").map((c) => c.agent);
  if (!names.length) return "None yet";
  const listed = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  return `${names.length} ${names.length === 1 ? "harness" : "harnesses"}: ${listed}`;
};

/** Every agent that holds a copy, named. The row says "and three others"
 *  because it is a row; the page it opens has to say which three. */
export const copyNames = (copies: Copy[]): string =>
  (copies.filter((c) => c.state !== "withdrawn").length ? copies.filter((c) => c.state !== "withdrawn").map((c) => c.agent).join(" · ") : "Nobody yet");

export const copyHurt = (c: Copy): boolean =>
  c.state === "edited" || c.state === "clash" || c.state === "failed";

export const copiesHurt = (t: Pick<Thing, "copies">): Copy[] => (t.copies ?? []).filter(copyHurt);

/** What stands between a skill and a service it names. A skill may stay
 *  enabled without it: the skill is fine, the door is not, and saying so is
 *  the difference between a broken skill and a missing key.
 *
 *  The gap is carried whole rather than reduced to a service name, because
 *  the two kinds are not the same sentence. A Mac with two Drive accounts and
 *  no word on which read "Google Drive has no key yet" over two working keys. */
export const skillGap = (world: World, t: Pick<Thing, "needs" | "uses">): Gap | null =>
  gapOf(world, t, t.needs);

/** The word on the row, worked out from the axes rather than written down.
 *  A skill that is off says so before anything else, because nothing after it
 *  is happening yet. */
export const skillState = (t: Pick<Thing, "on" | "copies" | "fresh">, gap: Gap | null): SkillState =>
  (!t.on ? "Off"
    : copiesHurt(t).length ? "Needs attention"
      : gap ? "Waiting on a connection"
        : t.fresh ? "Update available"
          : "Enabled");

/** The one thing to do to a skill in the state it is in. Off is an offer to
 *  turn it on; the rest are offers to settle what is wrong. An ordinary
 *  enabled skill has nothing to press, because the page is already everything
 *  it can do. */
export const skillWord = (state: SkillState): string | null => {
  switch (state) {
    case "Off": return "Enable it";
    case "Waiting on a connection": return "Add the key";
    case "Update available": return "Update it";
    case "Needs attention": return "Settle its copies";
    default: return null;
  }
};

/** The second line under the name: where it came from, and the one fact that
 *  matters most right now. It is built here so a row and a page cannot say two
 *  different things about the same skill. */
export const skillMeta = (t: Pick<Thing, "who" | "on" | "copies" | "fresh" | "needs">, gap: Gap | null): string => {
  const from = t.who ?? "From Enclavis";
  const hurt = copiesHurt(t);
  if (!t.on) return `${from} · not enabled`;
  if (hurt.length) {
    const one = hurt[0] as Copy;
    return `${from} · ${one.state === "clash" ? `${one.agent} already has a skill of that name`
      : one.state === "failed" ? `Connect could not write it to ${one.agent}`
        : `its copy on ${one.agent} was edited`}`;
  }
  if (gap) {
    return gap.kind === "none"
      ? `${from} · ${gap.service} has no key yet`
      : `${from} · ${gap.service} is waiting on which account it should read`;
  }
  if (t.fresh) return `${from} · a newer revision is out`;
  const reach = (t.needs ?? []).length;
  return `${from} · ${reach === 0 ? "reaches nothing on this Mac"
    : reach === 1 ? "reaches 1 connection" : `reaches ${reach} connections`}`;
};

/** Every skill that came in the same package as this one. The package is what
 *  turns on and off, so one switch moves all of them together. */
export const packageKin = (world: World, thing: Thing): Thing[] => {
  const packageId = thing.packageControl?.packageId;
  return packageId === undefined ? [thing] : listOf(world, "skills").filter((row) => row.packageControl?.packageId === packageId);
};

/** "both skills" or "all 3 skills", for words that change a whole package. */
export const kinWord = (count: number): string => count === 2 ? "both skills" : `all ${count} skills`;

/** The harnesses these skills go to: each one Connect wrote or is writing a
 *  copy for. Connect reports a copy for every attached harness that reads a
 *  shared folder, so the page never guesses who shares one. */
export const goesTo = (world: World, rows: readonly Thing[]): Thing[] => {
  const named = new Set(rows.flatMap((row) => (row.copies ?? []).filter((copy) => copy.state !== "withdrawn").map((copy) => copy.agent)));
  return listOf(world, "agents").filter((agent) => named.has(agent.name));
};

/** Every change to a skill goes through one door, and the door rewrites the
 *  word and the line under it from the axes it just changed. Writing `state`
 *  by hand is how a row ends up saying Enabled over an agent that never got a
 *  copy. */
export const setSkill = (world: World, name: string, change: Partial<Thing>): World => {
  const held = findThing(world, "skills", name);
  if (!held) return world;
  const next = { ...held, ...change };
  const gap = skillGap(world, next);
  const state = skillState(next, gap);
  return reworld(world, "skills", name, {
    ...change,
    state,
    idle: state === "Off",
    warn: state === "Needs attention" || state === "Waiting on a connection",
    meta: skillMeta(next, gap),
  });
};

/** A skill row built through the same door the flows use, so a seed and a
 *  flow cannot produce two different rows for the same facts. */
export const aSkill = (s: Omit<Thing, "state" | "idle" | "meta"> & { meta?: string }, world: World): Thing => {
  const gap = skillGap(world, s);
  const state = skillState(s, gap);
  return {
    ...s,
    state,
    idle: state === "Off",
    warn: state === "Needs attention" || state === "Waiting on a connection",
    meta: skillMeta(s, gap),
  };
};

/** What a skill expects to find, said in the terms of what is actually there.
 *  A skill that lists Sentry on a Mac with no Sentry key says so on its own
 *  line rather than leaving the state word to imply it. */
export const reachLine = (world: World, t: Pick<Thing, "needs" | "uses">, on: boolean): string => {
  const needs = t.needs ?? [];
  if (!needs.length) return on ? "Nothing on this Mac" : "Nothing until it is enabled";
  /* Each service said as the connection actually answering it, where more than
     one account could. "Google Drive" over a Mac holding two Drive accounts is
     the line telling you which service and never whose. */
  const said = needs.map((service) => {
    const held = boundTo(world, t, service);
    return held && forNeed(world, service).length > 1 ? held.name : service;
  }).join(" · ");
  const gap = gapOf(world, t, needs);
  if (!gap) return said;
  return gap.kind === "none"
    ? `${said}, and ${gap.service} has no key yet`
    : `${said}, and ${gap.service} is waiting on which account it should read`;
};

/** Every skill read again against the world as it now is. Adding a key to
 *  Sentry settles every skill that was waiting on Sentry, and doing that one
 *  row at a time left the others saying they were waiting on a door that had
 *  just opened. */
export const settleSkills = (world: World): World => {
  let next = world;
  for (const s of world.skills.marks) {
    const line = reachLine(next, s, !!s.on);
    const gap = gapOf(next, s, s.needs);
    /* The button says what the gap is. It used to say Connect whatever the gap
       was, which offered a second connection to somebody whose only problem
       was that they had two. */
    const act = gap ? gapField(next, gap)[2] : "Change";
    next = setSkill(next, s.name, {
      fields: s.fields.map((f) => (f[0] === "Reaches" ? (["Reaches", line, act] as typeof f) : f)),
    });
  }
  return next;
};
