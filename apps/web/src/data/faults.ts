import type { Thing } from "./types";
import { THIS_MAC } from "./platform";

/* What went wrong, held apart from where the connection stands.
 *
 * Five words say where it stands. None of them says how it got there, and the
 * repair follows the how: a pass that ran out and a provider that is not
 * answering both read as Needs attention, and the button that fixes the first
 * spends a browser window achieving nothing against the second.
 *
 * Two of these take nothing away. A sign in that came back twice and a picture
 * that failed to arrive are notes, not faults, and they say so here rather
 * than leaving each screen to decide. A connection with no picture works. */

export type FaultKind =
  | "expired" | "reduced" | "thin" | "place" | "twice" | "outage"
  | "schema" | "vault" | "command" | "callback" | "daemon" | "face";

/** What the repair is, which is not always signing in again. */
export type Fix = "sign" | "key" | "place" | "path" | "again" | "none";

export interface Fault {
  /** What happened, in the words a person would use. */
  said: string;
  /** What the service or the machine said. Folded away, never the only text. */
  tech?: string;
  /** What the button says. Empty where there is nothing to press. */
  word: string;
  fix: Fix;
  /** What is true while it is like this. */
  lines: string[];
  /** Whether agents may still use it. Something that took nothing away must
   *  not be dressed as a failure, or the word stops meaning anything. */
  works?: boolean;
  /** How a check ends, for the faults where checking again is the repair.
   *  Written down rather than assumed, because two of these end in an answer
   *  Connect does not like and has to report anyway. */
  after?: { done: string; ready?: boolean };
}

export const FAULTS: Record<FaultKind, Fault> = {
  expired: {
    said: "The pass ran out. It was issued for a fixed time and reached the end of it.",
    tech: "POST /token · 400 · {\"error\":\"invalid_grant\"}",
    word: "Sign in again",
    fix: "sign",
    lines: [
      "Nothing has been using it since it stopped working.",
      "Signing in again is the whole of the repair. The label, the alias and the harness access all stay as they are.",
    ],
  },

  reduced: {
    said: "The provider kept the connection and narrowed it. Some of what it was granted has been taken back.",
    tech: "GET /oauth/introspect · 200 · scope=\"read issues:read\"",
    word: "Ask for them again",
    fix: "sign",
    works: true,
    lines: [
      "Reading still works. Writing does not, so a harness asking to change something is refused rather than left to fail halfway.",
      "Connect did not do this and cannot undo it. The next sign in asks for what went.",
      "Whoever administers the workspace may have set a rule that takes them away again.",
    ],
  },

  thin: {
    said: "A skill asked for something this connection was never granted.",
    word: "Ask for it",
    fix: "sign",
    works: true,
    lines: [
      "Everything it already does still works. This is one permission short, not a broken connection.",
      "The permission is granted on the provider's own screen. Connect cannot add it from here.",
      "Leave it and nothing changes. The skill goes on saying it needs this.",
    ],
  },

  place: {
    said: "This connection was set up against the wrong workspace.",
    tech: "GET /viewer · 200 · organization=\"Enclavis Labs\"",
    word: "Choose the workspace",
    fix: "place",
    lines: [
      "A connection holds one workspace. Changing it changes which one every harness using this connection can read.",
      "What it can do is read again afterwards, because a different workspace is a different list.",
      "The account stays the same. Only the workspace moves.",
    ],
  },

  twice: {
    said: "The sign in came back twice. Connect kept the first pass and threw the second away.",
    tech: "GET /callback · 409 · state already spent",
    word: "",
    fix: "none",
    works: true,
    lines: [
      "One pass is held, not two. Nothing was made twice and there is nothing to undo.",
      "A second tab finishing the same sign in is the usual cause.",
      "The provider may list one grant or two on its own page. That is its record, not this one.",
    ],
  },

  outage: {
    said: "The service is not answering. This is happening on their side.",
    tech: "GET /v1/users/me · 503 · service unavailable",
    word: "Try it again",
    fix: "again",
    after: { done: "Still not answering. Nothing changed here, and the pass is still whole." },
    lines: [
      "The pass is untouched. Nothing was revoked and nothing needs signing in again.",
      "Harnesses asking for it are told it is unavailable, rather than handed something that will fail halfway.",
      "It comes back on its own when the service does.",
    ],
  },

  schema: {
    said: "The credentials work. The list of what it can do would not read.",
    tech: "GET /openapi.json · 200 · unexpected token < at position 0",
    word: "Check it again",
    fix: "again",
    after: { done: "It read this time. Its actions are known, so it is ready.", ready: true },
    lines: [
      "Connect will not guess a list of actions, so nothing may call it yet.",
      "Signing in again will not help. This is the description of the service, not the way in.",
    ],
  },

  vault: {
    said: "The 1Password item this connection reads is not there any more.",
    tech: "op://Private/Sentry/credential · item not found",
    word: "Point at an item",
    fix: "path",
    lines: [
      "Connect holds a reference, not a copy. When the item goes, so does the way in.",
      "Unlock 1Password and check again, or point this connection at a different item.",
      "Nothing was sent anywhere. A reference is all Connect ever had.",
    ],
  },

  command: {
    said: "The command this connection runs is not where it was.",
    tech: "exec /opt/homebrew/bin/pgmcp · ENOENT",
    word: "Point at the command",
    fix: "path",
    lines: [
      `It runs on ${THIS_MAC} as you, so an upgrade that moves the file is enough to stop it.`,
      "Connect will not go looking for a program of the same name elsewhere. Which file runs is yours to say.",
    ],
  },

  callback: {
    said: "The browser never came back, so the sign in did not finish.",
    word: "Start again",
    fix: "sign",
    lines: [
      "No pass is held, so there is nothing half done to tidy up.",
      "The provider may still show a grant on its own page. Connect cannot see that and will not say either way.",
    ],
  },

  daemon: {
    said: `Connect asked the helper on ${THIS_MAC} to do it and never heard back, so it does not know whether it worked.`,
    tech: "unix:///Users/owner/.connect/connect.sock · no answer in 30s",
    word: "Check it again",
    fix: "again",
    after: { done: "The helper answered. The pass was written the first time, so nothing was done twice.", ready: true },
    lines: [
      "This is unknown, not failed. Saying either would be Connect deciding something it did not see.",
      "Checking reads the real state rather than asking for the same thing again.",
    ],
  },

  face: {
    said: "The picture would not load.",
    tech: "GET https://lh3.googleusercontent.com/… · 404",
    word: "",
    fix: "none",
    works: true,
    lines: [
      "The connection works and its state is unchanged. A picture is decoration and is never allowed to be a state.",
      "Connect will not ask for your address book to find another one.",
    ],
  },
};

/** The fault a connection is carrying, where it is carrying one. */
export const faultOf = (thing: Thing): Fault | null => {
  const kind = thing.link?.fault;
  return kind ? FAULTS[kind] : null;
};

/** What a fault says, preferring what the seed wrote over the table. */
export const hurtOf = (thing: Thing): string | undefined =>
  thing.link?.hurt ?? faultOf(thing)?.said;

export const techOf = (thing: Thing): string | undefined =>
  thing.link?.tech ?? faultOf(thing)?.tech;
