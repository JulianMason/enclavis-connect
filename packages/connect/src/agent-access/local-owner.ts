import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { realpathSync, statSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { EMPTY_AGENTS } from "../contracts/empty.js";
import { validateOwnerConfirmation } from "../contracts/validation.js";
import type { AgentAccess } from "./index.js";
import type { Toolkits } from "../toolkits/index.js";
import type {
  AgentCommandV1,
  AgentPlanV1,
  AgentQueryV1,
  AgentResultV1,
  ReadyAgentPlanV1,
  AgentSnapshotV1,
  AgentSummaryV1,
  PackageManifestV1,
  OwnerConfirmationV1,
  PlanRejectReasonV1,
  ResultRejectReasonV1,
} from "../contracts/types.js";
import { defaultToolkitId } from "../contracts/types.js";
import { agentGrantTokenEnvironment, connectTokenEnvName, type AgentAdapter, type AgentInstallationV1, type CanaryKindV1, type CanaryRequestV1, type ConnectSurfaceV1 } from "../internal/agents/agent-adapter.js";
import type { CanaryWitness } from "../internal/agents/canary-witness.js";
import { grantLifetimeMs, type GrantRegister } from "../internal/agents/grants.js";
import {
  findAttachmentByPlan,
  findLiveAttachment,
  detachedAttachments,
  insertStagedAttachment,
  lastAttachmentGeneration,
  liveAttachments,
  nextAttachmentGeneration,
  recordAttachmentCanaries,
  releaseAttachment,
  reinstateSupersededAttachment,
  settleStagedAttachment,
  supersedeAttachment,
  stagedAttachments,
  type AttachmentRow,
  type CanaryOutcomeV1,
} from "../internal/persistence/attachment-store.js";
import { listCatalogueModels, listModelConnections } from "../internal/persistence/model-connection-store.js";
import { readDefaultModelRoute } from "../internal/persistence/model-route-store.js";
import { findCanaryTool } from "../internal/persistence/tool-connection-store.js";
import { currentAuthorityRevision } from "../internal/persistence/authority-revision.js";
import { proveToolCanary } from "./tool-canary-retry.js";
import { rejectPendingForAttachmentRelease } from "../internal/persistence/invocation-store.js";
import {
  createNativeSkillsPackageProjectionEffect,
  canonicalProjectionTarget,
  isSealedPackageAuthorization,
  isSealedPackageProjectionCommand,
  sealPackageProjectionPlan,
  packageReceiptDigest,
  type PackageProjectionEffectV1,
  type PackageProjectionReceiptV1,
  type SealedPackageProjectionCommandV1,
  type SealedPackageProjectionPlanV1,
} from "../internal/agents/package-projection.js";
import { createClaudeNativeEngineExtensionLeaf, createClaudeNativeSkillsLeaf, createCodexNativeSkillsLeaf, createOpenCodeNativeSkillsLeaf, createPiNativeSkillsLeaf } from "../internal/agents/native-skills.js";
import { createAgentAcquisitionManager } from "./acquisition-installer.js";
import { dataDirectory } from "../internal/persistence/owner-database.js";
import { findAgentAcquisition } from "./acquisition-registry.js";
import { currentAgentInstallation } from "../internal/persistence/agent-installation-store.js";
import type { CredentialStore } from "../internal/credentials/os-credential-store.js";
import { attachmentCredentialBindingDigest, attachmentCredentialEffectDigest, attachmentCredentialLocator, credentialVerifierDigest, issueAttachmentCredential, readAttachmentCredential } from "../internal/agents/attachment-credentials.js";
import { controlSocketPath } from "../internal/control/control-client.js";

/**
 * The one attachment transition.
 *
 * Every supported agent goes through exactly this path: find the binary and the
 * file it reads, take the exact bytes that are there, show the owner only the
 * lines Connect would add, and stop. Nothing is written until the owner
 * approves. After approval the durable record is written first, then the file,
 * then the agent's own binary is run twice: once for a model and once for a
 * tool. The attachment becomes real only when this daemon saw both of those
 * calls arrive. Otherwise the file goes back exactly as it was found.
 *
 * An adapter supplies format and version knowledge. It never decides any of
 * this.
 */
const digest = (value: string): string => createHash("sha256").update(value).digest("hex");

/**
 * The digest of a configuration source.
 *
 * A file that does not exist and an empty file are different states, and an
 * adapter treats them differently, so they cannot share a digest.
 */
const sourceDigest = (source: string | undefined): string => digest(source === undefined ? "absent" : `present:${source}`);
const binaryIdentity = (path: string): string | undefined => { try { const stat = statSync(path); return `${realpathSync(path)}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`; } catch { return undefined; } };
export const nativeProjectionHome = (agentId: string, configPath: string): string => {
  const directory = dirname(configPath);
  if (agentId === "pi") return directory.endsWith(join(".pi", "agent")) ? dirname(dirname(directory)) : dirname(directory);
  if (agentId === "opencode") return directory.endsWith(join(".config", "opencode")) ? dirname(dirname(directory)) : directory;
  return directory;
};
const canonicalExecutablePath = (path: string): string | undefined => {
  try {
    const canonical = realpathSync(path);
    return isAbsolute(canonical) && statSync(canonical).isFile() ? canonical : undefined;
  } catch { return undefined; }
};

/** A bounded adapter diagnostic; canary reports never carry raw credentials. */
const canaryDiagnosticDetail = (value: unknown, grantToken: string): string => typeof value !== "string" ? "" : value.trim().slice(-4_096)
  .replaceAll(grantToken, "[redacted]")
  .replace(/(Bearer\s+)[^\s"']+/gi, "$1[redacted]")
  .replace(/((?:"(?:api[_-]?key|token|authorization)"|(?:api[_-]?key|token|authorization))\s*(?::|=)\s*"?)[^\s"',}]+/gi, "$1[redacted]");

const planTimeToLiveMs = 5 * 60 * 1000;
const confirmationSkewMs = 60 * 1000;
const sweepIntervalMs = 30 * 1000;
/**
 * The longest a confirmed change may wait for its turn before it is given up on.
 *
 * One change runs at a time, so a confirmation that arrives while another is
 * running waits. The owner is waiting too, and their window gives up after
 * seven minutes. A change that starts later than this cannot finish inside that
 * window, and a change that lands after the owner was told their answer was
 * lost is worse than one that never happened. Thirty seconds of waiting, six
 * minutes of checks and half a minute for everything else is the whole of the
 * seven minutes the owner waits.
 */
const longestWaitBeforeStartMs = 30 * 1000;
/**
 * The longest a canary may take. An agent that has not called by now is not attached.
 *
 * A subscription-backed agent may need time to establish its upstream session.
 * Two minutes remains bounded while avoiding a false rollback of a real call.
 */
const defaultCanaryBudgetMs = 2 * 60 * 1000;
/** The largest configuration file Connect will take responsibility for putting back. */
const longestRestorableSource = 1024 * 1024;
/**
 * A status read must not be held hostage by an executable it has just found.
 *
 * Native CLIs may initialise plug-ins, prompt infrastructure, or simply take
 * seconds to print their version.  That work decides whether an agent can be
 * edited, but it is not a prerequisite for answering the control socket.  A
 * short first-read window lets the ordinary quick probe appear immediately;
 * slower probes keep refreshing in the background.
 */
const discoveryReadBudgetMs = 150;


/**
 * Gives up on work that has taken its whole budget.
 *
 * An adapter runs somebody else's binary. One that never comes back would hold
 * this transition, and with it every other agent operation, until the daemon is
 * restarted. Waiting is bounded here rather than trusted to the adapter.
 */
const within = async <T>(work: Promise<T>, budgetMs: number): Promise<T | undefined> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clock = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), budgetMs);
    timer.unref?.();
  });
  try { return await Promise.race([work.catch(() => undefined), clock]); }
  finally { if (timer !== undefined) clearTimeout(timer); }
};

/** Elapsed time no clock change can move. A plan's five minutes are five real minutes. */
const elapsedMs = (): number => Number(process.hrtime.bigint() / 1_000_000n);

/** Everything a plan says, before it is given an identity and a life. */
interface PreparedPlan {
  readonly command: AgentCommandV1;
  readonly toolkitId: string;
  readonly installation: AgentInstallationV1;
  readonly expectedGeneration: number;
  readonly nextGeneration: number;
  readonly binaryIdentity: string;
  readonly expectedSourceDigest: string;
  /** The bytes to write when the owner approves. Nothing means remove the file. */
  readonly bytes: string | undefined;
  /** The bytes that are there now, kept so a rollback restores what was found. */
  readonly restoreBytes: string | undefined;
  /** Clean Connect baseline to restore after a stale owned fragment is repaired. */
  readonly restoreAfterApply?: string;
  /** Connect-owned changes only, in the words the owner is shown. */
  readonly changes: readonly string[];
  /**
   * The address and names these bytes were composed against.
   *
   * The canaries prove exactly what the file says. Reading the catalogue again
   * at apply time could prove a model the file does not name.
   */
  readonly surface: ConnectSurfaceV1 | undefined;
}

interface PendingPlan extends PreparedPlan {
  readonly planId: string;
  readonly planDigest: string;
  readonly deadlineMs: number;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
}

/**
 * The owner-local AgentAccess, plus the one thing a host must do at startup.
 *
 * Recovery is not a public product operation. It is what a new run of the
 * daemon owes the last one, so it is offered here and nowhere else.
 */
export interface LocalAgentAccess extends AgentAccess {
  /** Undoes any change the last run of this daemon did not finish. */
  recover(): Promise<void>;
  /** Daemon-private current attachment material for the local credential helper. */
  readAttachmentCredential(agentId: string, generation: number): Promise<string | undefined>;
}

export interface LocalAgentAccessOptions {
  readonly database: DatabaseSync;
  readonly adapters: readonly AgentAdapter[];
  readonly grants: GrantRegister;
  readonly witness: CanaryWitness;
  /** The address this daemon serves agents on, known only once it is listening. */
  readonly modelOrigin: () => string;
  readonly verifyDatabaseIdentity?: () => void;
  readonly canaryBudgetMs?: number;
  /** How long a confirmed change may wait for its turn before it is given up on. */
  readonly startWaitBudgetMs?: number;
  readonly now?: () => Date;
  readonly newId?: () => string;
  /** Connect-owned root for immutable acquired agent binaries. */
  readonly acquisitionRoot?: string;
  readonly credentials?: CredentialStore;
  /** Toolkits remain the sole owner of current selectable policy generations. */
  readonly toolkits: Toolkits;
}

const rejectedPlan = (planId: string, reason: PlanRejectReasonV1): AgentPlanV1 => ({ schema: "AgentPlanV1", planId, status: "rejected", reason });
const rejectedResult = (planId: string, reason: ResultRejectReasonV1): AgentResultV1 => ({ schema: "AgentResultV1", planId, status: "rejected", reason });

/** Which canary failed, said the way the owner is told. */
const rollbackReason = (model: CanaryOutcomeV1, tool: CanaryOutcomeV1): "model_canary_failed" | "mcp_canary_failed" | "both_canaries_failed" =>
  (model === "pass" || model === "skipped") && tool === "fail" ? "mcp_canary_failed" : model === "fail" && tool === "fail" ? "both_canaries_failed" : "model_canary_failed";

export const createLocalAgentAccess = ({
  database,
  adapters,
  grants,
  witness,
  modelOrigin,
  verifyDatabaseIdentity = () => undefined,
  canaryBudgetMs = defaultCanaryBudgetMs,
  startWaitBudgetMs = longestWaitBeforeStartMs,
  now = () => new Date(),
  newId = randomUUID,
  acquisitionRoot = join(dataDirectory(), "agents"),
  credentials,
  toolkits,
}: LocalAgentAccessOptions): LocalAgentAccess => {
  // Each check runs under a pass of its own, so its budget must end before that
  // pass does. This is a mistake in the numbers, not a condition of the machine,
  // so it is refused where it is written rather than reported to an owner as an
  // agent that would not answer.
  if (canaryBudgetMs >= grantLifetimeMs) throw new Error("connectd cannot give a check longer than the pass it runs under");
  const pending = new Map<string, PendingPlan>();
  const acquisition = createAgentAcquisitionManager({ database, root: acquisitionRoot, now, newId });
  const pendingPackageProjections = new Map<string, { readonly command: SealedPackageProjectionCommandV1; readonly effect: PackageProjectionEffectV1; readonly prepared?: Awaited<ReturnType<PackageProjectionEffectV1["prepare"]>>; readonly plan: SealedPackageProjectionPlanV1 }>();
  // A refusal changes nothing durable, so it is remembered for this run only. A
  // repeat after a restart is told the plan is unknown, which is the truth.
  const refused = new Map<string, AgentResultV1>();
  // A detach leaves no row of its own, so a repeated confirmation is answered
  // from here. After a restart the owner is told the plan is unknown, and the
  // snapshot already shows the agent detached.
  const answered = new Map<string, AgentResultV1>();
  const byId = new Map(adapters.map((adapter) => [adapter.agentId, adapter]));
  const capabilities = (adapter: AgentAdapter): { readonly model: boolean; readonly tools: boolean } => adapter.capabilities ?? { model: true, tools: true };
  type Discovery =
    | { readonly status: "pending"; readonly work: Promise<void> }
    | { readonly status: "ready"; readonly installation: AgentInstallationV1 | undefined; readonly binaryIdentity: string | undefined }
    | { readonly status: "failed" };
  const discoveries = new Map<string, Discovery>();

  /** Start one probe per agent and retain its last settled answer for reads. */
  const discover = (adapter: AgentAdapter): Promise<void> => {
    const current = discoveries.get(adapter.agentId);
    if (current?.status === "pending") return current.work;
    let finish: () => void = () => undefined;
    const work = new Promise<void>((resolve) => { finish = resolve; });
    discoveries.set(adapter.agentId, { status: "pending", work });
    void adapter.detect().then(
      (installation) => discoveries.set(adapter.agentId, { status: "ready", installation, binaryIdentity: installation === undefined ? undefined : binaryIdentity(installation.binaryPath) }),
      () => discoveries.set(adapter.agentId, { status: "failed" }),
    ).finally(finish);
    return work;
  };

  // Begin discovery with the daemon, rather than making its first status read
  // the point at which arbitrary native binaries are launched.
  const initialDiscovery = Promise.all(adapters.map(discover));
  type CachedAttachmentCredential = { readonly attachmentId: string; readonly generation: number; readonly verifierDigest: string; readonly managedDigest: string; readonly secret: string };
  const attachmentCredentials = new Map<string, CachedAttachmentCredential>();

  const attestedAttachment = async (row: AttachmentRow): Promise<AgentAdapter | undefined> => {
    try {
      const adapter = byId.get(row.agentId);
      const discovery = adapter === undefined ? undefined : discoveries.get(row.agentId);
      const installation = discovery?.status === "ready" ? discovery.installation : undefined;
      if (adapter === undefined || installation === undefined || discovery?.status !== "ready" || discovery.binaryIdentity === undefined || discovery.binaryIdentity !== binaryIdentity(installation.binaryPath) || installation.configPath !== row.configPath || installation.binaryPath !== row.binaryPath || installation.binaryVersion !== row.binaryVersion) return undefined;
      const source = await adapter.readSource(installation);
      return adapter.holdsConnect(source, modelOrigin()) && (sourceDigest(source) === row.managedDigest || adapter.holdsConnectAfterCanary?.(source, modelOrigin()) === true) ? adapter : undefined;
    } catch { return undefined; }
  };

  const cachedAttachmentCredential = async (agentId: string, generation: number): Promise<string | undefined> => {
    const row = liveAttachments(database).find((candidate) => candidate.agentId === agentId && candidate.generation === generation && (candidate.lifecycleState === "staging" || candidate.lifecycleState === "attached"));
    const cached = attachmentCredentials.get(agentId);
    // An unrecognised generation is never evidence that the current cache is
    // stale. A helper may ask for a just-revoked generation while its agent is
    // stopping, and that must not evict the current one.
    if (row === undefined) return undefined;
    try {
      if (cached !== undefined && cached.attachmentId === row.attachmentId && cached.generation === row.generation && cached.verifierDigest === row.verifierDigest && cached.managedDigest === row.managedDigest && await attestedAttachment(row) !== undefined) {
        const current = liveAttachments(database).find((candidate) => candidate.attachmentId === row.attachmentId && candidate.generation === row.generation && candidate.verifierDigest === row.verifierDigest && (candidate.lifecycleState === "staging" || candidate.lifecycleState === "attached"));
        if (current?.lifecycleState === "attached" || current?.lifecycleState === "staging" && witness.isWatched(cached.secret)) return cached.secret;
        // A staged helper can race its canary window opening or closing. It is
        // not a stale binding, so retain it for the watched request.
        if (current?.lifecycleState === "staging") return undefined;
      }
    }
    catch { /* stale source fails closed below */ }
    attachmentCredentials.delete(agentId);
    return undefined;
  };

  const rehydrateAttachmentCredentials = async (): Promise<void> => {
    attachmentCredentials.clear();
    if (credentials === undefined) return;
    for (const row of liveAttachments(database)) {
      if (row.lifecycleState !== "attached" || row.verifierDigest === undefined) continue;
      try {
        if (await attestedAttachment(row) === undefined) continue;
        const secret = await readAttachmentCredential(credentials, row.attachmentId, row.generation, row.verifierDigest);
        if (secret === undefined) { console.error(JSON.stringify({ event: "attachment_credential_unavailable", agentId: row.agentId, generation: row.generation, stage: "startup" })); continue; }
        attachmentCredentials.set(row.agentId, { attachmentId: row.attachmentId, generation: row.generation, verifierDigest: row.verifierDigest, managedDigest: row.managedDigest, secret });
      } catch { console.error(JSON.stringify({ event: "attachment_credential_unavailable", agentId: row.agentId, generation: row.generation, stage: "startup" })); }
    }
  };

  /**
   * The settled answer for one adapter, sharing the daemon's discovery work.
   *
   * Prepare must not launch a second version probe while startup discovery is
   * still running: a slow or temporarily unavailable executable used to be
   * reported as an unsupported version. One fresh retry is enough to recover a
   * transient probe failure without turning prepare into an unbounded loop.
   */
  const installationFor = async (adapter: AgentAdapter, retryFailed = true): Promise<AgentInstallationV1 | { readonly reason: "conflict" }> => {
    const settled = async (): Promise<Discovery | undefined> => {
      await discover(adapter);
      const current = discoveries.get(adapter.agentId);
      if (current?.status === "pending") await current.work;
      return discoveries.get(adapter.agentId);
    };
    let current = await settled();
    // Acquisition can add a Connect-owned binary after startup discovery. A
    // cached "not found" answer must not hide that new installation from the
    // next explicit attach request.
    if (current?.status === "ready" && current.installation === undefined) {
      discoveries.delete(adapter.agentId);
      current = await settled();
    }
    if (retryFailed && current?.status === "failed") current = await settled();
    if (current?.status !== "ready" || current.installation === undefined || current.binaryIdentity === undefined) {
      console.error(JSON.stringify({ event: "agent_discovery_unavailable", agentId: adapter.agentId, status: current?.status ?? "missing" }));
      return { reason: "conflict" };
    }
    // An unknown version means the bounded probe did not produce a parseable
    // answer. Only a real, parsed version outside the adapter's proved range
    // is an unsupported agent.
    if (!current.installation.supported && !/^\d+\.\d+\.\d+$/.test(current.installation.binaryVersion)) {
      console.error(JSON.stringify({ event: "agent_discovery_unusable_version", agentId: adapter.agentId, binaryVersion: current.installation.binaryVersion }));
      return { reason: "conflict" };
    }
    return current.installation;
  };

  /**
   * When each confirmation that is still waiting its turn arrived.
   *
   * A change can take minutes, and a confirmation that arrives during one waits
   * behind it. That wait is connectd's, not the owner's, so a plan named here is
   * held and judged by the moment its confirmation arrived. Otherwise an owner
   * who answered at once would be told their answer came too late.
   *
   * Arrivals are kept rather than counted, because a plan is only worth holding
   * while an arrival could still act on it. A stream of requests naming one plan
   * would otherwise keep it out of the sweep for as long as the stream lasted.
   */
  const arriving = new Map<string, readonly number[]>();
  const expired = (plan: PendingPlan, atMs: number, wallMs: number): boolean => plan.deadlineMs <= atMs || plan.expiresAtMs <= wallMs;
  const held = (planId: string, atMs: number): boolean => (arriving.get(planId) ?? []).some((arrivedMs) => atMs - arrivedMs <= startWaitBudgetMs);
  const dropExpired = (atMs: number, wallMs: number): void => { for (const [planId, plan] of pending) if (!held(planId, atMs) && expired(plan, atMs, wallMs)) pending.delete(planId); };
  const sweep = setInterval(() => dropExpired(elapsedMs(), now().getTime()), sweepIntervalMs);
  sweep.unref();

  /**
   * One transition at a time.
   *
   * Two applies that interleave would each read a state the other then changed,
   * and both would report an attachment.
   */
  let writes: Promise<unknown> = Promise.resolve();
  /** How many changes are queued or running. A read uses this to stay out of their way. */
  let changing = 0;
  const serialize = <T>(work: () => Promise<T>): Promise<T> => {
    changing += 1;
    const run = writes.then(work, work);
    writes = run.then(() => undefined, () => undefined);
    return run.finally(() => { changing -= 1; });
  };

  /**
   * A change, and then the tidying up after it.
   *
   * A change that throws part way leaves a staged row and a file the owner did
   * not ask for. Undoing that is not the next reader's work and not the next
   * caller's: it is this change's, so recovery is queued behind it here and
   * runs whatever the change returned or threw.
   *
   * Queued, not finished. The owner's answer does not wait for the tidying,
   * because the tidying waits behind whatever else is already queued and that
   * could be another change of minutes. So a change has been undone by the time
   * the next change reads the world, which is what correctness needs, rather
   * than by the time this caller is answered. A tidying that fails leaves the
   * row staged, and the next change or the next idle read tries it again.
   */
  const change = <T>(work: () => Promise<T>): Promise<T> => {
    const run = serialize(work);
    // A completed change can leave only a staged row of its own.  Do not make
    // the next owner action wait while every unrelated installed agent is
    // probed for old, detached configuration.
    const tidy = () => { void serialize(recoverStaged).catch(() => undefined); };
    run.then(tidy, tidy);
    return run;
  };

  /**
   * Undoes an unfinished change, unless one is running.
   *
   * A read must never wait behind a change. A change runs somebody else's
   * binary and can take minutes, and a window whose status waits that long
   * tells its owner connectd has stopped when it is working.
   *
   * Skipping costs the read nothing, because a change that ends badly cleans up
   * after itself: every change is followed by a recovery pass whatever it
   * returned or threw. So a read that skips is never the last chance to find
   * what a change left behind.
   */
  const recoverWhenIdle = async (): Promise<void> => { if (changing === 0) await serialize(recoverStaged); };

  /**
   * The address and names an agent is given.
   *
   * Nothing here is a secret. The pass an agent needs is read from its own
  * environment when it runs, so a configuration file Connect writes grants
  * nothing to anyone who copies it.
  */
  const surfaceNow = (withTools: boolean, requiresModel = true): ConnectSurfaceV1 | "model_selection_required" | undefined => {
    const models = listCatalogueModels(database);
    const connections = new Map(listModelConnections(database).map((connection) => [connection.connectionId, connection]));
    const route = readDefaultModelRoute(database);
    const routed = route === undefined ? undefined : models.find((candidate) => candidate.connectionId === route.connectionId && candidate.connectionGeneration === route.connectionGeneration && candidate.operationKey === route.modelKey);
    // A connection label can intentionally name one advertised model. Honour
    // that choice before the catalogue fallback: providers need not publish
    // their usable models first.  A connection whose label names an advertised
    // model is that explicit choice.  A one-model connection needs no further
    // question.  More than one otherwise has no safe default: choosing an
    // arbitrary row can send an agent to a model that the owner's credential
    // cannot use and make a good connection look broken.
    const selected = models.filter((candidate) => connections.get(candidate.connectionId)?.modelKey === candidate.operationKey);
    // Keep the original explicit label convention for connections created
    // before model selection existed. New multi-model sources must use the
    // persisted modelKey above; they are never auto-picked.
    const named = selected.length === 1 ? selected[0] : models.find((candidate) => {
      const connection = connections.get(candidate.connectionId);
      return connection !== undefined && connection.modelKey === undefined && connection.label === candidate.operationKey;
    });
    const model = routed ?? named ?? (models.length === 1 ? models[0] : undefined);
    // The agent calls Connect's stable `invoke`; the source operation stays an
    // address argument, so catalogue breadth never changes its MCP vocabulary.
    const selectedTool = withTools ? findCanaryTool(database) : undefined; const tool = selectedTool?.tool;
    if (model === undefined && requiresModel) return models.length > 1 ? "model_selection_required" : undefined;
    if (withTools && tool === undefined) return undefined;
    const origin = modelOrigin();
    if (origin.length === 0) return undefined;
    if (model === undefined) return { modelOrigin: origin, tokenEnvName: connectTokenEnvName, modelKey: "mcp-only", toolUrl: `${origin}/mcp`, toolKey: "invoke", toolInvocation: { address: { schema: "ResourceAddressV1", authorityId: "local", connectionId: tool!.connectionId, connectionGeneration: tool!.connectionGeneration, resourceKind: "tool", operationKey: tool!.operationKey }, catalogueRevision: currentAuthorityRevision(database), input: selectedTool?.input ?? {} }, toolCanaryRetrySafe: selectedTool?.retrySafe === true };
    if (tool === undefined) return { modelOrigin: origin, tokenEnvName: connectTokenEnvName, modelKey: model.operationKey };
    return { modelOrigin: origin, toolUrl: `${origin}/mcp`, tokenEnvName: connectTokenEnvName, modelKey: model.operationKey, toolKey: "invoke", toolInvocation: { address: { schema: "ResourceAddressV1", authorityId: "local", connectionId: tool.connectionId, connectionGeneration: tool.connectionGeneration, resourceKind: "tool", operationKey: tool.operationKey }, catalogueRevision: currentAuthorityRevision(database), input: selectedTool?.input ?? {} }, toolCanaryRetrySafe: selectedTool?.retrySafe === true };
  };
  /**
   * Puts an agent's file back exactly as Connect found it.
   *
   * An agent whose configuration lives in more than one place is written to in
   * more than one step, so a daemon that stopped part way through leaves a file
   * holding neither what Connect found nor what Connect meant to write. What
   * landed is still Connect's to take back, so the adapter is asked to take its
   * own fragment out of whatever is there now.
   *
   * The only bytes this writes are either the bytes Connect found or the
   * adapter's verified fragment-only removal. The latter is needed when the
   * agent has added harmless metadata after Connect wrote its fragment: the
   * owner change is preserved and the marked Connect block still comes out.
   * A file with no mark of Connect's remains untouched.
   */
  const restore = async (adapter: AgentAdapter, installation: AgentInstallationV1, row: AttachmentRow): Promise<"restored" | "changed"> => {
    const current = await adapter.readSource(installation);
    if (sourceDigest(current) === row.restoreDigest) return "restored";
    let bytesToRestore = row.restoreBytes;
    if (sourceDigest(current) !== row.managedDigest) {
      if (!adapter.holdsOwnFragment(current)) return "changed";
      // Whether the owner had this file before Connect wrote in it is recorded
      // in the attachment, and nowhere else. The adapter cannot see the past,
      // so this tells it, exactly as a detach does.
      const removal = adapter.removeManagedFragment(installation, current, {
        fileExistedBefore: row.sourceDigest !== sourceDigest(undefined),
        restoreBytes: row.restoreBytes,
        sourceMatchesManaged: sourceDigest(current) === row.managedDigest,
      });
      if (removal === undefined) return "changed";
      // The adapter only returns this value after validating the exact
      // Connect-owned fragment. If unrelated owner bytes were added, keeping
      // them is safer than forcing the old whole-file pre-image and makes
      // recovery converge instead of leaving a stale managed mark.
      bytesToRestore = sourceDigest(removal.bytes) === row.restoreDigest ? row.restoreBytes : removal.bytes;
    }
    // The bytes just read are handed back to the adapter, so a file saved in
    // the moment between reading and writing is not overwritten.
    try { await adapter.applyManagedFragment(installation, bytesToRestore, current); } catch { return "changed"; }
    // A file that still does not read back as Connect found it was written in
    // by somebody else in the moment since. It is theirs now, and the record
    // stays open: a file Connect cannot return to the owner or its verified
    // fragment-only removal is not a file Connect decides about.
    return sourceDigest(await adapter.readSource(installation)) === sourceDigest(bytesToRestore) ? "restored" : "changed";
  };

  /**
   * Finishes what a stopped daemon left half done.
   *
   * A staged row means connectd died between writing an agent's file and
   * proving the agent could use it. Nothing here guesses that it worked. The
   * generation is revoked and the managed fragment is taken back out, whether
   * all of it landed or only part of it, so the owner is never shown a half
   * verified attachment, never left with an agent pointing at a daemon that
   * does not know it, and no second generation is issued behind their back.
   */
  const recoverStaged = async (): Promise<void> => {
    await acquisition.recover();
    for (const row of stagedAttachments(database)) {
      try {
        const adapter = byId.get(row.agentId);
        if (adapter === undefined) continue;
        // The file to put back is the one the row names, not the one an agent
        // reads today. An agent that moved its configuration since must not
        // have the old bytes written into its new home, and the old file must
        // not be left holding Connect's fragment.
        const staged: AgentInstallationV1 = {
          agentId: row.agentId,
          displayName: adapter.displayName,
          binaryPath: row.binaryPath,
          binaryVersion: row.binaryVersion,
          configPath: row.configPath,
          supported: true,
        };
        // Only a file actually put back ends the record. Anything else stays
        // staged, so the owner still sees the change and can detach it.
        if (await restore(adapter, staged, row) === "restored") {
          rejectPendingForAttachmentRelease(database, row.attachmentId, now().toISOString());
          releaseAttachment(database, row.attachmentId, { model: row.modelCanary, tool: row.toolCanary }, now().toISOString());
          grants.revokeFor(row.agentId);
        }
      } catch { /* left staged, so the next call tries again */ }
    }

  };

  /**
   * Reconcile the one legacy case where an old daemon released a row after
   * writing its fragment. It is invoked only for the requested agent, so an
   * ordinary owner action never waits on unrelated CLIs.
   */
  const reconcileDetached = async (agentId?: string): Promise<void> => {
    // A failed pre-recovery implementation could release its row after the
    // file write, leaving a valid marked fragment with only detached history.
    // Reconcile that narrow case once: a current, version-certified install;
    // the same path recorded by the row; and both adapter ownership checks.
    // Detached rows are otherwise historical and must never be replayed.
    for (const adapter of adapters) {
      if (agentId !== undefined && adapter.agentId !== agentId) continue;
      if (findLiveAttachment(database, adapter.agentId) !== undefined) continue;
      try {
        const discovered = await installationFor(adapter, false);
        if ("reason" in discovered) continue;
        const row = detachedAttachments(database, adapter.agentId).find((candidate) => candidate.binaryPath === discovered.binaryPath && candidate.binaryVersion === discovered.binaryVersion && candidate.configPath === discovered.configPath);
        if (row === undefined) continue;
        const source = await adapter.readSource(discovered);
        if (!adapter.holdsOwnFragment(source) || !adapter.holdsConnect(source, modelOrigin())) continue;
        const removal = adapter.removeManagedFragment(discovered, source, {
          fileExistedBefore: row.sourceDigest !== sourceDigest(undefined),
          restoreBytes: row.restoreBytes,
          sourceMatchesManaged: sourceDigest(source) === row.managedDigest,
          modelOrigin: modelOrigin(),
        });
        if (removal === undefined) continue;
        await adapter.applyManagedFragment(discovered, removal.bytes, source);
        const after = await adapter.readSource(discovered);
        if (sourceDigest(after) !== sourceDigest(removal.bytes)) continue;
      } catch { /* leave the marked file and history for an explicit repair */ }
    }
  };

  const findPackageProjectionEffect = async (manifest: PackageManifestV1, _installationId: string, _installationGeneration: number, requestedAttachmentId?: string, requestedAttachmentGeneration?: number, requestedContributionId?: string, consumerAttachmentGenerations?: readonly { readonly attachmentId: string; readonly generation: number }[]): Promise<PackageProjectionEffectV1 | undefined> => {
    // A discovered executable is not an eligible target by itself. Packages
    // may project only into an attachment that AgentAccess has already proved.
    await initialDiscovery;
    // Keep one durable Package/intents store. Select the first attached native
    // Skills leaf whose exact installation still matches its attachment. Codex
    // remains first for compatibility; Claude is the grounded fallback.
    const requestedContribution = manifest.contributions.find((entry) => entry.contributionId === requestedContributionId);
    const extensionRequested = requestedContribution?.kind === "engine_extension";
    for (const candidate of [
      { agentId: "codex", leaf: createCodexNativeSkillsLeaf },
      { agentId: "claude-code", leaf: createClaudeNativeSkillsLeaf },
      { agentId: "pi", leaf: createPiNativeSkillsLeaf },
      { agentId: "opencode", leaf: createOpenCodeNativeSkillsLeaf },
    ] as const) {
      if (requestedAttachmentId !== undefined && candidate.agentId !== requestedAttachmentId) continue;
      const adapter = byId.get(candidate.agentId);
      if (adapter === undefined) continue;
      let installation: AgentInstallationV1 | undefined;
      try { installation = await adapter.detect(); } catch { continue; }
      if (installation === undefined || !installation.supported) continue;
      const live = findLiveAttachment(database, candidate.agentId);
      if (live === undefined || live.lifecycleState !== "attached") continue;
      if (requestedAttachmentGeneration !== undefined && live.generation !== requestedAttachmentGeneration) continue;
      if (live.binaryPath !== installation.binaryPath || live.binaryVersion !== installation.binaryVersion || live.configPath !== installation.configPath) continue;
      const home = nativeProjectionHome(candidate.agentId, installation.configPath);
      const leaf = extensionRequested
        ? candidate.agentId === "claude-code" ? createClaudeNativeEngineExtensionLeaf(installation, home) : undefined
        : candidate.leaf(installation, home);
      if (leaf === undefined) continue;
      try { return createNativeSkillsPackageProjectionEffect({ installation, home, attachmentGeneration: live.generation, contributionId: requestedContributionId, consumerAttachmentGenerations, leaf }); } catch { continue; }
    }
    return undefined;
  };

  /**
   * Return every already-attached, version-certified native Skills consumer.
   * The Package owner still prepares and applies each target separately; this
   * method only lets one immutable Package revision fan out without teaching
   * Packages about binaries, paths, or adapter formats.
   */
  const packageProjectionTargets = async (manifest: PackageManifestV1, contributionId: string): Promise<readonly { readonly attachmentId: string; readonly attachmentGeneration: number; readonly consumerAttachmentGenerations: readonly { readonly attachmentId: string; readonly generation: number }[] }[]> => {
    await initialDiscovery;
    const contribution = manifest.contributions.find((entry) => entry.contributionId === contributionId);
    const extensionRequested = contribution?.kind === "engine_extension";
    const targets = new Map<string, { attachmentId: string; attachmentGeneration: number; consumerAttachmentGenerations: { attachmentId: string; generation: number }[] }>();
    for (const candidate of [
      { agentId: "codex", leaf: createCodexNativeSkillsLeaf },
      { agentId: "claude-code", leaf: createClaudeNativeSkillsLeaf },
      { agentId: "pi", leaf: createPiNativeSkillsLeaf },
      { agentId: "opencode", leaf: createOpenCodeNativeSkillsLeaf },
    ] as const) {
      const adapter = byId.get(candidate.agentId);
      if (adapter === undefined) continue;
      let installation: AgentInstallationV1 | undefined;
      try { installation = await adapter.detect(); } catch { continue; }
      if (installation === undefined || !installation.supported) continue;
      const live = findLiveAttachment(database, candidate.agentId);
      if (live === undefined || live.lifecycleState !== "attached" || live.binaryPath !== installation.binaryPath || live.binaryVersion !== installation.binaryVersion || live.configPath !== installation.configPath) continue;
      const home = nativeProjectionHome(candidate.agentId, installation.configPath);
      const leaf = extensionRequested ? candidate.agentId === "claude-code" ? createClaudeNativeEngineExtensionLeaf(installation, home) : undefined : candidate.leaf(installation, home);
      if (leaf === undefined) continue;
      try {
        createNativeSkillsPackageProjectionEffect({ installation, home, attachmentGeneration: live.generation, contributionId, leaf });
        const targetRoot = leaf.targetRoot?.(manifest.packageId, contributionId) ?? dirname(leaf.projectionPath(manifest.packageId, contributionId));
        const canonicalTargetId = canonicalProjectionTarget(targetRoot, leaf.contributionKind === "engine_extension" ? "native_claude_plugin_directory" : "native_skill_directory").canonicalTargetId;
        const existing = targets.get(canonicalTargetId);
        if (existing !== undefined) existing.consumerAttachmentGenerations.push({ attachmentId: candidate.agentId, generation: live.generation });
        else targets.set(canonicalTargetId, { attachmentId: candidate.agentId, attachmentGeneration: live.generation, consumerAttachmentGenerations: [{ attachmentId: candidate.agentId, generation: live.generation }] });
      } catch { continue; }
    }
    return [...targets.values()].map((target) => ({ ...target, consumerAttachmentGenerations: Object.freeze([...target.consumerAttachmentGenerations]) }));
  };

  /**
   * Package projection deliberately enters through the same AgentAccess
   * prepare/apply seam as a host transition. The adapter effect is selected
   * here, never returned to Packages, and the prepared effect is retained only
   * behind the opaque plan id until its matching sealed authorization arrives.
   */
  const preparePackageProjection = async (command: SealedPackageProjectionCommandV1): Promise<SealedPackageProjectionPlanV1> => {
    if (!isSealedPackageProjectionCommand(command)) return sealPackageProjectionPlan({ schema: "AgentPackageProjectionPlanV1", planId: newId(), status: "rejected", planDigest: "", reason: "invalid_command" });
    const planId = newId();
    const effect = await findPackageProjectionEffect(command.manifest, command.installationId, command.installationGeneration, command.attachmentId === "pending" ? undefined : command.attachmentId, command.attachmentGeneration > 0 ? command.attachmentGeneration : undefined, command.contributionId, command.consumerAttachmentGenerations);
    if (effect === undefined) return sealPackageProjectionPlan({ schema: "AgentPackageProjectionPlanV1", planId, status: "rejected", planDigest: "", reason: "conflict" });
    try {
      if (command.kind === "inspect_package_fragment") {
        if (command.receipt === undefined || effect.inspect === undefined) return sealPackageProjectionPlan({ schema: "AgentPackageProjectionPlanV1", planId, status: "rejected", planDigest: "", reason: "invalid_command" });
        const inspection = await effect.inspect(command.manifest, command.receipt, command.canonicalProjectionTarget);
        const planDigest = digest(JSON.stringify({ planId, command, inspection }));
        return sealPackageProjectionPlan({ schema: "AgentPackageProjectionPlanV1", planId, status: "ready", planDigest, inspection });
      }
      const prepared = command.desiredState === "disabled"
        ? await effect.prepareRemoval?.(command.manifest, command.installationId, command.installationGeneration, command.snapshotFiles, command.rollbackArtifact)
        : await effect.prepare(command.manifest, command.installationId, command.installationGeneration, command.snapshotFiles, command.rollbackArtifact);
      if (prepared === undefined) return sealPackageProjectionPlan({ schema: "AgentPackageProjectionPlanV1", planId, status: "rejected", planDigest: "", reason: "conflict" });
      const receipt = prepared.receipt;
      if (command.projectionIntentId !== undefined && prepared.intent?.effectIdentity !== command.projectionIntentId) return sealPackageProjectionPlan({ schema: "AgentPackageProjectionPlanV1", planId, status: "rejected", planDigest: "", reason: "generation_conflict" });
      const planDigest = digest(JSON.stringify({ planId, command, receipt, intent: prepared.intent }));
      const plan = sealPackageProjectionPlan({ schema: "AgentPackageProjectionPlanV1", planId, status: "ready", planDigest, receipt, intent: prepared.intent });
      pendingPackageProjections.set(planId, { command, effect, prepared, plan });
      return plan;
    } catch {
      return sealPackageProjectionPlan({ schema: "AgentPackageProjectionPlanV1", planId, status: "rejected", planDigest: "", reason: "conflict" });
    }
  };

  const applyPackageProjection = async (planId: string, authorization: import("../internal/agents/package-projection.js").SealedPackageAuthorizationV1): Promise<PackageProjectionReceiptV1> => {
    if (!isSealedPackageAuthorization(authorization)) throw new Error("invalid sealed Package authorization");
    const pendingProjection = pendingPackageProjections.get(planId);
    if (pendingProjection === undefined || pendingProjection.plan.status !== "ready" || authorization.planDigest !== pendingProjection.plan.planDigest || authorization.packageId !== pendingProjection.command.packageId || authorization.packageRevision !== pendingProjection.command.packageRevision || authorization.installationGeneration !== pendingProjection.command.installationGeneration || (authorization.installationId !== undefined && authorization.installationId !== pendingProjection.command.installationId) || (authorization.targetId !== undefined && authorization.targetId !== pendingProjection.plan.receipt?.attachmentId) || (authorization.contributionId !== undefined && authorization.contributionId !== pendingProjection.plan.receipt?.contributionId) || (authorization.projectionIntentId !== undefined && authorization.projectionIntentId !== pendingProjection.command.projectionIntentId)) throw new Error("invalid sealed Package authorization");
    pendingPackageProjections.delete(planId);
    const prepared = pendingProjection.prepared;
    if (prepared === undefined) throw new Error("Package inspection cannot be applied");
    try {
      const settled = await pendingProjection.effect.apply(prepared);
      return { ...settled, receiptDigest: settled.receiptDigest || packageReceiptDigest({ ...settled, status: settled.status }) };
    } catch {
      const recovery = await pendingProjection.effect.rollback(prepared);
      const receipt = { ...prepared.receipt, status: recovery, receiptDigest: packageReceiptDigest({ ...prepared.receipt, status: recovery }) };
      return receipt;
    }
  };

  /**
   * Whether one canary proved what it was meant to prove.
   *
   * The adapter's report is not the evidence. What this daemon saw arrive, on
   * this exact pass and for this exact name, is: a command can print a
   * convincing transcript without one call reaching connectd. Each canary gets
   * a fresh window, so a call the other one made can never stand in for it.
   */
  const proves = async (adapter: AgentAdapter, request: CanaryRequestV1, kind: CanaryKindV1, operationKey: string): Promise<CanaryOutcomeV1> => {
    witness.watch(request.grantToken);
    const report = await within(adapter.runCanary(request, kind), request.budgetMs);
    const observed = witness.sawCall(request.grantToken, kind, operationKey);
    if (report?.ran !== true || !observed) {
      console.error(JSON.stringify({
        event: "agent_canary_failed",
        agentId: adapter.agentId,
        kind,
        operationKey,
        report: report === undefined ? "missing" : { ran: report.ran, detail: canaryDiagnosticDetail(report.detail, request.grantToken) },
        witnessObserved: observed,
      }));
    }
    // The child process is only a driver. A matching request observed by this
    // daemon is the proof; completion of its stderr/exit report can race the
    // bounded canary window after that request has already succeeded.
    return observed ? "pass" : "fail";
  };

  interface AgentSummaryProjectionV1 { readonly agents: readonly AgentSummaryV1[]; readonly degraded: boolean; readonly stale: boolean }
  const summaries = async (query: AgentQueryV1): Promise<AgentSummaryProjectionV1> => {
    const live = new Map(liveAttachments(database).map((row) => [row.agentId, row]));
    const agents: AgentSummaryV1[] = [];
    let degraded = false;
    let stale = false;
    for (const adapter of adapters) {
      const discovery = discoveries.get(adapter.agentId);
      // A slow probe is deliberately not an outage. Its answer is not used to
      // approve an edit, and the next status read will render its settled
      // result. A failed probe is different: the owner needs that surfaced.
      if (discovery === undefined) { void discover(adapter); }
      // Discovery is advisory until the owner asks to attach. A slow `--version`
      // must not turn the whole daemon degraded merely because a newly added
      // agent takes longer to start than the existing adapters.
      const detecting = discovery === undefined || discovery.status === "pending";
      if (discovery?.status === "failed") degraded = true;
      const installation = discovery?.status === "ready" ? discovery.installation : undefined;
      // A version Connect cannot safely edit stays visible, because the owner
      // needs to know the agent is there. It is simply never attached.
      if (installation?.supported === false && query.includeUnsupported === false) continue;
      const row = live.get(adapter.agentId);
      let attached = row?.lifecycleState === "attached";
      let needsRepair = false;
      const cached = attachmentCredentials.get(adapter.agentId);
      if (attached && adapter.attachmentCredentialLeaf !== undefined && (cached === undefined || cached.attachmentId !== row?.attachmentId || cached.generation !== row?.generation || cached.verifierDigest !== row?.verifierDigest || cached.managedDigest !== row?.managedDigest)) { attachmentCredentials.delete(adapter.agentId); attached = false; needsRepair = true; }
      if (attached && installation !== undefined) {
        try {
          if (!adapter.holdsConnect(await adapter.readSource(installation), modelOrigin())) { attachmentCredentials.delete(adapter.agentId); attached = false; needsRepair = true; }
        } catch { attached = false; needsRepair = true; }
      }
      const acquired = currentAgentInstallation(database, adapter.agentId);
      let summary: AgentSummaryV1 = {
        agentId: adapter.agentId,
        displayName: adapter.displayName,
        binaryVersion: installation?.binaryVersion,
        supported: installation?.supported,
        certified: installation?.supported === true,
        // An existing attachment remains actionable while a new process probe
        // is in flight. Never turn a known connected agent into a false
        // "missing" state during daemon startup.
        installed: installation !== undefined || row?.lifecycleState === "attached" || acquired?.lifecycleState === "installed",
        attached,
        generation: row?.generation ?? 0,
        lastGeneration: lastAttachmentGeneration(database, adapter.agentId),
      };
      if ((attached || needsRepair) && row?.toolkitId !== undefined) summary = { ...summary, toolkitId: row.toolkitId };
      if (needsRepair) summary = { ...summary, needsRepair: true };
      const availableAcquisition = findAgentAcquisition(adapter.agentId);
      if (!summary.installed && availableAcquisition?.platform === process.platform && availableAcquisition.architecture === process.arch) summary = { ...summary, acquisitionAvailable: true };
      if (detecting) summary = { ...summary, detecting: true };
      if (attached) summary = { ...summary, modelAttached: row?.modelCanary === "pass", toolsAttached: row?.toolCanary === "pass", attachmentMode: row?.modelCanary === "skipped" ? "mcp_only" : "model_and_tools" };
      agents.push(summary);
    }
    return { agents, degraded, stale };
  };

  /** The settled outcome of a plan that is already in the database. */
  const settledResult = (planId: string, planDigest: string): AgentResultV1 | undefined => {
    const row = findAttachmentByPlan(database, planId);
    if (row === undefined) return undefined;
    // The durable record answers only for the change the owner confirmed.
    if (row.planDigest !== planDigest) return rejectedResult(planId, "invalid_confirmation");
    if (row.lifecycleState === "staging") {
      // A change still in progress has no outcome to give. One whose canaries
      // are already recorded is a rollback that could not put the file back:
      // the record is deliberately still open, and saying it was rolled back
      // would claim the owner's file is something it is not.
      return (row.modelCanary === "pending" || row.modelCanary === "skipped") && row.toolCanary === "pending" ? undefined : rejectedResult(planId, "apply_failed");
    }
    if (row.lifecycleState === "attached") {
      return { schema: "AgentResultV1", status: "applied", planId, planDigest: row.planDigest, currentGeneration: row.generation, verification: { modelCanary: row.modelCanary === "skipped" ? "not_configured" : "pass", mcpToolCanary: row.toolCanary === "skipped" ? "not_configured" : "pass", attachmentMode: row.modelCanary === "skipped" ? "mcp_only" : "model_and_tools" } };
    }
    // A released row whose canaries both passed was a real attachment that has
    // since been detached or repaired. It was never rolled back, so the plan
    // that made it is answered for what it is now: a generation that is gone.
    if ((row.modelCanary === "pass" || row.modelCanary === "skipped") && (row.toolCanary === "pass" || row.toolCanary === "skipped")) return rejectedResult(planId, "generation_conflict");
    return { schema: "AgentResultV1", status: "rolled_back", planId, planDigest: row.planDigest, reason: rollbackReason(row.modelCanary, row.toolCanary), restoredStateDigest: row.restoreDigest };
  };

  /**
   * What the owner would be agreeing to, without writing anything.
   *
   * Every reason a change cannot happen is found here, so a ready plan is a
   * plan that can actually be applied.
   */
  const planned = async (command: AgentCommandV1): Promise<PreparedPlan | { readonly reason: PlanRejectReasonV1 }> => {
    const adapter = byId.get(command.agentId);
    if (adapter === undefined) return { reason: "invalid_command" };
    const discovered = await installationFor(adapter);
    if ("reason" in discovered) return discovered;
    const installation = discovered;
    if (!installation.supported) return { reason: "unsupported_in_c0" };

    const live = findLiveAttachment(database, command.agentId);
    const modelOnlyUpgrade = command.kind === "attach" && live?.toolCanary === "skipped";
    if ((command.kind === "attach" || command.kind === "attach_model") && live !== undefined && !modelOnlyUpgrade) return { reason: "conflict" };
    if (command.kind !== "attach" && command.kind !== "attach_model" && live === undefined) return { reason: "conflict" };

    const selectedToolkitId = (command.kind === "attach" || command.kind === "repair")
      ? command.toolkitId ?? live?.toolkitId ?? defaultToolkitId
      : live?.toolkitId ?? defaultToolkitId;
    if (command.kind !== "detach") {
      const selected = await toolkits.snapshot({ toolkitId: selectedToolkitId });
      if (selected.toolkits.length !== 1 || selected.toolkits[0]?.toolkitId !== selectedToolkitId || selected.toolkits[0].lifecycleState !== "active") return { reason: "conflict" };
    }

    const source = await adapter.readSource(installation);
    // Connect will not edit a file it could not put back byte for byte.
    if (source !== undefined && source.length > longestRestorableSource) return { reason: "unsupported_in_c0" };
    const expectedSourceDigest = sourceDigest(source);
    // A stale managed fragment is repairable when it is still exactly the
    // fragment Connect wrote. Restore the recorded owner preimage, then compile
    // the current literal endpoint onto that baseline. Shape-only or arbitrary
    // loopback configuration is never rewritten.
    const repairingExactManagedSource = command.kind === "repair" && live !== undefined && expectedSourceDigest === live.managedDigest && selectedToolkitId === live.toolkitId;
    let repairBaseline: string | undefined;
    if (repairingExactManagedSource) {
      if (live.restoreBytes === undefined) return { reason: "conflict" };
      if (!adapter.holdsConnect(source, modelOrigin())) repairBaseline = live.restoreBytes;
    }
    const adapterCapabilities = capabilities(adapter);
    if (command.kind === "attach_model" && !adapterCapabilities.model) return { reason: "unsupported_in_c0" };
    if (command.kind === "attach" && !adapterCapabilities.model && !adapterCapabilities.tools) return { reason: "unsupported_in_c0" };

    let baseline = repairBaseline ?? source;
    let restoreAfterApply: string | undefined;
    if (repairBaseline !== undefined) restoreAfterApply = repairBaseline;
    if ((command.kind === "attach" || command.kind === "attach_model" || command.kind === "repair") && source !== undefined && adapter.holdsOwnFragment(source) && !adapter.holdsConnect(source, modelOrigin())) {
      const removal = adapter.removeManagedFragment(installation, source, { fileExistedBefore: true, restoreBytes: undefined, sourceMatchesManaged: false });
      if (removal === undefined) return { reason: "conflict" };
      baseline = removal.bytes;
      restoreAfterApply = baseline;
    }
    const installationIdentity = binaryIdentity(installation.binaryPath);
    if (installationIdentity === undefined) return { reason: "conflict" };
    const shared = { command, toolkitId: selectedToolkitId, installation, binaryIdentity: installationIdentity, expectedGeneration: live?.generation ?? 0, nextGeneration: command.kind === "detach" ? live?.generation ?? 0 : nextAttachmentGeneration(database, command.agentId), expectedSourceDigest, restoreBytes: source, ...(restoreAfterApply === undefined ? {} : { restoreAfterApply }) };
    if (command.kind === "detach") {
      // A file with no mark of Connect's in it has nothing of Connect's to take
      // out, and neither has a file that is not there. Whatever became of the
      // lines Connect wrote, what is there now is the owner's work alone, so
      // detaching closes the record and leaves the file exactly as it stands.
      // Asking the adapter to take Connect out of a file it never wrote in can
      // hand back nothing at all, which would delete a file the owner made.
      if (!adapter.holdsOwnFragment(source)) {
        // A mark can be taken out by hand while the settings under it stay.
        // Connect still will not edit that file, because without its marks it
        // can no longer tell where its own lines end. What it must not do is
        // call the file clean when settings shaped like Connect's are still in
        // it. Whether they route the agent anywhere is the owner's to judge,
        // and the line below says so rather than guessing for them.
        const changes = adapter.holdsOwnBody(source)
          ? ["Leaves your file exactly as it is: Connect's marks are gone from it, so Connect cannot tell which lines are its own.", "Settings shaped like Connect's, pointed at an address on this machine, are still in your file. Connect cannot tell whether they reach this Connect, and will not edit them. Check the file yourself."]
          : ["Leaves your file exactly as it is: nothing of Connect's is in it."];
        return { ...shared, bytes: source, changes, surface: undefined };
      }
      // Whether the owner had this file before Connect wrote in it is recorded
      // in the attachment, and nowhere else. The adapter cannot see the past,
      // so the transition tells it.
      const removal = adapter.removeManagedFragment(installation, source, {
        fileExistedBefore: live?.sourceDigest !== sourceDigest(undefined),
        restoreBytes: live?.restoreBytes,
        // A repair can be an ownership-only transition: the owner changed an
        // unrelated field while Connect's fragment already has the exact
        // desired bytes. In that case the repair's managed and restore
        // digests are equal. Treating it as a whole-file exact restore would
        // keep Connect's fragment forever; remove only that fragment instead.
        sourceMatchesManaged: sourceDigest(source) === live?.managedDigest && live?.restoreDigest !== live?.managedDigest,
      });
      if (removal === undefined) return { reason: "conflict" };
      return { ...shared, bytes: removal.bytes, changes: removal.redactedChanges, surface: undefined };
    }
    // A model-only attachment may have been normalized by the agent after its
    // canary (Pi, for example, adds harmless provider defaults).  The old raw
    // managed-digest check treated that agent-owned normalization as an
    // arbitrary edit and blocked the later tools upgrade.  Recompose the
    // complete surface Connect originally installed and accept the source only
    // when the adapter reproduces it byte-for-byte.  This keeps the guard
    // fail-closed while allowing only the adapter's own recognized shape.
    if (modelOnlyUpgrade) {
      // The existing model fragment must still be the live Connect route. Some
      // agents normalize that fragment after a successful model proof, so
      // recompiling an append-style adapter over it is not a valid equality
      // check. The adapter is the only component that recognises that route.
      if (!adapter.holdsConnect(source, modelOrigin())) return { reason: "conflict" };
    }
    // A model-first plan intentionally omits tools. It still runs a real model
    // canary; tool absence is recorded as `not_configured`, never as a pass.
    const surface = surfaceNow(command.kind !== "attach_model", capabilities(adapter).model);
    if (surface === "model_selection_required") return { reason: "model_selection_required" };
    if (surface === undefined) return { reason: "conflict" };
    const credentialLeafFor = (generation: number) => adapter.attachmentCredentialLeaf === undefined ? undefined : { ...adapter.attachmentCredentialLeaf, args: [...adapter.attachmentCredentialLeaf.args ?? [], "--generation", String(generation), "--socket", controlSocketPath()] };
    const credentialLeaf = credentialLeafFor(shared.nextGeneration);
    const mcpOAuth = adapter.agentId === "codex" && surface.toolUrl !== undefined
      ? { clientId: "com.enclavis.connect.codex", callbackUrl: `http://127.0.0.1:${49152 + (Number.parseInt(randomUUID().slice(0, 4), 16) % 16384)}/callback/${randomUUID().replaceAll("-", "")}` }
      : undefined;
    const plannedSurface = { ...surface, credentialLeaf, ...(mcpOAuth === undefined ? {} : { mcpOAuth }) };
    let fragment = adapter.compileManagedFragment(installation, baseline, plannedSurface);
    if (fragment === undefined) return { reason: "unsupported_in_c0" };
    if (repairingExactManagedSource && repairBaseline === undefined) {
      // A restart deliberately leaves an accepted attachment alone. An owner
      // can explicitly repair it when the current deterministic projection no
      // longer matches the exact bytes Connect recorded as its own.
      if (mcpOAuth !== undefined || live?.restoreBytes === undefined) return { reason: "conflict" };
      const current = adapter.compileManagedFragment(installation, live.restoreBytes, { ...surface, credentialLeaf: credentialLeafFor(live.generation) });
      if (current === undefined || sourceDigest(current.bytes) === expectedSourceDigest) return { reason: "conflict" };
      repairBaseline = live.restoreBytes;
      restoreAfterApply = repairBaseline;
      fragment = adapter.compileManagedFragment(installation, repairBaseline, plannedSurface);
      if (fragment === undefined) return { reason: "unsupported_in_c0" };
    }
    return { ...shared, ...(restoreAfterApply === undefined ? {} : { restoreAfterApply }), bytes: fragment.bytes, changes: [`Uses Toolkit ${selectedToolkitId}.`, ...fragment.redactedChanges], surface: plannedSurface };
  };

  return {
    // Startup recovery is limited to durable staged work. Legacy detached
    // cleanup is safely targeted when its owner next asks to attach, so it
    // cannot delay the control socket behind unrelated executable probes.
    recover: async () => { await initialDiscovery; await serialize(recoverStaged); await rehydrateAttachmentCredentials(); },
    packageProjectionTargets,

    attachmentLeaf: async (agentId: string, cwd?: string, supplied: readonly string[] = []): Promise<import("./index.js").AgentAttachmentLeafV1 | undefined> => {
      const adapter = byId.get(agentId);
      const row = findLiveAttachment(database, agentId);
      if (adapter === undefined || row?.lifecycleState !== "attached"
        || row.modelCanary !== "pass"
        || (row.toolCanary !== "pass" && row.toolCanary !== "skipped")) return undefined;
      try {
        const installation = await adapter.detect();
        if (installation === undefined || !installation.supported
          || installation.binaryPath !== row.binaryPath
          || installation.binaryVersion !== row.binaryVersion
          || installation.configPath !== row.configPath) return undefined;
        const source = await adapter.readSource(installation);
        if (!adapter.holdsConnect(source, modelOrigin())
          || (sourceDigest(source) !== row.managedDigest && adapter.holdsConnectAfterCanary?.(source, modelOrigin()) !== true)) return undefined;
        const runtime = agentId === "pi" ? (() => { const path = process.env.ENCLAVIS_CONNECT_PI_EXTENSION; return path !== undefined && isAbsolute(path) ? { piExtensionPath: path } : undefined; })() : undefined;
        if (agentId === "pi" && runtime === undefined) return undefined;
        const argv = adapter.launchArguments?.(installation, source, supplied, runtime);
        if (argv === undefined) return undefined;
        const credential = await cachedAttachmentCredential(agentId, row.generation);
        const environment = adapter.launchEnvironment?.({ installation, source, modelOrigin: modelOrigin(), grantToken: agentGrantTokenEnvironment(agentId) === undefined ? credential ?? "" : "" });
        if (adapter.launchEnvironment !== undefined && environment === undefined) return undefined;
        const current = findLiveAttachment(database, agentId);
        if (current?.attachmentId !== row.attachmentId
          || current.generation !== row.generation
          || current.lifecycleState !== "attached"
          || current.modelCanary !== "pass"
          || (current.toolCanary !== "pass" && current.toolCanary !== "skipped")) return undefined;
        const executablePath = canonicalExecutablePath(installation.binaryPath);
        if (executablePath === undefined) return undefined;
        const herdrKind = agentId === "claude-code" ? "claude" : agentId;
        return { attachmentGeneration: row.generation, installationVersion: installation.binaryVersion, herdrKind, executablePath, argv: [executablePath, ...argv], cwd: cwd ?? homedir(), ...(environment === undefined ? {} : { environment }), ...(agentGrantTokenEnvironment(agentId) === undefined ? {} : { grantTokenEnvironmentVariable: agentGrantTokenEnvironment(agentId) }) };
      } catch { return undefined; }
    },

    readAttachmentCredential: cachedAttachmentCredential,

    isAttached: async (agentId: string): Promise<boolean> => {
      const row = findLiveAttachment(database, agentId);
      if (row?.lifecycleState !== "attached" || (row.modelCanary !== "pass" && row.toolCanary !== "pass") || (row.modelCanary !== "pass" && row.modelCanary !== "skipped") || (row.toolCanary !== "pass" && row.toolCanary !== "skipped")) return false;
      const adapter = byId.get(agentId);
      if (adapter === undefined) return false;
      if (adapter.attachmentCredentialLeaf !== undefined) return await cachedAttachmentCredential(agentId, row.generation) !== undefined;
      return await attestedAttachment(row) !== undefined;
    },

    snapshot: async (query: AgentQueryV1): Promise<AgentSnapshotV1> => {
      await recoverWhenIdle();
      dropExpired(elapsedMs(), now().getTime());
      // Give normal, cheap version checks one bounded chance to settle.  The
      // timeout does not cancel discovery: a later read gets its real answer.
      await Promise.race([
        initialDiscovery,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, discoveryReadBudgetMs);
          timer.unref?.();
        }),
      ]);
      const { agents, degraded, stale } = await summaries(query);
      if (agents.length === 0) return EMPTY_AGENTS;
      if (degraded) return { schema: "AgentSnapshotV1", status: "degraded", agents, degradation: stale ? "stale_projection" : "agent_unavailable" };
      return { schema: "AgentSnapshotV1", status: "ready", agents };
    },

    // SAFETY: implementation overloads are runtime-dispatched by the private
    // package brand before host commands enter this function.
    prepare: (async (command: AgentCommandV1 | SealedPackageProjectionCommandV1): Promise<AgentPlanV1 | SealedPackageProjectionPlanV1> => {
      if (isSealedPackageProjectionCommand(command)) return preparePackageProjection(command);
      await serialize(recoverStaged);
      // A legacy detached fragment is relevant only to the agent the owner is
      // preparing. Keep that compatibility repair targeted; probing every
      // installed CLI here is what made an ordinary prepare hang.
      if (command.agentId !== undefined) await serialize(() => reconcileDetached(command.agentId));
      const at = now();
      dropExpired(elapsedMs(), at.getTime());
      const planId = newId();
      if (command.kind === "acquire") {
        const expiresAt = new Date(at.getTime() + planTimeToLiveMs).toISOString();
        const acquisitionPlan = await acquisition.prepare(command.agentId, planId, expiresAt);
        if ("reason" in acquisitionPlan) return rejectedPlan(planId, acquisitionPlan.reason);
        const planDigest = acquisition.pending(planId)?.planDigest;
        if (planDigest === undefined) return rejectedPlan(planId, "conflict");
        return {
          schema: "AgentPlanV1",
          planId,
          status: "ready",
          command,
          planDigest,
          expiresAt,
          expectedGeneration: 0,
          nextGeneration: 1,
          expectedSourceDigest: sourceDigest(undefined),
          changeSummary: { redactedChanges: [`Install ${acquisitionPlan.displayName} ${acquisitionPlan.distribution === "npm" ? acquisitionPlan.packageVersion : acquisitionPlan.archiveVersion} from its pinned official distribution into Connect-owned data.`] },
          acquisition: acquisitionPlan,
        };
      }
      if (command.kind !== "attach" && command.kind !== "attach_model" && command.kind !== "repair" && command.kind !== "detach") return rejectedPlan(planId, "invalid_command");
      const outcome = await planned(command);
      if ("reason" in outcome) {
        console.error(JSON.stringify({ event: "agent_plan_rejected", agentId: command.agentId, kind: command.kind, reason: outcome.reason }));
        return rejectedPlan(planId, outcome.reason);
      }

      const expiresAtMs = at.getTime() + planTimeToLiveMs;
      const expiresAt = new Date(expiresAtMs).toISOString();
      const changeSummary = { redactedChanges: outcome.changes };
      // The digest covers what will actually be written and which binary it is
      // for, not only the sentences shown. An approval is then an approval of
      // one exact change and nothing else.
      const planDigest = digest(JSON.stringify({
        planId,
        command,
        expiresAt,
        expectedGeneration: outcome.expectedGeneration,
        nextGeneration: outcome.nextGeneration,
        expectedSourceDigest: outcome.expectedSourceDigest,
        managedDigest: sourceDigest(outcome.bytes),
        installation: { binaryPath: outcome.installation.binaryPath, binaryVersion: outcome.installation.binaryVersion, configPath: outcome.installation.configPath },
        changeSummary,
      }));
      pending.set(planId, { ...outcome, planId, planDigest, deadlineMs: elapsedMs() + planTimeToLiveMs, issuedAtMs: at.getTime(), expiresAtMs });
      const readyPlan: ReadyAgentPlanV1 = {
        schema: "AgentPlanV1",
        planId,
        status: "ready",
        command,
        planDigest,
        expiresAt,
        expectedGeneration: outcome.expectedGeneration,
        nextGeneration: outcome.nextGeneration,
        expectedSourceDigest: outcome.expectedSourceDigest,
        changeSummary,
      };
      return command.kind === "attach" && byId.get(command.agentId)?.capabilities?.model === false
        ? { ...readyPlan, attachmentMode: "mcp_only" as const }
        : readyPlan;
    }) as AgentAccess["prepare"],

    // SAFETY: implementation overloads are runtime-dispatched by the private
    // authorization brand before either result leaves this owner.
    apply: (async (planId: string, confirmation: OwnerConfirmationV1 | import("../internal/agents/package-projection.js").SealedPackageAuthorizationV1): Promise<AgentResultV1 | PackageProjectionReceiptV1> => {
      if (isSealedPackageAuthorization(confirmation)) return applyPackageProjection(planId, confirmation);
      // The clock stops here, before any waiting, because everything after this
      // line may queue behind a change that runs for minutes.
      const arrivedMs = elapsedMs();
      const arrivedAt = now();
      arriving.set(planId, [...(arriving.get(planId) ?? []), arrivedMs]);
      try {
        return await change(async () => {
          // Anything an earlier change left unfinished is undone before this one
          // reads the world, so no plan is judged against a half changed state.
          await recoverStaged();
          // What the owner confirmed is read before anything is looked up, so no
          // durable record can answer for a change that was never approved.
          if (!validateOwnerConfirmation(confirmation) || confirmation.planId !== planId) return rejectedResult(planId, "invalid_confirmation");
          // The database answers next, so a lost response is answered with the
          // accepted outcome across a restart rather than repeated as a second
          // ambiguous change to the same file.
          const already = settledResult(planId, confirmation.planDigest) ?? refused.get(planId) ?? answered.get(planId);
          if (already !== undefined) return already;
          const acquired = acquisition.settled(planId, confirmation.planDigest);
          if (acquired !== undefined) return acquired;

          const at = now();
          const plan = pending.get(planId);
          const acquisitionPending = acquisition.pending(planId);
          if (acquisitionPending !== undefined) {
            if (!Number.isFinite(acquisitionPending.expiresAtMs) || acquisitionPending.expiresAtMs <= at.getTime()) { acquisition.cancel(planId); return rejectedResult(planId, "plan_expired"); }
            if (confirmation.planDigest !== acquisitionPending.planDigest) { acquisition.cancel(planId); return rejectedResult(planId, "invalid_confirmation"); }
            const confirmedAtMs = Date.parse(confirmation.confirmedAt);
            if (!Number.isFinite(confirmedAtMs) || confirmedAtMs > acquisitionPending.expiresAtMs + confirmationSkewMs) { acquisition.cancel(planId); return rejectedResult(planId, "invalid_confirmation"); }
            if (confirmation.decision === "deny") { acquisition.cancel(planId); const denied = rejectedResult(planId, "owner_denied"); refused.set(planId, denied); return denied; }
            return await acquisition.apply(planId, confirmation.planDigest);
          }
          if (plan === undefined) return rejectedResult(planId, "invalid_confirmation");
          // The wait is judged as well as the plan. A change that has waited
          // this long can no longer finish inside the window the owner is
          // waiting on, and connectd will not touch an agent's file after the
          // owner has been told their answer was lost.
          if (expired(plan, arrivedMs, arrivedAt.getTime()) || elapsedMs() - arrivedMs > startWaitBudgetMs) { pending.delete(planId); return rejectedResult(planId, "plan_expired"); }
          if (confirmation.planDigest !== plan.planDigest) return rejectedResult(planId, "invalid_confirmation");
          const confirmedAtMs = Date.parse(confirmation.confirmedAt);
          if (!Number.isFinite(confirmedAtMs) || confirmedAtMs < plan.issuedAtMs - confirmationSkewMs || confirmedAtMs > plan.expiresAtMs + confirmationSkewMs) return rejectedResult(planId, "invalid_confirmation");
          if (confirmation.decision === "deny") { pending.delete(planId); const denied = rejectedResult(planId, "owner_denied"); refused.set(planId, denied); return denied; }

          const adapter = byId.get(plan.command.agentId);
          if (adapter === undefined) return rejectedResult(planId, "invalid_confirmation");
          // The world is read again, after the approval. An agent that has been
          // upgraded, or a file that has changed since the owner looked, is not
          // the thing they agreed to.
          if (binaryIdentity(plan.installation.binaryPath) !== plan.binaryIdentity) {
            pending.delete(planId);
            return rejectedResult(planId, "generation_conflict");
          }
          const installation = plan.installation;
          const source = await adapter.readSource(plan.installation);
          if (sourceDigest(source) !== plan.expectedSourceDigest) { pending.delete(planId); return rejectedResult(planId, "generation_conflict"); }
          const live = findLiveAttachment(database, plan.command.agentId);
          if ((live?.generation ?? 0) !== plan.expectedGeneration) { pending.delete(planId); return rejectedResult(planId, "generation_conflict"); }
          if (plan.command.kind !== "detach" && lastAttachmentGeneration(database, plan.command.agentId) !== plan.nextGeneration - 1) { pending.delete(planId); return rejectedResult(planId, "generation_conflict"); }
          pending.delete(planId);

          if (plan.command.kind === "detach") {
            if (live === undefined) return rejectedResult(planId, "generation_conflict");
            try { await adapter.applyManagedFragment(installation, plan.bytes, source); }
            catch { const failed = rejectedResult(planId, "apply_failed"); refused.set(planId, failed); return failed; }
            rejectPendingForAttachmentRelease(database, live.attachmentId, at.toISOString());
            releaseAttachment(database, live.attachmentId, { model: live.modelCanary, tool: live.toolCanary }, at.toISOString());
            attachmentCredentials.delete(live.agentId);
            // The file is back, so the passes that file was for end here. An
            // agent already running would otherwise keep reaching this daemon
            // on a pass issued while it was attached, which is not what the
            // owner asked for when they detached it.
            grants.revokeFor(plan.command.agentId);
            const after = await adapter.readSource(installation);
            // Read off the file that is there now, not off what was planned. A
            // detach that could not take Connect's lines out says so, so the
            // owner is never told their settings were put back when they were
            // not.
            const leftBehind = adapter.holdsOwnBody(after);
            let detached: AgentResultV1 = { schema: "AgentResultV1", status: "detached", planId, planDigest: plan.planDigest, releasedGeneration: live.generation, restoredStateDigest: sourceDigest(after) };
            if (leftBehind) detached = { ...detached, settingsLeftBehind: true };
            answered.set(planId, detached);
            return detached;
          }

          const selected = await toolkits.snapshot({ toolkitId: plan.toolkitId });
          if (selected.toolkits.length !== 1 || selected.toolkits[0]?.toolkitId !== plan.toolkitId || selected.toolkits[0].lifecycleState !== "active") return rejectedResult(planId, "generation_conflict");

          // The durable record is written before the file is touched. From here
          // on, a daemon that dies has everything it needs to put the file back.
          verifyDatabaseIdentity();
          const attachmentLeaf = adapter.attachmentCredentialLeaf;
          const attachmentSecret = credentials === undefined || attachmentLeaf === undefined ? undefined : issueAttachmentCredential();
          const attachmentId = newId();
          const generation = plan.nextGeneration;
          const row: AttachmentRow = {
            attachmentId,
            toolkitId: plan.toolkitId,
            agentId: plan.command.agentId,
            generation,
            lifecycleState: "staging",
            binaryPath: installation.binaryPath,
            binaryVersion: installation.binaryVersion,
            configPath: installation.configPath,
            sourceDigest: plan.expectedSourceDigest,
            managedDigest: sourceDigest(plan.bytes),
            restoreDigest: plan.expectedSourceDigest,
            restoreBytes: plan.restoreBytes,
            modelCanary: capabilities(adapter).model ? "pending" : "skipped",
            toolCanary: plan.surface?.toolKey === undefined ? "skipped" : "pending",
            planId,
            planDigest: plan.planDigest,
            verifierDigest: attachmentSecret === undefined ? undefined : credentialVerifierDigest(attachmentSecret),
            deliveryMode: attachmentSecret === undefined || attachmentLeaf === undefined ? undefined : attachmentLeaf.mode,
            credentialModelKey: attachmentSecret === undefined ? undefined : plan.surface?.modelKey,
            credentialToolKey: attachmentSecret === undefined ? undefined : plan.surface?.toolKey,
            credentialBindingDigest: attachmentSecret === undefined || attachmentLeaf === undefined ? undefined : attachmentCredentialBindingDigest({ schema: "AttachmentCredentialBindingV1", attachmentId, agentId: plan.command.agentId, generation, toolkitId: plan.toolkitId, modelKey: plan.surface?.modelKey, toolKey: plan.surface?.toolKey }),
            managedEffectDigest: attachmentSecret === undefined || attachmentLeaf === undefined ? undefined : attachmentCredentialEffectDigest(attachmentLeaf, plan.bytes),
          };
          try {
            if (live === undefined) insertStagedAttachment(database, row, at.toISOString());
            else supersedeAttachment(database, live, row, at.toISOString());
          }
          catch (error: unknown) {
            const detail = error as { readonly code?: unknown; readonly message?: unknown };
            const code = typeof detail.code === "string" ? detail.code : "unknown";
            const message = typeof detail.message === "string" ? detail.message.slice(0, 256) : "database write failed";
            console.error(JSON.stringify({ event: "attachment_stage_failed", code, message }));
            return rejectedResult(planId, code === "SQLITE_CONSTRAINT" ? "generation_conflict" : "apply_failed");
          }

          // Keep the staged row as the recovery record before touching Keychain.
          // A failed write therefore cannot leave a credential without an owner.
          if (credentials !== undefined && attachmentSecret !== undefined) {
            try {
              await credentials.put(attachmentCredentialLocator(row.attachmentId, row.generation), attachmentSecret);
              if (row.verifierDigest !== undefined) attachmentCredentials.set(row.agentId, { attachmentId: row.attachmentId, generation: row.generation, verifierDigest: row.verifierDigest, managedDigest: row.managedDigest, secret: attachmentSecret });
            } catch {
              return rejectedResult(planId, "apply_failed");
            }
          }

          let model: CanaryOutcomeV1 = capabilities(adapter).model ? "pending" : "skipped";
          let tool: CanaryOutcomeV1 = plan.surface?.toolKey === undefined ? "skipped" : "pending";
          try {
            // The surface is the one the owner's plan was composed against. The
            // canaries must prove the model and the tool this file names, not
            // whatever the catalogue happens to hold now.
            const surface = plan.surface;
            if (surface === undefined) throw new Error("connectd has no model to prove this attachment with");
            await adapter.applyManagedFragment(installation, plan.bytes, source);
            // One pass for each check, never one pass for both.
            //
            // A pass is minted here and never written to a file: the agent reads
            // it from its own environment for the length of one check. Each check
            // may take its whole budget, and two whole budgets outlast a pass, so
            // one pass covering both would end while the second check was still
            // working and an agent that answered would be recorded as silent.
            //
            // The pass ends with its own check rather than five minutes later, so
            // nothing that ran for this proof keeps any authority.
            const prove = async (kind: CanaryKindV1, operationKey: string, proofSurface = surface): Promise<CanaryOutcomeV1> => {
              const legacy = attachmentSecret === undefined ? grants.issue(plan.command.agentId) : undefined;
              const authority = attachmentSecret ?? legacy?.token;
              if (authority === undefined) return "fail";
              try { return await proves(adapter, { installation, surface: proofSurface, grantToken: authority, toolCanaryRequestId: kind === "tool" ? `canary-${randomUUID()}` : undefined, budgetMs: canaryBudgetMs }, kind, operationKey); }
              finally { witness.forget(authority); if (legacy !== undefined) grants.revoke(legacy.token); }
            };
            if (capabilities(adapter).model) model = await prove("model", surface.modelKey);
            if (surface.toolKey !== undefined && (model === "pass" || model === "skipped")) {
              // A catalogue revision is intentionally a snapshot boundary. A
              // model canary is long enough for a background source refresh to
              // advance that boundary, so do not hand the subsequent tool
              // canary the address captured before the model ran. The generic
              // MCP server and the configured model must still be exactly the
              // planned ones; only its safe, read-only probe is re-read.
              const proveCurrentTool = async (): Promise<CanaryOutcomeV1> => {
                const current = surfaceNow(true);
                if (current === undefined || current === "model_selection_required" || current.toolKey === undefined
                  || current.modelOrigin !== surface.modelOrigin || current.modelKey !== surface.modelKey) return "fail";
                const toolSurface = {
                  ...surface,
                  toolKey: current.toolKey,
                  toolInvocation: current.toolInvocation,
                  toolCanaryRetrySafe: current.toolCanaryRetrySafe,
                };
                return await prove("tool", current.toolKey, toolSurface);
              };
              tool = await proveToolCanary(proveCurrentTool, surface.toolCanaryRetrySafe === true);
            }
            else if (surface.toolKey !== undefined) tool = "skipped";
          } catch {
            model = model === "pass" || model === "skipped" ? model : "fail";
            tool = tool === "skipped" ? "skipped" : "fail";
          }

          let holds = false;
          if ((model === "pass" || model === "skipped") && (tool === "pass" || tool === "skipped")) {
            // The file is read once more before anything is called attached. An
            // agent that rewrote it while proving itself would leave the owner
            // told they are attached through a file that no longer says so.
            const after = await adapter.readSource(installation).catch(() => undefined);
            holds = sourceDigest(after) === row.managedDigest
              || adapter.holdsConnectAfterCanary?.(after, modelOrigin()) === true;
            if (holds) {
              // A repair's source is the owner's current drifted file. Once
              // its canaries pass, that is the exact pre-image a later detach
              // owes the owner. Carrying an older attachment's pre-image here
              // would make a successful repair silently erase their edits on
              // detach. A model-only tools upgrade is different: it starts
              // from the exact previous managed file and retains that earlier
              // owner pre-image.
              const restore = plan.restoreAfterApply !== undefined
                ? { restoreDigest: sourceDigest(plan.restoreAfterApply), restoreBytes: plan.restoreAfterApply }
                : plan.command.kind === "repair"
                ? { restoreDigest: plan.expectedSourceDigest, restoreBytes: plan.restoreBytes }
                : { restoreDigest: live?.restoreDigest ?? plan.expectedSourceDigest, restoreBytes: live?.restoreBytes ?? plan.restoreBytes };
              settleStagedAttachment(database, row.attachmentId, model, tool, {
                ...restore,
              }, at.toISOString());
              return { schema: "AgentResultV1", status: "applied", planId, planDigest: plan.planDigest, currentGeneration: row.generation, verification: { modelCanary: model === "skipped" ? "not_configured" : "pass", mcpToolCanary: tool === "skipped" ? "not_configured" : "pass", attachmentMode: model === "skipped" ? "mcp_only" : "model_and_tools" } };
            }
          }

          // Nothing was proved, so nothing stays. What the canaries said is
          // recorded before the file is touched, so a daemon that dies here still
          // finds the truth. The generation is spent either way: it is never
          // handed out again, so a stale file can always be told from a live one.
          recordAttachmentCanaries(database, row.attachmentId, { model, tool }, at.toISOString());
          let restored: "restored" | "changed" = "changed";
          try { restored = await restore(adapter, installation, row); } catch { restored = "changed"; }
          if (restored === "changed") {
            // The file is not what Connect wrote and not what it found. It is not
            // Connect's to overwrite, so the record stays open: the owner still
            // sees the change, and a detach can still take the fragment out.
            const failed = rejectedResult(planId, "apply_failed");
            refused.set(planId, failed);
            return failed;
          }
          rejectPendingForAttachmentRelease(database, row.attachmentId, at.toISOString());
          releaseAttachment(database, row.attachmentId, { model, tool }, at.toISOString());
          // A tools upgrade keeps the preceding managed configuration, so its
          // proven predecessor can become live again. A failed repair does so
          // only when its restored bytes still carry that projection; owner
          // drift has no Connect fragment and must remain detached.
          const restoredSource = await adapter.readSource(installation);
          if (plan.command.kind !== "repair" || adapter.holdsConnect(restoredSource, modelOrigin())) reinstateSupersededAttachment(database, row, at.toISOString());
          await rehydrateAttachmentCredentials();
          // Nothing was proved and the file is back, so nothing this attempt
          // issued may still be used.
          grants.revokeFor(plan.command.agentId);
          if (!holds && (model === "pass" || model === "skipped") && (tool === "pass" || tool === "skipped")) {
            const changed = rejectedResult(planId, "generation_conflict");
            refused.set(planId, changed);
            return changed;
          }
          return { schema: "AgentResultV1", status: "rolled_back", planId, planDigest: plan.planDigest, reason: rollbackReason(model, tool), restoredStateDigest: row.restoreDigest };
        });
      } finally {
        // The hold ends with the wait, so a plan whose confirmation never came
        // back is swept like any other. A second window confirming the same
        // plan holds it too, and the last one out lets go.
        const waiting = [...(arriving.get(planId) ?? [])];
        const mine = waiting.indexOf(arrivedMs);
        if (mine >= 0) waiting.splice(mine, 1);
        if (waiting.length > 0) arriving.set(planId, waiting); else arriving.delete(planId);
      }
    }) as AgentAccess["apply"],
  };
};
