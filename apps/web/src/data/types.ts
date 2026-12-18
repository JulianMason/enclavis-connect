import type { AgentAttach, AgentInstall, AgentPane } from "./agent-state";
import type { Ask } from "./asks";
import type { AccountMood } from "./enclavis";
import type { Link } from "./links";
import type { Copy } from "./skill-state";
import type { UsageMood } from "./usage";

export type { UsageMood };

/* The shapes every other module agrees on.
 *
 * These were implicit in the mockup, where a thing was whatever the last
 * literal happened to put in it. Writing them down is most of the value of
 * this port: a field the list reads and the panel forgets is now a compile
 * error rather than a blank line on screen. */

/* ---------------- what a connection may do ---------------- */

/** The three answers. Anything that only looks runs on its own; anything that
 *  writes, sends or destroys stops and asks. Blocked is never guessed. */
export type Rule = "Runs" | "Asks you first" | "Blocked";

/** A model that uses the plan sign in a harness on this Mac holds, and what stops it now. */
export type Borrowed = { readonly harness: string; readonly problem?: "expired" | "signed_out" | "keychain_denied" | "not_offered" };

export interface Act {
  name: string;
  rule: Rule;
}

/** Acts that belong together are ruled together. That is the only way a list
 *  of hundreds is ever read. */
export interface Area {
  name: string;
  acts: Act[];
}

/* ---------------- ways in ---------------- */

/** A place can hold more than one key. One is home, one is doing the work, and
 *  those need not be the same key once work has moved. */
export interface Key {
  /** The name you gave it. Nobody remembers a key, and four digits only tell
   *  one from another: they do not say which one bills the team. A key with no
   *  name falls back to its last four, so an old key is never nameless. */
  said?: string;
  tail: string;
  /** In use is the one doing the work, Spare is waiting its turn, and Needs
   *  attention is one the provider has stopped accepting. The third is a
   *  state and not a limit, because a limit passes on its own and this does
   *  not: somebody has to replace it. */
  state: "In use" | "Spare" | "Needs attention";
  /** Where work starts and where it comes back to. In use says where the work
   *  is now, which is a different fact: a limit moves the work and leaves home
   *  where it was, and that is the whole reason both words exist. */
  home?: boolean;
  limit: string | null;
  at: string | null;
}

/** What Connect does when the key doing the work cannot do it. This was a rule
 *  nobody had chosen and nobody could see: work moved on its own and the only
 *  evidence was a line of history after the fact. Somebody paying per key has
 *  a reason to spread the load, and somebody billing a client has a reason to
 *  let the work stop rather than quietly move to another account. */
export const TURN_KINDS = ["stay", "limit", "spread"] as const;
export type Turn = (typeof TURN_KINDS)[number];

/* ---------------- a thing on a page ---------------- */

/** A field reads [label, value], and takes a third entry when the value has
 *  something you can do to it. */
export type Field = [label: string, value: string] | [label: string, value: string, action: string];

/** One harness, as a package's receipts see it: whether it is attached, whether its own folder holds a copy, whether that copy was changed after Connect wrote it, whether it reads Skills at all (absent while Connect does not know its version), which other harnesses read its copy too, and the folders of edited copies a detach left on disk that Connect still manages. */
export type PackageHarness = { agentId: string; name: string; generation: number; attached: boolean; needsRepair?: true; copy: "has" | "unsettled" | "none"; edited?: true; readsSkills?: boolean; skillRoot?: string; alsoSeenBy?: readonly string[]; kept?: readonly string[] };

/** One entry per real thing. The mark on the canvas, the row in the list and
 *  the page behind the click are all this same object, which is why they
 *  never disagree. */
export interface Thing {
  /** Stable control identity when the rendered label is not unique. */
  id?: string;
  name: string;
  state: string;
  meta: string;
  fields: Field[];
  /** Painted through a CSS mask, so one file serves both themes. */
  logo?: string;
  /** A bitmap the service published for itself, painted as-is. */
  mark?: string;
  icon?: string;
  from?: string;
  /** Who stands behind this, where that is not you. A hosted resource comes
   *  from your Enclavis Account, and every surface says so in the same quiet
   *  word rather than on a page of its own. Absent on everything local, which
   *  is nearly everything. */
  authority?: string;
  /** Opaque ProductControl identity for a real connection. It is never rendered
   *  as product copy, but lets its row ask the correct owner to act. */
  control?: { authorityId: "local" | "enclavis"; connectionId: string; signsInAgain?: boolean; /** The harness whose sign in this uses, and what is wrong with it now. */ borrowed?: Borrowed; /** Connect keeps it; the owner cannot remove it. */ fixed?: boolean; lastChecked?: string; lastCheckFailed?: "no_answer" | "credential_rejected"; /** The address it reaches, where the owner can change it and its key in place. */ edits?: { address: string; keyed: boolean; environment?: true; clientCredentials?: true; /** The client sign in as saved, without its secret. */ client?: { tokenEndpoint: string; clientId: string; scopes: readonly string[]; audience?: string; clientAuthentication: "basic" | "body" | "jwt_bearer" } } };
  /** The name the owner typed for it, where that is not the provider's own name. */
  typed?: string;
  /** What kind of provider it is, where its name is the owner's own and says nothing of that. */
  kind?: string;
  /** Each sign in behind one provider, when it has more than one, so each can
   *  be told apart and removed on its own. */
  signIns?: { label: string; way: string; added?: string; newest?: boolean; state: string; control: { authorityId: "local" | "enclavis"; connectionId: string; signsInAgain?: boolean; borrowed?: Borrowed; lastChecked?: string; lastCheckFailed?: "no_answer" | "credential_rejected" } }[];
  /** Exact owner address for a model a connection lists, and the owner's
   *  switch on it. One row stands for every sign in of its provider that lists
   *  it, so the switch turns the model on or off in each of them. */
  modelControl?: {
    authorityId: "local" | "enclavis";
    connectionId: string;
    connectionGeneration: number;
    operationKey: string;
    enabled: boolean;
    connectionIds: readonly string[];
  };
  /** Stable selector for invocation-ledger usage on this detail page. */
  usageControl?:
    | { kind: "provider"; connectionIds: readonly string[] }
    | { kind: "model"; connectionId: string; operationKey: string }
    | { kind: "agent"; agentId: string }
    | { kind: "connection"; connectionId: string };
  /** Opaque Package identity retained so management actions use the Packages
   * owner rather than the prototype flow state. */
  packageControl?: { packageId: string; revision: number; lifecycleState: string; desiredState: "enabled" | "disabled"; source?: { kind: string; locator: string }; label?: string; license?: string; trouble?: string; harnesses?: readonly PackageHarness[]; toolSource?: { protocol: import("../../../../packages/connect/src/contracts/types").ToolProtocolV1; source: string } };
  accessControl?: AccessControl;
  /** Opaque AgentAccess identity retained for owner-plan actions. */
  agentControl?: Pick<import("../../../../packages/connect/src/contracts/agent-types").AgentSummaryV1, "modelAttached" | "enclavisModels"> & {
    generation?: number;
    agentId: string; attachmentId?: string; installed: boolean; attached: boolean; modelCapable: boolean; toolsCapable: boolean; toolsAttached: boolean; updateAvailable: boolean; needsRepair: boolean; needsDetach?: true; signsIn?: true; supported: boolean; workbenchEligible: boolean; acquire?: "connect" | "vendor"; page?: string; paneRefusal?: { cause: string; fix: string; startsInTerminal?: true }; repair?: { cause: string; fix: string }; alwaysAllowed?: readonly import("../../../../packages/connect/src/contracts/types").ApprovalRuleV1[];
  };
  context?: string;
  /** What a model costs, in the provider's own terms. It is on the thing as
   *  well as in its fields, because the list shows it beside the name and a
   *  list should not be reading labels off a panel to do that. */
  cost?: string;
  /** Who may reach for this: every agent, or a named few. A model carries it
   *  and so does a connection, because both answer the same question and a
   *  second word for the second one would be the same permission stored
   *  twice. */
  offer?: "all" | string[] | null;
  /** How far each of those agents may go, keyed by agent name. Absent means
   *  the default, so a connection open to everybody needs no entries at all
   *  and attaching a new agent cannot leave a hole. Every screen reads this
   *  one, and every write works it out from `asked` below rather than setting
   *  it beside the contributions and hoping the two agree. */
  rules?: Record<string, Limit>;
  /** What each source asked for, keyed agent name, then source, then the
   *  limit that source contributed. "you" is the person; anything else is a
   *  package by name. Access stands while one contribution stands, and
   *  `rules` above is worked out from the contributions still standing, so
   *  removing one source takes away its own answer and no one else's. Two
   *  packages wanting different limits keep both, which one shared limit and
   *  one remembered earlier value could not. Absent means the access, if
   *  there is any, is yours at the limit the pair already carries. */
  asked?: Record<string, Record<string, Limit>>;
  acts?: Area[];
  /** null where the place holds none, because it signed in instead. */
  keys?: Key[] | null;
  /** What happens when the key doing the work stops working. Only a place
   *  holding keys is ever asked. */
  turn?: Turn;
  /** Everything a connection is: how it gets in, who the provider said you
   *  are, what it may do, and how it stands. Absent on everything that is not
   *  a connection. */
  link?: Link;
  /** The service this connection is to, where the stored name carries more
   *  than that. Two Gmail connections need two names to be addressed and
   *  revoked apart, so the name carries the account and the screen reads
   *  this. */
  what?: string;
  /** The catalogue row this connection was added from, read off its address. */
  listed?: string;
  plan?: string;
  /** An app you registered yourself rather than one Connect ships. */
  own?: boolean;
  address?: string;
  /** Set while a lifecycle action is mid-flight. */
  busy?: string;
  /** Wants your attention: drifted, or waiting on an approval. */
  warn?: boolean;
  /** Found on this Mac but not attached, or found but not yet given a way in. */
  idle?: boolean;
  /** The Browser connection, which its setup decides how to show. */
  browser?: true;
  /** What to do about the state it is in, where a sentence of its own says it. */
  fix?: string;

  /* ---------------- an agent, on its two axes ---------------- */

  /** What is on the Mac. Kept apart from `attach` because detaching an agent
   *  must not be able to make the program disappear. */
  install?: AgentInstall;
  /** Whether Connect drives it. */
  attach?: AgentAttach;
  /** Whether an agent pane is certified for this Connect, this host and this
   *  agent at this version. Never inferred from the row being Ready. */
  pane?: AgentPane;
  /** The publisher has a later release out. A version behind is still a
   *  working install, so this is a flag and not an installation state. */
  fresh?: boolean;
  /** Its config was changed outside Connect. This is about the file Connect
   *  writes, not about the program on disk, which is why it is not Damaged. */
  drift?: boolean;

  /* ---------------- a skill, on its own axes ---------------- */

  /** Turned on. Kept apart from the copies below, because a skill waiting on a
   *  connection is still a skill you turned on. */
  on?: boolean;
  /** Who wrote it. Held on the thing as well as in its fields, because the row
   *  says where a skill came from before the page is ever opened. */
  who?: string;
  /** The connections it expects to find. A skill reaches for nothing on its
   *  own, so this is a list of what it will ask an agent for, never a grant. */
  needs?: string[];
  /** The connections an agent has been pointed at. It is held apart from
   *  needs, which on an agent is a list of sentences about what it may do on
   *  this Mac rather than a list of services. One list of two meanings would
   *  have had the page offering to connect "Read and write files". */
  sources?: string[];
  /** Which exact connection answers each thing it needs. A need names a
   *  service; a connection is one account on that service. Without this a
   *  skill that said Google Drive on a Mac holding two Drive accounts was
   *  saying which service, never whose mailbox, and the page that resolved it
   *  was choosing for them. */
  uses?: Record<string, string>;
  /** One entry per agent Connect wrote it to. Enabled is a fact per agent, and
   *  a single word over five agents hid the one whose copy never landed. */
  copies?: Copy[];
  /** The revision this Mac now holds, where an update has moved it past the
   *  one the catalogue publishes. Absent until it does, so the catalogue stays
   *  the single place a shipped revision is written down. */
  rev?: string;

  /* ---------------- a package, on its own axis ---------------- */

  /** Which agents this package's contributions were written to, and how far
   *  each may go on what it reads. It is held here rather than only on the
   *  connections, because a package that reaches nothing still gave writing
   *  to somebody, and removing it has to know who to take it back from. */
  gave?: Record<string, Limit>;
}

/* The keys are listed as a value, not only as a type, because the code that
   walks every section needs a list it can trust. `SECTIONS` also carries
   `apps`, which is not a section and holds no marks. */
/* The order here is the order of the three nodes on Home and the order of the
   rail buttons, so a section never sits in one place on the canvas and another
   in the spine.
   "connections" is the internal word. On screen it is Apps & data, because
   nobody wants to create a connection record: they want to connect Slack.
   There was a sixth key here, "toolkits", holding saved rules about the things
   you had connected. It was removed rather than renamed: who may use an
   account is a fact about that account and that agent, and keeping it in a
   third object meant the same permission was written in two places and read
   from neither. */
/** How far one agent may go on one connection: read it, ask before it changes
 *  anything, or go ahead. Kept apart from Rule above, which is about one
 *  action rather than about one pair, and named here rather than beside the
 *  resolver because a Thing carries it and a Thing may not import the
 *  resolver. */
export type Limit = "read" | "ask" | "write";

export interface AccessAction {
  readonly operationKey: string;
  readonly label: string;
  readonly description: string;
  /** The matching toolkit rule. Trust settings can relax the source floor, but not this rule. */
  readonly policy: "allow" | "require_approval" | "block";
  readonly sourceFloor?: "allow" | "require_approval";
}

export interface AccessTarget {
  readonly connectionId: string;
  readonly agentId?: string;
  readonly authorityId: "local" | "enclavis";
  readonly label: string;
  readonly selected: boolean;
  readonly limit: Limit;
  readonly mixed?: boolean;
  readonly actions: readonly AccessAction[];
  readonly disabledReason?: string;
  readonly toolkit?: AccessControl["toolkit"];
}

export interface AccessControl {
  readonly kind: "agent" | "connection";
  /** Other attached harnesses governed by this same set of rules. */
  readonly sharedWith?: readonly string[];
  readonly ownerId: string;
  readonly ownerLabel: string;
  readonly toolkit: {
    readonly toolkitId: string;
    readonly generation: number;
    readonly slug: string;
    readonly label: string;
    readonly defaultAction: "allow" | "require_approval" | "block";
    readonly capabilities: readonly "financial"[];
    readonly rules: readonly {
      readonly ruleId: string;
      readonly position: number;
      readonly selector: {
        readonly schema: "ToolkitSelectorV1";
        readonly authorityId?: "local" | "enclavis";
        readonly connectionId?: string;
        readonly resourceKind?: "tool";
        readonly operationKey?: { readonly kind: "exact" | "prefix"; readonly value: string };
      };
      readonly action: "allow" | "require_approval" | "block";
    }[];
  };
  readonly targets: readonly AccessTarget[];
}

export const SECTION_KEYS = ["models", "agents", "skills", "connections", "packages"] as const;
export type SectionKey = (typeof SECTION_KEYS)[number];

/** Models are the exception in here: the marks are the places models come
 *  from, the rows are the models themselves, and both carry their own page. */
export interface Section {
  /** The button on the list page: "Add provider". */
  add: string;
  /** The action on the Home node, in the product's own words: "Add models".
   *  It is a separate line from `add` because Home speaks to someone who has
   *  nothing yet, and the list page speaks to someone already inside it. */
  act: string;
  /** What the node says when the section is empty. */
  none: string;
  /** The word for one of these, used wherever a count is read aloud. */
  one: string;
  marks: Thing[];
  rows?: Thing[];
}

export type World = Record<SectionKey, Section> & {
  /* The requests an agent has stopped on and is waiting for an answer to.
     They sit beside the sections rather than inside one, because a waiting
     request belongs to an agent and an account at once and putting it in
     either list would make the other one wrong. */
  asks?: Ask[];
};

/* ---------------- usage ---------------- */

export interface Call {
  at: number;
  agent: string;
  model: string;
  from: string;
  /** The exact Connection it was asked through, named the way the Connections
   *  list names it, or null where the agent reached for nothing outside
   *  itself. This is an identity, not a service: two GitHub accounts are two
   *  Connections, and a total that merged them could not say which account did
   *  the work. What was invoked through it is a separate fact, kept as its own
   *  line in the tool log, so a built in tool an agent carries is never
   *  presented as a Connection. */
  conn: string | null;
  /** Input splits two ways because they are priced two ways. `input` is the
   *  whole of it; `cached` is the part that was already paid for once. */
  input: number;
  cached: number;
  output: number;
  think: number;
  /** What it would cost at list price, and what it actually cost. On a flat
   *  fee those differ, which is how a plan can show what it is worth. */
  list: number;
  paid: number;
  /** How long the first token took, and how long the whole call took. */
  ttft: number;
  took: number;
  failed: boolean;
  /** Which account at the provider the call was routed through. It is a fact
   *  about the call, not about the agent: one agent can be signed in to two
   *  accounts at one provider, and the plan that paid is worked out from this
   *  and the provider rather than stored a second time. */
  seat: string;
}

/** One line in the tool log. A turn calls a tool more than once, so each call
 *  is its own line rather than a number on the turn. */
export interface ToolCall extends Call {
  name: string;
  /** The connection it came through. Absent when the agent owns the tool. */
  door?: string;
  own?: boolean;
  /** What the tool answered, read back as input on the next turn. This is the
   *  number that quietly fills a context window. */
  read: number;
}

export interface Totals {
  calls: number;
  input: number;
  cached: number;
  output: number;
  think: number;
  tokens: number;
  paid: number;
  list: number;
  failed: number;
}

/** One row of a bar chart: a dimension split by size. */
export interface Split {
  name: string;
  calls: number;
  tokens: number;
  read: number;
  paid: number;
  list: number;
  logo?: string;
  mark?: string;
  icon?: string;
  /** A tool the agent carries itself, rather than one reached through a door. */
  own?: boolean;
  sub?: string | null;
  /** Where the row leads when it is followed. */
  to?: Spot;
}

/** What a picked row turned out to be: a kind, and a name within that kind. */
export interface Spot {
  kind: string;
  name: string;
  /** A day names itself by its start and its width, not by a column value. */
  at?: number;
  step?: number;
  /** A lens is a whole section read down one column. */
  key?: SectionKey;
}

/** One bucket on a time line, kept even when empty so a quiet stretch holds
 *  its place instead of closing up. */
export interface Bucket {
  at: number;
  calls: number;
  tokens: number;
  list: number;
}

/* ---------------- how Connect itself is doing ---------------- */

/** The five things Connect can be. Every one of them is a word a person would
 *  use. None of them names a daemon, a port or a process, because a person who
 *  cannot start their agents is not helped by a PID. */
export type Health = "Ready" | "Starting" | "Stopped" | "Recovering" | "Needs attention";

/** One thing that genuinely wants the user. It is never a warning for its own
 *  sake: if there is nothing to do about it, it does not belong here. */
export interface Attend {
  /** Steady across a rerender, so an item that is being worked on keeps its
   *  place while its neighbours come and go. */
  id: string;
  /** What happened, in the words of someone who did not write it. */
  title: string;
  /** Why it matters and what it costs, in one sentence. */
  body: string;
  /** How much it hurts. "Waiting" is not a fault: it is work you asked for
   *  that is standing still until you answer. */
  level: "Waiting" | "Degraded" | "Blocked";
  /** The one thing to do about it. */
  act: string;
  /** Where that action leads, when it leads anywhere. */
  to?: { open: string; detail?: string };
  /** The engineering behind the sentence, folded away until it is asked for.
   *  This is the only place in Home a port or a path may appear. */
  detail?: string;
  /** Something wrong with Connect itself, rather than with a thing inside it.
   *  While Connect is unwell nothing else in the band can be acted on, so this
   *  is what decides the order of the list. */
  self?: boolean;
  /** The mark of the thing it happened to, so the eye finds it before the
   *  sentence is read. */
  logo?: string;
  mark?: string;
  /** Opaque invocation continuation supplied by ProductControl. */
  controlApproval?: { authorityId?: "local" | "enclavis"; invocationId: string; continuationId: string; prompt: string; card?: import("../../../../packages/connect/src/contracts/types").ApprovalCardV1 };
  /** A harness's own question that waits for the person. */
  controlQuestion?: import("../../../../packages/connect/src/contracts/types").HarnessQuestionV1;
  controlAction?: "workbench_update" | "restart_connect" | "check_keychain" | "agent_detach" | "agent_repair";
  /** A waiting MCP app sign in whose request sheet Open shows again. */
  signInRequestId?: string;
  /** The harness a Detach or Fix from Needs you acts on. */
  controlAgentId?: string;
  /** A plan sign in on this Mac that Connect can finish or cancel. */
  controlSignIn?: { planId: string; planDigest: string; connectionId: string; label: string };
  controlOperation?: "install" | "update" | "repair";
  controlTargetVersion?: string;
  icon?: string;
}

/** Where the user stands with their Enclavis account. Local Connect never
 *  needs one, so this is a secondary fact about the window, not a gate. */
export type SignedState = "out" | "pending" | "in";

/** Everything that is true about the window besides what is in it. A named
 *  scenario is exactly one of these, which is why every failure state can be
 *  opened, looked at and left without a backend. */
/** What happens the next time Connect checks a provider. "fine" is the
 *  ordinary day and is what every stage that says nothing gets. The rest are
 *  the ways a check ends badly, written down so each one can be stood in
 *  rather than described. A failure with no words in a file has no words on
 *  screen either. */
export type Mood = "fine" | "rejected" | "unreachable" | "silent" | "empty" | "limited";

/** The same idea for agents. Installing one is the only thing in Connect that
 *  changes the machine rather than a setting, and every way it can go wrong is
 *  a different sentence: a refusal from the system, a download that does not
 *  match what was promised, a file somebody else already owns. None of them is
 *  "something went wrong", so each is written down and can be stood in. */
export type AgentMood =
  | "fine"
  /** The binary is not where Connect left it. */
  | "missing"
  /** It is here and too old to drive. */
  | "old"
  /** The system refused to let Connect write where it needed to. */
  | "denied"
  /** The download did not match the digest it was promised. */
  | "unsigned"
  /** Something else already owns the config file. */
  | "clash"
  /** It is attached and cannot reach a model. */
  | "no-model"
  /** It is attached and cannot reach a tool. */
  | "no-tool"
  /** The terminal it opens in is not there. */
  | "no-bench"
  /** The update would not start, and the version you had was put back. */
  | "roll";

/** The same idea for skills. A skill adds no permissions, so none of these is
 *  a security failure: every one is a fact about a file that is not where
 *  Connect believes it is, or writing that does not say what it should. */
export type SkillMood =
  | "fine"
  /** The folder holds no SKILL.md, so there is nothing to read. */
  | "no-skill-md"
  /** There is a SKILL.md and it does not say what a skill has to say. */
  | "bad-skill"
  /** The update would not settle, and the revision you had was put back. */
  | "roll"
  /** The system refused to let Connect write the copy. */
  | "denied";

export interface Stage {
  key: string;
  /** What the next provider check finds. Absent means it finds what it went
   *  looking for. */
  check?: Mood;
  /** What the next agent install, check or open finds. Absent means it works. */
  agent?: AgentMood;
  /** What the switcher calls it. */
  title: string;
  health: Health;
  /** Shown under the health word when the plain word is not enough. */
  because?: string;
  /** How long the mark builds for. Zero means Home is simply there. */
  wait: number;
  /** Bounded progress, 0 to 1, while Connect is putting itself back. */
  progress?: number;
  attend: Attend[];
  signed: SignedState;
  /** How the Enclavis Account is doing, where that is more than signed in or
   *  out. It carries the ways signing in ends badly and the two ways the
   *  hosted side stops answering, so no screen has to work either out. */
  account?: AccountMood;
  /** Who the user is once signed in. */
  who?: string;
  /** One thing this scenario is about, opened as soon as it is chosen. A state
   *  whose whole point is one connection should not have to be hunted for in a
   *  list of fifteen. */
  shows?: { key: SectionKey; name: string };
  /** A provider whose user-owned app is already registered, named by service.
   *  The registration lives on the connection, so a scenario about the state
   *  after registering says which connection rather than carrying a second
   *  copy of what was registered. */
  setup?: string;
  /** Agents put into a state the resting seed does not carry. A scenario that
   *  says an agent is missing has to make the row say Missing too, or the band
   *  on Home describes a page that disagrees with it. */
  agents?: Record<string, Partial<Thing> & {
    /** Field lines to put right, found by their current label. A row that says
     *  Damaged over a page still reading "Would land at" is two claims about
     *  one file. Give a pair to change the label as well as the value. */
    say?: Record<string, string | [string, string]>;
  }>;
  /** What the next skill import, update or write finds. Absent means it works. */
  skill?: SkillMood;
  /** What the record of usage looks like, and what the plans say about
   *  themselves. Absent means a machine that has been watched all along and
   *  providers that answer. */
  usage?: UsageMood;
  /** The next usage export cannot be written. */
  exportFail?: boolean;
  /** Skills put into a state the resting seed does not carry. */
  skills?: Record<string, Partial<Thing>>;
  /** True in a browser, where Connect cannot start, stop or remove itself.
   *  Those actions are shown and disabled rather than hidden, so the browser
   *  never quietly claims to be the app. */
  limited?: boolean;
  /** Every motion replaced by an immediate change of state. */
  still?: boolean;
  /** Counts are from the last time Connect was running, so they are shown as
   *  what was last known rather than as what is true now. */
  stale?: boolean;
  /** Nothing reachable over the network is working, and that is not a fault. */
  offline?: boolean;
  /** A quiet line at the foot of Home. */
  update?: string;
  /** How the next Connect update ends. Absent means it installs, restarts and
   *  comes back. An update is the one thing Connect does to itself, so the
   *  four ways it goes wrong are written down rather than left to chance. */
  updateEnd?: "download" | "signature" | "interrupted" | "restart";
  /** What is wrong with Connect itself, by name. One key into one written
   *  list, so the header, the Needs you band and Diagnostics cannot describe
   *  three different faults. */
  trouble?: string;
  /** How the next restart ends. Absent means Connect comes back ready. */
  restartFails?: boolean;
  /** The next diagnostics export cannot be written. */
  doctorFail?: boolean;
  /** A page this scenario is about, opened as soon as it is chosen. A state
   *  whose whole point is on one page should not have to be hunted for. */
  opens?: string;
  /** Which way out of Connect this scenario stands in, opened straight away
   *  for the same reason. */
  removing?: "keep" | "all";
  /** The world this stage starts from. Absent means the full one. */
  empty?: boolean;
}
