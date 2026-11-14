import { agentAttached, canOpenPane, paneLine, setAgent } from "../data/agent-state";
import { factsFor } from "../data/agents";
import type { AgentMood, Thing, World } from "../data/types";
import { marksOf, sayIn, setFieldIn } from "../data/world";
import { agentSnagFor } from "./agent-snags";
import type { Flow, FlowStep, Values } from "./types";

/* ==================== looking after one you already have ====================

   Attaching an agent is the beginning of it. What comes after is the part that
   decides whether Connect is worth having: an update that waits to be read, a
   failed one that goes back the way it was, and a folder to open it in.

   None of these happens on its own. An agent that updated itself overnight is
   an agent that changed what runs on your machine while you were asleep. */

/** The version an update would move to, read off what Connect knows rather
 *  than off the line on the page, so the two cannot drift apart. */
const nextVersion = (thing: Thing): string => factsFor(thing.name)?.version ?? "the latest release";

const versionNow = (thing: Thing): string =>
  String(thing.fields.find((f) => f[0] === "Version")?.[1] ?? "the version you have").split(",")[0]!.trim();

/* ---------------- an update, read before it runs ---------------- */

export const updateFlow = (thing: Thing, mood?: AgentMood): Flow => {
  const was = versionNow(thing);
  const to = nextVersion(thing);
  const facts = factsFor(thing.name);
  return {
    title: `Update ${thing.name}`,
    land: thing.name,
    steps: [
      {
        kind: "note",
        title: `${thing.name} ${was} becomes ${to}.`,
        lines: [
          facts ? `${facts.who} · downloaded from ${facts.source}` : "From the publisher you installed it from",
          facts ? `Checked against ${facts.digest}` : "Checked against its published digest",
          "Your model access, tool access and skills are kept",
          "If it goes wrong Connect puts the old one back",
        ],
        cta: "Update it",
      },
      {
        kind: "wait", title: "Updating",
        working: `Replacing ${thing.name} ${was}`,
        done: `${thing.name} is now ${to}`,
        list: [
          "Download checked",
          "Old version kept aside",
          "New version in place",
          "Model access checked",
          "Tool access checked",
          "Ready",
        ],
        /* The one way out of a bad update is the old one, so the snag offers
           it as the way on rather than leaving somebody with neither. */
        snag: (() => {
          const bad = mood === "roll" || mood === "unsigned" || mood === "denied";
          const found = agentSnagFor(bad ? mood : undefined, thing.name);
          /* Either way the only thing left is the version that was working, so
             the way on says which one that is. A rollback has already happened
             by the time it is read; the other two are still standing at the
             point of no return. */
          return found
            ? { ...found, on: mood === "roll" ? `Stay on ${was}` : "Put the old one back" }
            : null;
        })(),
        cta: "Done",
      },
    ],
    end: (w, v) => {
      /* Rolled back. The agent is exactly what it was, and the update is still
         waiting, because pretending it is gone would mean finding out about it
         again the hard way. */
      if (v.snag) {
        let next = setFieldIn(w, "agents", thing.name, "Version", was);
        next = setFieldIn(next, "agents", thing.name, "Update", `${to} did not install. ${was} was put back.`);
        return {
          world: setAgent(next, thing.name, {
            fresh: true, drift: false, warn: false,
            meta: `Attached · ${was} put back after a failed update`,
          }),
          land: thing.name,
        };
      }
      let next = setFieldIn(w, "agents", thing.name, "Version", to);
      next = setFieldIn(next, "agents", thing.name, "Update", "Up to date");
      next = setFieldIn(next, "agents", thing.name, "Last check", "Just now");
      /* One that was too old to drive is not too old any more, so everything
         that was waiting on the version stops saying so. */
      next = setFieldIn(next, "agents", thing.name, "Model access", "Every connected model", "Change");
      next = setFieldIn(next, "agents", thing.name, "Tool access", "Every connection", "Change");
      next = setFieldIn(next, "agents", thing.name, "Skills", "Every enabled skill");
      next = setFieldIn(next, "agents", thing.name, "Config", "Written and kept by Connect");
      return {
        world: setAgent(next, thing.name, {
          install: "Installed", attach: "Attached", fresh: false, drift: false, warn: false,
          meta: "Attached · model and tool checks passed",
        }),
        land: thing.name,
      };
    },
  };
};

/* ---------------- opening it where the work is ---------------- */

/* Connect does not have a terminal in it. Opening an agent opens a real pane,
   in a folder you chose, and the shims, credentials and session identifiers
   that make that work are not the user's business. What is their business is
   which folder and whether this carries on from last time. */
const FOLDERS = [
  { name: "~/Developer/enclavis-connect", note: "Yesterday, 17:42", was: true },
  { name: "~/Developer/atlas", note: "Last week" },
  { name: "~/Documents/notes", note: "No session yet" },
];

/** What the Mac's own folder picker comes back with. It stands in for a real
 *  dialog here, and it is a real path either way, because the completion line
 *  used to read back the words on the button and tell people their agent had
 *  opened in a folder called "Choose another folder". */
const PICKED = "~/Projects/spring-migration";

const folderOf = (v: Values): string => (v.folder?.other ? PICKED : String(v.folder?.name ?? ""));

/* The picker belongs to the Mac, so Connect stands aside while it is open
   rather than drawing one of its own. */
const pickerStep: FlowStep = {
  kind: "wait", title: "Your Mac's folder picker is open",
  working: "Waiting for you to choose a folder in Finder",
  done: `Chose ${PICKED}`,
  cta: "Use this folder",
};

/* A browser has no folder picker to open and no way to reach a path on this
   Mac. Asking somebody to type one would be Connect pretending otherwise, so
   the browser is told what this needs and the flow stops here rather than
   opening on a folder that does not exist. */
const needsDesktop: FlowStep = {
  kind: "note", title: "Choosing a folder needs Connect Desktop.",
  lines: [
    "A browser cannot open the folder picker on this Mac",
    "The folders above are the ones Connect has opened before",
    "Connect Desktop can open any folder on this Mac",
  ],
  cta: "Close",
};

/* The step that actually opens it, and the only thing that may say it opened.
   It carries an id so that finishing it leaves a mark in the answers: what was
   written down used to be worked out from which folder had been chosen, so
   reading the explanation of why a browser cannot choose one and closing it
   recorded a pane opening in a folder nobody had picked. */
const openStep = (who: (v: Values) => string, mood?: AgentMood): FlowStep => ({
  id: "open", kind: "wait", title: "Opening the Harness Orchestration Pane",
  working: (v) => `Starting ${who(v)} in ${folderOf(v)}`,
  done: (v) => `${who(v)} is open in ${folderOf(v)}`,
  snag: (v) => agentSnagFor(mood === "no-bench" ? mood : undefined, who(v)),
  cta: "Done",
});

const benchSteps = (who: (v: Values) => string, mood?: AgentMood, limited?: boolean): FlowStep[] => [
  {
    id: "folder", kind: "pick",
    title: (v) => `Which folder should ${who(v)} open in?`,
    options: [
      ...FOLDERS.map((f) => ({ name: f.name, icon: "connections", note: f.note, was: !!f.was })),
      {
        name: "Choose another folder", icon: "connections",
        note: limited ? "Needs Connect Desktop" : "Anywhere on this Mac", other: true,
      },
    ],
    /* Everything after this depends on which folder, so the rest of the line
       is written here rather than standing in the flow waiting to be reached
       whatever the answer was. A folder it has worked in before is a question.
       A folder it has not is not, so nothing is asked. */
    then: (f) => (f.other
      ? (limited ? [needsDesktop] : [pickerStep, openStep(who, mood)])
      : f.was
        ? [{
          id: "how", kind: "pick" as const,
          title: "It has been here before.",
          options: [
            { name: "Carry on where it stopped", icon: "agents", note: "The last session, still there" },
            { name: "Start fresh", icon: "agents", note: "A new session in the same folder" },
          ],
        }, openStep(who, mood)]
        : [openStep(who, mood)]),
  },
];

/* Only a finished open is written down. Every other way out of this flow, a
   browser reading why it cannot reach the folder picker among them, leaves the
   page saying what it said before, because a "last opened" line about a pane
   that never opened is a record of something that did not happen. */
const opened = (w: World, name: string, v: Values) => (v.open === true && !v.snag
  ? { world: setFieldIn(w, "agents", name, "Last check", `Opened in ${folderOf(v)} just now`), land: name }
  : { world: w, land: name });

export const openBenchFlow = (thing: Thing, mood?: AgentMood, limited?: boolean): Flow => ({
  title: `Open ${thing.name}`,
  land: thing.name,
  steps: benchSteps(() => thing.name, mood, limited),
  end: (w, v) => opened(w, thing.name, v),
});

/** The same thing from Home, where nobody has said which agent yet. It asks,
 *  and then it is the same line of questions, because two pane flows that
 *  drift apart is two panes. Only agents with a certified pane are offered,
 *  because Ready is a fact about the agent and a pane is a fact about the
 *  combination of Connect, this Mac and that agent's version. */
export const pickBenchFlow = (world: World, mood?: AgentMood, limited?: boolean): Flow => ({
  title: "Open the Harness Orchestration Pane",
  steps: [
    {
      id: "who", kind: "pick", title: "Which harness do you want to work with?",
      options: marksOf(world, "agents")
        .filter(canOpenPane)
        .map((a) => ({ name: a.name, logo: a.logo, letters: a.letters, icon: a.icon, note: "Ready" })),
    },
    ...benchSteps((v) => String(v.who?.name ?? "it"), mood, limited),
  ],
  end: (w, v) => opened(w, v.who.name, v),
});

/* ---------------- putting a changed config back ---------------- */

export const repairFlow = (thing: Thing, mood?: AgentMood): Flow => ({
  title: `Repair ${thing.name}`,
  land: thing.name,
  steps: [
    {
      kind: "note", title: "Put the config back?",
      lines: [
        "Connect owns this file and writes it from your settings",
        "The edits made by hand will be overwritten",
        "Nothing else on this Mac is touched",
      ],
      cta: "Put it back",
    },
    {
      kind: "wait", title: "Repairing",
      working: `Writing the config for ${thing.name}`,
      done: "Back the way Connect wrote it.",
      list: ["Settings written", "Model access checked", "Tool access checked", "Ready"],
      snag: agentSnagFor(mood === "clash" ? mood : undefined, thing.name),
      cta: "Done",
    },
  ],
  end: (w) => {
    /* Once the file is back the way Connect wrote it there is nothing left to
       put back, so the action goes with the drift. */
    const held = thing.fields.find((f) => f[0] === "Config");
    let next = setFieldIn(w, "agents", thing.name, "Config", String(held?.[1] ?? "").split(",")[0] as string, null);
    next = setFieldIn(next, "agents", thing.name, "Last check", "Just now");
    return {
      world: setAgent(next, thing.name, {
        drift: false, warn: false, meta: "Attached · model and tool checks passed",
      }),
      land: thing.name,
    };
  },
});

/* ---------------- leaving, and coming back ---------------- */

/* What Connect stops doing, and what comes off the Mac, are two deeds with two
   buttons. Both of them used to end by deleting the agent from the world,
   which made the detach confirmation a lie ("it stays on this Mac") and lost
   the starter agents for good: the catalogue Connect reinstalls from only
   carries the ones it does not ship knowing about. Neither of them removes a
   row now. Detaching leaves it on this Mac, ready to attach again;
   uninstalling leaves it in the list of agents you can install. */

/** Connect stops driving it. The program stays exactly where it is. */
export const detachFlow = (thing: Thing): Flow => ({
  title: `Detach ${thing.name}`,
  land: thing.name,
  steps: [
    {
      kind: "note", title: `Connect stops looking after ${thing.name}.`,
      lines: [
        `${thing.name} loses your models and connections`,
        "Connect stops writing its config",
        "It stays on this Mac and keeps working on its own",
        "You can attach it again at any time",
      ],
      cta: "Detach it",
      danger: true,
    },
  ],
  /* Everything Connect was giving it stops at once, so every line that named
     one says so. A page still reading "Every connection" under a detached
     agent describes a thing that is not happening. */
  end: (w) => {
    const off = ["Model access", "Model", "Tool access", "Skills"].reduce(
      (world, field) => setFieldIn(world, "agents", thing.name, field, "Nothing until it is attached", null),
      setAgent(w, thing.name, {
        attach: "Detached", drift: false, warn: false, meta: "On this Mac · not attached",
      }),
    );
    /* The confirmation promises Connect stops writing the config, so the line
       about that file has to stop saying Connect keeps it. The file stays
       where it is, which is what "no longer managed" says and what a line
       about removing it would not. */
    return {
      world: setFieldIn(off, "agents", thing.name, "Config", "No longer managed by Connect", null),
      land: thing.name,
    };
  },
});

/** Uninstalling, offered as its own thing. It used to be reachable only by
 *  pressing Detach and answering a question two steps in, which meant an agent
 *  page with no word "uninstall" anywhere on it and somebody hunting for a
 *  button that was hiding inside another one. Connect may only offer this for
 *  what it installed itself; anything that was here first belongs to whoever
 *  put it there. */
export const uninstallFlow = (thing: Thing): Flow => {
  /* One Connect ships facts about is one it has certified a pane for, whether
     or not the program is on the disk right now. */
  const known = !!factsFor(thing.name);
  return {
    title: `Uninstall ${thing.name}`,
    land: thing.name,
    steps: [
      {
        kind: "note", title: `${thing.name} comes off this Mac.`,
        lines: [
          factsFor(thing.name)?.gone ?? "Its own settings and history stay where they are",
          `${thing.name} loses your models and connections`,
          "Connect stops writing its config",
          "It stays in your list of harnesses, ready to install again",
        ],
        cta: "Uninstall it",
        danger: true,
      },
      {
        kind: "wait", title: "Uninstalling",
        working: `Removing ${thing.name}`,
        done: `${thing.name} is off this Mac. Its own settings and history stay.`,
        cta: "Done",
      },
    ],
    /* Off the Mac, the page has to read like an agent that is not there. It
       used to keep saying where the binary was and what models it could reach,
       under a row that said Not installed. */
    end: (w) => ({
      world: sayIn(
        setAgent(w, thing.name, {
          install: "Not installed", attach: "Detached",
          /* Certification is about Connect, this Mac and this agent's version,
             and taking the program off the disk does not withdraw it. Nothing
             opens on it either way, because a pane needs an attached agent. */
          pane: known ? "certified" : "unavailable",
          drift: false, fresh: false, warn: false,
          meta: "Not installed · Connect can fetch it again",
        }),
        "agents", thing.name, {
          "Installed by": "Not installed yet",
          "Found at": ["Would land at", factsFor(thing.name)?.at ?? "Not known"],
          "Model access": "Nothing until it is installed",
          "Model": "Nothing until it is installed",
          "Tool access": "Nothing until it is installed",
          Skills: "Nothing until it is installed",
          Config: "Not written yet",
          "Harness Orchestration Pane": paneLine({ pane: known ? "certified" : "unavailable", install: "Not installed" }),
          "Last check": "Never",
          Update: "Not installed",
        },
      ),
      land: thing.name,
    }),
  };
};

/** The one thing to do to an agent in the state it is in, and the flow behind
 *  it. Read off the state so the word on the button and the word on the row
 *  cannot say different things. */
export const agentDeed = (
  thing: Thing,
  mood: AgentMood | undefined,
  install: (thing: Thing) => Flow,
  attach: (thing: Thing) => Flow,
  limited?: boolean,
): { word: string; flow: Flow } | null => {
  switch (thing.state) {
    case "Not installed": return { word: "Install it", flow: install(thing) };
    /* Both of these are a program that is not going to run, and both are
       fixed by fetching it again rather than by rewriting a config. */
    case "Missing": return { word: "Install it again", flow: install(thing) };
    case "Damaged": return { word: "Install it again", flow: install(thing) };
    case "Not attached": return { word: "Attach it", flow: attach(thing) };
    case "Update available": return { word: "Update it", flow: updateFlow(thing, mood) };
    case "Unsupported version": return { word: "Update it", flow: updateFlow(thing, mood) };
    case "Needs attention": return { word: "Repair it", flow: repairFlow(thing, mood) };
    /* Ready and attached is not the same as having somewhere to open. A pane
       is a certified combination of Connect, this Mac and this agent at this
       version, so an agent without one is offered nothing rather than offered
       a door that will not open. */
    default: return canOpenPane(thing)
      ? { word: "Open Harness Orchestration Pane", flow: openBenchFlow(thing, mood, limited) }
      : null;
  }
};

/** Whether this agent has any one thing to do to it at all. The list reads
 *  this before it draws a button, so a row with nothing to offer shows its
 *  word and nothing else. */
export const agentHasDeed = (thing: Thing): boolean =>
  !agentAttached(thing) || thing.state !== "Ready" || canOpenPane(thing);
