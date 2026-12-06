import {
  copiesHurt, copyLine, copyNames, reachLine, setSkill, writtenLine, type Copy,
} from "../data/skill-state";
import { factsAt, skillBar, skillFacts } from "../data/skills";
import { gapOf } from "../data/needs";
import { packageFixWord } from "../product-control/package-truth";
import { connectForFlow } from "./connect-for";
import { useConnectionFlow } from "./use-connection";
import type { Field, SkillMood, Thing, World } from "../data/types";
import { dropFrom, findThing } from "../data/world";
import type { Flow, Values } from "./types";
import { THIS_MAC } from "../data/platform";

/* ==================== looking after a skill that is already on ==============

   Everything after enabling: a newer revision, an update that would not
   settle, a copy somebody edited on disk, a copy that never landed, turning it
   off, and taking it off the Mac altogether.

   None of these is a permission change, because a skill has no permissions.
   Every one of them is about a file: which revision is written, and whether
   what is on disk still says what Connect wrote. */

const copiesOf = (t: Thing): Copy[] => t.copies ?? [];

/** The one line the fields carry about what is written where. It is worked out
 *  rather than typed, because "3 agents" over a copy that failed was the whole
 *  reason the per agent list exists. */
const withField = (fields: Field[], label: string, value: string, action?: string): Field[] =>
  fields.map((f) => (f[0] === label ? (action ? [label, value, action] : [label, value]) as Field : f));

/* Who holds a copy and how many landed are two readings of one list, so they
   are written together. Letting go of one agent's copy used to rewrite the
   count and leave the names alone, so a page said Codex over a copy Connect
   had just stopped holding. */
const copyFields = (fields: Field[], copies: Copy[]): Field[] => {
  return withField(withField(fields, "Harness access", copyNames(copies), "Change"),
    "Written to", writtenLine(copies), "Manage");
};

/* ---------------- a newer revision ---------------- */

/** What changes, before it changes. A skill is writing, so an update is new
 *  writing: naming the revision and the files is the whole of what somebody
 *  needs to decide, and "Update available" on its own is not. */
export const updateSkillFlow = (thing: Thing, mood?: SkillMood): Flow => {
  const f = factsAt(thing.name, thing.rev);
  const was = f?.revision ?? "1";
  const next = f?.next;
  const now = next?.revision ?? String(Number(was) + 1);
  const copies = copiesOf(thing);
  const runs = next?.helpers ?? [];
  /* What changes, not only that something does. This screen showed the
     revision number and nothing else, so the one question it exists to answer,
     whether to take the new writing, had no facts under it at all. */
  const lines = [
    `You have revision ${was}. ${f?.who ?? "The publisher"} has published revision ${now}.`,
    next?.said ?? "The publisher has not said what changed",
    ...(next ? [
      `${next.changed.length} ${next.changed.length === 1 ? "file changes" : "files change"}: ${next.changed.join(", ")}`,
      /* Said either way. "No file that can run changes" is an answer to the
         question; leaving the line out is not. */
      runs.length
        ? `${runs.length} of them can run: ${runs.join(", ")}`
        : "No file that can run changes",
    ] : []),
    `Every harness holding a copy gets the new one: ${copies.map((c) => c.agent).join(", ") || "nobody yet"}`,
    "It still reaches nothing your harnesses could not already reach",
  ];
  /* The whole file list, folded, with what happens to each one. A summary is
     what somebody decides on; this is what they check it against. */
  const every = [...new Set([...(f?.files ?? []), ...(next?.changed ?? [])])];
  const mark = (file: string): string => {
    const state = !(f?.files ?? []).includes(file) ? "new"
      : (next?.changed ?? []).includes(file) ? "changes" : "unchanged";
    const can = [...(f?.helpers ?? []), ...runs].includes(file);
    return `${file} · ${state}${can ? ", runs" : ""}`;
  };
  return {
    title: `Update ${thing.name}`,
    land: thing.name,
    steps: [
      {
        kind: "note",
        title: `Revision ${now} of ${thing.name}`,
        lines,
        more: [
          `From ${f?.source ?? "the publisher"}`,
          `Licence ${f?.licence ?? "not stated"}`,
          `Digest you have ${f?.digest ?? "not stated"}`,
          ...(next ? [`Digest of revision ${now} ${next.digest}`] : []),
          ...every.map(mark),
        ],
        moreWord: "Every file it changes",
        cta: "Update it",
      },
      {
        id: "ran", kind: "wait",
        title: "Updating",
        working: `Fetching revision ${now}`,
        done: `${thing.name} is on revision ${now}`,
        list: [
          "Checking the new revision",
          "Saving it beside the one you have",
          "Writing it to each harness",
          "Checking each harness",
          "Updated",
        ],
        /* An update that would not settle is not a broken skill. The revision
           that was working is put back, and saying so is the difference
           between a failed update and a lost skill. */
        snag: () => (mood === "roll"
          ? {
            say: `Revision ${now} would not settle, so revision ${was} is back`,
            why: `Every harness is on revision ${was}, which is what you had. Nothing is half written.`,
            tech: `Revision ${now} failed its own checks on ${copies[0]?.agent ?? "the first harness"}. Rolled back all ${copies.length}.`,
            fix: "Try the update again",
          }
          : null),
        cta: "Done",
      },
    ],
    end: (w, v: Values) => {
      /* A rolled back update leaves the page exactly as it was, including the
         offer to try again. Marking it up to date would be the window telling
         somebody they have writing they do not have. */
      if (v.ran !== true) return { world: w, land: thing.name };
      const held = findThing(w, "skills", thing.name);
      const fields = withField(held?.fields ?? [], "Update", `Revision ${now}, up to date`);
      /* Which revision is now on the Mac, so the page behind Technical details
         stops quoting the digest of the one it replaced. */
      return { world: setSkill(w, thing.name, { fresh: false, rev: now, fields }), land: thing.name };
    },
  };
};

/* ---------------- a copy that no longer matches ---------------- */

/** Somebody edited the copy in an agent's own folder. Connect holds one thing
 *  and the disk holds another, and neither is thrown away until somebody says
 *  which. Overwriting quietly would lose work that was deliberate; leaving it
 *  quietly would make "Enabled" a lie. */
export const settleCopyFlow = (thing: Thing, copy: Copy): Flow => {
  const f = factsAt(thing.name, thing.rev);
  /* Both sides, before the choice. A question about which copy to keep with
     only one of the copies described is not a question anybody can answer. */
  const sides: string[] = [
    `Connect holds revision ${f?.revision ?? "1"}, ${f?.digest ?? "no digest"}`,
    copy.edit
      ? `${copy.agent}'s folder holds ${copy.edit}`
      : `${copy.agent}'s folder holds something Connect did not write`,
    "Nothing is written either way until you choose",
  ];
  return {
  title: `${thing.name} on ${copy.agent}`,
  land: thing.name,
  steps: [
    ...(copy.state === "edited"
      ? [{
        kind: "note" as const,
        title: `Two copies of ${thing.name} disagree.`,
        lines: sides,
        cta: "Choose which to keep",
      }]
      : []),
    {
      id: "how", kind: "pick",
      title: copy.state === "edited"
        ? `The copy in ${copy.agent}'s folder was edited outside Connect.`
        : copy.state === "clash"
          ? `${copy.agent} already has a skill of that name, written by something else.`
          : `Connect could not write ${thing.name} to ${copy.agent}.`,
      options: [
        {
          name: "Put Connect's copy back", icon: "skills",
          note: copy.state === "edited"
            ? "The edit on disk is replaced by what Connect holds"
            : "Connect writes over what is there",
        },
        {
          name: "Keep what is on disk", icon: "skills",
          note: "Connect stops managing this copy and stops updating it",
          keep: true,
        },
      ],
    },
    {
      kind: "wait", title: "Settling",
      working: (v: Values) => (v.how?.keep
        ? `Letting go of ${copy.agent}'s copy`
        : `Writing ${thing.name} to ${copy.agent}`),
      done: (v: Values) => (v.how?.keep
        ? `Connect no longer manages ${thing.name} on ${copy.agent}`
        : `${copy.agent} matches Connect again`),
      cta: "Done",
    },
  ],
  end: (w, v: Values) => {
    const held = findThing(w, "skills", thing.name);
    /* Keeping the edit is not a half state: Connect stops holding a copy for
       that agent at all, so the row goes rather than sitting there greyed. */
    const copies = v.how?.keep
      ? copiesOf(held ?? thing).filter((c) => c.agent !== copy.agent)
      : copiesOf(held ?? thing).map((c) => (c.agent === copy.agent
        ? { agent: c.agent, state: "written" as const }
        : c));
    const fields = copyFields(held?.fields ?? [], copies);
    return { world: setSkill(w, thing.name, { copies, fields }), land: thing.name };
  },
  };
};

/** The first copy that wants somebody, for the button at the top of the page.
 *  Settling them one at a time is right: they are separate agents with
 *  separate folders and the answer for one is not the answer for the next. */
export const repairSkillFlow = (thing: Thing): Flow => {
  const first = copiesHurt(thing)[0];
  return first ? settleCopyFlow(thing, first) : disableSkillFlow(thing);
};

/* ---------------- turning it off, and taking it away ---------------- */

/** Off, and every copy withdrawn. It is not removal: the skill stays on the
 *  page, so turning it back on is one press and not another import. */
export const disableSkillFlow = (thing: Thing): Flow => {
  const copies = copiesOf(thing);
  return {
    title: `Turn ${thing.name} off`,
    land: thing.name,
    steps: [
      {
        kind: "note",
        title: `${thing.name} stops being offered to your harnesses.`,
        lines: [
          copies.length
            ? `The copy in each harness's folder is removed: ${copies.map((c) => c.agent).join(", ")}`
            : "No harness holds a copy of it",
          "It stays on this page, so turning it back on is one press",
          `Nothing else on ${THIS_MAC} is touched`,
        ],
        cta: "Turn it off",
        danger: true,
      },
    ],
    end: (w) => {
      const held = findThing(w, "skills", thing.name);
      const f = skillFacts(thing.name);
      let fields = copyFields(held?.fields ?? [], []);
      fields = withField(fields, "Reaches", reachLine(w, { needs: f?.needs, uses: held?.uses }, false));
      fields = withField(fields, "Enabled", "Not yet");
      return { world: setSkill(w, thing.name, { on: false, copies: [], fields }), land: thing.name };
    },
  };
};

/** Off the Mac altogether: the row goes, the saved revision goes, and every
 *  copy goes with it. Said in its own word, because "off" and "gone" are two
 *  different answers and one button used to serve both. */
export const uninstallSkillFlow = (thing: Thing): Flow => ({
  title: `Remove ${thing.name}`,
  steps: [
    {
      kind: "note",
      title: `${thing.name} goes from ${THIS_MAC}.`,
      lines: [
        "The copy in every harness's folder is removed",
        "The revision Connect saved is deleted",
        thing.who === "Imported"
          ? "The folder you imported it from is left exactly as it is"
          : "You can add it again from the catalogue at any time",
      ],
      cta: "Remove it",
      danger: true,
    },
  ],
  end: (w) => ({ world: dropFrom(w, "skills", thing.name), land: null }),
});

/* ---------------- the one thing to do ---------------- */

/** The single action a skill in this state is asking for, worked out with the
 *  word that names it, so a row and a page cannot offer two different things.
 *  An ordinary enabled skill returns nothing: the page is already everything
 *  it can do, and a button there would be a button for its own sake. */
export const skillDeed = (
  world: World,
  thing: Thing,
  mood?: SkillMood,
  enable?: (thing: Thing) => Flow,
  /* What would happen, not what has happened. Connecting a missing service
     opens the catalogue, and the catalogue is the biggest file this app ships,
     so building the flow to find out the word on a button loaded it on every
     render of a page nobody had pressed yet. */
): { word: string; flow: () => Flow | Promise<Flow> } | null => {
  switch (thing.state) {
    case "Off":
      return enable ? { word: "Enable it", flow: () => enable(thing) } : null;
    case "Update available":
      return { word: "Update it", flow: () => updateSkillFlow(thing, mood) };
    case "Needs attention":
      /* A live package's trouble is made whole by the package command, so the word is the package's word. */
      /* An edited copy is answered on the row, where its two choices sit, so the row offers no second word for it. */
      if (thing.packageControl && !thing.packageControl.trouble && thing.packageControl.harnesses?.some((harness) => harness.edited)) return null;
      return { word: thing.packageControl?.trouble ? packageFixWord(thing.packageControl.lifecycleState) : "Settle it", flow: () => repairSkillFlow(thing) };
    case "Waiting on a connection": {
      /* The gap is read from the one resolver, which knows that a row called
         "Google Drive · jay@enclavis.ai" is a Google Drive, and that two of
         them is a question rather than a shortage. This used to compare the
         service name to the stored name and offer to connect a service the
         reader was already connected to. */
      const gap = gapOf(world, thing, thing.needs);
      if (!gap) return null;
      return gap.kind === "none"
        ? { word: `Connect ${gap.service}`, flow: () => connectForFlow(world, thing, gap.service) }
        : { word: `Choose ${gap.service}`, flow: () => useConnectionFlow(world, "skills", thing, gap.service) };
    }
    default: return null;
  }
};

/* The word on the row, worked out without building the flow behind it. A
   row hands the pressing back to the page, because enabling needs the page to
   know which scenario is running, and a list should not have to. Asking
   skillDeed for the word meant handing it a flow that was never run. */
export const skillDeedWord = (world: World, thing: Thing): string | null =>
  thing.state === "Off" ? "Enable it" : (skillDeed(world, thing)?.word ?? null);

/** The per agent list, for the field that opens into it. */
export const copyRows = (thing: Thing): Array<Copy & { said: string }> =>
  copiesOf(thing).map((c) => ({ ...c, said: copyLine(c) }));

/* ---------------- who holds a copy ---------------- */

/** Changing agent access is adding and withdrawing copies, so it is written
 *  as that rather than as a line of text. It used to save a summary sentence,
 *  which meant a page could say three agents over two copies. An agent that
 *  already holds a copy keeps the copy it has: reticking a name should not
 *  quietly rewrite a file that was already right. */
export const accessFlow = (world: World, thing: Thing): Flow => {
  const copies = copiesOf(thing);
  const has = new Set(copies.map((c) => c.agent));
  return {
    title: `${thing.name} · harness access`,
    land: thing.name,
    steps: [
      {
        id: "who", kind: "multi",
        title: `Which harnesses get ${thing.name}?`,
        options: world.agents.marks.map((a) => {
          const bar = skillBar(a);
          return {
            name: a.name, logo: a.logo, icon: a.icon,
            note: bar ?? (has.has(a.name) ? "Holds a copy" : "Ready for skills"),
            ...(bar ? { shut: true } : {}),
            off: bar ? true : !has.has(a.name),
          };
        }),
        cta: "Save",
      },
      {
        kind: "wait", title: "Writing",
        working: "Writing to the harnesses you chose",
        done: "Every harness matches Connect.",
        list: ["Saving who may use it", "Writing new copies", "Removing withdrawn copies", "Checking each harness"],
        cta: "Done",
      },
    ],
    end: (w, v: Values) => {
      const picked: string[] = Array.isArray(v.who) ? v.who : [];
      const next: Copy[] = picked.map((agent) => copies.find((c) => c.agent === agent)
        ?? { agent, state: "written" as const });
      const held = findThing(w, "skills", thing.name);
      const fields = copyFields(held?.fields ?? [], next);
      return { world: setSkill(w, thing.name, { copies: next, fields }), land: thing.name };
    },
  };
};

/** Where the writing came from and what is in it, on a page of its own,
 *  because the panel line has room for the publisher and nothing else. */
export const skillTechFlow = (thing: Thing): Flow => {
  const f = factsAt(thing.name, thing.rev);
  return {
    title: `${thing.name} · where it came from`,
    land: thing.name,
    steps: [
      {
        kind: "note",
        title: f?.who === "Imported"
          ? `Imported from ${f.source}`
          : `Published by ${f?.who ?? "Enclavis"}`,
        lines: [
          `From ${f?.source ?? THIS_MAC}`,
          `Version ${f?.version ?? "1.0"}, revision ${f?.revision ?? "1"}`,
          `Licence ${f?.licence ?? "not stated in the folder"}`,
          `${f?.files.length ?? 0} files${f?.helpers.length ? `, ${f.helpers.length} of which can run` : ", none of which can run"}`,
        ],
        more: [
          `Digest ${f?.digest ?? "not stated"}`,
          ...(f?.files ?? []).map((file) => (f?.helpers.includes(file) ? `${file} · runs` : file)),
        ],
        moreWord: "Every file it carries",
        cta: "Close",
      },
    ],
  };
};
