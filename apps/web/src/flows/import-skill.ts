import { IMPORT_FOUND } from "../data/skills";
import type { SkillMood, World } from "../data/types";
import { agentStep, enableTicks, reviewStep } from "./enable-skill";
import type { FlowStep, Snag } from "./types";
import { FINDER, THIS_MAC, YOUR_MAC_UP } from "../data/platform";

/* ==================== a skill out of a folder on this Mac ====================

   Somebody wrote a way of working, in a folder, in words. Connect reads it,
   shows what is in it, and writes a copy to the agents that were chosen. It
   never sends the folder anywhere and it never grants the skill anything.

   The reading is a real step with real ways to fail, and it is here rather
   than folded into the enable spinner, because "that folder has no SKILL.md in
   it" is a sentence somebody can act on and "could not enable" is not.

   The words "package" and "projection" are deliberately absent. Inside Connect
   an imported skill is one more of the same shape as everything else. On
   screen it is a folder somebody chose, and the internal word for the shape it
   is stored in is nobody's business. */

/** What the Mac's own folder picker comes back with. A real path, because the
 *  line after it says where the skill came from and that line was reading the
 *  words off a button. */
const PICKED = IMPORT_FOUND.source;

/* A browser cannot open a folder picker on this Mac and cannot read a path on
   it. Asking somebody to type one would be Connect pretending otherwise, so
   the browser is told what this needs and stops here rather than importing
   from a folder that was never read. */
const needsDesktop: FlowStep = {
  kind: "note", title: "Reading a folder needs Connect Desktop.",
  lines: [
    `A browser cannot open the folder picker on ${THIS_MAC}`,
    "It cannot read the files in a folder you name either",
    `Connect Desktop can import from any folder on ${THIS_MAC}`,
  ],
  cta: "Close",
};

/* The picker belongs to the Mac, so Connect stands aside while it is open
   rather than drawing one of its own. */
const pickerStep: FlowStep = {
  kind: "wait", title: `${YOUR_MAC_UP}'s folder picker is open`,
  working: `Waiting for you to choose a folder in ${FINDER}`,
  done: `Chose ${PICKED}`,
  cta: "Use this folder",
};

/** The two ways a folder is not a skill. Both are about the writing and not
 *  about the person, and both name the file, because the fix is in that file
 *  and nowhere else. */
const readSnag = (mood?: SkillMood): Snag | null => {
  if (mood === "no-skill-md") {
    return {
      say: "That folder has no SKILL.md in it",
      why: "A skill is the writing in SKILL.md. Without it there is nothing for a harness to follow.",
      tech: `${PICKED} holds 4 files. None of them is SKILL.md.`,
      fix: "Choose another folder",
    };
  }
  if (mood === "bad-skill") {
    return {
      say: "The SKILL.md in that folder does not say what the skill is",
      why: "Connect needs a name and one line about what it does, or nobody can tell this skill from another.",
      tech: `${PICKED}/SKILL.md has no name and no description in its front matter.`,
      fix: "Choose another folder",
    };
  }
  return null;
};

const readStep = (mood?: SkillMood): FlowStep => ({
  kind: "wait", title: "Reading the folder",
  working: `Reading ${PICKED}`,
  done: `Read ${IMPORT_FOUND.name}`,
  list: ["Finding SKILL.md", "Reading what it says", "Listing what it carries", "Checking nothing runs on import"],
  snag: () => readSnag(mood),
  cta: "Next",
});

/** The steps after somebody chose to import rather than pick a listed skill.
 *  The tail of it is the same review, the same agent question and the same
 *  five checks as any other skill: an imported skill that enabled by a second
 *  route would be a second set of rules nobody had read. */
export const importSteps = (world: World, mood?: SkillMood, limited?: boolean): FlowStep[] => {
  if (limited) return [needsDesktop];
  return [
    pickerStep,
    readStep(mood),
    reviewStep(world, IMPORT_FOUND),
    agentStep(world, IMPORT_FOUND.name),
    enableTicks(mood === "denied" ? mood : undefined),
  ];
};
