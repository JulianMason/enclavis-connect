import { actsIn, countActs } from "../data/acts";
import { HOUSE_OF, readyIf, scopeLine, scopesFor, serviceOf, titleOf } from "../data/links";
import { canRegister } from "../data/registration";
import type { ClientNeed } from "../data/registration";
import type { Thing, World } from "../data/types";
import { linkIn, marksOf } from "../data/world";
import { connHand } from "./steps";
import type { Flow, FlowStep, Values } from "./types";

/* Registering an app of your own with a provider that will not register
   Connect.
 *
 * This is a step inside the ordinary Connection journey, not a page of its
 * own. It opens off the connection that needs it, it ends by signing that
 * connection in, and taking the registration away touches only the
 * connections that stand on it.
 *
 * Nothing here collects a client secret. There is no box for one, no screen
 * says one is held, and a provider that will accept nothing else is told to
 * the reader as unavailable rather than walked through a form whose answer
 * would be refused at the door. */

const ops = (thing: Thing): number => countActs(actsIn(thing)) || thing.link?.found || 0;

/** The refusal, for a provider Connect cannot register with at all.
 *
 *  It is one screen and it ends. Offering a client ID box under this would be
 *  the window taking an answer it already knows it cannot use. */
const cannot = (thing: Thing, need: ClientNeed): Flow => ({
  title: `${titleOf(thing)} · unavailable`,
  steps: [{
    kind: "note",
    title: `Connect cannot sign in to ${need.service}`,
    lines: [
      need.why,
      "A client ID on its own is not enough here, so Connect does not offer a box for one.",
      `Nothing about ${need.service} is set up, and nothing is waiting on you.`,
      "Your other connections are unaffected.",
    ],
    more: [
      `${need.service} accepts only a confidential client, which proves itself with a secret held on a server.`,
      "Connect runs on your Mac and has no server, so it has nowhere to keep a secret a provider would trust.",
      "Connect holds no client secret for any provider, here or anywhere else.",
    ],
    moreWord: "Why a secret cannot be held",
    cta: "Close",
  }],
  land: thing.name,
});

/** What the provider wants, said before anything is typed.
 *
 *  The redirect address is on the face of the step rather than folded away.
 *  It is the one thing that has to be right to the character, and a person who
 *  gets it wrong finds out on the provider's page, in the provider's words,
 *  with nothing here to tell them what happened. */
const explainStep = (need: ClientNeed): FlowStep => ({
  kind: "note",
  title: `${need.service} needs an app of your own`,
  lines: [
    need.why,
    `Make one at ${need.where}, then paste this redirect address into it exactly as it reads:`,
    need.redirect,
    "Connect asks for a client ID and nothing else. It collects no client secret and holds none.",
  ],
  more: need.guide,
  moreWord: `What to do on ${need.service}'s own page`,
  cta: "I have made the app",
});

/** Only the boxes this provider's certified adapter reads. */
const fieldSteps = (need: ClientNeed): FlowStep[] =>
  need.fields.map((f) => ({
    kind: "field" as const,
    id: f.id,
    title: `Paste the ${f.label} ${need.service} gave you`,
    label: f.label,
    note: f.note,
    placeholder: f.placeholder,
    cta: "Check it",
  }));

const checkStep = (need: ClientNeed): FlowStep => ({
  kind: "wait",
  title: "Checking the registration",
  list: [
    `Asking ${need.service} whether this app exists`,
    "Checking the redirect address matches",
    "Writing it down",
  ],
  working: `Checking the app with ${need.service}`,
  done: `${need.service} knows this app. You can sign in now.`,
  cta: "Sign in",
});

/** The registration, then the ordinary sign in, in one line of steps.
 *
 *  The second half is the same handoff every other connection uses, built by
 *  the same helper, because a provider that made you register an app does not
 *  then get a second consent screen of its own. */
export const providerSetupFlow = (_world: World, thing: Thing): Flow => {
  const need = thing.link?.own?.need;
  if (!need) return { title: titleOf(thing), steps: [], land: thing.name };
  if (!canRegister(need)) return cannot(thing, need);

  const service = serviceOf(thing);
  const scopes = scopesFor(service);
  const found = ops(thing) || countActs(actsIn(thing));
  return {
    title: `${titleOf(thing)} · set up the app`,
    steps: [
      explainStep(need),
      ...fieldSteps(need),
      checkStep(need),
      {
        kind: "note",
        title: `What Connect will ask ${service} for`,
        lines: [
          ...scopes.map((s) => (s.writes ? `${s.said}, which changes things` : s.said)),
          "Nothing else. Connect asks for no address book and no contacts.",
        ],
        more: scopes.map((s) => `${s.scope} · ${s.said}`),
        moreWord: "The permissions as the provider names them",
        cta: "Continue",
      },
      connHand(
        { name: service, logo: thing.logo, mark: thing.mark, icon: thing.icon },
        found || "The",
      ),
      {
        kind: "note",
        title: "Ready to connect",
        lines: (v: Values) => [
          `${service}, through the app you registered`,
          `${need.fields[0]!.label} ${String(v[need.fields[0]!.id] ?? "")}. Connect holds no secret for it, because ${service} asked for none.`,
          scopes.length ? scopeLine(scopes) : "Its actions are read from the service itself",
          "Who may use it is on the connection's own page, where it always was.",
        ],
        cta: "Connect it",
      },
    ],
    land: thing.name,
    end: (w, v) => {
      const id = String(v[need.fields[0]!.id] ?? "");
      const held = { id, who: `your ${need.service} account`, made: "just now" };
      const acts = actsIn(thing);
      const count = countActs(acts) || found;
      return {
        world: linkIn(w, thing.name, {
          own: { need, held },
          checked: "just now",
          found: count,
          scopes,
          signed: {
            mail: "jay@enclavis.ai",
            name: "Jay Bason",
            house: HOUSE_OF[service] ?? service,
            from: `${service}, on the profile call right after you signed in`,
          },
        }, { state: readyIf(count) }),
        land: thing.name,
      };
    },
  };
};

/** Which connections stand on this registration. Only these, and they are
 *  named rather than counted: "2 connections" is a number somebody has to go
 *  and resolve before they can decide. */
export const standingOn = (world: World, thing: Thing): Thing[] => {
  const service = serviceOf(thing);
  return marksOf(world, "connections")
    .filter((c) => serviceOf(c) === service && !!c.link?.own?.held);
};

/** Taking the registration away. It affects the connections that depend on
 *  it and nothing else: no other service, and nothing Connect itself holds. */
export const dropClientFlow = (world: World, thing: Thing): Flow => {
  const need = thing.link?.own?.need;
  const rows = standingOn(world, thing);
  const service = need?.service ?? serviceOf(thing);
  return {
    title: `${titleOf(thing)} · remove the app`,
    steps: [{
      kind: "note",
      danger: true,
      title: `Remove the ${service} app?`,
      lines: [
        rows.length === 1
          ? `${rows[0]!.name} stops working until you register an app again.`
          : `These stop working until you register an app again: ${rows.map((r) => r.name).join(", ")}.`,
        "Whatever is signed in through that app is signed out with it. The app was how the sign in happened, so it cannot outlive it.",
        "Nothing else changes. Your other connections, your models and your harnesses are untouched.",
        `The app itself stays on ${service}. Removing it here only stops Connect using it.`,
      ],
      cta: "Remove it",
    }],
    land: thing.name,
    end: (w) => ({
      world: rows.reduce(
        (acc, row) => linkIn(
          acc, row.name,
          /* The identity goes with the app. A connection that still read
             "Signed in" over "Setup required" would be claiming a session
             granted by an app Connect no longer has. */
          { own: { need: row.link!.own!.need }, found: 0, checked: undefined, signed: undefined, place: undefined },
          { state: "Setup required" as const },
        ),
        w,
      ),
      land: thing.name,
    }),
  };
};
