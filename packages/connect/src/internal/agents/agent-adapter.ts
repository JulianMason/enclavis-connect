import type { AgentRepairNeedV1, CanaryStopV1, ResourceAddressV1 } from "../../contracts/types.js";

/** Static identity metadata used by side-effect-free callers such as the CLI. */
export const AGENT_METADATA = [
  ["codex", "Codex"], ["claude-code", "Claude Code"], ["pi", "Pi"], ["opencode", "OpenCode"],
  ["hermes", "Hermes"], ["openclaw", "OpenClaw"], ["grok-build", "Grok Build"], ["kimi-code", "Kimi Code"],
  ["kilo-code", "Kilo Code"], ["droid", "Droid"], ["cursor-cli", "Cursor CLI"], ["deepseek-harness", "DeepSeek Harness"],
] as const;

export const agentDisplayName = (agentId: string): string | undefined => AGENT_METADATA.find(([id]) => id === agentId)?.[1];
/** The harness a person named, by its id or by the name Connect shows for it, in any case. */
export const agentIdNamed = (name: string): string | undefined => AGENT_METADATA.find(([id, label]) => id === name || label.toLowerCase() === name.toLowerCase())?.[0];
export const agentGrantTokenEnvironment = (agentId: string): string | undefined => agentId === "kimi-code" ? "KIMI_MODEL_API_KEY" : undefined;

/**
 * What Connect needs to know about one kind of agent.
 *
 * An adapter holds format and version knowledge and nothing else. It can find
 * an installed binary, read the configuration that binary actually reads,
 * compose Connect's own lines for it, write them, and run the real binary once
 * to see whether it works. It never decides whether an attachment happened,
 * never stores state, never issues a credential and never chooses a scope. All
 * of that belongs to the one transition that drives every adapter the same way.
 */
/**
 * The one environment variable an attached agent reads its pass from.
 *
 * Named once, because two places must agree on it: the lines Connect writes
 * into an agent's configuration, and the launcher that starts that agent.
 */
export const connectTokenEnvName = "ENCLAVIS_CONNECT_TOKEN";

const LAUNCH_RESERVED = [connectTokenEnvName, "ENCLAVIS_CONNECT_MODEL_ORIGIN", "ENCLAVIS_CONNECT_PI_EXTENSION"];
interface PassCarrier {
  readonly environment?: Readonly<Record<string, string>>;
  readonly grantTokenEnvironmentVariable?: string;
  readonly connectTokenEnvironment?: true;
  readonly credentialHelper?: true;
}

/**
 * Whether a launch leaf hands out the pass the one way its harness reads it.
 *
 * A harness that fetches its pass through `connectd credential-helper` gets
 * it by no variable at all, so a leaf that marks it so and also names a pass
 * variable, or sets any variable to a value holding `token`, is refused. Only
 * a leaf that reads the pass by name may add a second name for it, and no
 * leaf may set Connect's own variables itself. An empty `token` holds nothing.
 */
export const launchLeafIsSound = (leaf: PassCarrier, token = ""): boolean =>
  !(leaf.credentialHelper === true && (leaf.connectTokenEnvironment === true || leaf.grantTokenEnvironmentVariable !== undefined))
  && !(leaf.credentialHelper === true && holdsPass(leaf.environment ?? {}, token).length > 0)
  && !(leaf.grantTokenEnvironmentVariable !== undefined && leaf.connectTokenEnvironment !== true)
  && !LAUNCH_RESERVED.some((name) => Object.prototype.hasOwnProperty.call(leaf.environment ?? {}, name));

const holdsPass = (environment: Readonly<Record<string, string | undefined>>, token: string): string[] =>
  token.length === 0 ? [] : Object.keys(environment).filter((name) => environment[name]?.includes(token) === true);

/**
 * The environment one harness launch runs with: what this process inherited
 * less the pass and `drop`, then the leaf's additions, then `fixed`. The pass
 * goes in only where the leaf reads it by name. Any other leaf ends with no
 * pass in its environment, under any name, whatever it inherited or added.
 */
export const launchEnvironmentFor = (leaf: PassCarrier, token: string, fixed: Readonly<Record<string, string>> = {}, drop: readonly string[] = []): NodeJS.ProcessEnv => {
  if (!launchLeafIsSound(leaf, token)) throw new Error("Connect launch environment attempted to replace its session grant");
  const environment: NodeJS.ProcessEnv = { ...process.env };
  for (const name of [connectTokenEnvName, ...drop]) delete environment[name];
  Object.assign(environment, leaf.environment, fixed);
  const byName = leaf.connectTokenEnvironment === true && leaf.credentialHelper !== true;
  if (byName) environment[connectTokenEnvName] = token;
  if (byName && leaf.grantTokenEnvironmentVariable !== undefined) environment[leaf.grantTokenEnvironmentVariable] = token;
  if (!byName) delete environment[connectTokenEnvName];
  if (leaf.credentialHelper === true) for (const name of holdsPass(environment, token)) delete environment[name];
  return environment;
};

export interface AgentInstallationV1 {
  readonly agentId: string;
  readonly displayName: string;
  readonly binaryPath: string;
  readonly binaryVersion: string;
  /** The exact file Connect would change. */
  readonly configPath: string;
  /** False when this version is known about but not one Connect can safely edit. */
  readonly supported: boolean;
  /** The versions Connect has proved, when the version alone decides `supported`. */
  readonly provedRange?: string;
}

/** Capabilities an adapter has actually certified for this agent surface. */
export interface AgentCapabilitiesV1 {
  readonly model: boolean;
  readonly tools: boolean;
  /** While Connect has no model, it attaches for Connect's tools alone and keeps the model it has. */
  readonly toolsWithoutModel?: boolean;
}

/**
 * The one address every attached agent is given.
 *
 * No upstream address and no key appear here. The pass an agent needs is read
 * from the environment at the moment the agent runs, so a configuration file
 * Connect writes never holds credential material, and a file copied elsewhere
 * grants nothing.
 */
export interface ConnectSurfaceV1 {
  readonly modelOrigin: string;
  readonly tokenEnvName: string;
  /**
   * Connect's own pick, named as the catalogue names it. The test call uses it
   * on its own command line, and an agent that must name one model starts on
   * it only when the owner's own model is not one Connect serves.
   */
  readonly modelKey: string;
  /** Every model on in Connect. An agent that can hold a list is given all of them. */
  readonly modelKeys?: readonly string[];
  /** The models come from the owner's Enclavis account, so they answer this harness only after the owner's Allow. */
  readonly hostedModel?: true;
  readonly credentialLeaf?: import("./attachment-credentials.js").AttachmentCredentialLeafV1;
  /**
   * The tool half is absent for a model-first attachment.  An owner can put a
   * coding agent on their connected models before choosing any tools; the
   * later tool upgrade is a separate, explicit transition.
   */
  readonly toolUrl?: string;
  /** The stable Connect MCP tool that executes the canary operation. */
  readonly toolKey?: "invoke";
  /** The exact qualified operation the canary may invoke through that stable tool. */
  readonly toolInvocation?: { readonly address: ResourceAddressV1; readonly catalogueRevision: number; readonly input?: ToolInvocationInputV1 };
  /** A retry is permitted only when the normalized recipe declares a read. */
  readonly toolCanaryRetrySafe?: boolean;
}

/** The model key of a surface that gives tools and no model. */
export const connectToolsOnlyModelKey = "mcp-only";
/** Whether a harness gets a Connect model: it must take one, and Connect must have one to give. */
export const givesConnectModel = (takesModel: boolean, surface: ConnectSurfaceV1 | undefined): boolean => takesModel && surface?.modelKey !== connectToolsOnlyModelKey;

/**
 * Every model on in Connect for an agent that holds a list, Connect's own pick
 * first: an agent that has to start on one starts on the first it was given.
 */
export const connectModelKeys = (surface: ConnectSurfaceV1): readonly string[] => [...new Set([surface.modelKey, ...[...(surface.modelKeys ?? [])].sort()])];

/**
 * The one model an owner named on the command line with these flags. Nothing
 * when they named none, and null when it is not exactly one readable value.
 * Every form the agents' parsers take counts: `--model v`, `--model=v`, a
 * short flag as `-m v`, `-m=v`, `-mv` or after other short flags as `-qm v`,
 * and, for parsers that take them, abbreviated long flags such as `--mod v`.
 */
export const namedModel = (supplied: readonly string[], flags: readonly string[], abbreviated = false): string | null | undefined => {
  const named = supplied.flatMap((value, at) => flags.flatMap((flag) => {
    const next = supplied[at + 1] ?? "";
    if (!flag.startsWith("--")) {
      const short = new RegExp(`^-[A-Za-z]*?${flag.slice(1)}=?(.*)$`, "s").exec(value);
      return short === null ? [] : [short[1].length > 0 ? short[1] : next];
    }
    const equals = value.indexOf("=");
    const name = equals < 0 ? value : value.slice(0, equals);
    const hit = name === flag || (abbreviated && name.length > 2 && name.startsWith("--") && flag.startsWith(name));
    return !hit ? [] : [equals < 0 ? next : value.slice(equals + 1)];
  }));
  return named.length === 0 ? undefined : named.length === 1 && named[0].length > 0 ? named[0] : null;
};

/** JSON values are the only values an agent can send as tool arguments. */
export type ToolInvocationValueV1 = null | boolean | number | string | readonly ToolInvocationValueV1[] | ToolInvocationInputV1;
export interface ToolInvocationInputV1 { readonly [key: string]: ToolInvocationValueV1 }

/** The whole configuration file as Connect would write it, and what to tell the owner. */
export interface ManagedFragmentV1 {
  readonly bytes: string;
  /** Connect-owned changes only, with every unrelated value left out. */
  readonly redactedChanges: readonly string[];
}

/** The one setting of the owner's that stops Connect writing a file, and where it stands. */
export interface SettingsClashV1 {
  readonly file: string;
  /** The setting's dotted name, such as `env.ANTHROPIC_BASE_URL`. None when the file cannot be read whole. */
  readonly key?: string;
}

/** What the transition knows about the file that the adapter cannot see for itself. */
export interface ManagedRemovalOptionsV1 {
  /** True when the owner already had this file before Connect wrote in it. */
  readonly fileExistedBefore: boolean;
  /**
   * The bytes Connect found before its managed fragment was installed.
   *
   * This is supplied only with `sourceMatchesManaged`.  It lets an adapter
   * restore an untouched structured file byte-for-byte instead of trying to
   * recreate comments or formatting from a parsed configuration object.
   */
  readonly restoreBytes?: string;
  /** The current source is exactly the managed bytes this attachment wrote. */
  readonly sourceMatchesManaged?: boolean;
  /** Active local origin, used only for strict legacy-table cleanup. */
  readonly modelOrigin?: string;
  /** The attachment's generation; omitted when no attachment is on record. */
  readonly generation?: number;
}

/** The file with Connect's own lines taken out. Nothing means the file itself goes. */
export interface ManagedRemovalV1 {
  readonly bytes: string | undefined;
  readonly redactedChanges: readonly string[];
}

/**
 * Connect's lines an older Connect left, with no attachment on record.
 *
 * Each piece names the file and lines it sits on. It is exact when it is
 * exactly what Connect writes, and only then may it go without asking.
 */
export interface ConnectLeftoversV1 {
  readonly found: readonly { readonly what: string; readonly file: string; readonly from: number; readonly to: number; readonly exact: boolean }[];
  /** The source with every piece taken out. Read only when every piece is exact. */
  readonly bytes: string | undefined;
  /** What the model setting becomes, when taking the pieces out changes it. */
  readonly model?: string;
}

export type CanaryKindV1 = "model" | "tool";

export interface CanaryRequestV1 {
  readonly installation: AgentInstallationV1;
  readonly surface: ConnectSurfaceV1;
  /** The pass the agent must use. It is placed in the child's environment, never in a file. */
  readonly grantToken: string;
  /** A fresh, bounded idempotency key for the one tool effect this canary proves. */
  readonly toolCanaryRequestId?: string;
  readonly budgetMs: number;
  /** Called once when the harness process has started. */
  readonly started?: () => void;
}

export interface CanaryToolArgumentsV1 {
  readonly clientRequestId?: string;
  readonly address: ResourceAddressV1;
  readonly catalogueRevision: number;
  readonly input: ToolInvocationInputV1;
}

/**
 * The one tool a harness check calls. Connect answers it itself with what
 * whoami says: it reads nothing outside Connect, changes nothing and never
 * asks the owner, so a check never waits on a tool the owner must approve.
 */
export const connectCheckAddress: ResourceAddressV1 = { schema: "ResourceAddressV1", authorityId: "local", connectionId: "connect", connectionGeneration: 1, resourceKind: "tool", operationKey: "whoami" };

/**
 * The exact stable-tool arguments a canary asks an agent to send.
 *
 * A JSON-RPC message id is only unique within an MCP session.  It must never
 * become the durable identity of a canary that may run in another process, so
 * the transition gives every tool canary its own opaque request id instead.
 */
export const toolCanaryArguments = (request: CanaryRequestV1): CanaryToolArgumentsV1 | undefined => {
  const invocation = request.surface.toolInvocation;
  if (invocation === undefined) return undefined;
  const arguments_: Omit<CanaryToolArgumentsV1, "clientRequestId"> = {
    address: invocation.address,
    catalogueRevision: invocation.catalogueRevision,
    input: invocation.input ?? {},
  };
  return request.toolCanaryRequestId === undefined ? arguments_ : { ...arguments_, clientRequestId: request.toolCanaryRequestId };
};

/**
 * What the adapter saw when it ran the binary.
 *
 * This is a report, not a verdict. Whether the canary passed is decided by what
 * connectd itself saw arrive, because a command can print a convincing
 * transcript without a single call reaching this daemon.
 */
export interface CanaryReportV1 {
  readonly ran: boolean;
  readonly detail: string;
  /** Set only when the check stopped before the harness could call Connect. */
  readonly stop?: CanaryStopV1;
}

/** Runtime material that the local daemon, not an agent configuration, owns. */
export interface AgentLaunchRuntimeV1 { readonly piExtensionPath?: string }

/**
 * The one-shot material an adapter may translate into its documented launch
 * environment. It is deliberately not a credential/configuration object:
 * the token is handed to the child only by the launcher and the adapter must
 * derive any model/provider name from the source it already owns.
 */
export interface AgentLaunchEnvironmentRequestV1 {
  readonly installation: AgentInstallationV1;
  readonly source: string | undefined;
  readonly modelOrigin: string;
  readonly grantToken: string;
}

/** Environment additions returned by one adapter for one child launch. */
export type AgentLaunchEnvironmentV1 = Readonly<Record<string, string>>;

/**
 * How a harness opens in the Harness Orchestration Pane, or why it cannot.
 *
 * `kind` is the Herdr agent kind, which Herdr starts by that executable name.
 * `configEnvironment` names the variables that point the harness at its
 * configuration file and folder, for a harness that finds Connect that way.
 * `integration` is the Herdr integration the harness needs to report its
 * session, and `resume` is how a reported session is opened again.
 */
export type AgentPaneV1 =
  | {
    readonly opens: true;
    readonly kind: string;
    readonly configEnvironment?: { readonly file: string; readonly folder: string };
    readonly integration?: "opencode";
    readonly resume?: { readonly sessionSource: string; readonly argument: string };
  }
  | { readonly opens: false; readonly reason: string; readonly cause: string; readonly fix: string; readonly startsInTerminal?: true };

/** A harness that reads its pass from its environment stays out of the pane: the
 *  pass would live in the pane server's environment after the harness ends. */
export const paneRefusedForEnvironmentPass = (agentId: string): AgentPaneV1 => {
  const name = agentDisplayName(agentId) ?? agentId;
  return {
    opens: false,
    reason: "pass_in_environment",
    cause: `${name} gets its Connect pass when it starts, and the pane could not take that pass back when ${name} closes.`,
    fix: `Select Start in Terminal, or open Terminal and type enclavis-connect run "${name}".`,
    startsInTerminal: true,
  };
};

export interface AgentAdapter {
  readonly agentId: string;
  readonly displayName: string;
  /** Opt-in native credential delivery contract for the attachment cutover. */
  readonly attachmentCredentialLeaf?: import("./attachment-credentials.js").AttachmentCredentialLeafV1;
  /**
   * Stops the harness's own shared background server for this install, when one is running, using the
   * harness's documented command. True only when one was running and no longer answers.
   */
  stopBackgroundServer?(installation: AgentInstallationV1): Promise<boolean>;
  /**
   * Why the harness's own running copy stopped using Connect, read on this Mac from what the harness itself
   * wrote, in plain words, with when it last said so; undefined when nothing says so. Nothing it reads leaves this Mac.
   */
  harnessFailure?(installation: AgentInstallationV1): Promise<{ readonly cause: string; readonly atMs: number } | undefined>;
  /**
   * Its binary may read its own sign ins in the macOS keychain while Connect attaches or repairs it, so Connect first checks that no dialog can follow.
   * A function answers for one change: the bytes Connect writes (undefined removes the file) over the file there now.
   */
  readonly opensKeychain?: true | ((installation: AgentInstallationV1, bytes: string | undefined, source: string | undefined) => boolean);
  /** Omitted means the historical model-and-tools contract. */
  readonly capabilities?: AgentCapabilitiesV1;
  /** Whether this harness opens in the Harness Orchestration Pane, and how. */
  readonly pane: AgentPaneV1;
  detect(): Promise<AgentInstallationV1 | undefined>;
  /** The bytes at the configuration source, or nothing when there is no file. */
  readSource(installation: AgentInstallationV1): Promise<string | undefined>;
  /** The files one source stands for, each with its own text, for an agent written to in more than one file. */
  sourceFiles?(installation: AgentInstallationV1, source: string | undefined): readonly { readonly path: string; readonly text: string | undefined; readonly excerpt?: boolean }[];
  /** `generation` is the attachment on record, if any, whose entry the fragment may replace. */
  compileManagedFragment(installation: AgentInstallationV1, source: string | undefined, surface: ConnectSurfaceV1, generation?: number): ManagedFragmentV1 | undefined;
  /** The owner's setting that made `compileManagedFragment` give nothing for these bytes, by the same rule. */
  settingsClash?(installation: AgentInstallationV1, source: string | undefined, generation?: number): SettingsClashV1 | undefined;
  removeManagedFragment(installation: AgentInstallationV1, source: string | undefined, options: ManagedRemovalOptionsV1): ManagedRemovalV1 | undefined;
  /** Connect's lines in a source no attachment on record owns, or nothing when none are there. */
  leftovers?(installation: AgentInstallationV1, source: string | undefined): ConnectLeftoversV1 | undefined;
  /**
   * Whether these bytes hold anything Connect wrote.
   *
   * An agent written to in more than one step can be caught part way through,
   * holding some of Connect's work and not the rest. What landed is still
   * Connect's to take back, so this answers on the whole source: any mark of
   * Connect's in any part of it is a yes.
   *
   * A no means the owner's own file and nothing else, whatever else has
   * changed in it. Connect does not write in a file it left no mark in, and
   * does not take one away either.
   */
  holdsOwnFragment(source: string | undefined): boolean;
  /**
   * Whether a setting shaped like Connect's, pointed at an address on this
   * machine, is still in these bytes, mark or no mark.
   *
   * A mark can be taken out by hand while the settings under it stay. Then
   * `holdsOwnFragment` says no, which is true of the mark and false of the
   * file. Connect will not edit a file whose marks are gone, because it can no
   * longer tell where its own lines end. What it can do is say the settings
   * are there rather than call that file clean.
   *
   * Read what this asks, and claim no more than it. It does not say the agent
   * is routed here. A provider block the agent never selects is still found,
   * and so is an address on this machine that no longer answers. It does not
   * say the settings reach THIS Connect either: the address Connect served on
   * is not kept anywhere a detach can read, and a detach runs with no live
   * address of its own. It answers shape and machine. Nothing else.
   */
  holdsOwnBody(source: string | undefined): boolean;
  /**
   * Writes exactly these bytes to the configuration source, or removes the file
   * when there are none. The transition passes either the composed fragment or
   * the exact bytes that were there before, so a rollback restores the file as
   * it was found rather than as the adapter believes it should look.
   *
   * `expected` is what the file held when the transition last looked. The
   * adapter must not write over anything else: the owner may have saved the
   * file in the moment between, and their work is not Connect's to discard. It
   * raises instead, and the transition treats that as a change underneath it.
   */
  applyManagedFragment(installation: AgentInstallationV1, bytes: string | undefined, expected: string | undefined): Promise<void>;
  /**
   * Puts these exact bytes back with none of the work an attach does around
   * its write, such as clearing a sign in. A restore returns a file to what it
   * held; it does not attach again. An agent whose write does nothing else
   * leaves this out, and its plain write is used.
   */
  restoreManagedFragment?(installation: AgentInstallationV1, bytes: string | undefined, expected: string | undefined): Promise<void>;
  /**
   * Whether this configuration sends the agent to this daemon.
   *
   * The launcher asks before it puts a pass into an agent's environment. An
   * agent pointed somewhere else would carry the pass there, and a pass is
   * only ever for Connect. Given an attachment's generation, the adapter also
   * requires its credential command to name exactly that generation.
   */
  holdsConnect(source: string | undefined, modelOrigin: string, generation?: number): boolean;
  /**
   * These exact managed bytes with an earlier Connect sidecar's helper path
   * moved to the current one, or nothing when anything else would change.
   * Start-up reconcile uses it only for bytes its attachment row recorded, or
   * for bytes whose own lines `ownsManagedLines` vouches for.
   */
  migrateLegacyHelper?(source: string | undefined, generation: number): string | undefined;
  /**
   * Whether Connect's own lines, and any helper file, are still in a shape
   * Connect writes for this daemon and generation, whatever the owner changed
   * beside them. Without it, start-up moves only bytes the row recorded.
   */
  ownsManagedLines?(source: string | undefined, modelOrigin: string, generation: number): boolean;
  /**
   * A narrowly validated post-canary configuration shape an agent is known to
   * create for itself. It does not authorize arbitrary drift: when present,
   * the adapter must still prove that Connect's exact local routes remain.
   */
  holdsConnectAfterCanary?(source: string | undefined, modelOrigin: string): boolean;
  /**
   * One exact rewrite an agent makes to the file Connect just applied while
   * it proves itself, given the bytes Connect wrote and the bytes after. When
   * it is that rewrite, the owner's pre-image with the same rewrite (or as it
   * was); otherwise nothing. The bytes after then become the ones on record.
   */
  acceptCanaryRewrite?(applied: string | undefined, after: string | undefined, restore: string | undefined): { readonly restore: string | undefined } | undefined;
  /**
   * Whether these earlier bytes lean on a sign in that applying Connect's
   * lines clears for good. Putting them back would leave the agent on a sign
   * in that is gone, so a failed attempt keeps Connect's new lines instead.
   */
  restoreLeansOnClearedLogin?(restoreBytes: string | undefined): boolean;
  /**
   * The plan line saying that applying `bytes` clears any sign in the agent
   * kept from an earlier Connect, and whether macOS may ask about it. Nothing
   * when the apply clears none.
   */
  clearsEarlierLogin?(bytes: string | undefined): Promise<string | undefined>;
  /**
   * A sign in the agent keeps for Connect's tools and sends ahead of Connect's
   * own pass, so the tools fail until Repair clears it. Reads only where such a
   * sign in is kept, never the sign in. Nothing when none is found or when
   * Connect cannot look without a keychain dialog.
   */
  heldToolLogin?(installation: AgentInstallationV1, source: string | undefined): Promise<AgentRepairNeedV1 | undefined>;
  /**
   * Agent-specific arguments Connect must add when it starts this agent.
   *
   * Most agents select Connect exclusively from their managed configuration.
   * Pi deliberately keeps provider selection on its command line, so its
   * adapter returns the one exact model selection here.  Returning no value
   * means the owner's supplied arguments would make a held pass unsafe to
   * hand to the child.
   */
  launchArguments?(installation: AgentInstallationV1, source: string | undefined, supplied: readonly string[], runtime?: AgentLaunchRuntimeV1): readonly string[] | undefined;
  /**
   * Translates this launch's short-lived grant into the agent's documented
   * provider environment, when that agent has no shell-provider fallback.
   * Returning undefined refuses the launch; an absent method keeps the
   * existing Connect-token environment used by current adapters.
   */
  launchEnvironment?(request: AgentLaunchEnvironmentRequestV1): AgentLaunchEnvironmentV1 | undefined;
  runCanary(request: CanaryRequestV1, kind: CanaryKindV1): Promise<CanaryReportV1>;
}

/** An apply that wrote its bytes but could not finish, with the reason in the owner's words. */
export class AgentApplyError extends Error {}
