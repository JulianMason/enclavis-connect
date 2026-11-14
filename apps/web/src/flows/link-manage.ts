import { actsIn, countActs, shapeOf } from "../data/acts";
import { faultOf } from "../data/faults";
import { deedOf, freeAlias, HOUSE_OF, readyIf, scopesFor, serviceOf, titleOf } from "../data/links";
import { providerSetupFlow } from "./provider-setup";
import type { Signed } from "../data/links";
import type { Thing, World } from "../data/types";
import { findThing, linkIn } from "../data/world";
import { againStep, faultNote, pathStep, placeIn, placeStep } from "./link-repair";
import { connHand } from "./steps";
import type { Flow, FlowStep } from "./types";

/* Everything you can do to a connection after it exists.
 *
 * These were spread over the field flow, which asks a generic question about a
 * generic label, so a connection being signed into again wrote one line of
 * text and nothing else: the state stayed wrong, the last check stayed stale,
 * and the row went on saying it needed attention. Each of these goes through
 * `linkIn`, which works the whole row out again from the link. */

/** The one thing to do to a connection in the state it is in. Empty where the
 *  page below is already everything there is to do. */
export const linkDeed = (thing: Thing): { word: string; flow: (world: World) => Flow } | null => {
  if (!thing.link) return null;
  if (thing.link.off) return { word: "Turn it back on", flow: (w) => pauseFlow(w, thing) };
  /* A provider that will not register Connect is waiting on an app of yours,
     and no amount of signing in again produces one. The deed leads to the
     registration, inside this journey, because that is what is actually
     missing. */
  if (thing.link.own && !thing.link.own.held) {
    return { word: deedOf(thing), flow: (w) => providerSetupFlow(w, thing) };
  }
  /* The fault decides, where there is one. Needs attention with a browser
     button on it is the same page for a pass that ran out, a workspace picked
     wrongly and a service that is simply down, and only the first of those is
     mended by signing in. */
  const fault = faultOf(thing);
  if (fault) {
    if (!fault.word) return null;
    return { word: fault.word, flow: () => repairFlow(thing) };
  }
  const word = deedOf(thing);
  if (!word) return null;
  return { word, flow: () => signInAgainFlow(thing) };
};

/** How many actions a connection is known to have, from whichever of the two
 *  places holds it: the list it carries, or the count its last read wrote
 *  down. Reading only the list made a repair that changed nothing but a file
 *  path report nought actions, and put a working connection back to Setup
 *  required on the strength of it. */
const opsOf = (thing: Thing): number => countActs(actsIn(thing)) || thing.link?.found || 0;

/* ---------------- mending, by what is actually wrong ---------------- */

/** The repair a fault asks for, which is only sometimes a sign in. */
export const repairFlow = (thing: Thing): Flow => {
  const fault = faultOf(thing);
  const service = serviceOf(thing);
  const link = thing.link;
  if (!fault) return signInAgainFlow(thing);

  if (fault.fix === "sign" || fault.fix === "key") return signInAgainFlow(thing);

  const head = `${titleOf(thing)} · ${fault.word.toLowerCase()}`;
  const ops = opsOf(thing);

  if (fault.fix === "place") {
    return {
      title: head,
      land: thing.name,
      steps: [
        faultNote(`Why ${titleOf(thing)} is reading the wrong things`, fault, "Choose the workspace"),
        ...placeStep(service, link?.place),
        {
          kind: "wait",
          title: "Checking",
          list: ["Moving it to the workspace you chose", "Reading what it can do there"],
          working: `Talking to ${service}`,
          done: (v) => `In ${placeIn(v)}. ${ops} actions found.`,
          cta: "Done",
        },
      ],
      end: (w, v) => ({
        world: linkIn(w, thing.name, {
          place: placeIn(v) ?? "", checked: "just now", found: ops,
          fault: undefined, hurt: undefined, tech: undefined,
        }, { state: readyIf(ops) }),
        land: thing.name,
      }),
    };
  }

  if (fault.fix === "path") {
    const local = link?.by === "own";
    return {
      title: head,
      land: thing.name,
      steps: [
        faultNote(`Why ${titleOf(thing)} stopped working`, fault, "Point at it"),
        ...pathStep(fault, local ? "Command" : "1Password item", thing.address),
        {
          kind: "wait",
          title: "Checking",
          list: [local ? "Running it once" : "Reading the item", "Reading what it can do"],
          working: local ? "Running it" : "Asking 1Password",
          done: `It answered. ${ops} actions found.`,
          cta: "Done",
        },
      ],
      end: (w, v) => ({
        world: linkIn(w, thing.name, {
          checked: "just now", found: ops,
          fault: undefined, hurt: undefined, tech: undefined,
        }, { state: readyIf(ops), address: String(v.path || thing.address || "") }),
        land: thing.name,
      }),
    };
  }

  if (fault.fix === "again") {
    /* What the read comes back with. The list it already holds if it holds
       one, and otherwise the same guess adding it fresh would have made,
       because that is what a first successful read produces. */
    const held = actsIn(thing);
    const read = !fault.after?.ready || held.length || ops ? held : shapeOf(service.toLowerCase());
    const got = countActs(read) || ops;
    const won = !!fault.after?.ready && got > 0;
    return {
      title: head,
      land: thing.name,
      steps: [
        faultNote(`Why ${titleOf(thing)} is not being used`, fault, fault.word),
        againStep(service, fault, !!fault.after?.ready && !won),
      ],
      /* A check that went badly writes nothing. Clearing the fault because
         somebody pressed the button is the page agreeing with the reader
         instead of with the service. */
      end: (w) => ({
        world: won
          ? linkIn(w, thing.name, {
            checked: "just now", found: got,
            fault: undefined, hurt: undefined, tech: undefined,
          }, { state: readyIf(got), ...(read.length ? { acts: read } : {}) })
          : linkIn(w, thing.name, { checked: "just now" }),
        land: thing.name,
      }),
    };
  }

  /* Nothing to press. A second callback and a picture that would not load are
     things to know, and the page says them rather than asking for a repair
     that would repair nothing. */
  return {
    title: head || `${titleOf(thing)} · what happened`,
    land: thing.name,
    steps: [faultNote(fault.said, fault, "Close")],
  };
};

/* ---------------- signing in again ---------------- */

/* One flow serves three doors into the same room: a connection that expired, a
 * connection that never finished setting up, and a connection somebody wants
 * to move to a different account. They were three, and the differences between
 * them were accidents of which button was pressed rather than facts about what
 * happens, which is how one of them could leave a row saying Ready over an
 * empty action list. */
export const signInAgainFlow = (thing: Thing): Flow => {
  const service = serviceOf(thing);
  const link = thing.link;
  const mail = link?.signed?.mail;
  const scopes = link?.scopes?.length ? link.scopes : scopesFor(service);
  const ops = opsOf(thing);
  /* What the read comes back with. Where it already holds a list, that list.
     Where it has been read before, the count it wrote down then. Where it is
     neither, this is its first read, and a first read finds what adding it
     fresh would have found. */
  const read = ops ? actsIn(thing) : shapeOf(service.toLowerCase());
  const got = ops || countActs(read);
  /* Who the provider hands back on a connection that has never held anybody.
     It is not asked for by address: there is no address to ask for yet, so
     whichever account the browser is already in is the one that comes back. */
  const fresh: Signed | undefined = !link?.signed && link?.by === "sign"
    ? { mail: "jay@enclavis.ai", name: "Jay Bason", house: HOUSE_OF[service] ?? service.split(" ")[0]!, from: `${service}, on the profile call right after you signed in` }
    : undefined;
  /* The account the provider will hand back, where it is not this one. */
  const stray = link?.back && link.back !== link.signed?.mail ? link.back : null;
  const fault = faultOf(thing);

  const steps: FlowStep[] = [];

  /* Why it is being asked, where there is a reason. A sign in screen that
     arrives with no explanation reads as Connect having lost something, and
     the reader has no way to tell that from the provider having withdrawn
     it. */
  if (fault) {
    steps.push(faultNote(
      fault.works ? `What ${titleOf(thing)} may no longer do` : `Why ${titleOf(thing)} stopped working`,
      fault, fault.word,
    ));
  } else if (link?.hurt) {
    steps.push({
      kind: "note",
      title: `Why ${titleOf(thing)} stopped working`,
      lines: [
        link.hurt,
        "Nothing has been using it since. Signing in again is the whole of the repair.",
        ...(mail ? [`It will ask for ${mail}. Sign in as anybody else and this becomes a different connection.`] : []),
      ],
      ...(link.tech ? { more: [link.tech], moreWord: "What the service said" } : {}),
      cta: "Sign in again",
    });
  }

  if (link?.by === "key") {
    steps.push({
      id: "key", kind: "field",
      title: link.checked ? `Paste a new ${service} key` : `Paste your ${service} key`,
      label: "Key", secret: true, cta: "Check it",
    });
  } else {
    steps.push(connHand(
      { ...thing, name: service },
      got,
      /* Asked for one account, told about whichever one came back. Naming the
         wanted account on the way in as well is how a screen can report a
         repair that did not happen. */
      { want: mail, got: stray ?? mail ?? fresh?.mail },
    ));
    /* The account that came back, against the account this connection is.
       A provider hands back whichever account the browser was already signed
       into, so the wrong one is not an unusual mistake: it is the default
       outcome of having two tabs open. Saying nothing here is how a Work
       connection quietly becomes a Personal one under the Work label. */
    if (mail && stray) {
      steps.push({
        kind: "note",
        title: "That is a different account",
        lines: [
          `${service} handed back ${stray}. This connection is ${mail}.`,
          "Nothing has been written. Signing in as somebody else cannot repair this connection: it would leave one account's pass under another account's name.",
          `${mail} is still what this connection is, and it still needs signing in as ${mail}.`,
          `To use ${stray} as well, add it from the heading above the list. It becomes its own connection, with its own pass and its own permissions.`,
        ],
        cta: "Leave this one alone",
      });
    } else if (mail) {
      steps.push({
        kind: "note",
        title: "Check the account",
        lines: [
          `${service} handed back ${mail}.`,
          "That is the same account this connection has always been, so nothing else changes.",
          "If it is not the account you meant, close this and sign out of the other one first.",
        ],
        cta: "That is the right one",
      });
    }
  }

  if (!stray) {
    steps.push({
      kind: "wait",
      title: "Checking",
      list: ["Checking the credentials", "Reading what it can do", "Writing it down"],
      working: `Talking to ${service}`,
      done: `Ready. ${got} actions found.`,
      cta: "Done",
    });
  }

  return {
    title: `${titleOf(thing)} · ${(fault?.word || deedOf(thing)).toLowerCase() || "sign in again"}`,
    land: thing.name,
    steps,
    /* Ready is written here and only here, and only against a number. The old
       version wrote a line of text saying it had been authorised, which is a
       claim about a side effect rather than a report of one. */
    end: (w) => ({
      world: stray
        ? w
        : linkIn(w, thing.name, {
          checked: "just now",
          found: got,
          scopes,
          ...(fresh ? { signed: fresh } : {}),
          fault: undefined,
          hurt: undefined,
          tech: undefined,
        }, { state: readyIf(got), ...(read.length ? { acts: read } : {}) }),
      land: thing.name,
    }),
  };
};

/* ---------------- switching it off, and back on ---------------- */

/** Off, without giving anything back. A connection nobody may use for a
 *  fortnight is not a connection to disconnect and set up again, and treating
 *  the two as one answer is what makes people leave live credentials in place
 *  rather than face the rebuild. */
export const pauseFlow = (world: World, thing: Thing): Flow => {
  const off = !!thing.link?.off;
  const found = findThing(world, "connections", thing.name)?.link?.found;
  const steps: FlowStep[] = [{
    kind: "note",
    title: off ? `Turn ${titleOf(thing)} back on?` : `Pause ${titleOf(thing)}?`,
    lines: off
      ? [
        "Every harness that could use it before can use it again.",
        "Connect will check the credentials still work before it says Ready.",
      ]
      : [
        "No harness will be able to use it, starting now.",
        "The pass stays where it is. Nothing is handed back and nothing is revoked.",
        "Turning it on again takes one press and no signing in.",
      ],
    cta: off ? "Turn it on" : "Pause it",
  }];
  /* Only on the way back. Pausing takes nothing away, so there is nothing to
     check: the fortnight it sat paused is exactly when a pass could have
     expired, and the row would have carried the word it had before. */
  if (off) {
    steps.push({
      kind: "wait",
      title: "Checking",
      list: ["Checking the credentials", "Reading what it can do"],
      working: `Talking to ${serviceOf(thing)}`,
      done: found
        ? `Ready. ${found} actions found.`
        : "The credentials work. Nothing it can do came back, so it is not ready.",
      cta: "Done",
    });
  }
  return {
    title: `${titleOf(thing)} · ${off ? "turn it back on" : "pause it"}`,
    land: thing.name,
    steps,
    end: (w) => ({
      world: linkIn(
        w, thing.name,
        off ? { off: false, checked: "just now" } : { off: true },
        off ? { state: readyIf(found) } : {},
      ),
      land: thing.name,
    }),
  };
};

/* ---------------- the two names ---------------- */

/* A label and an alias are two different names for two different readers, and
 * one box used to serve both. The label is what you read on the page. The
 * alias is what an agent is told to call it, which means prompts are written
 * against it, which means renaming it can break something. Asking for them
 * together would hide that. */

export const labelFlow = (thing: Thing): Flow => ({
  title: `${titleOf(thing)} · your label`,
  land: thing.name,
  steps: [{
    id: "label", kind: "field",
    title: `What should this ${serviceOf(thing)} connection be called?`,
    label: "Label",
    value: thing.link?.label ?? "",
    placeholder: serviceOf(thing),
    note: "Yours alone. The provider never sees it, and no harness is told about it. Empty it to go back to the account.",
    mayBeBlank: true,
    cta: "Save",
  }],
  end: (w, v) => ({
    world: linkIn(w, thing.name, { label: String(v.label || "").trim() || undefined }),
    land: thing.name,
  }),
});

export const aliasFlow = (world: World, thing: Thing): Flow => {
  /* What emptying the box goes back to. It is worked out against every other
     connection, not from the service and the address alone, because two
     addresses whose local part is the same would otherwise be handed the same
     name. An agent told to use gmail-jay when two connections answer to it has
     been told nothing. */
  const spare = freeAlias(world.connections.marks.filter((t) => t !== thing), serviceOf(thing), thing.link?.signed?.mail);
  const now = thing.link?.alias || spare;
  return {
    title: `${titleOf(thing)} · what harnesses call it`,
    land: thing.name,
    steps: [{
      id: "alias", kind: "field",
      title: "What should harnesses call this connection?",
      label: "Harness name",
      value: now,
      placeholder: now,
      note: `Harnesses see this name and prompts are written against it. Changing it can break a prompt that used the old one. Empty it to go back to ${spare}.`,
      mayBeBlank: true,
      cta: "Save",
    }],
    end: (w, v) => ({
      world: linkIn(w, thing.name, { alias: String(v.alias || "").trim() || spare }),
      land: thing.name,
    }),
  };
};
