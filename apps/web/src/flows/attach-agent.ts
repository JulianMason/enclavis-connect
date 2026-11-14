import { AGENTS, factsFor, type Agent } from "../data/agents";
import { anAgent, type AgentPane, onThisMac, paneLine, setAgent, skillLine } from "../data/agent-state";
import type { AgentMood, Thing, World } from "../data/types";
import { addTo, findThing, listOf, marksOf, putFieldIn, renameFieldIn, setFieldIn } from "../data/world";
import { agentSnagFor } from "./agent-snags";
import { asOptions, pickSummary } from "./steps";
import type { Flow, FlowStep, Option, Values } from "./types";

/** A catalogue agent as a row. The flow and the Agents page both offer these,
 *  so both build the row here rather than each writing its own version of the
 *  same agent. The one word on it is what picking it does, not where the agent
 *  is: knowing a thing is elsewhere is not knowing what to press. */
export const agentOption = (a: Agent): Option => ({
  name: a.name, logo: a.logo, mark: a.mark, letters: a.letters,
  note: "Install", said: a.said, aisle: a.aisle, get: a,
});

/** Everything in the catalogue that is not already on the Agents page. Offering
 *  an install for something already listed above is the page arguing with
 *  itself. */
export const agentsToGet = (world: World): Agent[] => {
  const held = new Set(listOf(world, "agents").map((a) => a.name));
  return AGENTS.filter((a) => !held.has(a.name));
};

/** Everything chosen, or a count. Said as "every" so the line does not go
 *  stale the next time a model is added. */
export const modelSummary = (chosen: readonly unknown[], all: readonly unknown[]): string =>
  chosen.length === all.length
    ? "Every connected model"
    : chosen.length === 1 ? "1 model" : `${chosen.length} of ${all.length} models`;

/* A list of permissions read as a sentence rather than as a form. Two lines
   saying "Read and write files" and "Reach the models" are a checklist nobody
   reads; one sentence beginning "Once it runs it may" is a promise. */
const mayLine = (needs: string[]): string =>
  `Once it runs it may ${needs.map((n) => n.charAt(0).toLowerCase() + n.slice(1)).join(", and ")}`;

/* ---------------- fetching one ---------------- */

/* Installing is the only thing in Connect that changes the machine rather than
   a setting, so it is the one place that reads before it runs. Every fact a
   person would want in order to say yes stands on one screen: who publishes
   it, which version, where it comes from, the exact command, where it lands,
   what it was checked against, what it will then be able to do, and how to be
   rid of it again. A progress bar over a command nobody named is a window
   asking you to trust a verb. */
export const getSteps = (a: Agent, mood?: AgentMood): FlowStep[] => (a.own
  ? [
    /* Some vendors will not be installed by anybody else. Connect does not
       pretend to have done the work: it opens their installer and then goes
       looking, which is the only honest version of this. */
    {
      kind: "note",
      title: `${a.who} installs ${a.name} themselves.`,
      lines: [
        `${a.who} · version ${a.version}`,
        `Downloaded from ${a.source}`,
        `Their installer runs, not Connect's`,
        `It lands at ${a.at}`,
        a.digest,
        mayLine(a.needs),
        a.gone,
      ],
      cta: `Open the ${a.who} installer`,
    },
    {
      kind: "wait", title: "Looking for it",
      working: `Waiting for ${a.name} to appear`,
      done: `Found at ${a.at}`,
      snag: agentSnagFor(
        mood === "missing" || mood === "denied" || mood === "old" ? mood : undefined,
        a.name, a.at,
      ),
      cta: "Next",
    },
  ]
  : [
    {
      kind: "note",
      title: `Connect will install ${a.name}.`,
      lines: [
        `${a.who} · version ${a.version}`,
        `Downloaded from ${a.source}`,
        `Connect runs: ${a.how}`,
        `It lands at ${a.at}`,
        `Checked against ${a.digest}`,
        mayLine(a.needs),
        a.gone,
      ],
      cta: "Install it",
    },
    {
      kind: "wait", title: "Installing",
      working: `Running ${a.how}`,
      done: `Installed at ${a.at}`,
      snag: agentSnagFor(
        mood === "denied" || mood === "unsigned" || mood === "missing" || mood === "old" ? mood : undefined,
        a.name, a.at,
      ),
      cta: "Next",
    },
  ]);

/* ---------------- what it may reach ---------------- */

/* This used to ask "which model should it use?" and take one answer, which
   quietly made Connect a switch rather than a door: everything else you had
   connected was invisible to the agent you had just attached. Connect gives an
   agent its own local endpoints, so every eligible route can be open at once.
   What it may reach and what it opens on are two different questions, and only
   the first one is about permission. */
export const accessSteps = (world: World, name: (v: Values) => string, mood?: AgentMood): FlowStep[] => {
  const models = listOf(world, "models");
  const conns = marksOf(world, "connections");
  const skills = marksOf(world, "skills");
  return [
    {
      id: "models", kind: "multi",
      title: (v) => `Which models may ${name(v)} reach?`,
      /* Everything is ticked, because an agent that may reach nothing is an
         agent that does nothing, and the admin who wants less opts into it. */
      options: asOptions(models, (m) => m.meta.split(" · ")[0] as string),
      /* An agent that may reach no model is an agent that cannot answer, and
         this used to finish as Ready anyway. One is the floor. */
      least: 1,
      needs: "Pick at least one model, or this harness will have nothing to think with.",
      cta: "Next",
      /* Only asked when there is something to ask. One allowed model is the
         model it uses by definition, and offering a choice of one and then
         saving "It chooses" was the flow disagreeing with its own answer. */
      then: (picked) => (picked.length > 1 ? [{
        id: "first", kind: "pick",
        title: "Which one should it use?",
        options: [
          ...asOptions(models.filter((m) => picked.includes(m.name)), "Allowed"),
          { name: "Let it choose", icon: "models", note: "No default", none: true },
        ],
      }] : []),
    },
    {
      id: "tools", kind: "multi",
      title: (v) => `Which connections may ${name(v)} reach?`,
      /* A connection nobody has added yet cannot be reached by anything, so it
         is shown and cannot be ticked. It used to arrive ticked like the rest,
         and the setup check then reported tool access as verified over a
         connection that does not exist. */
      options: [
        ...asOptions(conns.filter((c) => !c.idle), "Ready"),
        ...asOptions(conns.filter((c) => c.idle), "Add it first").map((o) => ({ ...o, shut: true })),
      ],
      cta: "Next",
      /* The check is written from the answer rather than standing ahead of it,
         because a list of promises has to be the promises actually made. */
      then: (picked) => [
        {
          kind: "note",
          title: "These skills come with it.",
          lines: skills.length
            ? [...skills.map((s) => s.name), "A skill can reach nothing this harness was not already allowed"]
            : ["No skills are enabled yet", "Anything you enable later is offered to it without asking again"],
          cta: "Set it up",
        },
        {
          kind: "wait", title: "Setting it up",
          working: (v) => `Writing the config for ${name(v)}`,
          done: "Ready.",
          list: [
            "Harness found",
            "Settings written",
            "Model access checked",
            picked.length ? "Tool access checked" : "No connections to check",
            "Skills found",
            "Ready",
          ],
          snag: (v) => agentSnagFor(
            mood === "no-model" || mood === "no-tool" || mood === "clash" ? mood : undefined,
            name(v),
          ),
          cta: "Done",
        },
      ],
    },
  ];
};

/* ---------------- the whole line of questions ---------------- */

/* Pointing Connect at a program means reading a real path on a real disk, and
   a browser can do neither. A text box asking for one would take an answer
   Connect cannot check and cannot use. */
const NEEDS_DESKTOP: FlowStep = {
  kind: "note", title: "Pointing Connect at a program needs Connect Desktop.",
  lines: [
    "A browser cannot see the programs on this Mac",
    "The harnesses above are the ones Connect knows how to fetch itself",
    "Connect Desktop can attach anything already installed here",
  ],
  cta: "Close",
};

export const attachAgentFlow = (world: World, mood?: AgentMood, limited?: boolean): Flow => {
  const named = (v: Record<string, any>): string => (v.agent?.other
    ? (String(v.path || "").split("/").filter(Boolean).pop() || "the harness")
    : String(v.agent?.name ?? "the harness"));
  return {
    title: "Attach a harness",
    steps: [
      {
        id: "agent", kind: "pick",
        title: "Which harness should Connect look after?",
        options: [
          /* Everything on this page that is not being driven yet, said in the
             word that fits what it is: one that is here wants attaching, one
             that is not wants fetching first. This used to say "Install" for
             both, which offered to download a program already on the Mac. */
          ...marksOf(world, "agents").filter((a) => a.idle).map((a) => ({
            name: a.name, logo: a.logo, mark: a.mark, letters: a.letters, icon: a.icon,
            note: onThisMac(a) ? "On this Mac" : "Install",
            get: onThisMac(a) ? undefined : factsFor(a.name),
          })),
          ...agentsToGet(world).map(agentOption),
          {
            name: "Something else on this Mac", icon: "agents", other: true,
            note: limited ? "Needs Connect Desktop" : "Point Connect at it",
          },
        ],
        /* Picking writes the whole rest of the line, including the questions
           about access, because a browser walking into the path question has
           nowhere to go and must be able to stop here. */
        then: (a) => (a.other
          ? (limited ? [NEEDS_DESKTOP] : [
            { id: "path", kind: "field" as const, title: "Where is it?", label: "Path", placeholder: "/opt/homebrew/bin/", cta: "Next" },
            ...accessSteps(world, named, mood),
          ])
          : [...(a.get ? getSteps(a.get, mood) : []), ...accessSteps(world, named, mood)]),
      },
    ],
    /* Nothing was asked about access, so nothing was answered and nothing is
       written. This is the browser reading why it cannot do this. */
    end: (w, v) => (v.models ? settleAgent(w, v, named(v), arrivalOf(v)) : { world: w, land: null }),
  };
};

/** An agent that is here and detached. Nothing is fetched: Connect asks what
 *  it may reach and starts driving it again. */
export const attachHeldFlow = (world: World, thing: Thing, mood?: AgentMood): Flow => ({
  title: `Attach ${thing.name}`,
  land: thing.name,
  steps: accessSteps(world, () => thing.name, mood),
  /* Attaching one that is already here. Connect did not fetch it, whatever
     facts it happens to hold about the name, so the arrival says so. */
  end: (w, v) => settleAgent(w, { ...v, agent: { name: thing.name } }, thing.name, "attach-existing"),
});

/** A not installed agent already on the page, fetched and set up without being
 *  chosen again. The row that started it is the answer to the first question,
 *  so asking it would be Connect not reading its own screen. */
export const installAgentFlow = (world: World, thing: Thing, mood?: AgentMood): Flow => {
  const facts = factsFor(thing.name);
  return {
    title: `Install ${thing.name}`,
    land: thing.name,
    steps: [
      ...(facts ? getSteps(facts, mood) : []),
      ...accessSteps(world, () => thing.name, mood),
    ],
    end: (w, v) => settleAgent(w, { ...v, agent: { name: thing.name, get: facts } }, thing.name, "install-known"),
  };
};

/** How an agent got here. Fetching one and adopting one that was already on
 *  the Mac are two different deeds, and they used to end in the same line:
 *  attaching something you installed yourself rewrote "Installed by" to
 *  Connect, which is how Connect ends up offering to uninstall software it
 *  never put there. The deed is passed in rather than guessed from whether
 *  facts happen to exist for the name. */
export type Arrival =
  /** Connect fetched it, from facts it ships. */
  | "install-known"
  /** It was already on this Mac. Connect starts driving it and nothing else. */
  | "attach-existing"
  /** Somebody pointed Connect at a path. Connect knows nothing else about it. */
  | "attach-custom";

/** Which of the three this run was, read off the answers rather than off the
 *  world, because the answers are what just happened. */
export const arrivalOf = (v: Values): Arrival =>
  (v.agent?.other ? "attach-custom" : v.agent?.get ? "install-known" : "attach-existing");

/* What every way into an agent ends with: the lines the panel will read. It is
   one function because there are three doors onto it now, and three copies of
   this would be three chances for the page to disagree with itself. */
export const settleAgent = (
  w: World, v: Values, name: string, how: Arrival,
): { world: World; land: string } => {
  const models = listOf(w, "models");
  /* Only the connections that were on offer count towards the summary. One
     nobody has added yet was never a box you could tick, so counting it would
     make every honest answer read as a partial one. */
  const conns = marksOf(w, "connections").filter((c) => !c.idle);
  const reach = modelSummary(v.models || [], models);
  const tools = pickSummary(v.tools || [], conns, "connection");
  /* One allowed model is the one it uses. Asking would be a choice of one,
     and not asking used to save "It chooses" over an agent with nothing else
     to choose. */
  const only = (v.models || []).length === 1 ? String(v.models[0]) : null;
  const first = v.first && !v.first.none ? v.first.name : only ?? "It chooses";
  const facts = v.agent.get as Agent | undefined;
  const at = facts ? facts.at : v.path;
  const held = findThing(w, "agents", name);
  /* A pane is certified per Connect, per host and per agent version. Connect
     knows that for the agents it ships facts about. An executable somebody
     pointed it at by path is not one of those, whatever it turns out to be,
     so it attaches and works and has no pane. */
  const pane: AgentPane = how === "attach-custom" || !factsFor(name) ? "unavailable" : "certified";
  /* Who put it on the Mac. Connect may only offer to remove what it fetched
     itself, so this line is the one the Uninstall button is read from, and
     attaching must never write it. */
  const owner = how === "install-known" ? "Connect" : "You, outside Connect";
  const settled = {
    install: "Installed" as const, attach: "Attached" as const, pane,
    fresh: false, drift: false, warn: false,
    meta: "Attached · model and tool checks passed",
  };
  if (!held) {
    return {
      world: addTo(w, "agents", anAgent({
        name, icon: "agents", ...settled,
        ...(v.agent.logo ? { logo: v.agent.logo } : {}),
        ...(v.agent.mark ? { mark: v.agent.mark } : {}),
        ...(v.agent.letters ? { letters: v.agent.letters } : {}),
        fields: [
          ["Version", facts ? facts.version : "Unknown"],
          ["Comes from", facts ? `${facts.who} · ${facts.source}` : "You pointed Connect at it"],
          ["Installed by", owner],
          ["Found at", at],
          ["Model access", reach, "Change"],
          ["Model", first, "Change"],
          ["Tool access", tools, "Change"],
          ["Skills", skillLine(w)],
          ["Config", "Written and kept by Connect"],
          ["Harness Orchestration Pane", paneLine({ pane, install: "Installed" })],
          ["Last check", "Just now"],
          ["Update", "Up to date"],
        ],
      })),
      land: name,
    };
  }
  /* One that was already on the page keeps its own lines and has the ones
     this flow just answered written over. A row that was Not installed a
     moment ago must stop saying so everywhere at once. */
  let next = setAgent(w, name, settled);
  /* Only a fetch may rewrite where the program came from. Attaching one that
     was already here changes what Connect does, not who put it on the disk. */
  if (how === "install-known" && facts) {
    next = setFieldIn(next, "agents", name, "Version", facts.version);
    next = setFieldIn(next, "agents", name, "Installed by", "Connect");
    next = renameFieldIn(next, "agents", name, "Would land at", "Found at", String(at));
    next = setFieldIn(next, "agents", name, "Found at", String(at));
  }
  next = setFieldIn(next, "agents", name, "Model access", reach, "Change");
  /* A not installed agent never carried this line, because it had nothing to
     open on. It gets one here, under the access that decides it. */
  next = putFieldIn(next, "agents", name, "Model", first, "Change", "Model access");
  next = setFieldIn(next, "agents", name, "Tool access", tools, "Change");
  next = setFieldIn(next, "agents", name, "Skills", skillLine(next));
  next = setFieldIn(next, "agents", name, "Config", "Written and kept by Connect");
  next = putFieldIn(next, "agents", name, "Harness Orchestration Pane",
    paneLine({ pane, install: "Installed" }), null, "Config");
  next = setFieldIn(next, "agents", name, "Last check", "Just now");
  next = setFieldIn(next, "agents", name, "Update", "Up to date");
  return { world: next, land: name };
};
