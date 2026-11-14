import { actsIn, countActs } from "../data/acts";
import { KINDS, MANUAL, doorIn } from "../data/catalogue";
import { SPEAKS, doorOf, doorWord, doorNote, doorsOf, signsIn, waysOf } from "../data/doors";
import type { Way } from "../data/doors";
import { aConnection, freeAlias, HOUSE_OF, linkKey, readyIf, scopeLine, scopesFor } from "../data/links";
import type { Link, Scope, Signed } from "../data/links";
import type { Row } from "../data/registry";
import { hostOf } from "../data/say-more";
import { DEFAULT_LIMIT, openIn, LIMIT_WORD } from "../data/access";
import { settleNeeds } from "../data/needs";
import { settleSkills } from "../data/skill-state";
import { commas } from "../data/say";
import type { Thing, World } from "../data/types";
import { tail } from "../data/ways-in";
import { placeIn, placeStep } from "./link-repair";
import { addTo, linkIn, marksOf } from "../data/world";
import { asOptions, connHand, pickSummary } from "./steps";
import type { Flow, FlowStep, Option, Values } from "./types";

/* The registry is 2,813 services, and the file carrying them is over half of
   everything this app ships. Nobody sees a row of it until they open the
   catalogue, so it is fetched when they do rather than when the window opens.

   The helpers below read it through `reg`, which is filled before any of them
   can run: they are only reachable from a flow, and the flow is only built
   after the load has finished. Reading it earlier is a fault in this file, not
   a state a person can reach, so it says so rather than returning something
   empty and letting a wrong count reach the screen. */
type Registry = typeof import("../data/registry");
let loaded: Registry | null = null;
const reg = (): Registry => {
  if (!loaded) throw new Error("the service registry was read before it was loaded");
  return loaded;
};

/* ---------------- what is about to be asked for ---------------- */

/* The permissions, before the browser opens rather than after.
 *
 * The handoff used to go straight to the provider, on the argument that the
 * provider's own consent screen is the one that grants. That is true and it is
 * not the whole of it: the provider's screen says "See and edit your Drive
 * files", it does not say which of those an agent here will actually be given,
 * and by then the reader is on somebody else's page with a blue button. This
 * says what Connect is about to ask for, in Connect's own words, while the
 * reader is still somewhere they can say no cheaply. */
const scopeStep = (w: { name: string }, scopes: Scope[]): FlowStep[] => {
  if (!scopes.length) {
    return [{
      kind: "note",
      title: `What Connect will ask ${w.name} for`,
      lines: [
        `Connect has no permission list written for ${w.name}, so it will not put one on this screen.`,
        `${w.name} will show you its own list on the next page. That list is the real one.`,
        "Connect asks for no address book and no contacts anywhere, including here.",
        "Whatever is granted will be written on this connection's page, in the provider's own words.",
      ],
      cta: "Continue",
    }];
  }
  const reads = scopes.filter((s) => !s.writes);
  const writes = scopes.filter((s) => s.writes);
  return [{
    kind: "note",
    title: `What Connect will ask ${w.name} for`,
    lines: [
      ...reads.map((s) => s.said),
      ...writes.map((s) => `${s.said}, which changes things`),
      "Nothing else. Connect asks for no address book and no contacts.",
    ],
    /* Somebody will want to check these against the provider's own screen,
       which is the only way to tell a description from a promise. */
    more: scopes.map((s) => `${s.scope} · ${s.said}`),
    moreWord: "The permissions as the provider names them",
    cta: "Continue",
  }];
};

/* ---------------- the workspace ---------------- */

/* Which workspace, asked here rather than assumed.
 *
 * One account may hold several, and the one a provider hands back by default
 * is whichever it saw last. A connection made into the wrong workspace looks
 * exactly like a connection made into the right one until an agent files an
 * issue in somebody else's project. */

/* ---------------- the way in ---------------- */

/* The way in, once the way of speaking is settled. An MCP server hands you to
   your browser, an API wants a token, and a command line tool is already on
   this Mac or is not. You are never made to know which; you are only ever
   asked for the one thing that way needs. */
const wayIn = (w: any, way: Way, mail?: string, world?: World): FlowStep[] => {
  if (way.own) {
    return [{
      id: "cmd", kind: "field", title: `Which command runs ${w.name}?`,
      label: "Command", placeholder: (w.dom || w.name).split(".")[0].toLowerCase(), cta: "Check it",
    }];
  }
  if (signsIn(w, way)) {
    return [
      ...scopeStep(w, scopesFor(w.name)),
      signHand(w, mail, world),
      ...placeStep(w.name),
    ];
  }
  return [
    ...scopeStep(w, scopesFor(w.name)),
    { id: "key", kind: "field", title: `Paste your ${w.name} key`, label: "Key", secret: true, cta: "Check it" },
    ...placeStep(w.name),
  ];
};

/* Which door this connection comes through. A service with one door is never
   asked; a service with two or three is asked once, in the words of the thing
   you are about to do. Nobody is made to pick a protocol they have never heard
   of to read their own email. */
const waysStep = (w: any, mail?: string, world?: World): FlowStep[] => {
  const doors = doorsOf(w);
  if (doors.length < 2) return wayIn(w, doors.length ? (doors[0] as { way: Way }).way : (SPEAKS[0] as Way), mail, world);
  const face = w.mark || w.logo || w.letters;
  return [{
    id: "speak", kind: "pick",
    title: `How should Connect get into ${w.name}?`,
    options: doors.map((d) => ({
      name: doorWord(w, d.door), way: d.way, note: doorNote(w, d.door),
      mark: d.door === "sign" ? w.mark : undefined,
      logo: d.door === "sign" ? w.logo : undefined,
      letters: d.door === "sign" ? w.letters : undefined,
      icon: d.door === "own" ? "engine" : d.door === "key" ? "key" : face ? undefined : "connections",
    })),
    then: (o) => wayIn(w, o.way, mail, world),
  }];
};

/** Everything the catalogue is: the rows, the shelves they stand on, what the
 *  search box says, and the row that belongs to no shelf. It is read in two
 *  places now, the Connections page and this flow, and they have to be the
 *  same catalogue or they are two. */
export interface Shop {
  options: Option[];
  shelves: Array<{ name: string; held: number }>;
  seat: string;
  tail: Option[];
}

export const shopFor = async (world: World, house?: string, mail?: string): Promise<Shop> => {
  loaded = await import("../data/registry");
  /* Which accounts you already hold each service under. It stays in the
     catalogue either way: a second account is a thing you add here. */
  const held = new Map<string, string[]>();
  for (const c of marksOf(world, "connections")) {
    const name = c.what || c.name;
    const mail = c.link?.signed?.mail;
    if (!mail) continue;
    held.set(name, [...(held.get(name) ?? []), mail]);
  }
  /* What is already running on this Mac comes first, because it is the one
     thing you can add without leaving the room. */
  const here = (house ? [] : marksOf(world, "connections").filter((c) => c.state === "Found on this Mac"))
    .map((c) => ({ ...c, here: true, note: "Found on this Mac, not connected yet" }));
  const rest = reg().EVERYTHING
    .filter((s: Row) => !house || HOUSE_OF[s.name] === house)
    .filter((s: Row) => !mail || !(held.get(s.name) ?? []).includes(mail))
    .map((s: Row) => {
      const got = held.get(s.name);
      return got
        ? { ...s, act: "Add another account", note: `Connected as ${got.join(" and ")}` }
        : s;
    })
    /* A service the registry carries no way into is still worth finding, and
       it is worth saying so on the row rather than opening a flow that ends
       in an apology. */
    .map((s: Row) => (doorsOf(s as any).length ? s : { ...s, none: true, note: "Connect has no way into this one yet" }));
  const open = [...here, ...rest] as unknown as Option[];
  return {
    options: open,
    shelves: reg().standsIn(open as any),
    seat: house ? `Search ${house} services` : `Search ${commas(open.length)} services`,
    tail: [MANUAL as unknown as Option],
  };
};

const MAILS = ["jay@enclavis.ai", "jay@personal.dev", "jay@bason.dev"];

const freeMail = (world: World, service: string): string => {
  const held = new Set(marksOf(world, "connections")
    .filter((c) => (c.what || c.name) === service)
    .map((c) => c.link?.signed?.mail));
  return MAILS.find((m) => !held.has(m)) ?? MAILS[0]!;
};

/** The live connection for one account on one service, if there is one. Live
 *  means it holds a way in: a row added and left waiting is a row to fill, not
 *  a row to refuse. */
const liveOn = (world: World, service: string, mail?: string): Thing | undefined =>
  mail
    ? marksOf(world, "connections").find(
      (t) => (t.what || t.name) === service && t.link?.signed?.mail === mail && !t.idle)
    : undefined;

/** The account the provider hands back. Asked for, or already known, or the
 *  first of yours that this service does not hold yet.
 *
 *  It used to end in a written-in "jay@enclavis.ai", which is how adding Gmail
 *  from the catalogue signed you in a second time as the account you were
 *  already signed in as. It also meant the handoff screen showed nothing while
 *  the row was written for somebody: two screens naming different accounts,
 *  one of them silently. */
const mailBack = (world: World, w: any, want?: string): string =>
  want ?? (typeof w.mail === "string" ? w.mail : freeMail(world, String(w.name)));

/** The one screen for an account you already have. It asks nothing, because
 *  there is nothing left to ask: the connection exists, it works, and a second
 *  identical row would only make the two of them impossible to tell apart. */
const heldNote = (w: any, mail: string, row: Thing): FlowStep => ({
  kind: "note",
  title: `${w.name} is already connected as ${mail}`,
  lines: [
    `You connected it ${row.link?.checked ?? "earlier"}, and it is ${String(row.state).toLowerCase()}.`,
    "Signing in again would make a second row saying the same thing, and nothing would be able to tell you which of them a harness had used.",
    "Its permissions, its harness access and its label are all on the connection you already have.",
  ],
  cta: "Open it",
  stop: row.name,
});

/** The accounts the provider's own page offers, as the mock can honestly show
 *  them. Connect does not choose here and never did: the person chooses, on
 *  the provider's page, and one of the rows they can choose is one they have
 *  already connected.
 *
 *  The mock used to hand back the first address nobody had used, which is the
 *  one return that needs arbitrating and the one return it could not produce. */
const backList = (world: World, w: any, want?: string): Option[] => {
  const service = String(w.name);
  return MAILS.map((m) => ({
    name: m,
    icon: "connections",
    note: liveOn(world, service, m)
      ? "Already connected here"
      : want === m ? "The one you asked for" : "Not connected here yet",
  })) as Option[];
};

/** The screen for a provider that hands back an account this Mac already
 *  holds. It is the duplicate refusal said out loud: which account came back,
 *  what happened to the pass it came with, what was kept, and what the count
 *  did. Silently landing on the existing row did all four correctly and told
 *  the reader none of them, which reads as a sign in that went nowhere. */
const sameNote = (world: World, w: any, mail: string, row: Thing): FlowStep => ({
  kind: "note",
  title: `${w.name} returned ${mail}, which is already connected`,
  lines: [
    `You connected ${w.name} as ${mail} ${row.link?.checked ?? "earlier"}, and it is ${String(row.state).toLowerCase()}.`,
    "Connect threw away the pass this sign in came back with. It was never written to this Mac.",
    "The connection you already have is kept, with its permissions, its harness access and its label.",
    `Your connection count stays at ${marksOf(world, "connections").length}.`,
  ],
  more: [
    `Kept: ${row.name}`,
    "A second row would say the same thing, and nothing afterwards could tell you which of them a harness had used.",
  ],
  moreWord: "What was kept",
  cta: "Open it",
  stop: row.name,
});

/** The handoff for a service you sign in to, with the provider's chooser
 *  behind it and the duplicate answer wired to the screen above. */
const signHand = (w: any, mail?: string, world?: World): FlowStep => {
  const step = connHand(w, countActs(reg().actsFor(w)), {
    want: mail,
    got: world ? mailBack(world, w, mail) : w.mail,
    ...(world ? { back: backList(world, w, mail) } : {}),
  });
  if (!world) return step;
  return {
    ...step,
    then: (picked: Option) => {
      const row = liveOn(world, String(w.name), String(picked.name));
      return row ? [sameNote(world, w, String(picked.name), row)] : [];
    },
  };
};

/** What a picked row asks for next. Exported because the Connections page
 *  picks rows too, and it answers this flow's first question before the panel
 *  has opened. */
export const askedOf = (w: any, mail?: string, world?: World): FlowStep[] => {
  /* Nothing to ask. Connect knows of the service and knows no way in, so the
     honest move is to say that and stop, rather than to walk somebody through
     four questions and fail at the end of them. */
  if (w.none) {
    return [{
      kind: "note",
      title: `Connect has no way into ${w.name} yet`,
      lines: [
        `${w.name} publishes no MCP server, no OpenAPI file and no GraphQL schema that Connect can read.`,
        "There is nothing to sign in to and nothing to discover, so a connection here would hold no actions.",
        "If it speaks one of those and Connect has not found it, add it by hand with its address.",
      ],
      cta: "Close",
    }];
  }
  if (w.here) return [];
  /* Already yours. Checked before the first question rather than after the
     last, so nobody is walked through permissions, agent access and an
     approval screen to be told at the end that none of it was needed. */
  if (world && !w.manual) {
    const back = mailBack(world, w, mail);
    const row = liveOn(world, String(w.name), back);
    if (row) return [heldNote(w, back, row)];
  }
  /* The last door. Nothing here is looked up, so it is the one place the four
     kinds are named out loud. */
  if (w.manual) {
    return [{
      id: "door", kind: "pick",
      title: "What are you adding?",
      options: KINDS as unknown as Option[],
      then: (k: any) => doorIn(k),
    } as FlowStep];
  }
  if (w.sign && !w.counts) {
    return [
      ...scopeStep(w, scopesFor(w.name)),
      signHand(w, mail, world),
      ...placeStep(w.name),
    ];
  }
  return waysStep(w, mail, world);
};

/* Who may use it. A connection is authority, and authority handed over without
   being named is the thing this app exists to stop, so the question is asked
   while the connection is being made rather than found later on a panel. It is
   the same question the panel asks under "Agent access", worded the same way and
   read back the same way, because one question asked twice in two voices is
   two questions.

   Attached agents start ticked and unattached ones do not. Every agent ticked
   was the shorter road right up to the point where it handed a live pass to
   agents the reader had deliberately not attached to anything, which is
   authority given by a default rather than by a person. */
const whoStep = (world: World): FlowStep[] => {
  const agents = marksOf(world, "agents");
  /* Nobody to ask about. The field is still written, so the moment an agent is
     attached it is covered. */
  if (!agents.length) return [];
  return [{
    id: "who", kind: "multi",
    title: "Which harnesses can use it?",
    options: asOptions(agents, (a) => (a.idle ? "Not attached" : "Attached"))
      .map((o, i) => ({ ...o, off: !!agents[i]?.idle })),
    cta: "Next",
  }];
};

/** The ticks, as the names the store keeps. Nobody ticked means the question
 *  was never asked, which is not the same answer as nobody, so that reads as
 *  every attached agent. */
const whoNames = (world: World, who: unknown): string[] => {
  const on = marksOf(world, "agents").filter((a) => !a.idle).map((a) => a.name);
  return Array.isArray(who) ? (who as string[]) : on;
};

/** What the "Agent access" line says, in the words the rest of the app uses for it. */
const openTo = (world: World, who: unknown): string => {
  const all = marksOf(world, "agents");
  if (!all.length || !Array.isArray(who)) return "Every attached harness";
  /* Every attached one is the phrase this app uses for that answer, and it is
     the answer the screen now opens on. Reading it back as "3 of 5 agents"
     would make the default look like a partial choice somebody had made. */
  const on = all.filter((a) => !a.idle);
  const same = who.length === on.length && on.every((a) => who.includes(a.name));
  return same ? "Every attached harness" : pickSummary(who, all, "agent");
};

/* ---------------- what is being agreed to ---------------- */

/** The service, whatever route got here. A door picked by hand stands in for
 *  the service that was never named. */
const pickedIn = (v: Values): any => v.door || v.what;

/** The account the door handed back. A sign in returns a person; a key returns
 *  nothing but the place it was made for, and this says so rather than
 *  inventing a name to fill the line. */
const signedIn = (w: any, v: Values, world?: World): Signed | undefined => {
  const way: Way | undefined = v.speak?.way;
  const doors = doorsOf(w);
  const lone = doors.length === 1 ? doors[0]!.door : null;
  const signs = way ? signsIn(w, way) : (!!w.sign || lone === "sign");
  if (!signs || w.own) return undefined;
  return {
    /* What the provider handed back beats what Connect expected. They agree
       whenever nothing went wrong, and where they disagree the provider is
       the one that signed somebody in. */
    mail: typeof (v.back as Option | undefined)?.name === "string" ? String((v.back as Option).name)
      : typeof v.mail === "string" ? v.mail
        : world ? mailBack(world, w)
        : typeof w.mail === "string" ? w.mail : MAILS[0]!,
    name: "Jay Bason",
    house: HOUSE_OF[String(w.name)] ?? String(w.name).split(" ")[0]!,
    from: `${w.name}, on the profile call right after you signed in`,
  };
};

/** The row this journey is filling in, where it is filling one in rather than
 *  making one. Something already running on this Mac, and something added and
 *  left without a key, are both rows that exist and are waiting. */
const mineIn = (world: World, w: any, held?: Thing): Thing | undefined =>
  held ?? (w.here ? marksOf(world, "connections").find((t) => t.name === w.name) : undefined);

/** What agents will call it, worked out against every connection except the one
 *  being filled in. A row already on the page counted itself otherwise, and the
 *  reader was promised postgresql-2 for the only PostgreSQL they have. */
const aliasIn = (world: World, service: string, mail?: string, mine?: Thing): string =>
  freeAlias(marksOf(world, "connections").filter((t) => t !== mine), service, mail);

/* The last screen before anything is written down.
 *
 * It reads back the four facts somebody is actually agreeing to: which account,
 * which workspace, what it may do, and who may ask it to. Everything on it came
 * from a step above, so there is nothing here to be out of date. */
const reviewStep = (world: World, held?: Thing): FlowStep => ({
  kind: "note",
  title: "Ready to connect",
  lines: (v) => {
    const w = pickedIn(v);
    const who = signedIn(w, v, world);
    const scopes = scopesFor(w.name);
    return [
      /* Only what was actually answered. A key ending 0000 was printed on this
         screen for connections that were never asked for a key, which is the
         approval screen inventing one of the four facts it exists to read
         back. */
      who ? `${w.name}, as ${who.mail}`
        : v.key ? `${w.name}, with the key ending ${tail(v.key)}`
          : w.here ? `${w.name}, already running on this Mac and started by you`
            : `${w.name}, run by ${v.cmd || v.address || "a command on this Mac"}`,
      ...(placeIn(v) ? [`In the ${placeIn(v)} workspace, and no other`] : []),
      scopes.length ? scopeLine(scopes) : "Its actions are read from the service itself",
      `${openTo(world, v.who)} may use it, and ${LIMIT_WORD[DEFAULT_LIMIT].toLowerCase()}`,
      `Harnesses will call it ${aliasIn(world, String(w.name), who?.mail, mineIn(world, w, held))}. You can rename that later.`,
    ];
  },
  more: (v) => {
    const w = pickedIn(v);
    const who = signedIn(w, v, world);
    return [
      ...scopesFor(w.name).map((s) => `${s.scope} · ${s.said}`),
      who ? `Profile from ${who.from}` : "No profile. Nothing signed in, so nothing named anybody.",
      "The pass is kept on this Mac. Connect sends it nowhere.",
    ];
  },
  moreWord: "What that means in detail",
  cta: "Connect it",
});

/* The checks, one at a time, and the last of them is the one that decides.
 *
 * Ready used to be written the moment the credentials validated, which is the
 * fail-open version of this question: credentials that work against a service
 * whose schema will not read are credentials for nothing an agent can call,
 * and a row saying Ready over an empty action list is the page promising work
 * it cannot do. Discovery has to finish. */
const checkStep = (): FlowStep => ({
  kind: "wait",
  title: "Checking",
  list: ["Checking the credentials", "Reading what it can do", "Writing it down"],
  working: (v) => {
    const w = pickedIn(v);
    return `Reading what ${w.open || w.own ? v.address || w.name : w.name} can do`;
  },
  done: (v) => {
    const w = pickedIn(v);
    return `Ready. ${countActs(w.here ? actsIn(w) : reg().actsFor(w))} actions found.`;
  },
  cta: "Done",
});

export const addConnectionFlow = async (world: World, from?: {
  /** Only this provider's services, because the flow started under one. */
  house?: string;
  /** The account the provider is expected to hand back. Set where the flow
   *  started from an identity that already exists. */
  mail?: string;
  title?: string;
  /** The one service the caller already knows it needs. A skill, a package or
   *  an agent that says the name of the missing connection has already asked
   *  the catalogue question, so this skips it and walks the rest
   *  of the same journey. Asking it again would be a second wizard. */
  only?: string;
  /** Why the journey opened, in the words of whatever opened it. */
  why?: { title: string; lines: string[] };
  /** Where to go back to when it is done, where that is not the new row. */
  land?: string;
}): Promise<Flow> => {
  const shop = await shopFor(world, from?.house, from?.mail);
  /* The account the row will come back as, worked out per service, because
     which addresses are free depends on which already hold it. */
  const options = from?.house && !from.mail
    ? shop.options.map((o) => ({ ...o, mail: freeMail(world, String(o.name)) }))
    : shop.options;
  /* The row the caller named, where it named one. Everything after the pick is
     written the same way whether a person chose the row or a skill did. */
  const only = from?.only
    ? (options.find((o) => String(o.name) === from.only) as any)
    : null;
  /* A row that is already on the page waiting for a way in. A skill naming a
     connection that exists but has no key is asking for that row to be filled,
     not for a second row with the same name beside it. */
  const held = from?.only
    ? marksOf(world, "connections").find((t) => (t.what || t.name) === from.only && t.idle)
    : undefined;
  const why: FlowStep[] = from?.why
    ? [{ kind: "note", title: from.why.title, lines: from.why.lines, cta: "Connect it" }]
    : [];
  return {
    title: from?.title ?? "Add a connection",
    seed: {
      ...(from?.mail ? { mail: from.mail } : {}),
      ...(only ? { what: only } : {}),
    },
    steps: only
      ? [...why, ...askedOf(only, from?.mail, world), ...whoStep(world), reviewStep(world, held), checkStep()]
      : [
        {
          id: "what", kind: "pick", find: true,
          ...shop,
          options,
          wide: true,
          page: 100,
          then: (w: any) => askedOf(w, from?.mail, world),
        },
        ...whoStep(world),
        reviewStep(world),
        checkStep(),
      ],
    end: (world, v) => {
      const w = pickedIn(v);
      /* Somebody pressed Close on the note that said there is no way in. There
         is nothing to write down, and writing a row anyway would leave a
         connection on the page that can never do anything. */
      if (w.none) return { world, land: from?.land ?? null };

      /* The note above said this account is already connected. Nothing is
         written and the reader lands on the connection they already have. */
      if (typeof v.stop === "string") return { world, land: v.stop };

      const who = signedIn(w, v, world);
      const acts = w.here ? actsIn(w) : reg().actsFor(w);
      const found = countActs(acts);

      /* Something already running on this Mac. It was found; now it is
         connected. The row keeps its name and its page, and gains the way in
         it never had. */
      if (w.here) {
        /* Ready is decided in one place, here as everywhere else. This branch
           used to write the word itself, which is Ready over an empty action
           list the day discovery returns nothing. */
        const on = linkIn(world, w.name, {
          by: "own", checked: "just now", found,
          alias: aliasIn(world, String(w.name), undefined, mineIn(world, w)),
        }, { state: readyIf(found) });
        return {
          /* Every skill reads its doors again. A skill waiting on this one is
             waiting on a door that has just opened, and it used to go on
             saying it was waiting until somebody reopened its page. */
          world: settleNeeds(settleSkills(openIn(on, w.name, whoNames(world, v.who), DEFAULT_LIMIT))),
          land: from?.land ?? w.name,
        };
      }

      /* The way it ended up being spoken: the one you picked, the only one it
         speaks, or the kind the door itself is. */
      const way: Way = v.speak
        ? v.speak.way
        : w.counts ? waysOf(w.counts)[0]! : { kind: w.kind, sign: w.sign, own: w.own } as Way;
      const service = w.open ? hostOf(v.address) : w.own ? v.address : w.name;
      /* A command line tool has no address; it has a command, and it runs as
         you. Everything else answers somewhere. */
      const address = way.own
        ? v.cmd || v.address
        : w.open ? v.address
          : w.known && w.known.kind === way.kind ? w.known.address
            : w.dom ? `https://${w.dom}` : w.address;

      const link: Link = {
        by: doorOf(w, way),
        checked: "just now",
        alias: aliasIn(world, service, who?.mail, held),
        scopes: scopesFor(w.name),
        /* Ready is written below only where this holds a number, which is the
           whole of the rule and the only place it is decided. */
        found,
        ...(who ? { signed: who } : {}),
        ...(placeIn(v) ? { place: placeIn(v)! } : {}),
      };

      /* The row that was already there, filled. It keeps its name, its page
         and its place in the list, and gains the way in it never had. */
      if (held) {
        const on = linkIn(world, held.name, link, { state: readyIf(found), ...(acts.length ? { acts } : {}) });
        return {
          world: settleNeeds(settleSkills(openIn(on, held.name, whoNames(world, v.who), DEFAULT_LIMIT))),
          land: from?.land ?? held.name,
        };
      }

      /* The same refusal, at the door where rows are actually made. The screen
         above catches it before anything is asked; this catches it whichever
         way the account was arrived at, because appending is the one thing
         that cannot be undone by reading more carefully. */
      const twin = liveOn(world, service, who?.mail);
      if (twin) return { world, land: twin.name };

      /* The row is made first and opened to agents second, because who may
         use it is written on the row. One call that took both would have to
         know how the store is shaped, and then two places would. */
      const made = addTo(world, "connections", aConnection({
        service, state: readyIf(found),
        link, acts,
        logo: w.logo, mark: w.mark, letters: w.letters,
        icon: w.mark || w.logo || w.letters ? undefined : w.icon || "connections",
        address,
      }));
      const born = linkKey(service, link.signed?.mail);
      return {
        world: settleNeeds(settleSkills(openIn(made, born, whoNames(world, v.who), DEFAULT_LIMIT))),
        /* Back where it was asked for. Somebody sent here by a skill wanted
            the skill working, not a tour of the row they just made. */
        land: from?.land ?? born,
      };
    },
  };
};
