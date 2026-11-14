import { aConnection, scopesFor } from "./links";
import { area, countActs } from "./acts";
import { model } from "./ways-in";
import type { Attend, Field, SignedState, Thing, World } from "./types";

/* The Enclavis Account, which Connect does not need.
 *
 * Everything on this Mac works with no account at all. Signing in adds models
 * Enclavis hosts, integrations Enclavis manages and somewhere other than this
 * Mac to run work. It unlocks nothing that was already working, and signing
 * out takes away only what it added.
 *
 * The hosted things are not a second inventory. They are rows in Models and
 * rows in Connections, beside the local ones, wearing one quiet word that says
 * who stands behind them. A "cloud models" page would mean two places to look
 * for a model, two access systems to keep in step, and one of them wrong. */

/** Every state the account can be in, including the ways signing in ends
 *  badly. `out`, `pending` and `in` are where it rests; the rest are what
 *  happened on the way. */
export type AccountMood =
  | "out" | "pending" | "in"
  /** You said no on the Enclavis page. */
  | "cancelled"
  /** The sign in page sat too long and stopped being valid. */
  | "expired"
  /** Connect could not hand you to a browser at all. */
  | "no-browser"
  /** Signed in once, and the account now needs authenticating again. */
  | "reauth"
  /** Signed in, and the hosted side is not answering. */
  | "hosted-down";

/** The label every hosted row wears. One word, one spelling, one place. */
export const HOST = "Enclavis";

/** Who you are, once the account is connected. Everything here came back from
 *  the Enclavis sign in. Nothing is typed, which is why the page may show it. */
export interface Who {
  name: string;
  mail: string;
  /** The picture, where one arrived. A missing one changes nothing else. */
  face?: string;
}

export const WHO: Who = { name: "Jay Bason", mail: "jay@enclavis.ai" };

/** Whether the hosted side can actually be reached. Expired and unavailable
 *  are different sentences and the same answer: nothing hosted runs, and
 *  nothing is quietly rerouted to something local instead. */
export const hostWell = (mood: AccountMood | undefined): boolean =>
  mood !== "reauth" && mood !== "hosted-down";

/** Why the hosted side is not answering, in one line, or nothing. */
export const hostWhy = (mood: AccountMood | undefined): string | null =>
  mood === "reauth"
    ? "Your Enclavis Account needs authenticating again. Nothing hosted will run until it is."
    : mood === "hosted-down"
      ? "Enclavis did not answer. Nothing hosted runs until it does, and Connect does not run that work anywhere else."
      : null;

/* ---------------- the hosted rows ---------------- */

const HOSTED_ACTS = [
  area("Search", ["Search the public web", "Read a page", "Read a page as text"]),
  area("Documents", ["Convert a document", "Read a document", "Summarise a document"]),
];

/** The place hosted models come from. It is a provider row like Anthropic or
 *  Ollama, so everything that already asks whether a model can answer asks
 *  this one the same way, and an account that needs signing in again makes
 *  every hosted model unavailable without a second rule anywhere. */
const place = (well: boolean): Thing => ({
  name: HOST,
  icon: "who",
  state: well ? "Ready" : "Needs attention",
  authority: HOST,
  meta: well ? "Your Enclavis Account · 3 models" : "Your Enclavis Account · unavailable",
  keys: null,
  fields: [
    ["Comes from", "Your Enclavis Account"],
    ["Credential", "The account, not a key. Nothing was written to this Mac"],
    ["Runs", "On Enclavis hosts, not on this Mac"],
    ["Models", "3 available", "Manage"],
    ["Harness access", "Every attached harness", "Change"],
  ] as Field[],
});

/** The five facts a hosted thing owes the reader, on top of whatever its own
 *  kind already says: who provides it, where it runs, what leaves this Mac to
 *  use it, who may reach for it, and whether it has a rule of its own. The
 *  last answer is always no, because there is one access system and this is
 *  not allowed a second. */
const hostedFacts = (sends: string): Field[] => [
  ["Provided by", `Your ${HOST} Account`],
  ["Runs", `On ${HOST} hosts, not on this Mac`],
  ["What leaves this Mac", sends],
  ["Approval", "Whatever its Harness access says. Nothing hosted carries a rule of its own"],
];

const hosted = (t: Thing, sends: string): Thing => ({
  ...t, icon: "who", authority: HOST,
  fields: [...(t.fields ?? []), ...hostedFacts(sends)],
});

const HOSTED_MODELS: Thing[] = [
  hosted(model("enclavis-reason-1", HOST, undefined, "400k tokens", "Included in your Enclavis Account"),
    "The prompt a harness sends it, and nothing else. Your files stay here unless a harness puts one in a prompt"),
  hosted(model("enclavis-code-1", HOST, undefined, "256k tokens", "Included in your Enclavis Account"),
    "The code a harness sends it. Nothing is read from this Mac on its own"),
  hosted(model("enclavis-embed-1", HOST, undefined, "8k tokens", "Included in your Enclavis Account", null),
    "The text a harness sends it to be indexed"),
];

/** One managed integration. It is a connection, in the Connections list, with
 *  the same permissions, the same agent access and the same way out as every
 *  other connection. What is different about it is who runs it, and that is
 *  the one word on the row. */
const hostedLink = (well: boolean): Thing => {
  const base = aConnection({
    service: "Enclavis Web",
    state: well ? "Ready" : "Needs attention",
    icon: "who",
    acts: HOSTED_ACTS,
    address: "Runs on Enclavis hosts",
    link: {
      by: "sign",
      checked: well ? "2 minutes ago" : "before the account expired",
      found: countActs(HOSTED_ACTS),
      scopes: scopesFor("Enclavis Web"),
      ...(well ? {} : { hurt: "The Enclavis Account this runs under needs authenticating again." }),
    },
  });
  return {
    ...base,
    authority: HOST,
    fields: [
      ...(base.fields ?? []),
      ...hostedFacts("The address or the document a harness asks about. Nothing is uploaded on its own"),
    ],
  };
};

/** Is this row one the account brought with it? Read off the row rather than
 *  from a list held somewhere else, so signing out cannot miss one. */
export const isHosted = (t: Thing): boolean => t.authority === HOST;

/** The hosted rows, added to the inventories that already exist. */
export const hostedIn = (world: World, well: boolean): World => {
  const clean = hostedOut(world);
  return {
    ...clean,
    models: {
      ...clean.models,
      marks: [...clean.models.marks, place(well)],
      rows: [...(clean.models.rows ?? []), ...HOSTED_MODELS],
    },
    connections: {
      ...clean.connections,
      marks: [...clean.connections.marks, hostedLink(well)],
    },
  };
};

/** Signing out takes away what signing in added, and nothing else. Local rows
 *  are not touched, not reordered and not rewritten: they are the same objects
 *  they were before. */
export const hostedOut = (world: World): World => ({
  ...world,
  models: {
    ...world.models,
    marks: world.models.marks.filter((t) => !isHosted(t)),
    rows: (world.models.rows ?? []).filter((t) => !isHosted(t)),
  },
  connections: {
    ...world.connections,
    marks: world.connections.marks.filter((t) => !isHosted(t)),
  },
});

/** What is hosted right now, for the pages that have to say how many. Counted
 *  off the world rather than off the seed, so a count can never claim
 *  something the list does not hold. */
export const hostedNow = (world: World): { models: Thing[]; links: Thing[] } => ({
  models: (world.models.rows ?? []).filter(isHosted),
  links: world.connections.marks.filter(isHosted),
});

/** The agents that would lose something if the account went away, and what
 *  each one loses. Named, never counted: "2 agents affected" is a number
 *  somebody has to go and resolve before they can decide anything. */
export const hostedFor = (world: World): Array<{ agent: string; lost: string[]; only: boolean }> => {
  const { models, links } = hostedNow(world);
  const hosted = [...models, ...links];
  const local = [...(world.models.rows ?? []).filter((t) => !isHosted(t) && t.offer)];
  return world.agents.marks
    .map((a) => {
      const may = (t: Thing) => t.offer === "all" || (Array.isArray(t.offer) && t.offer.includes(a.name));
      const lost = hosted.filter(may).map((t) => t.name);
      /* An agent that can still reach a local model keeps working. One that
         cannot is the case worth naming, because it stops. */
      const only = lost.length > 0 && !local.some(may);
      return { agent: a.name, lost, only };
    })
    .filter((r) => r.lost.length > 0);
};

/* ==================== where the account stands, live ====================
   A scenario names a mood. Pressing Sign in changes it, and the window has to
   follow, so the mood is state in the window and the scenario only sets it
   going. Everything else about signing in reads off this one word. */

/** What a scenario starts the account at. `signed` is the coarse fact the
 *  menu needs; `account` is the same fact with the failures in it. */
export const moodOf = (signed: SignedState, account?: AccountMood): AccountMood =>
  account ?? signed;

/** The coarse fact, back out of the fine one. Needing to sign in again is
 *  still being signed in: nothing was forgotten, the pass went stale. */
export const signedOf = (mood: AccountMood): SignedState =>
  mood === "in" || mood === "reauth" || mood === "hosted-down"
    ? "in"
    : mood === "pending" || mood === "no-browser"
      ? "pending"
      : "out";

/** Where pressing Sign in leaves the account. Signed out, it hands off to the
 *  browser. Waiting, a browser that swallowed the first handoff gets another,
 *  and coming back is what ends the wait. Signed in but stale, it is the same
 *  press for the same reason. One rule, so no screen has to hold a second. */
export const nextMood = (mood: AccountMood): AccountMood =>
  mood === "out" || mood === "cancelled" || mood === "expired" || mood === "reauth" ? "pending" : "in";

/** The account, where it wants the user. It stands with Connect's own faults
 *  rather than among the approvals, because nothing hosted can be approved
 *  while the account is not answering. */
export const accountWorry = (mood: AccountMood | undefined, world: World): Attend[] => {
  const why = hostWhy(mood);
  if (!why) return [];
  const stuck = hostedFor(world).filter((r) => r.only).map((r) => r.agent);
  const reauth = mood === "reauth";
  return [{
    id: "enclavis-account",
    title: reauth ? `Sign in again to use ${HOST} resources` : `${HOST} hosted resources are unavailable`,
    body: `${why} ${stuck.length
      ? `${stuck.join(" and ")} ${stuck.length > 1 ? "have" : "has"} nothing local to fall back on and will stop.`
      : "Every harness with a local model carries on unaffected."}`,
    level: reauth ? "Degraded" : "Blocked",
    act: reauth ? "Sign in again" : "Open the account",
    to: { open: "account" },
    self: true,
    icon: "who",
  }];
};
