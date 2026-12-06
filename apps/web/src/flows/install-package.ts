import { DEFAULT_LIMIT, LIMITS, LIMIT_NOTE, LIMIT_WORD, allowIn } from "../data/access";
import { accountOf, titleOf } from "../data/links";
import { forNeed, settleNeeds } from "../data/needs";
import {
  boundFor, partsFor, packRow, resultLine, PART_WORD, type PackPlan,
} from "../data/package-state";
import {
  PACKS, ableAgents, extEnd, extFits, packFacts, readSource, type PackBad, type PackFacts,
} from "../data/packages";
import { settleSkills } from "../data/skill-state";
import { agentAttached } from "../data/agent-state";
import type { Limit, Thing, World } from "../data/types";
import { addTo, findThing, marksOf } from "../data/world";
import { enableEnd } from "./enable-skill";
import { listed } from "../data/say";
import type { Flow, FlowStep, Option, Values } from "./types";
import { THIS_MAC } from "../data/platform";

/* ==================== installing a package ================================

   A package is somebody else's setup handed over whole. It is the one thing
   in Connect that can ask for authority you have not already given, so this
   journey is four questions and one approval, and never a second one.

   Inspect what it brings. Resolve what it left open: which agents, which
   exact account, how far each agent may go, and whether it arrives on. Read
   the whole of that back on one screen. Then watch it install, contribution
   by contribution, because one spinner over six promises is a claim nobody
   can check.

   Three things it cannot do, and most of the shape below is why. It holds no
   pass, so nothing here writes one. It cannot connect anything, so a service
   with no way in is left waiting and said. And an extension goes to the one
   agent it was written for or to nobody, because an extension that could be
   pointed anywhere would be a second way to grant an agent something nobody
   reviewed for it. */

/* ---------------- reading the answers back ---------------- */

const limitKey = (agent: string): string => `limit:${agent}`;
const useKey = (service: string): string => `use:${service}`;

const planFrom = (world: World, f: PackFacts, v: Values): PackPlan => {
  const who: string[] = Array.isArray(v.who) ? v.who : [];
  const gave: Record<string, Limit> = {};
  for (const agent of who) gave[agent] = (v[limitKey(agent)]?.name as Limit) ?? DEFAULT_LIMIT;
  const said: Record<string, string> = {};
  for (const service of f.needs) {
    const picked = v[useKey(service)]?.name;
    if (typeof picked === "string") said[service] = picked;
  }
  return { gave, uses: boundFor(world, f, said), on: v.on?.name !== "Install disabled" };
};

/* ---------------- what it brings ---------------- */

/** One screen holding everything a person would refuse it over. Skills,
 *  connections, tools, agents, authority, code and source, each said in the
 *  words of what it does. Unsupported contributions are on it too: a bundle
 *  that carries a background service and installs quietly is a bundle that
 *  left somebody looking for a menu bar item that is not there. */
const inspectStep = (world: World, f: PackFacts): FlowStep => ({
  kind: "note",
  title: f.name,
  lines: [
    f.said,
    `Skills: ${listed(f.skills)}. These are writing, and they go to the harnesses you choose.`,
    f.needs.length
      ? `Connections: ${listed(f.needs)}. It reads the accounts you already have, and it cannot connect any of them itself.`
      : `Connections: none. It reaches nothing outside ${THIS_MAC}.`,
    `Tools: ${listed(f.tools)}.`,
    `Harnesses: written for ${listed(f.agents)}. Nothing else is offered it.`,
    `Authority: ${LIMIT_WORD[f.limit].toLowerCase()} by default${f.asks.length
      ? `, and ${listed(f.asks.map((a) => a.toLowerCase()))} always stops and asks you`
      : ""}.`,
    f.helpers.length
      ? `Code: ${f.helpers.length} ${f.helpers.length === 1 ? "file" : "files"} in it can run: ${listed(f.helpers)}.`
      : "Code: nothing in it can run.",
    ...(f.exts.length
      ? [`Extensions: ${f.exts.map((e) => `${e.name}, for ${e.agent} only`).join("; ")}.`]
      : []),
    ...(f.unsupported.length
      ? [`Not installed: ${listed(f.unsupported)}. Connect does not run these, so they are left out rather than installed quietly.`]
      : []),
    "It carries no pass of its own, and it cannot make one.",
  ],
  more: [
    `Publisher ${f.who}`,
    `Source ${f.source}`,
    `Version ${f.version}, revision ${f.commit}`,
    `Licence ${f.licence}`,
    `Digest ${f.digest}`,
    ...f.exts.map((e) => `${e.name} · ${e.agent} ${e.least} or later · ${extFits(world, e).why}`),
  ],
  moreWord: "Exactly what it is",
  cta: "Choose what it gets",
});

/* ---------------- resolving what it left open ---------------- */

/** Which of its named agents receive the portable skills. Agents it was not
 *  written for are not on the list at all, and an agent that is not attached
 *  is shown and cannot be ticked, because a row that is missing is a question
 *  nobody can answer. */
const agentStep = (world: World, f: PackFacts): FlowStep => ({
  id: "who", kind: "multi",
  title: `Which harnesses should ${f.name} write to?`,
  options: ableAgents(world, f).map((a) => ({
    name: a.name, logo: a.logo, mark: a.mark, icon: a.icon,
    note: agentAttached(a) ? `${a.state} · written for this package` : "Not attached, so nothing can be written to it",
    shut: !agentAttached(a),
  })) as Option[],
  least: 1,
  needs: "Pick at least one harness, or nothing has anywhere to go.",
  cta: "Next",
  /* How far each of them may go is a question per agent, because one answer
     over three agents is the answer nobody chose for two of them. */
  then: (who: string[]) => who.map((agent) => ({
    id: limitKey(agent), kind: "pick",
    title: `How far may ${agent} go on what ${f.name} reads?`,
    options: LIMITS.map((l) => ({
      name: l, show: LIMIT_WORD[l], note: LIMIT_NOTE[l], icon: "agents",
      on: l === f.limit,
    })) as Option[],
  } as FlowStep)),
});

/** One question per service holding more than one account. None is asked
 *  where there is one, because a question with one answer is a page somebody
 *  has to press through. */
const accountSteps = (world: World, f: PackFacts): FlowStep[] =>
  f.needs
    .filter((service) => forNeed(world, service).length > 1)
    .map((service) => ({
      id: useKey(service), kind: "pick",
      title: `Which ${service} account should ${f.name} use?`,
      options: forNeed(world, service).map((t) => ({
        name: t.name, show: titleOf(t), logo: t.logo, mark: t.mark, icon: t.icon,
        note: `${accountOf(t)} · ${t.state}`,
      })) as Option[],
    } as FlowStep));

const onStep = (f: PackFacts): FlowStep => ({
  id: "on", kind: "pick",
  title: `Should ${f.name} work as soon as it lands?`,
  options: [
    {
      name: "Install and enable", icon: "packages",
      note: "Its skills are written and its access applies straight away",
    },
    {
      name: "Install disabled", icon: "packages",
      note: "The reviewed revision is saved and nothing is written until you turn it on",
    },
  ],
});

/* ---------------- the one approval ---------------- */

/** Everything that is about to happen, on one screen, read back off the
 *  answers rather than described. There is no second approval after this: the
 *  installer that follows asks nothing. */
const approveStep = (world: World, f: PackFacts): FlowStep => ({
  kind: "note",
  title: (v) => `${f.name} ${planFrom(world, f, v).on ? "will install and start work" : "will install switched off"}.`,
  lines: (v) => {
    const plan = planFrom(world, f, v);
    const short = f.needs.filter((s) => !plan.uses[s]);
    const skipped = f.exts.filter((e) => !extEnd(world, e, plan.gave).ok);
    return [
      `Revision ${f.commit} of version ${f.version}, from ${f.who} at ${f.source}.`,
      `Skills written: ${listed(f.skills)}.`,
      `Harnesses: ${Object.entries(plan.gave).map(([a, l]) => `${a} · ${LIMIT_WORD[l]}`).join("; ") || "nobody"}.`,
      f.needs.length
        ? `Accounts read: ${f.needs.map((s) => (plan.uses[s]
          ? `${s} · ${accountOf(marksOf(world, "connections").find((c) => c.name === plan.uses[s]) as Thing)}`
          : `${s}, not connected yet`)).join("; ")}.`
        : `It reads no account on ${THIS_MAC}.`,
      f.asks.length
        ? `Always asks you first: ${listed(f.asks)}.`
        : "Nothing it does writes, sends or deletes on its own.",
      ...(f.exts.length ? [`Extensions: ${f.exts.map((e) => `${e.name} · ${extEnd(world, e, plan.gave).ok ? `for ${e.agent}` : "skipped"}`).join("; ")}.`] : []),
      /* The reason keeps its own capital. Lowering the first word to fit it
         after "because" spelled the agent wrong: "because pi is not one of
         the agents". So the reason stands as its own clause instead. */
      ...(skipped.length ? [`Skipped: ${listed(skipped.map((e) => `${e.name} · ${extEnd(world, e, plan.gave).why}`))}.`] : []),
      ...(f.unsupported.length ? [`Left out: ${listed(f.unsupported)}.`] : []),
      ...(short.length
        ? [`${listed(short)} will wait until you connect ${short.length > 1 ? "them" : "it"}. Nothing that needs ${short.length > 1 ? "them" : "it"} runs first.`]
        : []),
      "Nothing after this asks you again.",
    ];
  },
  more: [
    `Digest ${f.digest}`,
    `Licence ${f.licence}`,
    `Source ${f.source} at ${f.commit}`,
  ],
  moreWord: "Source and digest",
  cta: "Install it",
});

/* ---------------- doing it, part by part ---------------- */

const installSteps = (world: World, f: PackFacts): FlowStep[] => [
  inspectStep(world, f),
  agentStep(world, f),
  ...accountSteps(world, f),
  onStep(f),
  approveStep(world, f),
  {
    kind: "wait",
    title: `Installing ${f.name}`,
    working: `Installing ${f.name}`,
    /* The checks this wait is made of, named. A package that saved a
       revision, wrote two skills, skipped an extension and left a connection
       waiting has done four different things, and one tick over them cannot
       say which of them went how. */
    list: (() => {
      const guess = partsFor(world, f, { gave: Object.fromEntries(f.agents.map((a) => [a, f.limit])), uses: {}, on: true });
      return guess.map((p) => p.what);
    })(),
    done: (v) => resultLine(f, partsFor(world, f, planFrom(world, f, v))),
    cta: "See what landed",
  },
  {
    kind: "note",
    title: (v) => resultLine(f, partsFor(world, f, planFrom(world, f, v))),
    lines: (v) => partsFor(world, f, planFrom(world, f, v))
      .map((p) => `${p.say} · ${PART_WORD[p.end]}${p.why && p.end !== "done" ? `. ${p.why}` : ""}`),
    more: (v) => {
      const parts = partsFor(world, f, planFrom(world, f, v));
      const stopped = parts.filter((p) => p.end === "stopped");
      return stopped.length
        ? [
          `Nothing half written. The ${stopped.length} parts that never started are not on ${THIS_MAC} at all.`,
          `Recover is on the ${f.name} page. It starts again at ${stopped[0]?.what}, and it does not repeat what already landed.`,
        ]
        : ["Its work shows under the harnesses, skills and connections it enabled. A package keeps no history of its own."];
    },
    moreWord: "What happens next",
    cta: "Done",
  },
];

/* ---------------- a bundle that is refused ---------------- */

/** Refused before anything is written. A package that is going to be refused
 *  has to be refused while refusing it still costs nothing: after the first
 *  file lands, the honest ending is a recovery and not a rejection. */
const refuseStep = (bad: PackBad): FlowStep => ({
  kind: "note",
  title: bad.said,
  lines: [
    bad.why,
    "Nothing was installed. No file was written, no skill was added and no harness was changed.",
    "Connect stopped before it opened the bundle, so nothing in it has run.",
  ],
  more: [bad.tech],
  moreWord: "What Connect found",
  danger: true,
  cta: "Close",
});

const sourceSteps = (world: World, said: string): FlowStep[] => {
  const read = readSource(said);
  if (read.bad) return [refuseStep(read.bad)];
  if (!read.pack) return [];
  if (findThing(world, "packages", read.pack.name)) {
    return [refuseStep({
      said: "Something of that name is already installed",
      why: `${read.pack.name} is already on ${THIS_MAC}. Installing it twice would leave two rows nothing afterwards could tell apart.`,
      tech: `Target collision: packages/${read.pack.name.toLowerCase().replace(/\s+/g, "-")}`,
    })];
  }
  return installSteps(world, read.pack);
};

const linkStep = (world: World): FlowStep => ({
  id: "link", kind: "field",
  title: "Paste the address it lives at",
  label: "Address",
  placeholder: "packages.enclavis.com/research-desk",
  note: "A repository, a package address or a direct bundle. Connect reads it and shows you what is in it before anything installs.",
  cta: "Read it",
  then: (said: string) => sourceSteps(world, said),
} as FlowStep);

/* A file chooser, standing where the Mac's own would be. What is offered is
   what a Downloads folder actually holds, including the archive that is not
   safe to open, because a rejection nobody can reach is a rejection nobody
   has read. */
const fileStep = (world: World): FlowStep => ({
  id: "file", kind: "pick",
  title: `Choose a bundle on ${THIS_MAC}`,
  options: [
    { name: "~/Downloads/research-desk-2.0.tgz", icon: "packages", note: "Archive · 1.2 MB · yesterday" },
    { name: "~/Downloads/desk-widget.zip", icon: "packages", note: "Archive · 340 KB · last week" },
  ],
  then: (picked: Option) => sourceSteps(world, String(picked.name)),
} as FlowStep);

/* ---------------- the flow ---------------- */

/** Packages not on this Mac yet. One already installed is not offered again,
 *  because the answer to installing it twice is a collision and not a second
 *  row. */
const offered = (world: World): PackFacts[] =>
  PACKS.filter((p) => !findThing(world, "packages", p.name));

export const installPackageFlow = (world: World, only?: string): Flow => {
  const named = only ? packFacts(only) : undefined;
  return {
    title: named ? `Install ${named.name}` : "Install a package",
    section: "packages",
    ...(named ? { land: named.name } : {}),
    seed: named ? { pack: { name: named.name } } : undefined,
    steps: named ? installSteps(world, named) : [{
      id: "pack", kind: "pick",
      title: "Which package?",
      options: offered(world).map((p) => ({
        name: p.name, icon: "packages",
        note: `${p.who} · ${p.said}`,
      })) as Option[],
      /* Somebody who was sent a link did not come here to browse. The two
         ways in stand under the list rather than behind another button. */
      tail: [
        { name: "Add from a link", icon: "connections", note: "A repository, a package address or a bundle" },
        { name: "Choose a file", icon: "connections", note: `An archive already on ${THIS_MAC}` },
      ],
      then: (picked: Option) => {
        if (picked.name === "Add from a link") return [linkStep(world)];
        if (picked.name === "Choose a file") return [fileStep(world)];
        const f = packFacts(String(picked.name));
        return f ? installSteps(world, f) : [];
      },
    } as FlowStep],
    end: (w, v) => installEnd(w, v),
  };
};

/** The two ways in from outside, opened straight from the list. Somebody who
 *  was sent a link should not have to walk through a catalogue of things they
 *  did not ask for to paste it. */
export const packLinkFlow = (world: World): Flow => ({
  title: "Add a package from a link",
  section: "packages",
  steps: [linkStep(world)],
  end: (w, v) => installEnd(w, v),
});

export const packFileFlow = (world: World): Flow => ({
  title: "Add a package from a file",
  section: "packages",
  steps: [fileStep(world)],
  end: (w, v) => installEnd(w, v),
});

/* ---------------- what it leaves behind ---------------- */

/** The name of the package this run was actually about. A link and a file
 *  both end at a package that the first question never named. */
const packIn = (v: Values): PackFacts | undefined => {
  const said = [v.pack?.name, v.link, v.file?.name].filter((x) => typeof x === "string") as string[];
  for (const one of said) {
    const direct = packFacts(one);
    if (direct) return direct;
    const read = readSource(one);
    if (read.pack) return read.pack;
  }
  return undefined;
};

export const installEnd = (world: World, v: Values): { world: World; land?: string | null } => {
  const f = packIn(v);
  /* A refusal stops the flow before any of the questions below were asked, so
     there is nothing to write and nowhere to land. */
  if (!f || !Array.isArray(v.who) || !v.who.length) return { world, land: null };
  if (findThing(world, "packages", f.name)) return { world, land: f.name };

  const plan = planFrom(world, f, v);
  const parts = partsFor(world, f, plan);
  const landed = new Set(parts.filter((p) => p.end === "done").map((p) => p.what));
  let next = world;

  if (plan.on) {
    /* The skills go through the same door the skills page uses. A second way
       of enabling a skill would be a second set of rules about copies, and the
       row written by the wrong one would look right. */
    for (const name of f.skills) {
      if (landed.has(name)) next = enableEnd(next, { skill: { name }, who: Object.keys(plan.gave) }).world;
    }
    /* Access is added, never replaced. What these agents could already reach
       was not part of what anybody approved on that screen. */
    const conns = f.needs
      .filter((s) => landed.has(s))
      .map((s) => plan.uses[s])
      .filter((n): n is string => !!n);
    for (const [agent, limit] of Object.entries(plan.gave)) {
      if (conns.length) next = allowIn(next, [agent], conns, limit, f.name);
    }
  }

  return {
    world: settleNeeds(settleSkills(addTo(next, "packages", packRow(next, f, plan, parts)))),
    land: f.name,
  };
};
