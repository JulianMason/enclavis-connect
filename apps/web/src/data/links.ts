import { actLine, actsIn, countActs } from "./acts";
import type { Door } from "./doors";
import { faultOf } from "./faults";
import type { ClientHeld, ClientNeed } from "./registration";
import type { FaultKind } from "./faults";
import type { Area, Field, Limit, Thing } from "./types";

/* What a connection is, once it exists.
 *
 * This replaces a list of accounts held inside one connection with one of them
 * marked "In use". That shape was wrong twice over. It made Work and Personal
 * one thing behind a hidden switch, so an agent handed the connection was
 * handed whichever account happened to be selected at the time, and nobody
 * could say which. And taking one away meant editing a list rather than
 * removing a connection, so there was no revoking one and keeping the other.
 *
 * Here, Work and Personal are two connections. Each has its own credentials,
 * its own permissions, its own agents and its own way out. They stand under
 * one heading on the page because that is how a person thinks about them.
 * They are never merged behind it. */

/** One permission the provider was asked for, and what it lets an agent do.
 *
 *  The provider's own string is kept, because somebody will want to check it
 *  against the consent screen they just read. It is never the only thing on
 *  screen: "gmail.readonly" is a scope, not a sentence, and a page of them is
 *  a consent screen nobody consents to. */
export interface Scope {
  /** The provider's own string. */
  scope: string;
  /** What it lets an agent do here, said in one line. */
  said: string;
  /** Whether it changes anything. Reading and writing are shown apart, because
   *  they are the only distinction most people want to make. */
  writes?: boolean;
}

/** Who the provider said you are.
 *
 *  Every field came back from the provider. Nothing here is typed, which is
 *  the whole reason the page may call the address verified and mean it. */
export interface Signed {
  /** The verified address. */
  mail: string;
  /** The name on the account. */
  name?: string;
  /** The picture, where one arrived. A fetch that failed leaves this empty and
   *  changes nothing else: a connection with no picture still works, so a
   *  missing avatar is never allowed to become a state. */
  face?: string;
  /** Which provider the identity belongs to: Google, Linear, Slack. Two
   *  connections stand under one heading when this and the address both
   *  match, and under two when either differs. */
  house: string;
  /** Where the name, the address and the picture came from. Written down
   *  because profile metadata is the one part of a connection Connect asked
   *  nobody for and cannot check for itself. */
  from: string;
}

export interface Link {
  /** How it gets in. */
  by: Door;
  /** Who the provider said you are, where the door returns an identity. A
   *  command line tool returns none. It runs as you. */
  signed?: Signed;
  /** The workspace or organisation this connection is scoped to. Held apart
   *  from the identity, because one identity may hold several, and a Linear
   *  account in two workspaces is two connections. */
  place?: string;
  /** The name you gave it, which stands in place of the identity line under
   *  the service name. Yours alone. The provider never sees it. */
  label?: string;
  /** The name an agent sees. Held apart from the label, because a label is
   *  something to read and this is something a prompt is written against, so
   *  renaming one must not silently rewrite the other. */
  alias?: string;
  /** The words the heading above this connection reads. It is held here, on
   *  each connection under that heading, because a heading owns nothing: it
   *  is a way of reading the list. Naming it changes what is written above
   *  these rows and nothing about any one of them. */
  head?: string;
  /** When Connect last reached it and got an answer. Not when it was added,
   *  and not when it was last used: a connection nobody has called since
   *  Tuesday may still have stopped working on Wednesday. */
  checked?: string;
  scopes?: Scope[];
  /** How many operations discovery found. A connection is Ready only once this
   *  holds a number. Credentials that validate against a service whose schema
   *  will not read are credentials for nothing an agent can call, and calling
   *  that Ready is the page promising work it cannot do. */
  found?: number;
  /** What went wrong, where something did. One line, in the words a person
   *  would use. The engineering sits in `tech`, folded away. */
  hurt?: string;
  tech?: string;
  /** The account the provider hands back on the next sign in, where that is
   *  not the one this connection holds. Signing in again then cannot be a
   *  repair: it would quietly move a Work connection onto a Personal account
   *  under the Work label, which is the one outcome nobody would ask for. */
  back?: string;
  /** What the provider answered when it was asked to drop the pass. Only ever
   *  meaningful where that pass covers this connection alone, because that is
   *  the only case Connect asks in.
   *
   *  Three answers and not one: confirmed is a provider that said the pass is
   *  gone, refused is a provider that said no, and unknown is a provider that
   *  said nothing Connect can read. Collapsing them into one line made a
   *  refusal and a silence look like a success, and the reader could not tell
   *  which of the three had happened or whether anything was left to do. */
  revoke?: RevokeEnd;
  /** Which kind of wrong it is. The state says where it stands and this says
   *  how it got there, and the repair follows the second: a pass that ran out
   *  and a provider that is not answering read alike and are fixed apart. */
  fault?: FaultKind;
  /** The app of your own this provider makes you register, where it makes you
   *  register one. `need` is what the provider requires, `held` is what you
   *  registered once you have. Absent on every provider that registers
   *  Connect for itself, which is almost all of them.
   *
   *  It is written here, on the connection, rather than in a registry of its
   *  own. What a provider needs before it will let you in is part of getting
   *  into that provider, and a second list would be a second lifecycle for the
   *  same fact. */
  own?: { need: ClientNeed; held?: ClientHeld };
  /** Switched off by you. Held apart from the five states below, because it is
   *  not something that happened to the connection: a paused connection is a
   *  healthy one nobody may use yet, and it comes back without signing in
   *  again. */
  off?: boolean;
}

/* ---------------- the five words ---------------- */

/** The five states a connection may be in, and the only five.
 *
 *  They were three before, and two of the three were about Connect rather
 *  than about the connection: "Idle" covered both a service found on this Mac
 *  that nobody had signed in to and a service half set up, which are two
 *  different things to do next. */
export const LINK_STATES = [
  "Ready", "Setup required", "Found on this Mac", "Needs attention", "Unsupported",
] as const;
export type LinkState = (typeof LINK_STATES)[number];

/** What the state means, for the reader who is not sure. */
export const LINK_WHY: Record<LinkState, string> = {
  "Ready": "Added, and its actions are known",
  "Setup required": "Added, but it still needs a way in before anything can use it",
  "Found on this Mac": "Running here already. Nobody has connected it yet",
  "Needs attention": "Connect could not reach it, so no harness can use it for now. Check that it is running and online. Connect keeps trying it, and it works again once it answers",
  "Unsupported": "Connect has no way into this one yet",
};

/** Ready, or not, from the one fact that decides it.
 *
 *  A connection is Ready when Connect has asked it what it can do and it
 *  answered with something. Not when the credentials parsed, not when the
 *  browser came back, not when a screen said so. Three screens can finish a
 *  connection and each used to decide this for itself, which is how one of
 *  them could write Ready over an empty action list. */
export const readyIf = (found: number | undefined): LinkState =>
  found ? "Ready" : "Setup required";

/** Why it is where it is, read against the link rather than the word alone.
 *  Setup required covers both "no way in yet" and "a way in that answered with
 *  nothing", and those are opposite repairs. */
export const whyOf = (thing: Thing): string => {
  const link = thing.link;
  if (link?.off) return "No harness may use it until you turn it back on. Nothing was handed back.";
  if (thing.state === "Needs attention" && faultOf(thing)?.works) {
    return "It still works, but not for everything it used to. Look at what changed";
  }
  if (thing.state === "Setup required" && link?.checked && link.found === 0) {
    return "The credentials work. It answered with nothing it can do, so nothing may use it yet.";
  }
  /* Two different repairs wearing one word. A provider that will take an app
     of yours is waiting for you to make one; a provider that will only take a
     secret Connect has nowhere to keep is not waiting for anything. */
  if (link?.own && !link.own.held) {
    return link.own.need.kind === "public"
      ? `${link.own.need.service} needs an app of your own before anything can sign in`
      : `${link.own.need.service} is unavailable in Connect. It accepts no app Connect can hold`;
  }
  return LINK_WHY[thing.state as LinkState] ?? "";
};

/** The one thing to do to a connection in the state it is in. Empty where the
 *  page below is already everything there is to do. */
export const deedOf = (thing: Thing): string => {
  const link = thing.link;
  /* Two providers, two different next moves. One is waiting for an app you
     can make. The other is waiting for nothing, so its button opens the
     reason rather than a form that could never be filled in. */
  if (link?.own && !link.own.held) {
    return link.own.need.kind === "public" ? "Set up the app" : "Why it is unavailable";
  }
  if (thing.state === "Setup required" && link?.checked && link.found === 0) return "Check it again";
  if (thing.state === "Setup required" && link?.by === "key") return "Add a key";
  return LINK_DEED[thing.state as LinkState] ?? "";
};

export const LINK_DEED: Record<LinkState, string> = {
  "Ready": "",
  "Setup required": "Finish setting it up",
  "Found on this Mac": "Connect it",
  "Needs attention": "Sign in again",
  "Unsupported": "",
};

/** Which dot the word wears. Amber is kept for a fault, so a connection that
 *  is merely unfinished stays grey: colouring "not set up yet" like a failure
 *  teaches people to stop reading the colour. */
export const linkTone = (state: string): string =>
  state === "Needs attention" ? " warn"
    : state === "Setup required" || state === "Found on this Mac" ? " idle"
      : state === "Unsupported" ? " off"
        : "";

export const isLinkState = (state: string): state is LinkState =>
  (LINK_STATES as readonly string[]).includes(state);

/** The word the row wears. Paused stands in front of the state rather than
 *  replacing it, because being switched off says nothing about whether the
 *  credentials behind it still work. The state itself is still on the page,
 *  one line under. */
export const wordOf = (thing: Thing): string => (thing.link?.off ? "Paused" : thing.state);

export const toneOf = (thing: Thing): string =>
  (thing.link?.off ? " idle" : linkTone(thing.state) || (thing.fix === undefined ? "" : thing.warn ? " warn" : " idle"));

/* ---------------- how a connection reads ---------------- */

/** What the row and the page call it: the service, always.
 *
 *  The stored name has to tell two Gmail connections apart, so it carries the
 *  account. Nobody wants to read that twice, once in the title and again in
 *  the line under it, so the screen shows the service here and the line under
 *  it carries the account, or the name you gave it. */
export const titleOf = (thing: Thing): string => thing.what || thing.name;

/** The service, whatever the row has been renamed to. */
export const serviceOf = (thing: Thing): string => thing.what || thing.name;

/** The line under the name: the verified account, or the workspace, or how it
 *  gets in where it has neither. */
export const underOf = (thing: Thing): string => {
  const link = thing.link;
  if (!link) return thing.meta;
  if (link.label) return link.label;
  if (link.signed) return link.place ? `${link.signed.mail} · ${link.place}` : link.signed.mail;
  if (link.place) return link.place;
  return link.by === "own" ? "Runs on this Mac, as you" : "No account";
};

/** Who the provider said this is. underOf prefers the words somebody typed
 *  over the row, which is right on a list you are reading and wrong on a
 *  screen where you are handing out reach: "Personal mail" does not say which
 *  mailbox. So an approval names the verified account, and falls back to the
 *  label only where there is nothing verified to name. */
export const accountOf = (thing: Thing): string => {
  const s = thing.link?.signed;
  if (!s) return underOf(thing);
  return thing.link?.place ? `${s.mail} · ${thing.link.place}` : s.mail;
};

/** The heading two connections share. One identity at one provider, so Work
 *  Google and Personal Google are two headings and never one. */
export const headOf = (thing: Thing): string | null => {
  const s = thing.link?.signed;
  return s ? `${s.mail} · ${s.house}` : null;
};

/** The words the heading above this connection reads, where somebody has
 *  written some. The key underneath is still the verified address, because
 *  that is what the provider said and what the grouping is true by. */
export const showHead = (rows: Thing[]): string | null => {
  const head = headOf(rows[0]!);
  return rows[0]?.link?.head || head;
};

/** The unique name a connection is stored and addressed under. The service on
 *  its own is not enough the moment a second account arrives, and a row that
 *  cannot be told from another row cannot be revoked on its own. */
export const linkKey = (service: string, mail?: string): string =>
  mail ? `${service} · ${mail}` : service;

/** The name an agent sees, before anybody changes it. Lower case, no spaces,
 *  and it carries the part of the address that tells two apart, because
 *  "gmail" and "gmail" in one prompt is a prompt that means neither. */
export const aliasFor = (service: string, mail?: string): string => {
  const short = service.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
  const who = (mail || "").split("@")[0]?.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return who ? `${short}-${who}` : short;
};

/** The same name, made unique against the connections that already exist. */
export const freeAlias = (list: Thing[], service: string, mail?: string): string => {
  const taken = new Set(list.map((t) => t.link?.alias || aliasFor(serviceOf(t), t.link?.signed?.mail)));
  const base = aliasFor(service, mail);
  if (!taken.has(base)) return base;
  const host = (mail || "").split("@")[1]?.split(".")[0]?.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const wide = host ? `${base}-${host}` : base;
  if (!taken.has(wide)) return wide;
  for (let n = 2; ; n += 1) if (!taken.has(`${wide}-${n}`)) return `${wide}-${n}`;
};

/* ---------------- what it was allowed to do ---------------- */

/* The permissions Connect asks for, per service, written as what they let an
   agent do rather than as the strings the provider uses for them.

   There is no Contacts scope anywhere in here, and there is not going to be
   one. Asking for a person's address book to put a face beside a connection is
   the trade this product exists to refuse: the picture is worth nothing and
   the grant is worth a great deal. Where a provider will not return a picture
   without it, the connection goes without a picture. */
const READ = (scope: string, said: string): Scope => ({ scope, said });
const WRITE = (scope: string, said: string): Scope => ({ scope, said, writes: true });

const SCOPES: Record<string, Scope[]> = {
  "Gmail": [
    READ("gmail.readonly", "Read your mail and search it"),
    WRITE("gmail.send", "Send mail as you"),
    WRITE("gmail.labels", "Add and remove labels"),
    READ("userinfo.email", "See the address of the account you signed in with"),
  ],
  "Google Drive": [
    READ("drive.readonly", "Read and search your files"),
    WRITE("drive.file", "Create files, and change the ones it made"),
    READ("userinfo.email", "See the address of the account you signed in with"),
  ],
  "Google Calendar": [
    READ("calendar.readonly", "Read your calendars and free time"),
    WRITE("calendar.events", "Create, move and cancel events"),
    READ("userinfo.email", "See the address of the account you signed in with"),
  ],
  "Slack": [
    READ("channels:read", "See the channels in the workspace"),
    READ("channels:history", "Read messages in channels it is in"),
    WRITE("chat:write", "Post messages as you"),
    READ("users:read", "See who is in the workspace"),
  ],
  "GitHub": [
    READ("repo:read", "Read code, issues and pull requests"),
    WRITE("repo:write", "Push branches and open pull requests"),
    READ("read:org", "See which organisations you belong to"),
  ],
  "Linear": [
    READ("read", "Read issues, projects and cycles"),
    WRITE("write", "Create and update issues"),
    READ("viewer", "See the account and workspace you signed in with"),
  ],
  "Notion": [
    READ("read_content", "Read the pages you shared with it"),
    WRITE("update_content", "Change the pages you shared with it"),
  ],
  "Sentry": [
    READ("project:read", "Read projects and their issues"),
    READ("event:read", "Read the errors themselves"),
  ],
  "Jira": [
    READ("read:jira-work", "Read issues, boards and projects"),
    WRITE("write:jira-work", "Create and update issues"),
  ],
};

/** What this service will be asked for. A service nobody has written a line
 *  for says so rather than inventing one: an invented permission on a consent
 *  screen is worse than no consent screen. */
export const scopesFor = (service: string): Scope[] => SCOPES[service] ?? [];

/** How the permissions read as one line: how many, and how many of them
 *  change anything. The second half is the half people care about. */
export const scopeLine = (scopes: Scope[] | undefined): string => {
  if (!scopes || !scopes.length) return "None recorded";
  const writes = scopes.filter((s) => s.writes).length;
  const many = scopes.length === 1 ? "1 permission" : `${scopes.length} permissions`;
  return writes ? `${many} · ${writes} of them can change things` : `${many} · read only`;
};

/** How the discovery result reads. Nothing found is said as nothing found,
 *  because a blank line here used to read as a connection with no actions when
 *  it was really a connection nobody had checked. */
export const foundLine = (link: Link | undefined): string => {
  if (!link || link.found === undefined) return "Not checked yet";
  if (!link.found) return "No operations found";
  return `${link.found} operations`;
};

/** Where the profile came from, said so the reader can weigh it. */
export const fromLine = (link: Link | undefined): string => {
  const s = link?.signed;
  if (!s) return "No profile to hold";
  const held = ["Name", "address"];
  if (s.face) held.push("picture");
  const said = held.length > 2 ? `${held[0]}, ${held[1]} and ${held[2]}` : `${held[0]} and ${held[1]}`;
  return s.face
    ? `${said} from ${s.from}`
    : `${said} from ${s.from}. No picture: the provider offered none, and Connect will not ask for your contacts to find one`;
};

/* ---------------- the one place a connection is written down ----------------

   Every screen showing a connection reads these two. The fields used to be
   written out by hand at each place a connection could be made or changed,
   which is four places, and they disagreed: one wrote "Account", one wrote
   "Accounts", and a connection made one way had a line a connection made the
   other way did not. Building them from the link means a fact added here
   appears on every connection at once, including the ones already on the
   page. */

/** The line beside the name in a list: how it gets in, how much it can do,
 *  and when it was last known to work. */
export const metaOf = (thing: Thing): string => {
  const link = thing.link;
  const acts = countActs(actsIn(thing));
  const bits = [
    link ? doorLine(link) : thing.meta,
    acts ? `${acts} actions` : null,
    link?.checked ? `checked ${link.checked}` : null,
  ];
  return bits.filter(Boolean).join(" · ");
};

const doorLine = (link: Link): string => {
  if (link.by === "own") return "Runs on this Mac";
  if (link.by === "sign") return link.signed ? "Signed in" : "Not signed in yet";
  return link.checked ? "Key in place" : "No key yet";
};

/** Everything the detail page says about a connection, in the order it says
 *  it: what it is and who you are, then how it got in and how it stands, then
 *  what it may do and who may ask it to. */
export const linkFields = (thing: Thing, agents: string): Field[] => {
  const link = thing.link;
  if (!link) return thing.fields;
  const acts = actsIn(thing);
  const signed = link.signed;
  const out: Field[] = [
    ["Service", serviceOf(thing)],
  ];
  if (signed) {
    out.push(["Account", signed.name ? `${signed.name} · ${signed.mail}` : signed.mail, "Sign in again"]);
  } else if (link.by === "own") {
    out.push(["Runs as", "You, on this Mac"]);
  }
  if (link.place) out.push(["Workspace", link.place]);
  out.push(["How it connects", doorLine(link)]);
  if (thing.address) out.push([link.by === "own" ? "Command" : "Address", thing.address, "Change"]);
  out.push(["Last checked", link.checked ? link.checked : "Never"]);
  /* The app of your own this provider made you register. It is said on the
     connection it belongs to, and only there, because a registration is worth
     exactly what stands on it. Connect names the client ID and says plainly that
     it holds no secret, since the flow never collected one. */
  if (link.own?.held) {
    out.push(["Your " + link.own.need.service + " app", `${link.own.held.id} · registered ${link.own.held.made}`]);
    out.push(["What Connect holds", "The client ID and nothing else. No client secret was collected and none is stored"]);
  }
  out.push(["Permissions", scopeLine(link.scopes), "Manage"]);
  out.push(["Actions", acts.length ? actLine(acts) : foundLine(link), "Manage"]);
  out.push(["Harness access", agents, "Change"]);
  out.push(["Your label", link.label ? link.label : "None. Shown as " + serviceOf(thing), "Rename"]);
  out.push(["Harnesses call it", link.alias || aliasFor(serviceOf(thing), signed?.mail), "Rename"]);
  out.push(["Where the profile came from", fromLine(link)]);
  return out;
};

/** Building one, from the facts rather than from a shape.
 *
 *  Both the seed and the flow that makes a connection used to write out the
 *  name, the line and eleven fields by hand, so a connection that shipped with
 *  the app and one you made yourself did not read the same way. There is one
 *  way to make one now, and the fields are worked out from the link. */
export const aConnection = (o: {
  service: string;
  state: LinkState;
  link: Link;
  acts?: Area[];
  logo?: string;
  mark?: string;
  icon?: string;
  address?: string;
  /** Who may use it, and how far each may go. Every attached agent, asking
   *  before it changes anything, unless somebody said otherwise. The line on
   *  the page is written from these rather than passed in beside them,
   *  because a sentence and a store that disagree is the bug this replaced. */
  offer?: Thing["offer"];
  rules?: Record<string, Limit>;
}): Thing => {
  const base: Thing = {
    name: linkKey(o.service, o.link.signed?.mail),
    what: o.service,
    state: o.state,
    meta: "",
    fields: [],
    link: o.link,
    offer: o.offer ?? "all",
    ...(o.rules ? { rules: o.rules } : {}),
    ...(o.acts ? { acts: o.acts } : {}),
    ...(o.logo ? { logo: o.logo } : {}),
    ...(o.mark ? { mark: o.mark } : {}),
    ...(o.icon ? { icon: o.icon } : {}),
    ...(o.address ? { address: o.address } : {}),
    warn: o.state === "Needs attention",
    idle: o.state === "Setup required" || o.state === "Found on this Mac",
  };
  /* The line is provisional here, because who is attached is a fact about the
     world and a connection is made before the world exists. settleAccess
     writes the true one over the seed and after every change. */
  return { ...base, meta: metaOf(base), fields: linkFields(base, "Every attached harness") };
};

export const WORKSPACES: Record<string, string[]> = {
  Slack: ["Enclavis HQ", "Enclavis Community", "Breega Founders"],
  Linear: ["Enclavis", "Enclavis Research"],
  GitHub: ["enclavis", "JulianMason"],
  Notion: ["Enclavis", "Personal"],
  Jira: ["Enclavis", "Enclavis Support"],
};

export const HOUSE_OF: Record<string, string> = {
  "Gmail": "Google",
  "Google Drive": "Google",
  "Google Calendar": "Google",
  "Google Sheets": "Google",
  "Jira": "Atlassian",
  "Confluence": "Atlassian",
};

/* How far dropping a pass reaches, per provider, where Connect's adapter for
   that provider has been checked against it.

   "one" means the pass belongs to this connection and nothing else, so asking
   the provider to forget it costs the reader nothing they did not ask for.
   "wider" means the provider holds a single permission across several of the
   account's services, so the same request would reach connections nobody
   named. A provider missing from this table is unknown, and unknown is not a
   licence to try: a revocation that reaches further than the row it was
   pressed on cannot be undone by pressing anything. */
/** What a provider answered when asked to drop a pass. */
export type RevokeEnd = "confirmed" | "refused" | "unknown";

/** The answer, where one was asked for. Unknown is the honest default: a
 *  provider that has not been made to answer has not answered. */
export const revokeOf = (thing: Thing): RevokeEnd => thing.link?.revoke ?? "unknown";

export const GRANT_REACH: Record<string, "one" | "wider"> = {
  Google: "wider",
  Atlassian: "wider",
  Microsoft: "wider",
  Slack: "one",
  GitHub: "one",
  Linear: "one",
  Notion: "one",
  Stripe: "one",
  Sentry: "one",
};

/** What Connect may honestly do upstream when this connection is removed.
 *  "none" is nothing signed in, so there is nothing to ask about. */
export const reachOf = (thing: Thing): "none" | "one" | "wider" | "unknown" => {
  const link = thing.link;
  if (!link || link.by !== "sign") return "none";
  const house = link.signed?.house ?? HOUSE_OF[serviceOf(thing)] ?? serviceOf(thing);
  return GRANT_REACH[house] ?? "unknown";
};

/** Every service one provider holds. */
export const housePicks = (house: string): string[] =>
  Object.keys(HOUSE_OF).filter((s) => HOUSE_OF[s] === house);

/** Where the profile data under one heading disagrees with itself, said once
 *  and quietly. Nothing here is checkable by Connect: names and pictures are
 *  the one part of a connection nobody asked for and no one can verify, so
 *  the page reports the disagreement and changes nothing because of it. */
export const oddOf = (rows: Thing[]): string | null => {
  const names = new Map<string, string[]>();
  for (const t of rows) {
    const s = t.link?.signed;
    if (s?.name) names.set(s.name, [...(names.get(s.name) ?? []), serviceOf(t)]);
  }
  if (names.size < 2) return null;
  const said = [...names].map(([name, from]) => `${commaList(from)} say${from.length > 1 ? "" : "s"} ${name}`);
  return `${commaList(said)}. The address is the part the provider verified, so that is what these are grouped by.`;
};

const commaList = (list: string[]): string =>
  list.length < 2 ? (list[0] ?? "") : `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;

/** The connections, in one list, with the ones that share an identity gathered
 *  under it.
 *
 *  A heading appears for two reasons and no others: the identity holds more
 *  than one service, or the provider holds more than one identity. A lone
 *  Slack under a heading reading "jay@enclavis.ai · Slack" is a line of
 *  furniture over a line of content, and a second Google account with one
 *  Gmail needs the heading even though it holds one thing, because otherwise
 *  two rows both say Gmail and neither says which.
 *
 *  The grouping is only a grouping. Every row under a heading is a whole
 *  connection with its own pass, its own permissions and its own state, and
 *  nothing here reaches across one to touch another. */
export const groupLinks = (list: Thing[]): { head: string | null; show: string | null; rows: Thing[] }[] => {
  const byHead = new Map<string, Thing[]>();
  const order: string[] = [];
  const solo: { head: null; show: null; rows: Thing[] }[] = [];
  for (const t of list) {
    const head = headOf(t);
    if (!head) { solo.push({ head: null, show: null, rows: [t] }); continue; }
    if (!byHead.has(head)) { byHead.set(head, []); order.push(head); }
    byHead.get(head)!.push(t);
  }
  const houses = new Map<string, number>();
  for (const head of order) {
    const house = head.slice(head.lastIndexOf(" · ") + 3);
    houses.set(house, (houses.get(house) ?? 0) + 1);
  }
  const out: { head: string | null; show: string | null; rows: Thing[] }[] = [];
  const placed = new Set<string>();
  for (const t of list) {
    const head = headOf(t);
    if (!head) { out.push(solo.shift()!); continue; }
    if (placed.has(head)) continue;
    placed.add(head);
    const rows = byHead.get(head)!;
    const house = head.slice(head.lastIndexOf(" · ") + 3);
    const needed = rows.length > 1 || (houses.get(house) ?? 0) > 1;
    if (needed) out.push({ head, show: showHead(rows), rows });
    else out.push({ head: null, show: null, rows });
  }
  return out;
};
