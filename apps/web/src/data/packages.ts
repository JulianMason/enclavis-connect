import type { Limit, Thing, World } from "./types";
import { marksOf } from "./world";

/* ==================== what Connect knows about a package ==================

   A package is somebody else's setup handed over whole: the skills, the
   connection recipes, the agent extensions and the suggested tool access for
   one kind of work, in one reviewed bundle.

   It is the only thing in this window that can ask for authority you have not
   already given, so every fact somebody would need to refuse it is written
   down here rather than worked out on the screen. A package that cannot fill
   these lines has no business offering a button.

   Three things it never does, and the shape of this file is most of why. It
   carries no credential, so there is no field for one. It cannot connect
   anything, so a connection it names is a recipe and the install can only
   wait. And it cannot reach past the agent it names, so an extension carries
   the agent it targets rather than a list. */

/** One agent-specific extension. It targets exactly one agent by name, and it
 *  says the oldest version of that agent it can be written to. An extension
 *  that could be pointed anywhere would be a second way to grant an agent
 *  something nobody reviewed for it. */
export interface PackExt {
  name: string;
  /** The one agent it is written for. Never a list. */
  agent: string;
  /** The oldest version of that agent that can accept it. */
  least: string;
  /** What it adds, in the words of what it would do. */
  said: string;
}

/** A newer release, and what it would change. Held apart from the release you
 *  hold, because "Update available" is not a decision anybody can make. */
export interface PackNext {
  version: string;
  /** The revision this release pins to. It is carried rather than cut out of
   *  the digest, because a digest is not a commit and a page that showed part
   *  of one under the word "revision" was naming a thing that does not exist. */
  commit: string;
  digest: string;
  said: string;
  changed: string[];
  /** Authority this release asks for that the one you hold does not have.
   *  While this list has anything in it the release you hold stays active and
   *  nothing installs until somebody answers. */
  wants: string[];
  published: string;
  /** How far it may go, and what it always stops for, once it is taken. Only
   *  written where the release changes them. */
  limit?: Limit;
  asks?: string[];
}

export interface PackFacts {
  name: string;
  letters: string;
  /** What it is for, in one line, for somebody choosing. */
  said: string;
  /** Who published it. */
  who: string;
  /** Where it came from, said as a place a person could go and check. */
  source: string;
  version: string;
  /** The exact revision that source was read at. A version is what the
   *  publisher calls it; this is what Connect actually took. */
  commit: string;
  licence: string;
  digest: string;
  /** Portable skills. These go to whichever eligible agents you choose. */
  skills: string[];
  /** What it adds to an agent's reach, said as the thing it would do. */
  tools: string[];
  /** The services it requires. One account on one of them is a connection. */
  needs: string[];
  /** The agents it was written for. Nothing else is offered it. */
  agents: string[];
  /** How far it suggests going on what it reaches. You answer this per agent
   *  before anything installs; this is only what it asked for. */
  limit: Limit;
  /** The things it does that stop and ask you, whatever the limit says. */
  asks: string[];
  /** Agent-specific extensions, each naming its one agent. */
  exts: PackExt[];
  /** What is in the bundle that Connect does not run. Listed rather than
   *  silently dropped: a person who installed a package expecting a menu bar
   *  item should be told it is not there, not left looking for it. */
  unsupported: string[];
  /** Files in it that can run. */
  helpers: string[];
  next?: PackNext;
  /** This one stops partway through, at the contribution named here: a skill
   *  name, an extension name or a service. Seeded so the recovery screen is a
   *  thing somebody walks rather than a thing somebody wrote. */
  halts?: string;
}

export const PACKS: PackFacts[] = [
  {
    name: "Research Desk", letters: "RD",
    said: "Reads your mail and your files, and writes up what it found",
    who: "Enclavis", source: "packages.enclavis.com/research-desk",
    version: "2.0", commit: "9f41c07", licence: "Apache 2.0", digest: "sha256:7c1a…44be",
    skills: ["Web research", "Meeting notes"],
    tools: ["Search your files", "Read a document", "Read a mail thread", "Draft a reply"],
    needs: ["Gmail", "Google Drive"],
    agents: ["Pi", "Claude Code"],
    limit: "ask",
    asks: ["Sending an email as you"],
    exts: [{
      name: "Research pane", agent: "Pi", least: "1.5.0",
      said: "Puts the sources it used beside the answer",
    }],
    unsupported: [
      "A shell hook that would run every time a harness starts",
      "A background service that would start with your Mac",
    ],
    helpers: ["checks/sources.py"],
  },
  {
    name: "Release Kit", letters: "RK",
    said: "Reads a change, drafts the note, and closes what it shipped",
    who: "Enclavis", source: "packages.enclavis.com/release-kit",
    version: "1.6", commit: "3ab88d1", licence: "Apache 2.0", digest: "sha256:0e57…b129",
    skills: ["Release notes", "Pull request review"],
    tools: ["Read pull requests and their comments", "Read and close issues", "Draft a release note"],
    needs: ["GitHub", "Linear"],
    agents: ["Codex", "OpenCode"],
    limit: "ask",
    asks: ["Closing an issue", "Publishing a release note"],
    /* The one that cannot land everywhere it was offered. Codex on this Mac is
       0.58.0, and this pane needs 0.61.0, so it is skipped and said. An
       extension written for one agent cannot be moved to another one that
       happens to be newer: it is not a spare part. */
    exts: [{
      name: "Review pane", agent: "Codex", least: "0.61.0",
      said: "Shows the diff beside the review it is writing",
    }],
    unsupported: ["A status bar item for your editor"],
    helpers: [],
  },
  {
    name: "On call", letters: "OC",
    said: "Reads the errors and the channel, and says what broke",
    who: "Northwind Labs", source: "github.com/northwind/on-call",
    version: "0.9", commit: "c2704ff", licence: "MIT", digest: "sha256:41d9…6a03",
    skills: ["Incident triage", "Threat modelling"],
    tools: ["Read errors and their stack traces", "Read a channel"],
    needs: ["Slack"],
    agents: ["Codex"],
    limit: "read",
    asks: [],
    exts: [],
    unsupported: [],
    helpers: ["triage/collect.sh"],
    /* Stops at Slack every time, on purpose. An installation that can only
       ever succeed is an installation nobody has designed the other ending
       for, and a recovery nobody can reach is a recovery nobody has read. */
    halts: "Slack",
  },
  /* The three already on this Mac. Their facts are here rather than on the
     seeded rows, so the detail page, the update screen and the install screen
     are reading one set of numbers. */
  {
    name: "Frontend Kit", letters: "FK",
    said: "Builds and checks a front end, with the house layout rules",
    who: "Enclavis", source: "packages.enclavis.com/frontend-kit",
    version: "2.4", commit: "aa10e93", licence: "Apache 2.0", digest: "sha256:2f60…c8d7",
    skills: ["Slide decks", "Spreadsheets", "Web research"],
    tools: ["Read files under your projects folder", "Write a file you named"],
    needs: ["Filesystem", "GitHub"],
    agents: ["Claude Code", "Codex"],
    limit: "read",
    asks: [],
    exts: [],
    unsupported: [],
    helpers: [],
  },
  {
    name: "Data Room", letters: "DR",
    said: "Answers questions from one database, and never writes to it",
    who: "Enclavis", source: "packages.enclavis.com/data-room",
    version: "1.9", commit: "77c4b20", licence: "Apache 2.0", digest: "sha256:9b31…0ae4",
    skills: ["Spreadsheets", "Web research"],
    tools: ["Read one database"],
    /* The connection it brought is a recipe and not a connection: a name, a
       shape and a list of actions, with nothing signed in and no key. */
    needs: ["PostgreSQL"],
    agents: ["Pi"],
    limit: "read",
    asks: [],
    exts: [],
    unsupported: [],
    helpers: [],
  },
  {
    name: "Support Desk", letters: "SU",
    said: "Reads the queue, drafts the answer, and files what it closed",
    who: "Northwind Labs", source: "github.com/northwind/support-desk",
    version: "3.1", commit: "5d0aa41", licence: "MIT", digest: "sha256:c40e…1b76",
    skills: ["Meeting notes", "Release notes", "Web research", "Incident triage"],
    tools: ["Read a mail thread", "Draft a reply", "Read and close issues"],
    needs: ["Gmail", "Linear"],
    agents: ["Pi", "Claude Code"],
    limit: "ask",
    asks: [],
    exts: [],
    unsupported: [],
    helpers: [],
    /* The update that asks for more than the version you have. Nothing about
       it installs on its own, and the release you hold keeps working while it
       waits, because an update nobody has answered is not a reason to lose
       the thing that was working. */
    next: {
      version: "4.0", commit: "b71f42a", digest: "sha256:e219…3f88", published: "21 August 2026",
      /* Taking it moves what it may do. The version you hold stops at a draft;
         this one sends, so the line that says it always asks has to stop
         saying so the moment the release lands. */
      limit: "write", asks: [],
      said: "It now answers the queue itself rather than leaving you a draft",
      changed: ["package.json", "skills/reply.md", "send/mail.py"],
      wants: ["Send email as you, without asking first"],
    },
  },
  {
    name: "Security Review", letters: "SR",
    said: "Reads a change and names what an attacker would reach for",
    who: "Northwind Labs", source: "github.com/northwind/security-review",
    version: "1.2", commit: "8e33ba9", licence: "MIT", digest: "sha256:6d92…af05",
    skills: ["Threat modelling", "Pull request review", "Incident triage"],
    tools: ["Read a change"],
    needs: [],
    agents: ["Codex", "Claude Code"],
    limit: "read",
    asks: [],
    exts: [],
    unsupported: [],
    helpers: [],
  },
];

export const packFacts = (name: string): PackFacts | undefined =>
  PACKS.find((p) => p.name === name);

/* ---------------- what a link turns out to be ---------------- */

/** Why a bundle was refused. Every one of these is decided before anything is
 *  written, because a package that is going to be refused must be refused
 *  while refusing it still costs nothing. */
export interface PackBad {
  /** The heading: what it is, in the words of the refusal. */
  said: string;
  /** What Connect actually found. */
  why: string;
  /** The engineering, folded away. */
  tech: string;
}

/** What Connect makes of a pasted address or a chosen file.
 *
 *  One address resolves. The rest are the four ways a bundle is refused, and
 *  they are seeded rather than random so each can be walked. */
export const readSource = (said: string): { pack?: PackFacts; bad?: PackBad } => {
  const text = said.trim().toLowerCase();
  if (!text) return { bad: { said: "Nothing to read", why: "No address was given.", tech: "Empty input" } };

  if (/\.(zip|tar\.gz|tgz)$/.test(text) || text.startsWith("/") || text.startsWith("~")) {
    return {
      bad: {
        said: "This archive is not safe to open",
        why: "One file in it is addressed outside its own folder. Opening it would write over something that has nothing to do with this package.",
        tech: "Entry 14 of 61 resolves to ../../.ssh/authorized_keys",
      },
    };
  }

  if (text.includes("data-room")) {
    return {
      bad: {
        said: "Something of that name is already installed",
        why: "This bundle installs itself as Data Room. Data Room from Enclavis is already on this Mac, and two things of one name could not be told apart afterwards.",
        tech: "Target collision: packages/data-room, held by packages.enclavis.com/data-room",
      },
    };
  }

  if (text.includes("frontend-kit")) {
    return {
      bad: {
        said: "This did not come from where it says",
        why: "The bundle names Enclavis as its publisher, and it is not signed by the key Enclavis publishes. Connect cannot tell you who wrote it.",
        tech: "Digest sha256:ba07…19cc, expected sha256:2f60…c8d7 for version 2.4",
      },
    };
  }

  if (text.includes("menubar") || text.includes("desk-widget")) {
    return {
      bad: {
        said: "There is nothing in this Connect can install",
        why: "Everything in the bundle is a kind of code Connect does not run: a background service, a menu bar item and a start up hook. Installing it would leave you with a package that does nothing.",
        tech: "3 contributions, 0 supported: service, ui-extension, startup-hook",
      },
    };
  }

  const found = PACKS.find((p) => text.includes(p.source.toLowerCase())
    || text.includes(p.name.toLowerCase().replace(/\s+/g, "-")));
  if (found) return { pack: found };

  return {
    bad: {
      said: "Connect could not reach that address",
      why: "Nothing answered, so there is no bundle to read and nothing has been written.",
      tech: `No response from ${said.trim()} after 10s`,
    },
  };
};

/* ---------------- can this agent take this extension ---------------- */

/** The version of an agent as it stands on this Mac, read off its own page so
 *  there is one number and not two. */
export const agentVersion = (world: World, agent: string): string | null => {
  const t = marksOf(world, "agents").find((a) => a.name === agent);
  return (t?.fields.find((f) => f[0] === "Version")?.[1] as string | undefined) ?? null;
};

const parts = (v: string): number[] => v.split(".").map((n) => Number(n.replace(/\D/g, "")) || 0);

/** Whether a version is at least another one. Plain dotted numbers, because
 *  that is what every agent on this page publishes. */
export const atLeast = (held: string, least: string): boolean => {
  const a = parts(held);
  const b = parts(least);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return true;
};

/** Whether the named agent can take this extension, and why not where it
 *  cannot. An extension is never moved to a different agent to make it fit. */
export const extFits = (world: World, ext: PackExt): { ok: boolean; why: string } => {
  const held = agentVersion(world, ext.agent);
  if (!held) return { ok: false, why: `${ext.agent} is not on this Mac` };
  return atLeast(held, ext.least)
    ? { ok: true, why: `${ext.agent} ${held}` }
    : { ok: false, why: `${ext.agent} on this Mac is ${held}, and this needs ${ext.least} or later` };
};

/** Whether this extension lands, which is compatibility and the chosen agents
 *  together. An extension is written to one named agent and is never moved to
 *  another, so an agent nobody chose is as good a reason to leave it out as an
 *  agent that is too old. Reading compatibility on its own was how a page went
 *  on saying "installed for Pi" after Pi had been taken off the package. */
export const extEnd = (
  world: World,
  ext: PackExt,
  gave: Record<string, unknown>,
): { ok: boolean; why: string } => (gave[ext.agent]
  ? extFits(world, ext)
  : { ok: false, why: `${ext.agent} is not one of the harnesses this package writes to` });

/** Which of a package's named agents are attached and can actually be written
 *  to. An agent that is not attached is shown and cannot be ticked, because a
 *  missing row is a question nobody can answer. */
export const ableAgents = (world: World, f: PackFacts): Thing[] =>
  marksOf(world, "agents").filter((a) => f.agents.includes(a.name));
