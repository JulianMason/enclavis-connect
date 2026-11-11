import { agentAttached } from "./agent-state";
import { factsFor } from "./agents";
import type { Thing, World } from "./types";
import { marksOf } from "./world";

/* ==================== what Connect knows about a skill ====================

   A skill is a written way of working: the steps, the words and the checks for
   one job. It adds no model, no connection, no tool and no permission. It
   reaches for what the agent already has, which is why importing one from a
   stranger is a smaller act than installing anything else in this window.

   That is exactly why the facts are written down. Something that adds no
   authority can still put files on your disk and run helpers from them, and
   the only honest way to show that is to name the files before they land. A
   skill that cannot fill these lines has no business offering a button. */

/** What a newer revision would change. Written down because "Update
 *  available" is not a decision anybody can make: the summary, the files and
 *  the digest of the revision on offer are what somebody is actually saying
 *  yes to. The update screen used to show the digest of the revision you
 *  already hold, under the heading of the one you do not. */
export interface SkillNext {
  revision: string;
  digest: string;
  /** What changes, in one line, in the words a person would use. */
  said: string;
  /** Every file it rewrites or adds. */
  changed: string[];
  /** Which of those can run. Named apart from the rest, because a rewritten
   *  instruction and a new shell script are different things to agree to. */
  helpers: string[];
}

export interface SkillFacts {
  name: string;
  letters: string;
  /** What it does, in one line, for somebody choosing. */
  said: string;
  /** Who wrote it. */
  who: string;
  /** Where the writing came from, said as a place a person could check. */
  source: string;
  version: string;
  /** Which saved revision of that version Connect holds. A skill is edited far
   *  more often than it is versioned, so the revision is the number that
   *  actually changes. */
  revision: string;
  licence: string;
  digest: string;
  /** The connections it expects an agent to already have. */
  needs: string[];
  /** Every file it puts in an agent's folder. */
  files: string[];
  /** The files in it that can run. Named apart from the rest, because "some
   *  markdown" and "some markdown and a shell script" are different things to
   *  agree to and used to be shown as one number. */
  helpers: string[];
  /** The revision the publisher has out, where that is newer than this one. */
  next?: SkillNext;
}

/** The skills Connect ships knowing about, and the two the seed imported. */
export const SKILLS: SkillFacts[] = [
  {
    name: "Slide decks", letters: "SD",
    said: "Writes and lays out a deck, then checks every page renders",
    who: "Enclavis", source: "skills.enclavis.com", version: "2.1", revision: "7",
    licence: "Apache 2.0", digest: "sha256:5ad1…9c02",
    needs: ["Filesystem", "Google Drive"],
    files: ["SKILL.md", "layouts/deck.md", "checks/render.py"],
    helpers: ["checks/render.py"],
  },
  {
    name: "Pull request review", letters: "PR",
    said: "Reads a change, names what would break, and says so in one comment",
    who: "Enclavis", source: "skills.enclavis.com", version: "1.4", revision: "3",
    licence: "Apache 2.0", digest: "sha256:b330…41e7",
    needs: ["GitHub"],
    files: ["SKILL.md", "references/review-order.md"],
    helpers: [],
    /* The one skill with a newer revision out, so the update screen has real
       facts to show rather than a number. It adds a file that can run, which
       is the change most worth seeing before it lands. */
    next: {
      revision: "4", digest: "sha256:0d7c…8e15",
      said: "It now reads the tests a change touches, and says which ones it did not run",
      changed: ["SKILL.md", "checks/tests_touched.py"],
      helpers: ["checks/tests_touched.py"],
    },
  },
  {
    name: "Spreadsheets", letters: "SS",
    said: "Reads a sheet without opening it, and writes one back",
    who: "Enclavis", source: "skills.enclavis.com", version: "3.0", revision: "11",
    licence: "Apache 2.0", digest: "sha256:1c74…8ba5",
    needs: ["Filesystem", "Google Drive"],
    files: ["SKILL.md", "scripts/read_sheet.py", "scripts/write_sheet.py"],
    helpers: ["scripts/read_sheet.py", "scripts/write_sheet.py"],
  },
  {
    name: "Web research", letters: "WR",
    said: "Searches, reads the pages it finds, and keeps the links it used",
    who: "Imported", source: "~/Projects/skills/web-research", version: "0.3", revision: "2",
    licence: "Not stated in the folder", digest: "sha256:9e08…2d41",
    needs: [],
    files: ["SKILL.md", "notes/sources.md"],
    helpers: [],
  },
  {
    name: "Meeting notes", letters: "MN",
    said: "Turns a transcript into decisions, owners and dates",
    who: "Imported", source: "~/Projects/skills/meeting-notes", version: "1.0", revision: "4",
    licence: "MIT", digest: "sha256:44b2…07fc",
    needs: ["Notion", "Google Drive"],
    files: ["SKILL.md", "templates/notes.md"],
    helpers: [],
  },
  {
    name: "Incident triage", letters: "IT",
    said: "Groups new errors, finds the change that caused them, and opens one issue",
    who: "Enclavis", source: "skills.enclavis.com", version: "1.2", revision: "5",
    licence: "Apache 2.0", digest: "sha256:7f61…33d8",
    needs: ["Sentry"],
    files: ["SKILL.md", "references/severity.md", "scripts/group_errors.py"],
    helpers: ["scripts/group_errors.py"],
  },
  {
    name: "Release notes", letters: "RN",
    said: "Reads what shipped since the last tag and writes it for a reader",
    who: "Enclavis", source: "skills.enclavis.com", version: "2.0", revision: "6",
    licence: "Apache 2.0", digest: "sha256:20cc…6e19",
    needs: ["GitHub"],
    files: ["SKILL.md", "templates/notes.md"],
    helpers: [],
  },
  {
    name: "Threat modelling", letters: "TM",
    said: "Walks a design, names what an attacker would try, and writes it down",
    who: "Enclavis", source: "skills.enclavis.com", version: "1.1", revision: "2",
    licence: "Apache 2.0", digest: "sha256:ee45…10b3",
    needs: [],
    files: ["SKILL.md", "references/checklist.md"],
    helpers: [],
  },
];

/** What Connect finds in the folder somebody imports from. It is written down
 *  beside the catalogue rather than inside the import flow, because the flow
 *  that reads it and the panel that lands afterwards both need the same facts
 *  and neither should be reading them off the other. It is kept out of SKILLS
 *  so it never appears in a list of skills you could choose: it only exists
 *  once a folder has been read. */
export const IMPORT_FOUND: SkillFacts = {
  name: "Standup summary", letters: "SU",
  said: "Reads yesterday's messages and writes the three lines you would say",
  who: "Imported", source: "~/Projects/skills/standup-summary", version: "0.1", revision: "1",
  licence: "Not stated in the folder", digest: "sha256:c1f9…4e70",
  needs: ["Slack"],
  files: ["SKILL.md", "references/tone.md", "scripts/pull_messages.sh"],
  helpers: ["scripts/pull_messages.sh"],
};

export const skillFacts = (name: string): SkillFacts | undefined =>
  SKILLS.find((s) => s.name === name) ?? (IMPORT_FOUND.name === name ? IMPORT_FOUND : undefined);

/** The facts as they are once a revision has landed. The catalogue ships the
 *  revision it published; an update moves the skill past it, and a page that
 *  went on reading the catalogue would show the digest and the file list of a
 *  revision this Mac no longer holds. */
export const factsAt = (name: string, rev?: string): SkillFacts | undefined => {
  const f = skillFacts(name);
  if (!f?.next || rev !== f.next.revision) return f;
  const n = f.next;
  return {
    ...f, revision: n.revision, digest: n.digest, next: undefined,
    files: [...new Set([...f.files, ...n.changed])],
    helpers: [...new Set([...f.helpers, ...n.helpers])],
  };
};

/* Agents that read a skill folder natively. Everything else can be attached,
   driven and given models perfectly well and still have nowhere to put a
   skill, which is a fact about the agent and not a fault in it. */
const NATIVE = new Set(["Claude Code", "Pi", "Hermes", "Codex", "OpenCode", "Droid", "Goose", "Amp"]);

/** Why this agent cannot take a skill, or null when it can. The reason is
 *  returned rather than a boolean, because a row that is greyed out with no
 *  words is a question nobody in the room can answer. */
export const skillBar = (agent: Thing): string | null => {
  if (!agentAttached(agent)) return "Attach it first";
  if (!NATIVE.has(agent.name)) {
    /* Named with the version, because the sentence is about this release and
       not about the agent forever. "Not supported" reads as a verdict. */
    const v = factsFor(agent.name)?.version;
    return `${agent.name}${v ? ` ${v}` : ""} has not yet been verified for native skills`;
  }
  return null;
};

/** Every agent on the page, with the reason it cannot take a skill where there
 *  is one. Unsupported agents stay on the list: hiding them turns "this one
 *  cannot" into "this one does not exist". */
export const skillTakers = (world: World): Array<{ agent: Thing; bar: string | null }> =>
  marksOf(world, "agents").map((agent) => ({ agent, bar: skillBar(agent) }));
