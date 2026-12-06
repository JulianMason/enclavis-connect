import { say } from "../data/say-more";
import type { Place } from "../data/places";
import type { FlowStep, HandStep, Option, PickStep, Said, Values, WaitStep } from "./types";
import { THIS_MAC } from "../data/platform";

/** Anything that can wear a face: a place, a service, a thing on a page. */
export interface Faced {
  name: string;
  logo?: string | undefined;
  mark?: string | undefined;
  icon?: string | undefined;
}

export const checking = (what: Said<string>, done: Said<string>): WaitStep => ({
  kind: "wait", title: "Checking", working: say(what), done, cta: "Done",
});

export const keyStep = (p: { name: string }): FlowStep => ({
  id: "key", kind: "field", label: `${p.name} key`, placeholder: "sk", secret: true, cta: "Check the key",
});

/* ---------------- the handoff to your browser ---------------- */

/* Connect used to list what it was about to ask for, above a page that lists
   what it is about to ask for. Two consent screens, and the second one is the
   one that counts, because it is the provider's own and it is the one that
   grants. So this one says the name of the door, one line about what it costs
   you, and gets out of the way. */
export const handStep = (
  name: string,
  face: Faced | null,
  more: Partial<HandStep> = {},
): HandStep => ({
  kind: "hand", ask: name, face,
  head: `Sign in with ${name}`,
  not: "Your browser opens next. Connect never sees your password.",
  done: `Signed in to ${name}`,
  after: "Connect holds a pass, not your password. Take it back at any time.",
  ...more,
});

/* A subscription is a pass to models you already pay for. What it leaves alone
   is the part worth saying, because it is the part you would worry about. */
export const planHand = (p: Place): HandStep => handStep(p.name, p, {
  not: "Not your chats, your files or your settings. Connect never sees your password.",
});

/* What a connection may do is on its own page the moment it lands, so the
   handoff counts the actions and says no more. */
export const connHand = (
  w: Faced | string,
  ops: number | string,
  who: { want?: string | undefined; got?: string | undefined; back?: Option[] } = {},
): HandStep => {
  const name = typeof w === "string" ? w : w.name;
  const got = who.got ?? who.want;
  return handStep(name, typeof w === "string" ? null : w, {
    not: `${ops} actions, only from ${THIS_MAC}, only when a harness asks.`,
    ...(who.want ? { head: `Sign in with ${name} · ${who.want}` } : {}),
    ...(who.want ? {} : { not: `Choose the account on the ${name} page. Connect uses whichever one comes back. ${ops} actions, only from ${THIS_MAC}, only when a harness asks.` }),
    /* Which account came back is the provider's answer, not Connect's guess.
       Where the mock can show the provider's own chooser, the line is written
       from what was handed over; the two agree on a good day and are the whole
       of the question on a bad one. */
    ...(who.back?.length
      ? {
        id: "back",
        away: who.back,
        awaySay: `Choose an account on the ${name} page`,
        done: (v: Values) => `Signed in to ${name} as ${(v.back as Option | undefined)?.name ?? got ?? "your account"}`,
      }
      : got ? { done: `Signed in to ${name} as ${got}` } : {}),
  });
};

/* Some places sell the same models two ways: by the token against a key, or
   inside a subscription you already pay for. The two rows are the question,
   so nothing is written above them. */
export const wayStep = (p: Place): PickStep => ({
  id: "way", kind: "pick",
  options: [
    { name: `Sign in to ${p.plan}`, logo: p.logo, icon: p.icon, note: "Your subscription, no key", plan: true },
    ...(p.noKey ? [] : [{ name: "Use an API key", icon: "key", note: "Billed per token" }]),
  ],
  then: (w) => (w.plan ? [planHand(p)] : [keyStep(p)]),
});

/** A list of things on a page, worn as rows you can choose. */
export const asOptions = (
  list: Array<{ name: string; logo?: string; icon?: string }>,
  note: Said<string>,
): Option[] =>
  list.map((item) => ({ name: item.name, logo: item.logo, icon: item.icon, note: say(note, item) }));

/* Everything is said as "every", so the line never goes stale when the next
   one is added. A part is said as a count, because the count is the point. */
export const pickSummary = (
  chosen: readonly unknown[],
  all: readonly unknown[],
  word: "agent" | "connection",
): string =>
  chosen.length === all.length
    ? (word === "agent" ? "Every attached harness" : "Every connection")
    : `${chosen.length} of ${all.length} ${word === "agent" ? "harnesses" : "connections"}`;

/* A field name is a heading, so it keeps its capital. Inside a sentence it
   goes quiet, unless the name is a name in every sentence. */
export const inSentence = (label: string): string => (label === "API key" ? label : label.toLowerCase());
