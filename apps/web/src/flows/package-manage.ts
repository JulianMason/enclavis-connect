import { DEFAULT_LIMIT, LIMITS, LIMIT_NOTE, LIMIT_WORD, allowIn, claimsOn, withdrawIn, YOU } from "../data/access";
import { accountOf, titleOf } from "../data/links";
import { forNeed, settleNeeds } from "../data/needs";
import {
  packFields, packState, partsFor, planOf, readsWord, resultLine, PART_WORD,
  type PackPlan,
} from "../data/package-state";
import { extEnd, extFits, packFacts, type PackFacts } from "../data/packages";
import { settleSkills } from "../data/skill-state";
import { agentAttached } from "../data/agent-state";
import { listed } from "../data/say";
import { packageFixWord } from "../product-control/package-truth";
import type { Limit, Thing, World } from "../data/types";
import { dropFrom, marksOf, reworld } from "../data/world";
import { enableEnd } from "./enable-skill";
import type { Flow, FlowStep, Option, Values } from "./types";
import { THIS_MAC } from "../data/platform";

/* ==================== looking after a package that is installed ===========

   Everything after installing: turning it off and on, changing who it writes
   to, changing which account it reads, a release that asks for more than the
   one you hold, an installation that stopped, and taking it away.

   Two rules run through all of it. An update is never automatic, and one
   asking for authority you have not given leaves the release you hold working
   until somebody answers. And removing a package takes away what the package
   put here and nothing else: the connections, the passes, the agents, the
   skills you enabled yourself and the files you wrote are not its to remove. */

const factsOf = (thing: Thing): PackFacts | undefined => packFacts(thing.name);

/** The row written back from the answers, so no screen holds a sentence the
 *  store disagrees with. */
const settleRow = (world: World, thing: Thing, plan: PackPlan, when?: string): World => {
  const f = factsOf(thing);
  if (!f) return world;
  const parts = partsFor(world, f, plan);
  const held = thing.fields.find((x) => x[0] === "Installed")?.[1] ?? "Just now";
  const waiting = f.needs.filter((s) => !plan.uses[s]);
  const state = packState(f, parts, plan.on);
  return settleNeeds(reworld(world, "packages", thing.name, {
    state,
    warn: state === "Needs recovery" || state === "Update asks for more",
    gave: plan.gave,
    on: plan.on,
    uses: plan.uses,
    ...(waiting.length ? { needs: f.needs } : { needs: [] }),
    fields: packFields(world, f, plan, parts, when ?? held),
  }));
};

/* ---------------- off and on ---------------- */

/** Disabling withdraws what the package manages and keeps the revision you
 *  reviewed. It is not removal, and it used to be offered as if it were: a
 *  package you were going to turn back on next week should not have to be
 *  read and approved again. */
export const packEnableFlow = (world: World, thing: Thing): Flow => {
  const f = factsOf(thing);
  const off = thing.on === false;
  const plan = planOf(thing);
  const who = Object.keys(plan.gave);
  return {
    title: off ? `Enable ${thing.name}` : `Disable ${thing.name}`,
    land: thing.name,
    steps: [{
      kind: "note",
      title: off ? `${thing.name} starts working again.` : `${thing.name} stops working, and stays on ${THIS_MAC}.`,
      lines: off
        ? [
          `Its skills are written back to ${listed(who) || "the harnesses you choose"}.`,
          f?.needs.length ? `It reads ${readsWord(world, thing)} again, at the limits you set.` : `It reads nothing outside ${THIS_MAC}.`,
          "The revision you already approved is the one that comes back. Nothing is downloaded and nothing is approved again.",
        ]
        : [
          `Its skills are withdrawn from ${listed(who) || "every harness"}, and its access to ${readsWord(world, thing)} stops.`,
          "The reviewed revision stays saved, so turning it back on asks you nothing.",
          "Your connections, your harnesses and anything you enabled yourself are untouched.",
        ],
      cta: off ? "Enable it" : "Disable it",
    }],
    end: (w) => {
      const next = { ...plan, on: off };
      let out = w;
      if (f) {
        const conns = Object.values(plan.uses);
        if (off) {
          for (const name of f.skills) out = enableEnd(out, { skill: { name }, who }).world;
          for (const [agent, limit] of Object.entries(plan.gave)) {
            if (conns.length) out = allowIn(out, [agent], conns, limit, thing.name);
          }
        } else {
          /* The screen says the access stops, so it stops. Only this package's
             claim goes: an account the same agent reaches because you said so
             is not a package's to close. */
          for (const agent of who) out = withdrawIn(out, agent, conns, thing.name);
        }
      }
      return { world: settleSkills(settleRow(out, thing, next)), land: thing.name };
    },
  };
};

/* ---------------- who it writes to ---------------- */

export const packAgentsFlow = (world: World, thing: Thing): Flow => {
  const f = factsOf(thing);
  const plan = planOf(thing);
  const able = marksOf(world, "agents").filter((a) => f?.agents.includes(a.name));
  return {
    title: `${thing.name} · harnesses`,
    land: thing.name,
    steps: [{
      id: "who", kind: "multi",
      title: `Which harnesses should ${thing.name} write to?`,
      options: able.map((a) => ({
        name: a.name, logo: a.logo, mark: a.mark, icon: a.icon,
        note: agentAttached(a) ? a.state : "Not attached, so nothing can be written to it",
        shut: !agentAttached(a),
        off: !plan.gave[a.name],
      })) as Option[],
      cta: "Save",
      then: (who: string[]) => who
        .filter((a) => !plan.gave[a])
        .map((agent) => ({
          id: `limit:${agent}`, kind: "pick",
          title: `How far may ${agent} go on what ${thing.name} reads?`,
          options: LIMITS.map((l) => ({
            name: l, show: LIMIT_WORD[l], note: LIMIT_NOTE[l], icon: "agents",
            on: l === (f?.limit ?? DEFAULT_LIMIT),
          })) as Option[],
        } as FlowStep)),
    } as FlowStep],
    end: (w, v) => {
      const who: string[] = Array.isArray(v.who) ? v.who : [];
      const gave: Record<string, Limit> = {};
      for (const a of who) gave[a] = (v[`limit:${a}`]?.name as Limit) ?? plan.gave[a] ?? DEFAULT_LIMIT;
      let out = w;
      if (f) {
        for (const name of f.skills) out = enableEnd(out, { skill: { name }, who }).world;
        const conns = Object.values(plan.uses);
        for (const [agent, limit] of Object.entries(gave)) {
          if (conns.length) out = allowIn(out, [agent], conns, limit, thing.name);
        }
        /* An agent taken off the list loses what this package gave it. Its own
           access to the same connection, granted anywhere else, is not this
           screen's business and is left alone. */
        for (const gone of Object.keys(plan.gave).filter((a) => !who.includes(a))) {
          out = withdrawIn(out, gone, conns, thing.name);
        }
      }
      return { world: settleSkills(settleRow(out, thing, { ...plan, gave })), land: thing.name };
    },
  };
};

/* ---------------- which exact account ---------------- */

/** The same exact-connection question the rest of Connect asks, asked here so
 *  nobody is sent to a second wizard for a choice between two rows that
 *  already exist. */
export const packAccountsFlow = (world: World, thing: Thing): Flow => {
  const f = factsOf(thing);
  const plan = planOf(thing);
  const many = (f?.needs ?? []).filter((s) => forNeed(world, s).length > 1);
  const one = (f?.needs ?? []).filter((s) => forNeed(world, s).length === 1);
  return {
    title: `${thing.name} · accounts`,
    land: thing.name,
    steps: many.length
      ? many.map((service) => ({
        id: `use:${service}`, kind: "pick",
        title: `Which ${service} account should ${thing.name} read?`,
        options: forNeed(world, service).map((t) => ({
          name: t.name, show: titleOf(t), logo: t.logo, mark: t.mark, icon: t.icon,
          note: `${accountOf(t)} · ${t.state}`,
          on: plan.uses[service] === t.name,
        })) as Option[],
      } as FlowStep))
      : [{
        kind: "note",
        title: "There is nothing to choose between.",
        lines: one.length
          ? [`${listed(one)} has one account on ${THIS_MAC}, so that is the one it reads. A question with one answer is a page nobody needs to press through.`]
          : [`${thing.name} reads nothing on ${THIS_MAC}.`],
        cta: "Close",
      }],
    end: (w, v) => {
      const uses = { ...plan.uses };
      for (const service of many) {
        const said = v[`use:${service}`]?.name;
        if (typeof said === "string") uses[service] = said;
      }
      let out = w;
      const conns = Object.values(uses);
      for (const [agent, limit] of Object.entries(plan.gave)) {
        if (conns.length) out = allowIn(out, [agent], conns, limit, thing.name);
      }
      return { world: settleRow(out, thing, { ...plan, uses }), land: thing.name };
    },
  };
};

/* ---------------- a newer release ---------------- */

/** Checking is a separate act from taking. Nothing here installs on its own,
 *  and a release that asks for authority the one you hold does not have
 *  cannot install at all until somebody answers it. */
export const packUpdateFlow = (_world: World, thing: Thing): Flow => {
  const f = factsOf(thing);
  const next = f?.next;
  const plan = planOf(thing);

  if (!f || !next) {
    return {
      title: `${thing.name} · updates`,
      land: thing.name,
      steps: [
        {
          kind: "wait", title: "Checking",
          working: `Asking ${f?.who ?? "the publisher"} for a newer release`,
          done: `Version ${f?.version ?? thing.meta} is the newest there is`,
          cta: "Done",
        },
        {
          kind: "note",
          title: `${thing.name} is up to date.`,
          lines: [
            `${f?.who ?? "The publisher"} publishes version ${f?.version ?? ""} at ${f?.source ?? "its source"}, which is the revision you hold.`,
            "Connect checked when you asked it to. It does not take a release on its own, whatever the release says about itself.",
          ],
          cta: "Close",
        },
      ],
    };
  }

  const wants = next.wants;
  return {
    title: `${thing.name} · version ${next.version}`,
    land: thing.name,
    steps: [
      {
        kind: "note",
        title: wants.length
          ? `Version ${next.version} asks for more than version ${f.version} has.`
          : `Version ${next.version} of ${thing.name}`,
        lines: [
          `${f.who} published version ${next.version} on ${next.published}.`,
          next.said,
          ...(wants.length
            ? [
              `New authority: ${listed(wants)}.`,
              `Version ${f.version} cannot do that, and it is the version still running. Nothing changes until you answer this.`,
              `The harnesses this would apply to are ${listed(Object.keys(plan.gave)) || "none yet"}.`,
            ]
            : ["It asks for nothing version " + f.version + " does not already have."]),
          `${next.changed.length} ${next.changed.length === 1 ? "file changes" : "files change"}: ${listed(next.changed)}.`,
        ],
        more: [
          `Digest you hold ${f.digest}`,
          `Digest of version ${next.version} ${next.digest}`,
          `Source ${f.source}`,
          `Licence ${f.licence}`,
          ...next.changed,
        ],
        moreWord: "Every file it changes",
        cta: wants.length ? "Decide" : "Take it",
      },
      ...(wants.length
        ? [{
          id: "answer", kind: "pick",
          title: `Should ${thing.name} be allowed to ${listed(wants.map((x) => x.toLowerCase()))}?`,
          options: [
            {
              name: "Keep version " + f.version, icon: "packages",
              note: `The version you have keeps working. Version ${next.version} is not installed and is not asked about again until you ask.`,
            },
            {
              name: "Approve and update", icon: "packages",
              note: `Version ${next.version} installs, and ${listed(wants.map((x) => x.toLowerCase()))} becomes something it can do.`,
            },
          ] as Option[],
        } as FlowStep]
        : []),
      {
        kind: "note",
        title: (v: Values) => (v.answer?.name?.startsWith("Keep")
          ? `${thing.name} stays on version ${f.version}.`
          : `${thing.name} is on version ${next.version}.`),
        lines: (v: Values) => (v.answer?.name?.startsWith("Keep")
          ? [
            `Version ${f.version} is still running, and everything it could do yesterday it can do now.`,
            `Version ${next.version} was not downloaded and nothing from it was written.`,
            `${listed(wants)} is still something ${thing.name} cannot do.`,
            "The release stays on its page. Nothing asks you about it again until you open it.",
          ]
          : [
            `${next.changed.length} files were replaced, and the revision is saved.`,
            `${listed(wants)} is now something it may do, for ${listed(Object.keys(plan.gave)) || "the harnesses you name"}.`,
            "Everything else about it is what you approved when you installed it.",
          ]),
        cta: "Done",
      },
    ],
    end: (w, v) => {
      if (!wants.length || v.answer?.name?.startsWith("Approve")) {
        const took: PackFacts = {
          ...f, version: next.version, commit: next.commit, digest: next.digest,
          ...(next.limit ? { limit: next.limit } : {}),
          ...(next.asks ? { asks: next.asks } : {}),
          next: undefined,
        };
        const parts = partsFor(w, took, plan);
        return {
          world: settleNeeds(reworld(w, "packages", thing.name, {
            state: packState(took, parts, plan.on),
            warn: false,
            meta: `Version ${next.version} · from ${f.who}`,
            fields: packFields(w, took, plan, parts, thing.fields.find((x) => x[0] === "Installed")?.[1] ?? "Just now"),
          })),
          land: thing.name,
        };
      }
      /* Refused. The row is left exactly as it was, still saying the release
         is waiting, because a refusal is not a decision to stop offering it. */
      return { world: w, land: thing.name };
    },
  };
};

/* ---------------- an installation that stopped ---------------- */

/** Recovery starts again at the contribution that stopped, and it does not
 *  repeat what already landed. It is the one action offered, by name, because
 *  "something went wrong" with no exact next move is the failure this screen
 *  exists to prevent. */
export const packRecoverFlow = (world: World, thing: Thing): Flow => {
  const f = factsOf(thing);
  const plan = planOf(thing);
  const parts = f ? partsFor(world, f, plan) : [];
  const left = parts.filter((p) => p.end === "stopped");
  /* The same package, read without the seeded stop, is what a finished
     install of it looks like. Recovery is measured against that. */
  const whole = f ? partsFor(world, { ...f, halts: undefined }, plan) : [];
  return {
    title: `Recover ${thing.name}`,
    land: thing.name,
    steps: [
      {
        kind: "note",
        title: `${left.length} of ${parts.length} parts never started.`,
        lines: [
          `The install stopped at ${left[0]?.what ?? "the first part"}. Nothing after it ran.`,
          `Still to do: ${listed(left.map((p) => p.what))}.`,
          `Nothing is half written. The parts that landed are on ${THIS_MAC} and the parts that did not are not.`,
          "Recovering starts again at the part that stopped. It asks you nothing, because you approved all of this already.",
        ],
        cta: "Recover it",
      },
      {
        kind: "wait",
        title: `Recovering ${thing.name}`,
        working: `Starting again at ${left[0]?.what ?? "the first part"}`,
        list: left.map((p) => p.what),
        done: f ? resultLine({ ...f, halts: undefined }, whole) : "Recovered",
        cta: "See what landed",
      },
      {
        kind: "note",
        title: f ? resultLine({ ...f, halts: undefined }, whole) : "Recovered",
        lines: whole.map((p) => `${p.say} · ${PART_WORD[p.end]}${p.why && p.end !== "done" ? `. ${p.why}` : ""}`),
        cta: "Done",
      },
    ],
    end: (w) => {
      if (!f) return { world: w, land: thing.name };
      const took = { ...f, halts: undefined };
      const done = partsFor(w, took, plan);
      const landed = new Set(done.filter((p) => p.end === "done").map((p) => p.what));
      let out = w;
      for (const name of took.skills) {
        if (landed.has(name)) out = enableEnd(out, { skill: { name }, who: Object.keys(plan.gave) }).world;
      }
      const conns = took.needs.filter((s) => landed.has(s)).map((s) => plan.uses[s]).filter((n): n is string => !!n);
      for (const [agent, limit] of Object.entries(plan.gave)) {
        if (conns.length) out = allowIn(out, [agent], conns, limit, thing.name);
      }
      return {
        world: settleNeeds(settleSkills(reworld(out, "packages", thing.name, {
          state: packState(took, done, plan.on),
          warn: false,
          gave: plan.gave,
          fields: packFields(out, took, plan, done, thing.fields.find((x) => x[0] === "Installed")?.[1] ?? "Just now"),
        }))),
        land: thing.name,
      };
    },
  };
};

/* ---------------- taking it away ---------------- */

/** Removing takes away what the package put here and stops exactly there. The
 *  list of what it does not touch is on the screen because it is the question
 *  somebody actually has: a package brought a connection into use, and the
 *  fear is that removing it takes the account with it. It does not. */
export const packRemoveFlow = (world: World, thing: Thing): Flow => {
  const f = factsOf(thing);
  const plan = planOf(thing);
  const who = Object.keys(plan.gave);
  const reads = readsWord(world, thing);
  const here = (f?.exts ?? []).filter((e) => extEnd(world, e, plan.gave).ok).map((e) => e.name);
  /* Access this package asked for that somebody else is asking for too. It
     stays, and saying so here is the difference between a promise and a
     surprise. */
  const pairs = who.flatMap((agent) => marksOf(world, "connections")
    .filter((c) => Object.values(plan.uses).includes(c.name))
    .map((c) => ({ agent, conn: c, left: claimsOn(c, agent).filter((x) => x !== thing.name) })));
  const goes = pairs.filter((p) => !p.left.length);
  const stays = pairs.filter((p) => p.left.length)
    .map((p) => `${titleOf(p.conn)} · ${accountOf(p.conn)} · ${p.agent} keeps it${
      p.left.includes(YOU) ? ", because you granted it yourself" : ", because another package needs it"}`);
  /* The withdrawal sentence names only what actually goes. Saying the access
     is withdrawn and then listing it as kept is two answers to one question. */
  const lost = [...new Set(goes.map((p) => titleOf(p.conn)))];
  return {
    title: `Remove ${thing.name}`,
    land: null,
    steps: [{
      kind: "note",
      title: `${thing.name} goes. Here is exactly what goes with it.`,
      lines: [
        /* Only the extensions that landed. Naming every extension the package
           carries told somebody an editor pane was about to be taken off an
           agent that never had it. */
        `The saved revision ${f?.commit ?? ""} and everything this package wrote: ${listed(f?.skills ?? [])}${here.length ? `, and ${listed(here)}` : ""}.`,
        ...(lost.length
          ? [`The access it gave ${listed([...new Set(goes.map((p) => p.agent))])} to ${listed(lost)} is withdrawn.`]
          : [`It gave ${listed(who) || "your harnesses"} nothing that is still only its to take back, so no access is withdrawn.`]),
        ...(stays.length
          ? [`Access you granted yourself, or that another package still needs, stays as it is.`]
          : []),
        `Your ${reads === "nothing" ? "connections" : reads} stay connected, with their passes, their permissions and their labels.`,
        `${listed(who) || "Your harnesses"} ${who.length === 1 ? "stays" : "stay"} attached, and ${who.length === 1 ? "keeps" : "keep"} everything ${who.length === 1 ? "it" : "they"} had before this package arrived.`,
        "Skills you enabled yourself, files you wrote and anything another package brought are not touched.",
      ],
      more: [
        ...(f?.skills.map((s) => `${s} · withdrawn where only this package wrote it`) ?? []),
        ...Object.values(plan.uses).map((n) => `${n} · kept, connected`),
        ...stays,
        ...who.map((a) => `${a} · kept, attached`),
      ],
      moreWord: "Line by line",
      danger: true,
      cta: `Remove ${thing.name}`,
    }],
    end: (w) => {
      let out = w;
      /* Only this package's own claim is taken back. Where the same agent
         reached the same account because you said so, or because another
         package still needs it, the access stands: this screen removes a
         package, not a decision somebody else made. */
      const conns = Object.values(plan.uses);
      for (const agent of who) out = withdrawIn(out, agent, conns, thing.name);
      return { world: settleNeeds(dropFrom(out, "packages", thing.name)), land: null };
    },
  };
};

/* ---------------- exactly what it is ---------------- */

/** Where it came from, at the level somebody checking would need. It is behind
 *  a word rather than on the page, because a digest on the front of a page is
 *  noise to everybody who is not checking it. */
export const packTechFlow = (world: World, thing: Thing): Flow => {
  const f = factsOf(thing);
  return {
    title: `${thing.name} · where it came from`,
    land: thing.name,
    steps: [{
      kind: "note",
      title: `Published by ${f?.who ?? "Enclavis"}`,
      lines: [
        `From ${f?.source ?? THIS_MAC}`,
        `Version ${f?.version ?? ""}, pinned at commit ${f?.commit ?? "none"}`,
        `Licence ${f?.licence ?? "not stated"}`,
        f?.helpers.length
          ? `${f.helpers.length} of its files can run: ${listed(f.helpers)}`
          : "Nothing in it can run. It is instructions and settings only.",
      ],
      more: [
        `Digest ${f?.digest ?? "not stated"}`,
        ...(f?.exts ?? []).map((e) => `${e.name} · for ${e.agent} ${e.least} or later · ${extFits(world, e).why}`),
        ...(f?.unsupported ?? []).map((u) => `${u} · not installed, Connect does not run this kind of thing`),
        ...(f?.helpers ?? []).map((h) => `${h} · runs`),
      ],
      moreWord: "Line by line",
      cta: "Close",
    }],
  };
};

/* ---------------- the one word a row offers ---------------- */

/** What this package most needs somebody to do, said in one word, so the row
 *  in the list and the button on the page cannot offer two different things. */
export const packDeed = (thing: Thing): { word: string; kind: "update" | "recover" | "connect" } | null => {
  /* A live package says what is wrong from Connect's receipts, and the word is the one thing that makes it whole. */
  if (thing.packageControl?.trouble) return { word: packageFixWord(thing.packageControl.lifecycleState), kind: "recover" };
  if (thing.state === "Needs recovery") return { word: "Recover", kind: "recover" };
  if (factsOf(thing)?.next?.wants.length) return { word: "Read what changed", kind: "update" };
  if (thing.fields.some((x) => x[0] === "Waiting on")) return { word: "Finish it", kind: "connect" };
  return null;
};

