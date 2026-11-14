import { skillFacts, SKILLS } from "./skills";
import { gapField, gapOf } from "./needs";
import { aSkill, type Copy, copyNames, reachLine, writtenLine } from "./skill-state";
import type { Field, Thing, World } from "./types";

/* ==================== the skills the window opens on ====================

   Every steady state a skill can be in is on the page at once: enabled, off,
   waiting on a connection, an update out, and one whose copy somebody edited
   outside Connect. A demo that had to be driven into each state one at a time
   showed one of them and described the rest.

   The rows are built through the same door the flows write through, so a seed
   and a flow cannot produce two different rows out of the same facts. The
   words used to be typed into the seed by hand, which is how a row came to say
   Enabled over an agent that had never been given a copy. */

interface Seed {
  name: string;
  on: boolean;
  copies: Copy[];
  /** A newer revision is out at the publisher. */
  fresh?: boolean;
  when: string;
}

const SEEDS: Seed[] = [
  {
    name: "Slide decks", on: true, when: "12 June 2026",
    copies: [
      { agent: "Claude Code", state: "written" },
      { agent: "Pi", state: "written" },
      { agent: "Codex", state: "written" },
    ],
  },
  {
    name: "Pull request review", on: true, when: "12 June 2026", fresh: true,
    copies: [
      { agent: "Claude Code", state: "written" },
      { agent: "Codex", state: "written" },
    ],
  },
  {
    name: "Spreadsheets", on: true, when: "12 June 2026",
    copies: [
      { agent: "Claude Code", state: "written" },
      { agent: "Pi", state: "written" },
    ],
  },
  {
    /* The one somebody edited on disk. Connect holds one thing, the folder
       holds another, and neither is overwritten until somebody says which. */
    name: "Web research", on: true, when: "3 July 2026",
    copies: [
      { agent: "Pi", state: "written" },
      { agent: "Codex", state: "edited", edit: "SKILL.md, changed on 14 August 2026" },
      /* Two copies want the same name in the same folder, which is the other
         way a copy can be wrong. It sits beside the edited one so both kinds
         of clash can be settled from one page. */
      { agent: "Claude Code", state: "clash" },
    ],
  },
  {
    name: "Meeting notes", on: true, when: "3 July 2026",
    copies: [
      { agent: "Claude Code", state: "written" },
      { agent: "Pi", state: "written" },
    ],
  },
  {
    /* Enabled, and one of the doors it expects has no key. The skill is fine.
       The door is not. */
    name: "Incident triage", on: true, when: "3 July 2026",
    copies: [
      { agent: "Claude Code", state: "written" },
      { agent: "Pi", state: "written" },
    ],
  },
  { name: "Release notes", on: false, when: "Not yet", copies: [] },
  { name: "Threat modelling", on: false, when: "Not yet", copies: [] },
];

const skillFields = (world: World, seed: Seed): Field[] => {
  const f = skillFacts(seed.name);
  if (!f) return [];
  const gap = gapOf(world, {}, f.needs);
  return [
    ["What it does", f.said],
    /* Where it came from and what is inside it are one question asked twice,
       so the line says the publisher and the fold behind it says the rest. */
    ["Comes from", f.who === "Imported" ? `Imported from ${f.source}` : `${f.who} · ${f.source}`, "Technical details"],
    ["Reaches", reachLine(world, { needs: f.needs }, seed.on), gap ? gapField(world, gap)[2] : "Change"],
    ["Harness access", seed.on ? copyNames(seed.copies) : "Nobody yet", "Change"],
    /* Enabled is one word over as many agents as took a copy, and the one
       whose copy never landed used to be invisible behind it. */
    ["Written to", writtenLine(seed.copies), "Manage"],
    ["Enabled", seed.when],
    ["Update", seed.fresh ? `Revision ${Number(f.revision) + 1} is out` : `Revision ${f.revision}, up to date`,
      seed.fresh ? "Update it" : ""],
  ].map((row) => (row[2] ? row : [row[0] as string, row[1] as string])) as Field[];
};

/** The skills section, built from the facts rather than typed out beside
 *  them. Called once the rest of the world exists, because whether a skill is
 *  waiting depends on which connections have a key. */
export const seedSkills = (world: World): Thing[] =>
  SEEDS.map((seed) => {
    const f = skillFacts(seed.name);
    const copies = seed.on ? seed.copies : [];
    return aSkill({
      name: seed.name, icon: "skills", letters: f?.letters ?? "",
      who: f?.who === "Imported" ? "Imported" : `From ${f?.who ?? "Enclavis"}`,
      on: seed.on, copies, needs: f?.needs ?? [],
      ...(seed.fresh ? { fresh: true } : {}),
      fields: skillFields(world, seed),
    }, world);
  });

/** Everything in the catalogue that is not already a row on the page. */
export const skillsToGet = (world: World): string[] => {
  const held = new Set(world.skills.marks.map((s) => s.name));
  return SKILLS.filter((s) => !held.has(s.name)).map((s) => s.name);
};
