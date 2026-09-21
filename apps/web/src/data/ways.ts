import { SECTIONS } from "./sections";
import { SECTION_KEYS } from "./types";
import type { Call, SectionKey, Spot, Thing } from "./types";
import { recordFor, type UsageMood } from "./usage";

/* Every list in the app can put a face on a name it was only ever told as a
   word, because the sections already know which mark that name wears. */
const LOGOS: Record<string, string> = {};
SECTION_KEYS.forEach((k) => {
  const s = SECTIONS[k];
  [...s.marks, ...(s.rows || [])].forEach((t) => { if (t.logo) LOGOS[t.name] = t.logo; });
});

export const faceOf = (name: string, icon?: string) => ({ name, logo: LOGOS[name], icon });

/** One column of the call log, and the word the page uses for it. */
export interface Reading {
  label: string;
  /** The field of a call this reading reads down. */
  of?: keyof Call;
  /** What a picked row turns out to be, when you follow it. */
  kind?: string;
  icon?: string;
  tools?: boolean;
  door?: boolean;
  fail?: boolean;
}

/* Every kind of thing is explained by the other kinds it touched. A reading is
   one column of the call log, so the same list answers each of them and the
   page gets a switch instead of a second chart. */
const MODELS_WAY: Reading = { label: "Models", of: "model", kind: "model", icon: "models" };
const AGENTS_WAY: Reading = { label: "Agents", of: "agent", kind: "agent", icon: "agents" };
const CONN_WAY: Reading = { label: "Connections", of: "conn", kind: "conn", icon: "connections" };
/* A connection is a door. A tool is the thing asked through it. Some tools come
   through no door at all: the agent carries them. Both are shown wherever the
   question is what an agent reached for, because both are what it reached for.
   Where the question is about the doors, only what went through a door counts. */
/* A tool row can lead back to the Connection it went through or to the agent
   that carries it. It is never itself a Connection, so its kind is left to the
   row that knows which of the two it was. */
const TOOLS_WAY: Reading = { label: "Tools", tools: true, icon: "connections" };
const DOOR_TOOLS_WAY: Reading = { ...TOOLS_WAY, door: true };
const FAIL_WAY: Reading = { label: "Errors", fail: true, icon: "warn" };

export const SPLIT: Record<string, Reading[]> = {
  provider: [MODELS_WAY, AGENTS_WAY, TOOLS_WAY],
  agent: [MODELS_WAY, CONN_WAY, TOOLS_WAY],
  model: [AGENTS_WAY, CONN_WAY, TOOLS_WAY],
  conn: [DOOR_TOOLS_WAY, AGENTS_WAY, MODELS_WAY],
  /* A day is a slice of everything, so it answers every question but its own. */
  day: [AGENTS_WAY, MODELS_WAY, TOOLS_WAY],
};

/* The failure reading is offered only by something that has failed. */
export const waysFor = (base: Reading[], list: Call[]): Reading[] =>
  (list.some((c) => c.failed) ? [...base, FAIL_WAY] : base);

/* One thing on the canvas is one column in the call log. A connection is a
   tool, an agent is an agent, and under Models a mark is the place a model
   comes from while a row is the model itself. */
export const trailOf = (sectionKey: SectionKey, thing: Thing, mood?: UsageMood): { spot: Spot; ways: Reading[]; list: Call[] } => {
  /* A skill and a package are not a column of the call log. A skill is the way
     a job was done, and a package is where the pieces came from; the calls
     themselves were still made by an agent, through a model, out of a door. So
     these two have a history of nothing rather than a history that is guessed,
     and the panel says so in one line. */
  if (sectionKey === "skills" || sectionKey === "packages") {
    return { spot: { kind: sectionKey, name: thing.name }, ways: [], list: [] };
  }
  const kind = sectionKey === "connections" ? "conn"
    : sectionKey === "agents" ? "agent"
      : (thing.fields || []).some(([label]) => label === "Comes from") ? "model" : "provider";
  const of = ({ conn: "conn", agent: "agent", model: "model", provider: "from" } as const)[kind];
  return {
    spot: { kind, name: thing.name },
    ways: SPLIT[kind]!,
    /* Everything, not a window of it: the panel carries its own window
       switch and cannot widen a list that was already narrowed here. */
    list: recordFor(mood).filter((c) => c[of] === thing.name),
  };
};

/** One section of the canvas, read down one column of the call log. */
export interface Lens {
  key: SectionKey;
  title: string;
  of: keyof Call;
  kind: string;
  icon: string;
  /** The other columns the same list can be read down. */
  also: Reading[];
}

/* The usage page read down one column instead of all of them. There is a lens
   for every section that is a column of the call log: an agent made the call, a
   model answered it, a door carried the tools. Skills and packages have no lens
   because they made no call, and a lens with nothing behind it would be a lie
   told with an icon. */
export const LENSES: Lens[] = [
  {
    key: "models", title: "Models", of: "model", kind: "model", icon: "models",
    also: [{ label: "Providers", of: "from", kind: "provider", icon: "models" }, AGENTS_WAY, TOOLS_WAY],
  },
  {
    key: "connections", title: "Connections", of: "conn", kind: "conn", icon: "connections",
    also: [DOOR_TOOLS_WAY, AGENTS_WAY, MODELS_WAY],
  },
  {
    key: "agents", title: "Coding agents", of: "agent", kind: "agent", icon: "agents",
    also: [MODELS_WAY, CONN_WAY, TOOLS_WAY],
  },
];

export const lensOf = (key: SectionKey): Lens | undefined => LENSES.find((l) => l.key === key);
