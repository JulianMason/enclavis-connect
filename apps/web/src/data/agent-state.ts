import { factsFor } from "./agents";
import type { Thing, World } from "./types";
import { findThing, marksOf, reworld } from "./world";
import { THIS_MAC } from "./platform";

/* ==================== the two axes an agent lives on ====================

   Whether a program is on this Mac and whether Connect drives it are two
   different facts. They used to be one word, which meant Detach had to delete
   the agent from the world in order to have anything left to say, even though
   the confirmation promised the program stayed. A starter agent detached that
   way was gone for good, because the catalogue Connect offers to install from
   only carries the ones it does not ship knowing about.

   So there are two axes here and neither is read off the other: what is on the
   Mac, and whether Connect is driving it. Two flags carry the things that can
   be true of a working install. The word on the row is worked out from all
   four and is never written by hand, because a row that says one thing and
   does another is worse than a row that says nothing. */

export const AGENT_INSTALLS = [
  "Installed",
  /** Installed once, and no longer where Connect left it. */
  "Missing",
  /** Here, and the program itself will not run: a half written download, a
   *  broken link, a binary the loader refuses. This is not the same as a
   *  config somebody edited by hand, which is drift and is put back rather
   *  than fetched again. */
  "Damaged",
  /** Here and running, and older than the release Connect knows how to drive. */
  "Unsupported",
  "Not installed",
] as const;
export type AgentInstall = (typeof AGENT_INSTALLS)[number];

/** Whether Connect writes this agent's config and gives it models and tools.
 *  Detaching is a thing Connect stops doing, not a thing it removes. */
export const AGENT_ATTACHES = ["Attached", "Detached"] as const;
export type AgentAttach = (typeof AGENT_ATTACHES)[number];

/** Whether an agent pane may be opened at all. A pane is a certified
 *  combination of this Connect, this host and this agent at this version, so
 *  it is carried as its own fact and set where the combination is known.
 *  Reading it off Ready would offer a pane for any executable somebody had
 *  pointed Connect at by path. */
export type AgentPane = "certified" | "unavailable";

/* ---------------- the one word on the row ---------------- */

export const AGENT_STATES = [
  "Ready",
  "Not attached",
  "Update available",
  "Needs attention",
  "Unsupported version",
  "Missing",
  "Damaged",
  "Not installed",
] as const;
export type AgentState = (typeof AGENT_STATES)[number];

/** What the row says, worked out from the axes rather than stored beside them.
 *  What is on the Mac is asked first, because an agent that is not there
 *  cannot be attached, drifted or behind a release. */
export const agentState = (t: Pick<Thing, "install" | "attach" | "fresh" | "drift">): AgentState => {
  const on = t.install ?? "Installed";
  if (on === "Not installed") return "Not installed";
  if (on === "Missing") return "Missing";
  if (on === "Damaged") return "Damaged";
  if (on === "Unsupported") return "Unsupported version";
  if ((t.attach ?? "Attached") === "Detached") return "Not attached";
  if (t.drift) return "Needs attention";
  if (t.fresh) return "Update available";
  return "Ready";
};

/** A change Connect could not finish leaves its lines in the harness, and
 *  only Detach ends it, so Attach and Repair are not offered. */
export const detachNeed = (name: string) => ({
  what: `Connect could not finish a change to ${name}.`,
  where: `Connect's lines may still be in the ${name} settings.`,
  fix: `Detach ${name} to end it. Then attach it again.`,
});

/** The one thing you would do to an agent in this state. */
export const agentWord = (state: string): string => {
  switch (state) {
    case "Not installed": return "Install";
    case "Missing": return "Reinstall";
    case "Damaged": return "Reinstall";
    case "Unsupported version": return "Update";
    case "Update available": return "Update";
    case "Needs attention": return "Repair";
    case "Not attached": return "Attach";
    default: return "Open";
  }
};

/** Something is wrong with it now, as against something being available for
 *  it. An update is not a fault, and colouring it like one teaches people to
 *  ignore the colour. Detached is not a fault either: it is a thing you chose. */
export const agentHurt = (state: string): boolean =>
  state === "Needs attention" || state === "Unsupported version"
  || state === "Missing" || state === "Damaged";

/* ---------------- reading the axes ---------------- */

/** On the Mac in some form, whatever shape it is in. This is what decides
 *  which shelf of the Agents page a row stands on, so a detached agent and a
 *  damaged one are both still here and both still reachable. */
export const onThisMac = (t: Thing): boolean => (t.install ?? "Installed") !== "Not installed";

/** Connect is driving it: it is here, it runs, and it has not been detached. */
export const agentAttached = (t: Thing): boolean =>
  (t.install ?? "Installed") === "Installed" && (t.attach ?? "Attached") === "Attached";

/** Whether an agent pane may be opened. Every part of this has to be true at
 *  once: attached, working, and a combination Enclavis has certified a pane
 *  for. Anything else gets no pane and is told why rather than being offered
 *  one that fails. */
/** What the Agent pane line says. Certification is a fact about Connect, this
 *  Mac and this agent at this version, and it does not stop being true while
 *  the program is off the disk: an uninstalled Claude Code used to read "Not
 *  certified for this agent", which says Enclavis has never certified it
 *  rather than that it is not here to open. Being certified and being
 *  available are two facts and the line says whichever one is missing. */
export const paneLine = (t: Pick<Thing, "pane" | "install">): string =>
  (t.pane !== "certified"
    ? "Not certified for this harness"
    : (t.install ?? "Installed") === "Not installed"
        ? "Certified after installation"
        : `Certified for ${THIS_MAC}`);

export const canOpenPane = (t: Thing): boolean =>
  agentAttached(t) && !t.drift && t.pane === "certified";

export const agentGone = (state: string): boolean => state === "Not installed";

/** How Connect got it here. A thing Connect installed can be uninstalled by
 *  Connect. A thing that was already on the Mac is somebody else's to remove,
 *  and Connect only stops looking after it. A vendor who insists on their own
 *  installer keeps the uninstalling too, however the file arrived, which is
 *  why the publisher's own facts get the last word over the field line. */
export const ownedByConnect = (thing: Thing): boolean =>
  !factsFor(thing.name)?.own
  && String(thing.fields.find((f) => f[0] === "Installed by")?.[1] ?? "").startsWith("Connect");

/* ---------------- writing one down ---------------- */

/** An agent row, with its word and its idleness worked out from its axes. The
 *  seed and every flow build rows through here, so the word on a row and the
 *  state behind it cannot be written separately and cannot disagree. */
export const anAgent = (a: Omit<Thing, "state" | "idle">): Thing => ({
  ...a,
  state: agentState(a),
  idle: !agentAttached(a as Thing),
  warn: agentHurt(agentState(a)),
});

/** Every change to an agent goes through one door, and the door rewrites the
 *  word on the row from the axes it just changed. Setting `state` by hand
 *  anywhere else is how a row ends up saying Ready about a program that is not
 *  on the Mac. */
export const setAgent = (world: World, name: string, change: Partial<Thing>): World => {
  const held = findThing(world, "agents", name);
  if (!held) return world;
  const next = { ...held, ...change };
  return reworld(world, "agents", name, {
    ...change,
    state: agentState(next),
    idle: !agentAttached(next),
    warn: agentHurt(agentState(next)),
  });
};

/** The skills an agent would be handed. Every enabled skill is compatible
 *  with every agent here, so the line is a count rather than a list, and it is
 *  read off the world instead of written down twice. */
export const skillLine = (world: World): string => {
  const n = marksOf(world, "skills").length;
  return n === 0 ? "No skills enabled yet" : n === 1 ? "1 skill available" : `${n} skills available`;
};
