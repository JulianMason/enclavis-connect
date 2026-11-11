import type { Fault } from "../data/faults";
import { WORKSPACES } from "../data/links";
import type { FlowStep, Values } from "./types";

/* The screens a repair is made of, one per kind of wrong.
 *
 * They live apart from the repair itself so that the flow can be read as what
 * it does in order, and so that adding a thirteenth kind of wrong is writing
 * down what it says rather than editing a chain of conditions. */

/** Why it stopped, said before anything asks for a password.
 *
 *  A sign in screen arriving with no reason reads as Connect having mislaid
 *  something, and the reader has no way to tell that from the provider having
 *  taken it back. Those call for different feelings and, sometimes, a word
 *  with whoever administers the workspace. */
export const faultNote = (title: string, fault: Fault, cta: string): FlowStep => ({
  kind: "note",
  title,
  lines: fault.lines,
  ...(fault.tech ? { more: [fault.tech], moreWord: "What the service said" } : {}),
  cta,
});

/** The workspace out of a pick's answer. A pick hands back the whole row, so
 *  every reader of it has to say which part of the row it meant. */
export const placeIn = (v: Values): string | undefined => {
  const p = v.place as { name?: string } | string | undefined;
  return typeof p === "string" ? p : p?.name;
};

/** Which workspace it holds. The account is not in question here, so it is not
 *  asked about: signing in again to change a workspace is three screens and a
 *  browser window to answer a question the provider already answered. */
export const placeStep = (service: string, now?: string): FlowStep[] => {
  const places = WORKSPACES[service];
  if (!places) return [];
  return [{
    id: "place", kind: "pick",
    title: `Which ${service} workspace should this connection use?`,
    options: places.map((p) => ({
      name: p,
      note: p === (now ?? places[0]) ? (now ? "The one it holds now" : "The one you were last in") : "You are a member of this one too",
      icon: "connections",
    })),
  }];
};

/** Where the thing it needs actually is, now that it has moved.
 *
 *  Connect will not go looking. A program of the same name in a different
 *  place is a different program, and a vault item that looks similar is
 *  somebody else's secret. */
export const pathStep = (fault: Fault, label: string, value?: string): FlowStep[] => [{
  id: "path", kind: "field",
  title: fault.word,
  label,
  ...(value ? { value } : {}),
  note: "Connect reads this each time it runs. It never copies what is behind it.",
  cta: "Check it",
}];

/** Checking again, and saying what came back even when that is nothing.
 *
 *  Two of the faults that end here end badly on purpose. A service that is
 *  down stays down, and the honest end of pressing Try again is that it is
 *  still down. A check that always ends in a green line is a check nobody can
 *  learn anything from. */
export const againStep = (service: string, fault: Fault, thin = false): FlowStep => ({
  kind: "wait",
  title: "Checking",
  list: ["Asking it again", "Reading what it can do"],
  working: `Talking to ${service}`,
  done: thin
    ? "It answered, and named nothing it can do. Nothing may use it yet."
    : fault.after?.done ?? "Checked.",
  cta: "Done",
});
