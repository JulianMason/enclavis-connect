/** Where a built tool may put a connection's sealed key: a header, a query value or a top level JSON body field. */
export interface BuiltToolPlacementV1 { readonly in: "header" | "query" | "body"; readonly name: string }
/** A connection whose key a built tool gets, the alias its program names it by, and where the key may go. */
export interface BuiltToolConnectionV1 { readonly alias: string; readonly connectionId: string; readonly placement: BuiltToolPlacementV1 }

/**
 * One version of a tool a harness built for itself. Nothing runs until the
 * owner makes a version live, and only one version of a name is live.
 */
export interface BuiltToolV1 {
  readonly name: string;
  readonly version: number;
  readonly description: string;
  /** The JSON input schema, as text. */
  readonly inputSchema: string;
  readonly source: string;
  readonly sourceSha256: string;
  readonly hosts: readonly string[];
  readonly connections: readonly BuiltToolConnectionV1[];
  readonly class: "read" | "write";
  readonly proposerAgent: string;
  readonly status: "proposed" | "live" | "declined" | "retired";
  readonly proposedAt: string;
  readonly decidedAt?: string;
  /** Every file of the tool's folder beside main.js, which is the source, keyed by its path in the folder. Skills are skills/*.md. */
  readonly files: Readonly<Record<string, string>>;
  /** What changed, in the words of whoever saved this version. */
  readonly message?: string;
  /** Where this version came from when it was not written here: a GitHub folder at one commit, or an Executor app. */
  readonly origin?: BuiltToolOriginV1;
}

/** Where a version came from. A GitHub origin is pinned to one commit, so a check for an update compares commits. */
export interface BuiltToolOriginV1 {
  readonly kind: "github" | "executor";
  /** owner/name for GitHub; the app's folder name for an Executor import. */
  readonly locator: string;
  readonly path?: string;
  readonly ref?: string;
  readonly commit?: string;
  /** The GitHub connection whose key reads a private repository. */
  readonly connectionId?: string;
}

/** The person brings a tool in from somewhere else, or checks its source for an update. Each new version waits for their Make live. */
export type BuiltToolSourceChangeV1 =
  | { readonly op: "github_add"; readonly agentId: string; readonly locator: string; readonly path?: string; readonly ref?: string; readonly connectionId?: string }
  | { readonly op: "github_check"; readonly name: string }
  /** An Executor app folder the CLI read: its text files by path, and its folder name. */
  | { readonly op: "executor_import"; readonly agentId: string; readonly label: string; readonly files: Readonly<Record<string, string>>; readonly name?: string }
  /** The person's own change on top of the newest version: files to write, null to remove one, and what changed in words. */
  | { readonly op: "edit"; readonly name: string; readonly baseVersion: number; readonly message: string; readonly files: Readonly<Record<string, string | null>>; readonly description?: string; readonly inputSchema?: Readonly<Record<string, unknown>> };

/** What an import brought over and what it left, in words for the person. */
export interface BuiltToolSourceReportV1 {
  readonly brought: readonly string[];
  readonly left: readonly string[];
}

/** What a source change saved: the new version and the one to compare it with, or why nothing changed. */
export interface BuiltToolSourceChangedV1 {
  readonly schema: "BuiltToolSourceChangedV1";
  readonly op: BuiltToolSourceChangeV1["op"];
  readonly name: string;
  readonly version?: number;
  /** The version the files view compares with, so the person reads what changed: the live one, else the one before. */
  readonly against?: number;
  readonly changed?: readonly string[];
  readonly report?: BuiltToolSourceReportV1;
  readonly message: string;
}

/** One npm package a version loads, as the owner sees it before Make live. */
export interface BuiltToolPackageV1 {
  readonly name: string;
  readonly version: string;
  /** The size of the package as the registry sent it. */
  readonly bytes: number;
  readonly description: string;
  /** The package names an install script. Connect never runs it. */
  readonly installScript: boolean;
  /** The live version does not load it, so Make live must approve it by name@version. */
  readonly isNew: boolean;
}

/** One action a tool's operations.json names. A harness calls it by its own path, tool.action, with its own input and its own read or write mark. */
export interface BuiltToolActionV1 {
  readonly name: string;
  readonly description: string;
  readonly class: "read" | "write";
  /** The JSON input schema, as text. */
  readonly inputSchema: string;
}

/**
 * One connection a tool's needs.json says it needs, under the alias its
 * program names it by. named: the tool names a connection for it. connected:
 * a connection at this address is there, and the tool's next version can name
 * it. missing: the person has not connected it yet.
 */
export interface BuiltToolNeedV1 {
  readonly alias: string;
  readonly name: string;
  readonly address: string;
  readonly protocol: "mcp" | "openapi" | "graphql";
  readonly state: "named" | "connected" | "missing";
}

export type BuiltToolDecisionV1 = "make_live" | "decline" | "rollback" | "retire";
export type BuiltToolEventKindV1 = "proposed" | "made_live" | "declined" | "rolled_back" | "retired" | "ran" | "allow_ended";

/** One version as the tool list shows it: no file text and no input schema, so the list stays one small answer. BuiltToolFilesV1 holds the rest. */
export type BuiltToolSummaryV1 = Omit<BuiltToolV1, "source" | "files" | "inputSchema"> & { readonly inputSha256: string; readonly fileCount: number; readonly folderBytes: number };

/** One version's folder for the tool sheet: its input, each file's size, and the text of the files asked for that fit in one answer. */
export interface BuiltToolFilesV1 {
  readonly schema: "BuiltToolFilesV1";
  readonly name: string;
  readonly version: number;
  readonly inputSchema: string;
  /** The actions operations.json names, when it names any. */
  readonly actions?: readonly BuiltToolActionV1[];
  /** The connections needs.json names, when it names any. */
  readonly needs?: readonly BuiltToolNeedV1[];
  /** The npm packages package-lock.json pins, when it pins any. */
  readonly packages?: readonly BuiltToolPackageV1[];
  /** main.js first, then every other file: its path, its size in bytes and a short digest, so two versions compare without their text. */
  readonly files: readonly (readonly [path: string, bytes: number, digest: string])[];
  /** Files left off the list for room. */
  readonly unlisted: number;
  readonly texts: Readonly<Record<string, string>>;
  /** How many files asked for did not fit in the answer, so their text is not in texts. */
  readonly left: number;
}

/** Every version for the review view. Labels name the proposer and each connection, keyed by its alias. */
/** A schedule as the Connect window reads it: who runs it, who proposed it, whether each run that changes something asks first, and its public address. */
export type ScheduleReadV1 = ScheduleV1 & { readonly agentLabel: string; readonly proposerLabel?: string; readonly asksEachRun: boolean; readonly public?: SchedulePublicV1 };
export interface BuiltToolsReadV1 {
  readonly schema: "BuiltToolsReadV1";
  /** Per tool, how many older versions the list leaves out to stay one answer. */
  readonly older: Readonly<Record<string, number>>;
  /** This page of tools, in name order: where it starts, where the next starts, and how many tools there are. */
  readonly page: { readonly start: number; readonly next?: number; readonly total: number };
  /** Tools and schedules on any page that wait for the person. */
  readonly waiting: number;
  /** Per tool, how many more schedules it has than the read shows. */
  readonly schedulesLeft: Readonly<Record<string, number>>;
  readonly tools: readonly (BuiltToolSummaryV1 & { readonly proposerLabel: string; /** Who saved this version: You, or the harness. */ readonly savedByLabel: string; readonly connectionLabels: Readonly<Record<string, string>>; readonly limits: BuiltToolLimitsV1 })[];
  readonly schedules: readonly ScheduleReadV1[];
  /** Schedules that run a script, newest first, with each tool the script may call in plain words, and whether Connect can keep the woken harness to reading. */
  readonly scripts: readonly (ScheduleReadV1 & { readonly toolLabels: readonly string[]; readonly holdsReading: boolean })[];
  /** Why no webhook trigger can be made reachable from the internet now, in plain words, and whether signing in to Enclavis is the way on. */
  readonly publicUnavailable?: { readonly said: string; readonly signIn: boolean };
  /** What setting a hook up at a provider can use: the person's connections, and the providers still waiting for sign in setup. */
  readonly publicSetup: { readonly connections: readonly { readonly connectionId: string; readonly label: string }[]; readonly waiting: readonly WebhookProviderV1[] };
  /** Past scheduled runs of every schedule, removed ones too, newest first, with the harness each ran as. */
  readonly pastRuns: readonly (ScheduleRunV1 & { readonly tool: string; readonly agentLabel: string })[];
  /** Attached harnesses a person can pick to own a schedule. */
  readonly harnesses: readonly { readonly agentId: string; readonly label: string }[];
  /** Per tool, the events it sent and who listens: schedules of other tools and harness subscriptions. */
  readonly events: Readonly<Record<string, ToolEventsV1>>;
  /** Every event a trigger may name: Connect's own and those live tools sent. */
  readonly eventNames: readonly string[];
}

export type ScheduleDayV1 = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";
/** When a schedule runs, in the Mac's time zone. `at` is 24 hour HH:MM. */
export type ScheduleTimetableV1 =
  | { readonly kind: "every"; readonly minutes: number }
  | { readonly kind: "daily"; readonly at: string }
  | { readonly kind: "weekly"; readonly days: readonly ScheduleDayV1[]; readonly at: string }
  /** Five field cron in an IANA time zone. A harness may propose it; the person sees it in words. */
  | { readonly kind: "cron"; readonly cron: string; readonly zone: string }
  /** Runs when a signed call reaches its webhook address on this Mac. */
  | { readonly kind: "webhook" }
  /** Runs when another built tool or Connect sends this event, such as board.card.added or connect.run.finished. */
  | { readonly kind: "event"; readonly event: string };
export interface ToolEventsV1 {
  readonly sent: readonly { readonly name: string; readonly count: number; readonly lastAt: string }[];
  readonly listeners: readonly { readonly event: string; readonly label: string; readonly status: string }[];
}
/** A named token the person made for one harness, as the harness page lists it. The token itself is never read back. */
export interface HarnessTokenV1 { readonly tokenId: string; readonly name: string; readonly createdAt: string; readonly expiresAt: string | null; readonly lastUsedAt: string | null }
/** A model delegation the owner issued: another Connect may call this one's models with it, and nothing else, until it ends. A null end lasts until the owner revokes it. */
export interface ModelDelegationV1 { readonly tokenId: string; readonly label: string; /** The models it may use; null means any. */ readonly models: readonly string[] | null; readonly createdAt: string; readonly expiresAt: string | null; readonly lastUsedAt: string | null; readonly calls: number }
export interface ModelDelegationsV1 { readonly schema: "ModelDelegationsV1"; readonly delegations: readonly ModelDelegationV1[] }
export interface HarnessTokensV1 { readonly schema: "HarnessTokensV1"; readonly agentId: string; readonly tokens: readonly HarnessTokenV1[]; readonly cap: number | null; /** Whether the connect command is on PATH in ~/.local/bin; no_app when Connect runs outside its app. */ readonly command: "linked" | "not_linked" | "no_app" }
/** The Settings row for the command line tool: whether connect and enclavis-connect are linked in ~/.local/bin, whether the shell looks there, and the line that makes it look. */
export interface CommandLineV1 { readonly schema: "CommandLineV1"; readonly state: "linked" | "not_linked" | "no_app"; readonly onPath: boolean; readonly profile: string; readonly line: string; /** Connect added its marked line to profile. */ readonly added: boolean; /** The login shell is one Connect knows and its startup file can be written. */ readonly canAdd: boolean }
export type HarnessTokenChangeV1 = { readonly op: "make"; readonly agentId: string; readonly name: string; readonly lifetimeMs: number | null } | { readonly op: "delegate"; readonly agentId: "delegation"; readonly name: string; readonly lifetimeMs?: number | null; readonly models?: readonly string[] } | { readonly op: "revoke"; readonly agentId: string; readonly tokenId: string } | { readonly op: "rotate"; readonly agentId: string; readonly tokenId: string; readonly overlapMs?: number } | { readonly op: "link_command"; readonly agentId: string };
export type ScheduleRunResultV1 = "running" | "waiting" | "succeeded" | "failed" | "denied" | "expired" | "skipped" | "stopped";
/** What a script run that finished did: stayed quiet with no model, is waking its harness, or woke it. */
export type ScheduleRunOutcomeV1 = "quiet" | "waking" | "woke";
export interface ScheduleRunV1 { readonly slotAt: string; readonly startedAt: string; readonly finishedAt?: string; readonly result: ScheduleRunResultV1; readonly version?: number; readonly reason?: string; readonly outcome?: ScheduleRunOutcomeV1 }
/** One live built tool with a fixed input on a timetable. It runs the live version under the scope of the harness it belongs to. */
export interface ScheduleV1 {
  readonly scheduleId: string;
  readonly tool: string;
  /** The action a run calls, for a tool with actions. */
  readonly action?: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly when: ScheduleTimetableV1;
  /** A cron timetable in plain words. */
  readonly whenText?: string;
  readonly agentId: string;
  readonly proposerAgent?: string;
  readonly status: "proposed" | "live" | "paused" | "declined" | "removed";
  readonly pauseReason?: string;
  /** The tool version the person confirmed. A different live version pauses the schedule. */
  readonly version?: number;
  readonly nextAt?: string;
  readonly failures: number;
  readonly createdAt: string;
  /** The latest runs, newest first. */
  readonly runs: readonly ScheduleRunV1[];
  /** A schedule that runs a short script in place of a built tool: tool is its name, and runs may call only these tool paths.
   * A wake starts in folder when the harness named one, else in the home folder, and may change files only when writes is true. */
  readonly script?: { readonly code: string; readonly tools: readonly string[]; readonly folder?: string; readonly writes: boolean };
}
/** A person's change to a schedule. create, make_live, edit, resume and run_now give power and take the Connect window; pause, decline, remove and stop only take it away. Stop with an invocationId stops a built tool run a harness started. */
export interface ScheduleChangeV1 {
  readonly op: "create" | "make_live" | "decline" | "edit" | "resume" | "pause" | "remove" | "run_now" | "stop" | "new_secret" | "public";
  readonly scheduleId?: string;
  readonly tool?: string;
  readonly action?: string;
  readonly input?: Readonly<Record<string, unknown>>;
  readonly when?: ScheduleTimetableV1;
  readonly agentId?: string;
  readonly invocationId?: string;
  /** For make_live of a script schedule with a folder: whether a wake may change files there. Off, or left out, keeps it to reading. */
  readonly wakeWrites?: boolean;
  /** For public: on gives a webhook trigger an address at Enclavis, which keeps calls while this Mac is away; off takes it away. The provider says who signs its calls, and a secret the provider made is given here. */
  readonly public?: { readonly on: boolean; readonly provider?: WebhookProviderV1; readonly secret?: string; readonly setup?: WebhookSetupV1 };
}
export type WebhookProviderV1 = "generic" | "github" | "linear" | "stripe" | "slack" | "google" | "gmail" | "microsoft";
/** Sets the hook up at the provider with one of the person's connections. The target is the GitHub repository as owner/name, the Linear team id or empty for every public team, the Slack app id, or the Google calendar or empty for the primary one; Stripe takes none. */
export interface WebhookSetupV1 { readonly connection: string; readonly target?: string }
/** A webhook trigger's public address, which Enclavis keeps, who signs the calls that come to it, and the hook Connect set up at the provider. */
export interface SchedulePublicV1 {
  readonly address: string;
  readonly provider: WebhookProviderV1;
  readonly setup?: { readonly state: "registered" | "retrying" | "failed"; readonly said?: string; readonly connectionId?: string; readonly connectionLabel?: string; readonly target?: string };
}

/** What a harness gets back when it proposes a tool. */
export type BuiltToolProposalV1 =
  | { readonly schema: "BuiltToolProposalV1"; readonly status: "saved"; readonly name: string; readonly version: number; readonly message: string }
  | { readonly schema: "BuiltToolProposalV1"; readonly status: "refused"; readonly message: string };

/** A part of a large change that save_tool holds until the call that saves it. */
export type BuiltToolStagedV1 = { readonly schema: "BuiltToolStagedV1"; readonly status: "staged"; readonly message: string };

/** How long one run of a version may take, how many sends it may make, and how many calls its harness may run at once. */
export interface BuiltToolLimitsV1 { readonly minutes: number; readonly sends: number; readonly steps: boolean; readonly running?: number; /** How many files and KiB the tool's folder may hold, as Trust sets for its harness. */ readonly files: number; readonly kib: number }

/** A built tool as a file the person can keep or share. Connections are named by their label, never by an id or a key. */
export interface BuiltToolFileV1 {
  readonly schema: "EnclavisBuiltToolV1";
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly source: string;
  readonly hosts: readonly string[];
  readonly class: "read" | "write";
  readonly connections: readonly { readonly alias: string; readonly connection: string; readonly placement: BuiltToolPlacementV1 }[];
  /** The rest of the folder beside main.js, by path. */
  readonly files?: Readonly<Record<string, string>>;
}

/** One run the person started by hand. The reference finds it in Activity. */
export interface BuiltToolRunV1 {
  readonly schema: "BuiltToolRunV1";
  readonly reference?: string;
  readonly status: "completed" | "failed" | "waiting" | "running" | "unknown";
  /** The result as JSON text, when it came back inline. */
  readonly result?: string;
  readonly message?: string;
}

/** What a harness sends to propose a tool. `attachmentId` is set by Connect from the caller, never by the harness. */
export interface BuiltToolProposalRequestV1 {
  readonly attachmentId: string;
  /** Set by Connect when the person copies or brings in a tool. Activity names the person, and the version waits for them. */
  readonly byPerson?: true;
  readonly name: unknown;
  readonly description: unknown;
  readonly inputSchema: unknown;
  readonly source: unknown;
  readonly hosts: unknown;
  readonly connections: unknown;
  readonly class: unknown;
  /** Other files of the folder, by path; main.js is source. */
  readonly files?: unknown;
  readonly message?: unknown;
  /** Set by Connect alone, for a version it read from GitHub or an Executor app. */
  readonly origin?: BuiltToolOriginV1;
}

/** A schedule change done. A webhook trigger's address and secret come back once, when it is made or given a new secret. */
export type ScheduleChangedV1 = { readonly schema: "ScheduleChangedV1"; readonly op: ScheduleChangeV1["op"]; readonly address?: string; readonly secret?: string; readonly publicAddress?: string };

export type EventHookNameV1 = "approval.waiting" | "run.finished" | "run.failed" | "schedule.paused" | "needs.attention";
/** The person's change to an address that receives signed events. The secret comes back once, when it is added or given a new secret. */
export type EventHookChangeV1 = { readonly op: "add" | "pause" | "resume" | "remove" | "new_secret"; readonly hookId?: string; readonly address?: string; readonly events?: readonly EventHookNameV1[] };
export type EventDeliveryV1 = { readonly name: EventHookNameV1; readonly title: string; readonly status: "waiting" | "delivered" | "failed"; readonly attempts: number; readonly responseStatus?: number; readonly error?: string; readonly nextTryAt?: string; readonly createdAt: string };
export type EventHookV1 = { readonly hookId: string; readonly address: string; readonly events: readonly EventHookNameV1[]; readonly status: "on" | "paused"; readonly createdAt: string; readonly deliveries: readonly EventDeliveryV1[] };
export type EventHooksReadV1 = { readonly schema: "EventHooksReadV1"; readonly hooks: readonly EventHookV1[] };
export type EventHookChangedV1 = { readonly schema: "EventHookChangedV1"; readonly op: EventHookChangeV1["op"]; readonly hookId?: string; readonly secret?: string };

/** What one built tool keeps in its own store: its tables, its size against the Trust limit, and the first 50 rows of one table as text. */
export type BuiltToolDataV1 = {
  readonly schema: "BuiltToolDataV1"; readonly name: string; readonly bytes: number; readonly limitBytes: number;
  readonly tables: readonly { readonly name: string; readonly rows: number; readonly columns: readonly string[] }[];
  readonly migrations: readonly { readonly name: string; readonly at: string }[];
  readonly shown?: { readonly table: string; readonly columns: readonly string[]; readonly rows: readonly (readonly (string | null)[])[] };
};
export type BuiltToolDataChangedV1 = { readonly schema: "BuiltToolDataChangedV1"; readonly change: "export" | "clear"; readonly file?: string; readonly cleared?: boolean };
/** A one use link to a tool's own screen, on its own loopback origin. */
export type BuiltToolScreenV1 = { readonly schema: "BuiltToolScreenV1"; readonly url: string };
