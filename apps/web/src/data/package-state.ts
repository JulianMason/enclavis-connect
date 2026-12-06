import { LIMIT_WORD } from "./access";
import { accountOf, titleOf } from "./links";
import { extEnd, type PackExt, type PackFacts } from "./packages";
import { boundTo } from "./needs";
import { listed } from "./say";
import type { Field, Limit, Thing, World } from "./types";
import { marksOf } from "./world";
import { THIS_MAC } from "./platform";

/* ==================== what an installation is made of =====================

   A package is not one act. It is a revision to save, a set of skills to
   write, an extension or two to install, a connection to link and a recipe to
   leave waiting, and each of those can end differently.

   One spinner over the top of all of them is a claim nobody can check, and a
   single word afterwards is worse: "Installed" over a skipped extension is
   the screen telling you something is there that is not. So the installation
   is a list of contributions from the beginning, each one carries its own
   ending, and the result is read off that list rather than asserted. */

export type PartEnd = "done" | "waiting" | "skipped" | "stopped" | "todo";

export interface Part {
  /** The contribution itself, named, so a part that never ran can still say
   *  which part it was. */
  what: string;
  /** What it did, in the words of what it does, and never ending in its own
   *  state word. The reader prints the state after this line, and a line that
   *  carried the word too read "Review pane skipped · skipped". */
  say: string;
  end: PartEnd;
  /** Why it ended that way, where the ending is not the plain one. */
  why?: string;
}

export const PART_WORD: Record<PartEnd, string> = {
  done: "done",
  waiting: "waiting",
  skipped: "skipped",
  stopped: "not started",
  todo: "not started",
};

/* ---------------- the answers an install collects ---------------- */

/** What somebody chose, held in one shape so the approval screen, the
 *  installer and the recovery all read the same answers. */
export interface PackPlan {
  /** The agents that receive the portable skills, and how far each may go. */
  gave: Record<string, Limit>;
  /** The exact connection each service resolves to. A service with no entry
   *  here has no way in yet, and its part waits. */
  uses: Record<string, string>;
  /** Enabled on arrival, or installed and left off. */
  on: boolean;
}

/** The exact account line for one service, or the honest absence of one. */
export const usesLine = (world: World, service: string, bound?: string): string => {
  if (!bound) return `${service}, which has no way in on ${THIS_MAC} yet`;
  const t = marksOf(world, "connections").find((c) => c.name === bound);
  return `${service} · ${t ? accountOf(t) : bound}`;
};

/** Which exact connection each named service resolves to, given what was
 *  chosen. A service with one account needs no question; a service with two
 *  is a question, and answering it for somebody is Connect choosing whose
 *  mailbox an agent reads. */
export const boundFor = (world: World, f: PackFacts, said: Record<string, string> = {}): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const service of f.needs) {
    const one = boundTo(world, { uses: said }, service);
    if (one) out[service] = one.name;
  }
  return out;
};

/* ---------------- the contributions, in order ---------------- */

const extPart = (world: World, ext: PackExt, gave: Record<string, Limit>): Part => {
  const fits = extEnd(world, ext, gave);
  return fits.ok
    ? { what: ext.name, say: `${ext.name} installed for ${ext.agent}`, end: "done", why: fits.why }
    : { what: ext.name, say: ext.name, end: "skipped", why: fits.why };
};

const connPart = (world: World, service: string, bound?: string): Part => {
  const t = bound ? marksOf(world, "connections").find((c) => c.name === bound) : undefined;
  return t
    ? { what: service, say: `${service} linked to ${accountOf(t)}`, end: "done" }
    : {
      what: service,
      say: `${service} recipe`,
      end: "waiting",
      why: `${service} is not connected yet. This part will wait until you connect it.`,
    };
};

/** Every contribution this install is made of, with the ending each one would
 *  have. Worked out before it runs, so the approval screen and the result
 *  screen cannot disagree about what was promised. */
export const partsFor = (world: World, f: PackFacts, plan: PackPlan): Part[] => {
  const who = Object.keys(plan.gave);
  const parts: Part[] = [
    { what: "Revision", say: `Revision ${f.commit} of ${f.name} saved`, end: "done" },
    ...f.skills.map((s): Part => (who.length
      ? { what: s, say: `${s} written to ${listed(who)}`, end: "done" }
      : { what: s, say: s, end: "skipped", why: "No harness was chosen for it" })),
    ...f.exts.map((e) => extPart(world, e, plan.gave)),
    ...f.needs.map((service) => connPart(world, service, plan.uses[service])),
    ...f.unsupported.map((u): Part => ({
      what: u,
      say: u,
      end: "skipped",
      why: "Connect does not run this kind of code, so it was left out rather than installed",
    })),
  ];

  /* Installed and left off. The revision is saved and reviewed, and nothing
     else is written, because that is the whole of what disabled means. A row
     claiming skills were written to three agents while the package is off
     would be describing a state that is not on this Mac. */
  if (!plan.on) {
    return parts.map((p, i) => (i === 0 ? p : {
      what: p.what,
      say: p.what,
      end: "todo" as PartEnd,
      why: "Installed disabled. Nothing is written until you enable it.",
    }));
  }

  /* An installation that stops does not quietly report the parts it never
     reached. Everything from the named contribution on says so, by name. */
  if (!f.halts) return parts;
  const at = parts.findIndex((p) => p.what === f.halts);
  if (at < 0) return parts;
  return parts.map((p, i) => (i < at ? p : {
    what: p.what,
    say: p.what,
    end: "stopped" as PartEnd,
    why: i === at ? "The install stopped here" : "Never reached",
  }));
};

/** The one honest sentence over a list of endings. It never reads as full
 *  success unless every part is done. */
export const resultLine = (f: PackFacts, parts: Part[]): string => {
  const stopped = parts.filter((p) => p.end === "stopped").length;
  const skipped = parts.filter((p) => p.end === "skipped").length;
  const waiting = parts.filter((p) => p.end === "waiting").length;
  const todo = parts.filter((p) => p.end === "todo").length;
  const done = parts.filter((p) => p.end === "done").length;
  if (stopped) return `${f.name} stopped partway. ${done} of ${parts.length} parts are done, and ${stopped} never started.`;
  if (todo) return `${f.name} is installed and switched off. The revision is saved, and none of its ${todo} contributions is written anywhere.`;
  const also = [
    waiting ? `${waiting} waiting on a connection` : "",
    skipped ? `${skipped} skipped` : "",
  ].filter(Boolean);
  return also.length
    ? `${f.name} is installed. ${done} of ${parts.length} parts landed, with ${listed(also)}.`
    : `${f.name} is installed. All ${parts.length} parts landed.`;
};

/* ---------------- the row it leaves behind ---------------- */

const bringsLine = (f: PackFacts): string => listed([
  `${f.skills.length} ${f.skills.length === 1 ? "skill" : "skills"}`,
  ...(f.needs.length ? [`${f.needs.length} ${f.needs.length === 1 ? "connection" : "connections"}`] : []),
  ...(f.exts.length ? [`${f.exts.length} ${f.exts.length === 1 ? "extension" : "extensions"}`] : []),
]);

const gaveLine = (gave: Record<string, Limit>): string => {
  const names = Object.keys(gave);
  if (!names.length) return "Nobody yet";
  return names.map((n) => `${n} · ${LIMIT_WORD[gave[n] as Limit]}`).join("; ");
};

const readsLine = (world: World, f: PackFacts, uses: Record<string, string>): string =>
  f.needs.map((s) => usesLine(world, s, uses[s])).join("; ");

const extLine = (world: World, f: PackFacts, gave: Record<string, Limit>): string => {
  if (!f.exts.length) return "None";
  return f.exts.map((e) => {
    const fits = extEnd(world, e, gave);
    return `${e.name} · ${fits.ok ? `installed for ${e.agent}` : `skipped, ${fits.why}`}`;
  }).join("; ");
};

/** The state word, worked out rather than typed, so a row cannot say
 *  Installed over a package that stopped halfway. */
export const packState = (f: PackFacts, parts: Part[], on: boolean): string => {
  if (parts.some((p) => p.end === "stopped")) return "Needs recovery";
  if (!on) return "Disabled";
  if (f.next?.wants.length) return "Update asks for more";
  return "Installed";
};

/** Everything the detail page reads. Built from the facts and the answers, so
 *  no line on it is a sentence somebody typed twice. */
export const packFields = (
  world: World,
  f: PackFacts,
  plan: PackPlan,
  parts: Part[],
  when: string,
): Field[] => {
  const stopped = parts.filter((p) => p.end === "stopped");
  return [
    f.next?.wants.length
      ? ["Version", `${f.version} installed · ${f.next.version} waiting`, "Review update"]
      : ["Version", `${f.version} · revision ${f.commit}`, "Check for updates"],
    ["Comes from", `${f.who} · ${f.source}`, "Technical details"],
    ["Licence", f.licence],
    ["Brings", bringsLine(f)],
    ["Skills", listed(f.skills)],
    ...(f.needs.length
      ? [["Reads", readsLine(world, f, plan.uses), "Change accounts"] as Field]
      : [["Reads", `Nothing on ${THIS_MAC}. It brings writing only`] as Field]),
    ["Harnesses", gaveLine(plan.gave), "Change harnesses"],
    /* What it always stops for. Empty is two different answers, and the page
       used to give only one of them: a package that reads is a package that
       stops for nothing because there is nothing to stop for, and a package
       allowed to write is a package that stops for nothing because you said
       so. Reading the first sentence over the second one was the page telling
       somebody their mail was safe. */
    ["Always asks", f.asks.length
      ? listed(f.asks)
      : f.limit === "write"
        ? "Nothing. You allowed it to write and send without asking"
        : f.limit === "read"
          ? "Nothing it does writes, sends or deletes"
          : "Every change it makes stops and asks you first"],
    ["Extensions", extLine(world, f, plan.gave)],
    ...(f.unsupported.length ? [["Left out", listed(f.unsupported)] as Field] : []),
    ...(stopped.length
      ? [["Not finished", `${stopped.length} of ${parts.length} parts never started: ${listed(stopped.map((p) => p.what))}`, "Recover"] as Field]
      : []),
    ["Installed", when],
  ];
};

/** The row itself. */
export const packRow = (
  world: World,
  f: PackFacts,
  plan: PackPlan,
  parts: Part[],
  when = "Just now",
): Thing => {
  const state = packState(f, parts, plan.on);
  const waiting = f.needs.filter((s) => !plan.uses[s]);
  return {
    name: f.name, icon: "packages", state,
    meta: `Version ${f.version} · from ${f.who}`,
    who: f.who,
    warn: state === "Needs recovery" || state === "Update asks for more",
    gave: plan.gave,
    on: plan.on,
    /* What it still waits on is worked out from the connections rather than
       written down here, so it cannot go stale the moment one is made. */
    ...(waiting.length ? { needs: f.needs } : {}),
    ...(Object.keys(plan.uses).length ? { uses: plan.uses } : {}),
    fields: packFields(world, f, plan, parts, when),
  };
};

/** What a package row already decided, read back off it. Used by every screen
 *  that changes one, so the answers are edited rather than asked again. */
export const planOf = (thing: Thing): PackPlan => ({
  gave: thing.gave ?? {},
  uses: thing.uses ?? {},
  on: thing.on !== false,
});

/** The connection rows a package reads, by name, for the screens that have to
 *  say what removing it does not touch. */
export const readsOf = (world: World, thing: Thing): Thing[] =>
  Object.values(thing.uses ?? {})
    .map((n) => marksOf(world, "connections").find((c) => c.name === n))
    .filter((c): c is Thing => !!c);

export const readsWord = (world: World, thing: Thing): string => {
  const rows = readsOf(world, thing);
  return rows.length ? listed(rows.map(titleOf)) : "nothing";
};
