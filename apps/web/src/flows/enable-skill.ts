import { gapField, gapOf } from "../data/needs";
import { copyNames, reachLine, setSkill, writtenLine, type Copy } from "../data/skill-state";
import { IMPORT_FOUND, skillBar, skillFacts, type SkillFacts, SKILLS } from "../data/skills";
import type { SkillMood, Thing, World } from "../data/types";
import { addTo, findThing, marksOf } from "../data/world";
import { importSteps } from "./import-skill";
import type { Flow, FlowStep, Option, Values } from "./types";

/* ==================== turning a skill on ====================

   A skill is a written way of working. It adds no model, no connection and no
   permission, so this is not a consent screen. It is still four questions and
   not one: which skill, what is actually in it, which agents get a copy, and
   what happened to each copy.

   It used to be two: choose a skill, choose agents, watch a spinner. That hid
   the two facts a person needs before they say yes, which are where the
   writing came from and what it will put on their disk, and it hid the one
   fact they need afterwards, which is which agents actually took it. */

/** The five things this actually does, named, because one spinner over five
 *  promises is a claim nobody can check. */
export const ENABLE_TICKS = [
  "Checking the skill",
  "Saving this revision",
  "Adding it to the harnesses you chose",
  "Checking each harness",
  "Enabled",
];

const faceFor = (f: SkillFacts): Option => ({
  name: f.name, icon: "skills", letters: f.letters, note: f.said,
});

/** What is in it, said before it lands rather than after. The count of helpers
 *  is on its own line: "eleven files" and "eleven files, two of which run" are
 *  different things to agree to. */
export const reviewStep = (world: World, f: SkillFacts): FlowStep => ({
  kind: "note",
  title: f.name,
  lines: [
    f.said,
    f.who === "Imported" ? `Written in ${f.source}` : `From ${f.who}, at ${f.source}`,
    /* Not lowercased. Folding the line to fit the sentence turned GitHub into
       github and Google Drive into google drive, which are not the names of
       those services and are not what the connection rows call them. */
    f.needs.length ? `Expects ${reachLine(world, { needs: f.needs }, true)}` : "Expects nothing on this Mac",
    `${f.files.length} ${f.files.length === 1 ? "file" : "files"}${f.helpers.length
      ? `, ${f.helpers.length} of which can run` : ", none of which can run"}`,
    "It adds no model, no connection and no permission of its own",
  ],
  more: [
    `Version ${f.version}, revision ${f.revision}`,
    `Licence ${f.licence}`,
    `Digest ${f.digest}`,
    ...f.files.map((file) => (f.helpers.includes(file) ? `${file} · runs` : file)),
  ],
  moreWord: "Technical details",
  cta: "Choose harnesses",
});

/** Every agent, with the reason it cannot take this one where there is one.
 *  Unsupported agents stay on the list: hiding them turns "this one cannot"
 *  into "this one does not exist", and the person goes looking for it. */
export const agentStep = (world: World, name: string): FlowStep => ({
  id: "who", kind: "multi",
  title: `Which harnesses get ${name}?`,
  options: marksOf(world, "agents").map((a: Thing) => {
    const bar = skillBar(a);
    return {
      name: a.name, logo: a.logo, icon: a.icon, letters: a.letters,
      note: bar ?? "Ready for skills",
      ...(bar ? { shut: true } : {}),
    } as Option;
  }),
  least: 1,
  needs: "Pick at least one harness. A skill written to nobody does nothing.",
  cta: "Enable it",
});

/** Nowhere to put it. This is not a failure of the skill, so it says which
 *  agents were looked at and why each one was passed over. */
const nowhereStep = (world: World): FlowStep => ({
  kind: "note",
  title: "No harness here can take a skill yet",
  lines: marksOf(world, "agents").map((a) => `${a.name} · ${skillBar(a) ?? "ready, but nothing to write yet"}`),
  /* A skill needs somewhere to be written, so the way out of here is
     attaching an agent. It used to end on Close, which left somebody who had
     read a good explanation with nothing to do about it. */
  cta: "Attach a harness",
  go: "agents",
  shut: "Close",
});

/** What the write found, when it did not go well. */
const enableSnag = (mood: SkillMood | undefined, v: Values) => {
  if (mood !== "denied") return null;
  const who = (Array.isArray(v.who) ? v.who[0] : null) ?? "the first harness";
  return {
    say: `Connect could not write it to ${who}`,
    why: `${who} has no copy of the skill on disk. Nothing else on this Mac changed.`,
    tech: `EACCES writing ~/.${String(who).toLowerCase().replace(/\s+/g, "")}/skills/`,
    fix: "Choose harnesses again",
    on: "Turn it on anyway",
  };
};

export const enableTicks = (mood?: SkillMood): FlowStep => ({
  id: "done", kind: "wait",
  title: "Enabling",
  working: (v: Values) => `Reading ${v.skill?.name ?? "the skill"}`,
  done: "Enabled. It reaches nothing your harnesses could not already reach.",
  list: ENABLE_TICKS,
  snag: (v: Values) => enableSnag(mood, v),
  cta: "Done",
});

/** The copies this enable produced, one per agent chosen. A write that was
 *  refused is still a row: an agent that was chosen and has nothing on disk is
 *  the fact this whole page exists to show. */
export const copiesFrom = (who: string[], failed: string | null): Copy[] =>
  who.map((agent) => ({ agent, state: agent === failed ? "failed" : "written" }));

/* The steps after a skill has been chosen. Kept out of the flow literal so the
   inventory can start at the review of one named skill without walking the
   picker first. */
export const enableSteps = (world: World, f: SkillFacts, mood?: SkillMood): FlowStep[] => {
  const takers = marksOf(world, "agents").filter((a) => !skillBar(a));
  if (!takers.length) return [nowhereStep(world)];
  return [reviewStep(world, f), agentStep(world, f.name), enableTicks(mood)];
};

/** Write the answers back. One door, so a row and a page cannot disagree
 *  about which agents hold a copy. */
export const enableEnd = (world: World, v: Values): { world: World; land?: string | null } => {
  const who: string[] = Array.isArray(v.who) ? v.who : [];
  if (!who.length) return { world, land: null };
  /* The picker row said "Import from a folder on this Mac", which is the name
     of a door and not the name of a skill. What landed is whatever the folder
     turned out to hold. */
  const name: string = v.skill?.other ? IMPORT_FOUND.name : (v.skill?.name ?? "");
  const failed = v.snag ? (who[0] ?? null) : null;
  const copies = copiesFrom(who, failed);
  const f = skillFacts(name);

  const held = findThing(world, "skills", name);
  const next = held
    ? world
    : addTo(world, "skills", {
      name, icon: "skills", letters: f?.letters ?? name.slice(0, 2).toUpperCase(),
      state: "Off", meta: "", on: false, copies: [], needs: f?.needs ?? [],
      who: f?.who === "Imported" ? "Imported" : `From ${f?.who ?? "Enclavis"}`,
      fields: [
        ["What it does", f?.said ?? "Written in the folder it came from"],
        ["Comes from", f?.who === "Imported" || !f
          ? `Imported from ${f?.source ?? "a folder on this Mac"}`
          : `${f.who} · ${f.source}`, "Technical details"],
        ["Reaches", reachLine(world, { needs: f?.needs }, true)],
        ["Harness access", "Nobody yet", "Change"],
        ["Written to", "0 of 0 harnesses", "Manage"],
        ["Enabled", "Not yet"],
        ["Update", f ? `Revision ${f.revision}, up to date` : "Revision 1, up to date"],
      ],
    });

  const held2 = findThing(next, "skills", name);
  const fields = (held2?.fields ?? []).map((row) => {
    if (row[0] === "Harness access") return ["Harness access", copyNames(copies), "Change"] as typeof row;
    if (row[0] === "Written to") return ["Written to", writtenLine(copies), "Manage"] as typeof row;
    if (row[0] === "Enabled") return ["Enabled", "Just now"] as typeof row;
    if (row[0] === "Reaches") {
      /* The button is read from the gap itself. It used to be read from the
         words of the line, which meant the sentence had to keep saying "no key
         yet" for the button beside it to keep working. */
      const t = { needs: f?.needs, uses: held2?.uses };
      const gap = gapOf(next, t, t.needs);
      return ["Reaches", reachLine(next, t, true), gap ? gapField(next, gap)[2] : "Change"] as typeof row;
    }
    return row;
  });

  return { world: setSkill(next, name, { on: true, copies, fields }), land: name };
};

/** The whole journey, from a page that does not yet know which skill. */
export const enableSkillFlow = (world: World, mood?: SkillMood, limited?: boolean): Flow => {
  const held = marksOf(world, "skills");
  const heldNames = new Set(held.map((s) => s.name));
  return {
    title: "Enable a skill",
    section: "skills",
    steps: [
      {
        id: "skill", kind: "pick",
        title: "Which skill?",
        options: [
          ...held.filter((s) => !s.on).map((s) => faceFor(skillFacts(s.name) ?? {
            name: s.name, letters: s.letters ?? "", said: s.fields[0]?.[1] ?? "",
          } as SkillFacts)),
          ...SKILLS.filter((s) => !heldNames.has(s.name)).map(faceFor),
          {
            name: "Import from a folder on this Mac", icon: "skills",
            note: "A folder with the steps written in it", other: true,
          },
        ],
        then: (picked: Option) => (picked.other
          ? importSteps(world, mood, limited)
          : enableSteps(world, skillFacts(picked.name)!, mood)),
      },
    ],
    end: (w, v) => enableEnd(w, v),
  };
};

/** The same journey for one named skill, so a row's own button does not make
 *  somebody find it again in a list they are already looking at. It is the
 *  same steps and the same ending as the picker route: two enable flows that
 *  drifted apart would be two sets of rules nobody had read. */
export const enableNamedFlow = (world: World, name: string, mood?: SkillMood): Flow => {
  const f = skillFacts(name);
  return {
    title: `Enable ${name}`,
    section: "skills",
    land: name,
    steps: f ? enableSteps(world, f, mood) : [],
    end: (w, v) => enableEnd(w, { ...v, skill: { name } }),
  };
};
