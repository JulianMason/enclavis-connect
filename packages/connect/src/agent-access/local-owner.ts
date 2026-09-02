import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { realpathSync, rmSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import { EMPTY_AGENTS } from "../contracts/empty.js";
import { validateOwnerConfirmation } from "../contracts/validation.js";
import type { AgentAccess, AgentAttachmentLeafV1 } from "./index.js";
import type { Toolkits } from "../toolkits/index.js";
import { defaultToolkitId, type AgentCommandV1, AgentPlanV1, ReadyAgentPlanV1, AgentQueryV1, AgentResultV1, AgentSnapshotV1, AgentSummaryV1, PackageManifestV1, OwnerConfirmationV1, PlanRejectReasonV1, ResultRejectReasonV1 } from "../contracts/types.js";
import { connectTokenEnvName, type AgentAdapter, type AgentInstallationV1, type CanaryKindV1, type CanaryRequestV1, type ConnectSurfaceV1 } from "../internal/agents/agent-adapter.js";
import type { CanaryWitness } from "../internal/agents/canary-witness.js";
import { grantLifetimeMs, type GrantRegister } from "../internal/agents/grants.js";
import {
  findAttachmentByPlan,
  findLiveAttachment,
  lastAttachmentGeneration,
  liveAttachments,
  nextAttachmentGeneration,
  releaseAttachment,
  stagedAttachments,
  type AttachmentRow,
  type CanaryOutcomeV1,
} from "../internal/persistence/attachment-store.js";
import { listModelConnections, listModelRoutes } from "../internal/persistence/model-connection-store.js";
import { listCatalogueTools } from "../internal/persistence/tool-connection-store.js";
import { currentAuthorityRevision } from "../internal/persistence/authority-revision.js";
import { selectCanaryTool } from "./canary-tool.js";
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
import { CODEX_PREVIOUS_ACQUISITION, codexInstallPlan, installCodex, reconcileCodexInstallations, type CodexInstallPlan } from "../internal/agents/codex-installation.js";
import { OPENCODE_PREVIOUS_ACQUISITION, openCodeInstallPlan, installOpenCode, reconcileOpenCodeInstallations, type OpenCodeInstallPlan } from "../internal/agents/opencode-installation.js";
import { grokInstallPlan, installGrok, reconcileGrokInstallations, type GrokInstallPlan } from "../internal/agents/grok-installation.js";
import { resolveOwnedInstallation } from "../internal/agents/owned-installation-target.js";
import { runAttachmentEffect as runExtractedAttachmentEffect, sourceDigest, type AttachmentPlan } from "../internal/agents/attachment-effect.js";
import { nextAgentInstallationGeneration, updateAgentInstallation } from "../internal/persistence/agent-installation-store.js";
import { dataDirectory } from "../internal/persistence/owner-database.js";
import { createAgentDiscovery } from "./agent-discovery.js";
import { packageProjectionIsCurrent, projectionRecoveryRequired } from "./package-projection-fencing.js";
import { withinBudget } from "./within-budget.js";

const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
const planTimeToLiveMs = 5 * 60 * 1000;
const confirmationSkewMs = 60 * 1000;
const sweepIntervalMs = 30 * 1000;
const longestWaitBeforeStartMs = 30 * 1000;
const herdrKinds: Readonly<Record<string, string>> = { pi: "pi", hermes: "hermes", "claude-code": "claude", codex: "codex", opencode: "opencode", "grok-build": "grok", "kimi-code": "kimi", "kilo-code": "kilo", "cursor-cli": "cursor", droid: "droid" };
/**
 * The longest a canary may take. An agent that has not called by now is not attached.
 *
 * An agent answering on a model the owner runs on this machine is the slow
 * case, and the one this must fit: a small local model measured here takes
 * most of a minute to answer once the agent has started. A budget cut to the
 * fast case would refuse an attachment that works.
 */
const defaultCanaryBudgetMs = 3 * 60 * 1000;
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
/** Elapsed time no clock change can move. A plan's five minutes are five real minutes. */
const elapsedMs = (): number => Number(process.hrtime.bigint() / 1_000_000n);

interface PreparedPlan {
  readonly command: AgentCommandV1;
  readonly installation: AgentInstallationV1;
  readonly expectedGeneration: number;
  readonly nextGeneration: number;
  readonly expectedSourceDigest: string;
  /** The bytes to write when the owner approves. Nothing means remove the file. */
  readonly bytes: string | undefined;
  /** The bytes that are there now, kept so a rollback restores what was found. */
  readonly restoreBytes: string | undefined;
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
 * The owner-local AgentAccess exposes startup recovery to its composition root.
 */
export interface LocalAgentAccess extends AgentAccess {
  recover(): Promise<void>;
}

export interface LocalAgentAccessOptions {
  readonly database: DatabaseSync;
  readonly adapters: readonly AgentAdapter[];
  readonly grants: GrantRegister;
  readonly witness: CanaryWitness;
  readonly modelOrigin: () => string;
  readonly toolkits?: Toolkits;
  readonly verifyDatabaseIdentity?: () => void;
  readonly canaryBudgetMs?: number;
  readonly startWaitBudgetMs?: number;
  readonly now?: () => Date;
  readonly newId?: () => string;
  readonly installationRoot?: string;
}

const rejectedPlan = (planId: string, reason: PlanRejectReasonV1): AgentPlanV1 => ({ schema: "AgentPlanV1", planId, status: "rejected", reason });
const rejectedResult = (planId: string, reason: ResultRejectReasonV1): AgentResultV1 => ({ schema: "AgentResultV1", planId, status: "rejected", reason });

const rollbackReason = (model: CanaryOutcomeV1, tool: CanaryOutcomeV1): "model_canary_failed" | "mcp_canary_failed" | "both_canaries_failed" =>
  (model === "pass" || model === "skipped") && tool === "fail" ? "mcp_canary_failed" : model === "fail" && tool === "fail" ? "both_canaries_failed" : "model_canary_failed";

export const createLocalAgentAccess = ({
  database,
  adapters,
  grants,
  witness,
  modelOrigin,
  toolkits,
  verifyDatabaseIdentity = () => undefined,
  canaryBudgetMs = defaultCanaryBudgetMs,
  startWaitBudgetMs = longestWaitBeforeStartMs,
  now = () => new Date(),
  newId = randomUUID,
  // Agent binaries are Connect-owned state.  Their root must follow the same
  // explicit data-directory override as the database, runtime and receipts;
  // otherwise a disposable or relocated daemon could write into the owner's
  // ordinary Application Support directory.
  installationRoot = process.env.ENCLAVIS_CONNECT_AGENT_ROOT ?? join(dataDirectory(), "agents"),
}: LocalAgentAccessOptions): LocalAgentAccess => {
  if (canaryBudgetMs >= grantLifetimeMs) throw new Error("connectd cannot give a check longer than the pass it runs under");
  const pending = new Map<string, PendingPlan>();
  type TrustedInstallPlan = CodexInstallPlan | OpenCodeInstallPlan | GrokInstallPlan;
  const pendingInstallations = new Map<string, { readonly plan: TrustedInstallPlan; readonly installationId: string; readonly installationGeneration: number; readonly planDigest: string; readonly expiresAtMs: number; readonly issuedAtMs: number; readonly attachment?: PreparedPlan }>();
  const pendingUninstalls = new Map<string, { readonly installationId: string; readonly generation: number; readonly installation: AgentInstallationV1; readonly planDigest: string; readonly expiresAtMs: number; readonly issuedAtMs: number; readonly detach?: PreparedPlan }>();
  const pendingRepairs = new Map<string, { readonly plan: TrustedInstallPlan; readonly installationId: string; readonly generation: number; readonly binaryPath: string; readonly planDigest: string; readonly expiresAtMs: number; readonly issuedAtMs: number }>();
  const pendingUpdates = new Map<string, { readonly plan: TrustedInstallPlan; readonly previousInstallationId: string; readonly previousGeneration: number; readonly previousVersion: string; readonly previousBinaryPath: string; readonly newInstallationId: string; readonly newGeneration: number; readonly planDigest: string; readonly expiresAtMs: number; readonly issuedAtMs: number }>();
  const pendingPackageProjections = new Map<string, { readonly command: SealedPackageProjectionCommandV1; readonly effect: PackageProjectionEffectV1; readonly prepared?: Awaited<ReturnType<PackageProjectionEffectV1["prepare"]>>; readonly plan: SealedPackageProjectionPlanV1 }>();
  const refused = new Map<string, AgentResultV1>();
  const answered = new Map<string, AgentResultV1>();
  const byId = new Map(adapters.map((adapter) => [adapter.agentId, adapter]));
  const capabilities = (adapter: AgentAdapter) => adapter.capabilities ?? { model: true, tools: true };
  const resolveInstallation = async (command: AgentCommandV1, adapter: AgentAdapter): Promise<AgentInstallationV1 | undefined> => {
    const external = await adapter.detect();
    if (command.installationId === undefined && command.installationGeneration === undefined) return external;
    if (command.installationId === undefined || command.installationGeneration === undefined) return undefined;
    return resolveOwnedInstallation(database, adapter, command.installationId, command.installationGeneration);
  };
  const trustedPlan = (agentId: string): TrustedInstallPlan | undefined => agentId === "codex" ? codexInstallPlan(installationRoot) : agentId === "opencode" ? openCodeInstallPlan(installationRoot) : agentId === "grok-build" ? grokInstallPlan(installationRoot) : undefined;
  const previousTrustedVersion = (agentId: string): string | undefined => agentId === "codex" ? CODEX_PREVIOUS_ACQUISITION.version : agentId === "opencode" ? OPENCODE_PREVIOUS_ACQUISITION.version : undefined;
  const trustedBinary = (plan: TrustedInstallPlan): string => plan.agentId === "codex" ? join(plan.targetRoot, "codex", plan.version, "vendor", "aarch64-apple-darwin", "bin", "codex") : plan.agentId === "opencode" ? join(plan.targetRoot, "opencode", plan.version, "opencode") : join(plan.targetRoot, "grok-build", plan.version, "grok");
  const trustedVersionRoot = (installation: AgentInstallationV1): string => installation.agentId === "codex" ? dirname(dirname(dirname(dirname(installation.binaryPath)))) : dirname(installation.binaryPath);
  const installTrusted = async (plan: TrustedInstallPlan, installationId: string, at: string, options?: { readonly repairGeneration?: number }): Promise<{ readonly binaryPath: string; readonly version: string }> => plan.agentId === "codex" ? installCodex(database, plan, installationId, at, options) : plan.agentId === "opencode" ? installOpenCode(database, plan, installationId, at, options) : installGrok(database, plan, installationId, at, options);
  const isExactOwnedTarget = (installation: AgentInstallationV1, version: string): boolean => {
    const versionRoot = trustedVersionRoot(installation);
    try {
      const ownedRoot = realpathSync(resolve(installationRoot));
      const target = installation.agentId === "codex" ? resolve(ownedRoot, "codex", version, "vendor", "aarch64-apple-darwin", "bin", "codex") : installation.agentId === "opencode" ? resolve(ownedRoot, "opencode", version, "opencode") : resolve(ownedRoot, "grok-build", version, "grok");
      return (installation.agentId === "codex" || installation.agentId === "opencode" || installation.agentId === "grok-build") && realpathSync(versionRoot) === resolve(ownedRoot, installation.agentId, version) && realpathSync(installation.binaryPath) === target;
    } catch { return false; }
  };
  // Begin discovery with the daemon, rather than making its first status read
  // the point at which arbitrary native binaries are launched.
  const discoveries = createAgentDiscovery(adapters);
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
    const tidy = () => { void serialize(recover).catch(() => undefined); };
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
  const recoverWhenIdle = async (): Promise<void> => { if (changing === 0) await serialize(recover); };
  /** Agent configuration holds an address only; the launch-time pass holds authority. */
  const surfaceNow = (withTools: boolean, toolkitId = defaultToolkitId, requiresModel = true): ConnectSurfaceV1 | "model_selection_required" | undefined => {
    const models = listModelRoutes(database);
    const connections = new Map(listModelConnections(database).map((connection) => [connection.connectionId, connection]));
    const selected = models.filter((candidate) => connections.get(candidate.connectionId)?.modelKey === candidate.operationKey);
    const legacyNamed = models.filter((candidate) => {
      const connection = connections.get(candidate.connectionId);
      return connection?.modelKey === undefined && connection?.label === candidate.operationKey;
    });
    // A selected route is explicit owner input.  An unselected multi-model
    // connection remains a question rather than silently borrowing its first
    // catalogue row; `listModelRoutes` has already removed ambiguous names.
    const model = selected.length === 1 ? selected[0] : selected.length === 0 && legacyNamed.length === 1 ? legacyNamed[0] : selected.length === 0 && legacyNamed.length === 0 && models.length === 1 ? models[0] : undefined;
    // The agent calls Connect's stable `invoke`; the source operation stays an
    // address argument, so catalogue breadth never changes its MCP vocabulary.
    const selectedTool = withTools ? selectCanaryTool(listCatalogueTools(database)) : undefined; const tool = selectedTool?.tool;
    if (model === undefined && requiresModel) return models.length > 1 ? "model_selection_required" : undefined;
    if (withTools && tool === undefined) return undefined;
    const origin = modelOrigin();
    if (origin.length === 0) return undefined;
    if (model === undefined) {
      const toolUrl = toolkitId === defaultToolkitId ? `${origin}/mcp` : `${origin}/mcp/toolkits/${toolkitId}`;
      return { modelOrigin: origin, toolUrl, tokenEnvName: connectTokenEnvName, modelKey: "mcp-only", toolKey: "invoke", toolInvocation: { address: { schema: "ResourceAddressV1", authorityId: "local", connectionId: tool!.connectionId, connectionGeneration: tool!.connectionGeneration, resourceKind: "tool", operationKey: tool!.operationKey }, catalogueRevision: currentAuthorityRevision(database), input: selectedTool?.input ?? {} }, toolCanaryRetrySafe: selectedTool?.retrySafe === true };
    }
    if (tool === undefined) return { modelOrigin: origin, tokenEnvName: connectTokenEnvName, modelKey: model.operationKey };
    const toolUrl = toolkitId === defaultToolkitId ? `${origin}/mcp` : `${origin}/mcp/toolkits/${toolkitId}`;
    return { modelOrigin: origin, toolUrl, tokenEnvName: connectTokenEnvName, modelKey: model.operationKey, toolKey: "invoke", toolInvocation: { address: { schema: "ResourceAddressV1", authorityId: "local", connectionId: tool.connectionId, connectionGeneration: tool.connectionGeneration, resourceKind: "tool", operationKey: tool.operationKey }, catalogueRevision: currentAuthorityRevision(database), input: selectedTool?.input ?? {} }, toolCanaryRetrySafe: selectedTool?.retrySafe === true };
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
   * The only bytes this writes are the bytes Connect found. A file that carries
   * no mark of Connect's is left alone, and so is a file that taking Connect's
   * part out would not return to the state Connect found: both hold work of
   * somebody else's, and neither is Connect's to write over. Either one is
   * reported as a conflict, which leaves the record open for the owner to
   * decide, rather than as a restoration.
   */
  const restore = async (adapter: AgentAdapter, installation: AgentInstallationV1, row: AttachmentRow): Promise<"restored" | "changed"> => {
    const current = await adapter.readSource(installation);
    if (sourceDigest(current) === row.restoreDigest) return "restored";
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
      if (removal === undefined || sourceDigest(removal.bytes) !== row.restoreDigest) return "changed";
    }
    // The bytes just read are handed back to the adapter, so a file saved in
    // the moment between reading and writing is not overwritten.
    try { await adapter.applyManagedFragment(installation, row.restoreBytes, current); } catch { return "changed"; }
    // A file that still does not read back as Connect found it was written in
    // by somebody else in the moment since. It is theirs now, and the record
    // stays open: a file Connect cannot return to the owner is not a file
    // Connect decides about.
    return sourceDigest(await adapter.readSource(installation)) === row.restoreDigest ? "restored" : "changed";
  };
  const runAttachmentEffect = (input: {
    readonly plan: PendingPlan;
    readonly adapter: AgentAdapter;
    readonly installation: AgentInstallationV1;
    readonly source: string | undefined;
    readonly live: AttachmentRow | undefined;
    readonly at: Date;
  }): Promise<AgentResultV1> => {
    // SAFETY: PendingPlan contains AttachmentPlan's required fields.
    return runExtractedAttachmentEffect({ database, grants, witness, canaryBudgetMs, newId, verifyDatabaseIdentity, pendingDelete: (planId) => pending.delete(planId), proves, restore, refused, answered }, input as { readonly plan: AttachmentPlan; readonly adapter: AgentAdapter; readonly installation: AgentInstallationV1; readonly source: string | undefined; readonly live: AttachmentRow | undefined; readonly at: Date });
  };
  const recover = async (): Promise<void> => {
    reconcileCodexInstallations(database, installationRoot); reconcileOpenCodeInstallations(database, installationRoot); reconcileGrokInstallations(database, installationRoot);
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
          releaseAttachment(database, row.attachmentId, { model: row.modelCanary, tool: row.toolCanary }, now().toISOString());
          grants.revokeFor(row.agentId);
        }
      } catch { /* left staged, so the next call tries again */ }
    }
  };
  const findPackageProjectionEffect = async (manifest: PackageManifestV1, _installationId: string, _installationGeneration: number, requestedAttachmentId?: string, requestedAttachmentGeneration?: number, requestedContributionId?: string, consumerAttachmentGenerations?: readonly { readonly attachmentId: string; readonly generation: number }[]): Promise<PackageProjectionEffectV1 | undefined> => {
    // A discovered executable is not an eligible target by itself. Packages
    // may project only into an attachment that AgentAccess has already proved.
    await discoveries.initial;
    // Keep one durable Package/intents store. Select the first attached native
    // Skills leaf whose exact installation still matches its attachment. Codex
    // remains first for compatibility; Claude is the grounded fallback.
    const requestedContribution = manifest.contributions.find((entry) => entry.contributionId === requestedContributionId);
    const extensionRequested = requestedContribution?.kind === "engine_extension";
    for (const candidate of [
      { agentId: "codex", home: process.env.CODEX_HOME?.startsWith("/") === true ? process.env.CODEX_HOME : join(homedir(), ".codex"), leaf: createCodexNativeSkillsLeaf },
      { agentId: "claude-code", home: process.env.CLAUDE_CONFIG_DIR?.startsWith("/") === true ? process.env.CLAUDE_CONFIG_DIR : join(homedir(), ".claude"), leaf: createClaudeNativeSkillsLeaf },
      { agentId: "pi", home: homedir(), leaf: createPiNativeSkillsLeaf },
      { agentId: "opencode", home: homedir(), leaf: createOpenCodeNativeSkillsLeaf },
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
      const leaf = extensionRequested
        ? candidate.agentId === "claude-code" ? createClaudeNativeEngineExtensionLeaf(installation, candidate.home) : undefined
        : candidate.leaf(installation, candidate.home);
      if (leaf === undefined) continue;
      try { return createNativeSkillsPackageProjectionEffect({ installation, home: candidate.home, attachmentGeneration: live.generation, consumerAttachmentGenerations, leaf }); } catch { continue; }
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
    await discoveries.initial;
    const contribution = manifest.contributions.find((entry) => entry.contributionId === contributionId);
    const extensionRequested = contribution?.kind === "engine_extension";
    const targets = new Map<string, { attachmentId: string; attachmentGeneration: number; consumerAttachmentGenerations: { attachmentId: string; generation: number }[] }>();
    for (const candidate of [
      { agentId: "codex", home: process.env.CODEX_HOME?.startsWith("/") === true ? process.env.CODEX_HOME : join(homedir(), ".codex"), leaf: createCodexNativeSkillsLeaf },
      { agentId: "claude-code", home: process.env.CLAUDE_CONFIG_DIR?.startsWith("/") === true ? process.env.CLAUDE_CONFIG_DIR : join(homedir(), ".claude"), leaf: createClaudeNativeSkillsLeaf },
      { agentId: "pi", home: homedir(), leaf: createPiNativeSkillsLeaf },
      { agentId: "opencode", home: homedir(), leaf: createOpenCodeNativeSkillsLeaf },
    ] as const) {
      const adapter = byId.get(candidate.agentId);
      if (adapter === undefined) continue;
      let installation: AgentInstallationV1 | undefined;
      try { installation = await adapter.detect(); } catch { continue; }
      if (installation === undefined || !installation.supported) continue;
      const live = findLiveAttachment(database, candidate.agentId);
      if (live === undefined || live.lifecycleState !== "attached" || live.binaryPath !== installation.binaryPath || live.binaryVersion !== installation.binaryVersion || live.configPath !== installation.configPath) continue;
      const leaf = extensionRequested ? candidate.agentId === "claude-code" ? createClaudeNativeEngineExtensionLeaf(installation, candidate.home) : undefined : candidate.leaf(installation, candidate.home);
      if (leaf === undefined) continue;
      try {
        createNativeSkillsPackageProjectionEffect({ installation, home: candidate.home, attachmentGeneration: live.generation, leaf });
        const targetRoot = leaf.targetRoot?.(manifest.packageId, contributionId) ?? dirname(leaf.projectionPath(manifest.packageId, contributionId));
        const canonicalTargetId = canonicalProjectionTarget(targetRoot, leaf.contributionKind === "engine_extension" ? "native_claude_plugin_directory" : "native_skill_directory").canonicalTargetId;
        const existing = targets.get(canonicalTargetId);
        if (existing !== undefined) existing.consumerAttachmentGenerations.push({ attachmentId: candidate.agentId, generation: live.generation });
        else targets.set(canonicalTargetId, { attachmentId: candidate.agentId, attachmentGeneration: live.generation, consumerAttachmentGenerations: [{ attachmentId: candidate.agentId, generation: live.generation }] });
      } catch { continue; }
    }
    return [...targets.values()].map((target) => ({ ...target, consumerAttachmentGenerations: Object.freeze([...target.consumerAttachmentGenerations]) }));
  };

  const preparePackageProjection = async (command: SealedPackageProjectionCommandV1): Promise<SealedPackageProjectionPlanV1> => serialize(async () => {
    await recover();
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
  });
  const applyPackageProjection = async (planId: string, authorization: import("../internal/agents/package-projection.js").SealedPackageAuthorizationV1): Promise<PackageProjectionReceiptV1> => change(async () => {
    await recover();
    if (!isSealedPackageAuthorization(authorization)) throw new Error("invalid sealed Package authorization");
    const pendingProjection = pendingPackageProjections.get(planId);
    if (pendingProjection === undefined || pendingProjection.plan.status !== "ready" || authorization.planDigest !== pendingProjection.plan.planDigest || authorization.packageId !== pendingProjection.command.packageId || authorization.packageRevision !== pendingProjection.command.packageRevision || authorization.installationGeneration !== pendingProjection.command.installationGeneration || (authorization.installationId !== undefined && authorization.installationId !== pendingProjection.command.installationId) || (authorization.targetId !== undefined && authorization.targetId !== pendingProjection.plan.receipt?.attachmentId) || (authorization.contributionId !== undefined && authorization.contributionId !== pendingProjection.plan.receipt?.contributionId) || (authorization.projectionIntentId !== undefined && authorization.projectionIntentId !== pendingProjection.command.projectionIntentId)) throw new Error("invalid sealed Package authorization");
    const prepared = pendingProjection.prepared;
    if (prepared === undefined) throw new Error("Package inspection cannot be applied");
    if (!packageProjectionIsCurrent(database, pendingProjection)) {
      pendingPackageProjections.delete(planId);
      return projectionRecoveryRequired(prepared);
    }
    pendingPackageProjections.delete(planId);
    try {
      const settled = await pendingProjection.effect.apply(prepared);
      return { ...settled, receiptDigest: settled.receiptDigest || packageReceiptDigest({ ...settled, status: settled.status }) };
    } catch {
      const recovery = await pendingProjection.effect.rollback(prepared);
      const receipt = { ...prepared.receipt, status: recovery, receiptDigest: packageReceiptDigest({ ...prepared.receipt, status: recovery }) };
      return receipt;
    }
  });
  const safeCanaryDetail = (value: string | undefined): string | undefined => value === undefined ? undefined : value
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/((?:["']?)(?:api[_-]?key|authorization|token|key)(?:["']?)(?:\s*[:=]\s*)["'])(?:[^"']*)(["'])/gi, "$1[redacted]$2")
    .replace(/(api[_-]?key|authorization|token|key)(\s*[:=]\s*)[^,\s}]+/gi, "$1$2[redacted]")
    .replace(/([?&](?:api[_-]?key|authorization|token|key)=)[^&#\s]+/gi, "$1[redacted]")
    .slice(-500);
  const proves = async (adapter: AgentAdapter, request: CanaryRequestV1, kind: CanaryKindV1, operationKey: string): Promise<{ readonly outcome: CanaryOutcomeV1; readonly detail?: string }> => {
    witness.watch(request.grantToken);
    const report = await withinBudget(adapter.runCanary(request, kind), request.budgetMs);
    return { outcome: report?.ran === true && witness.sawCall(request.grantToken, kind, operationKey) ? "pass" : "fail", detail: safeCanaryDetail(report?.detail) };
  };

  interface AgentSummaryProjectionV1 { readonly agents: readonly AgentSummaryV1[]; readonly degraded: boolean; readonly stale: boolean }
  const summaries = (query: AgentQueryV1): AgentSummaryProjectionV1 => {
    const live = new Map(liveAttachments(database).map((row) => [row.agentId, row]));
    const agents: AgentSummaryV1[] = [];
    let degraded = false;
    let stale = false;
    for (const adapter of adapters) {
      const discovery = discoveries.get(adapter.agentId);
      // A slow probe is deliberately not an outage. Its answer is not used to
      // approve an edit, and the next status read will render its settled
      // result. A failed probe is different: the owner needs that surfaced.
      if (discovery === undefined) { void discoveries.discover(adapter); }
      // Discovery is advisory until the owner asks to attach. A slow `--version`
      // must not turn the whole daemon degraded merely because a newly added
      // agent takes longer to start than the existing adapters.
      if (discovery === undefined || discovery.status === "pending") { /* shown as not installed until settled */ }
      if (discovery?.status === "failed") degraded = true;
      const installation = discovery?.status === "ready" ? discovery.installation : undefined;
      // A version Connect cannot safely edit stays visible, because the owner
      // needs to know the agent is there. It is simply never attached.
      if (installation?.supported === false && query.includeUnsupported === false) continue;
      const row = live.get(adapter.agentId);
      let summary: AgentSummaryV1 = {
        agentId: adapter.agentId,
        displayName: adapter.displayName,
        installed: installation !== undefined,
        installationCapability: adapter.installationCapability ?? "attach_only",
        attached: row?.lifecycleState === "attached",
        generation: row?.generation ?? 0,
        lastGeneration: lastAttachmentGeneration(database, adapter.agentId),
      };
      if (row?.lifecycleState === "attached") summary = { ...summary, modelAttached: row.modelCanary === "pass", toolsAttached: row.toolCanary === "pass", attachmentMode: row.modelCanary === "skipped" ? "mcp_only" : "model_and_tools" };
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
  const prepareAttachmentTransition = async (command: AgentCommandV1): Promise<PreparedPlan | { readonly reason: PlanRejectReasonV1 }> => {
    if (command.kind === "install_agent" || command.kind === "repair_agent_installation" || command.kind === "update_agent" || command.kind === "uninstall_agent") return { reason: "unsupported_in_c0" };
    const adapter = byId.get(command.agentId);
    if (adapter === undefined) return { reason: "invalid_command" };
    if ((command.kind === "attach" || command.kind === "attach_model" || command.kind === "repair") && command.toolkitId !== undefined) { const selected = toolkits === undefined ? [] : (await toolkits.snapshot({ toolkitId: command.toolkitId })).toolkits; if (selected.length !== 1 || selected[0]?.lifecycleState !== "active") return { reason: "invalid_command" }; }
    let installation: AgentInstallationV1 | undefined;
    try { installation = await resolveInstallation(command, adapter); } catch { return { reason: "conflict" }; }
    if (installation === undefined) return { reason: "invalid_command" };
    if (!installation.supported) return { reason: "unsupported_in_c0" };

    const live = findLiveAttachment(database, command.agentId);
    const modelOnlyUpgrade = command.kind === "attach" && live?.toolCanary === "skipped";
    if ((command.kind === "attach" || command.kind === "attach_model") && live !== undefined && !modelOnlyUpgrade) return { reason: "conflict" };
    if (command.kind !== "attach" && command.kind !== "attach_model" && live === undefined) return { reason: "conflict" };

    const source = await adapter.readSource(installation);
    // Connect will not edit a file it could not put back byte for byte.
    if (source !== undefined && source.length > longestRestorableSource) return { reason: "unsupported_in_c0" };
    const expectedSourceDigest = sourceDigest(source);
    if (modelOnlyUpgrade && sourceDigest(source) !== live?.managedDigest) return { reason: "conflict" };
    // A repair is the same transition against a file that has drifted. With no
    // drift there is nothing to repair, and rewriting it would be a change the
    // owner did not ask for.
    if (command.kind === "repair" && live !== undefined && expectedSourceDigest === live.managedDigest) return { reason: "conflict" };
    const adapterCapabilities = capabilities(adapter);
    if (command.kind === "attach_model" && !adapterCapabilities.model) return { reason: "unsupported_in_c0" };
    if (command.kind === "attach" && !adapterCapabilities.model && !adapterCapabilities.tools) return { reason: "unsupported_in_c0" };

    const shared = { command, installation, expectedGeneration: live?.generation ?? 0, nextGeneration: command.kind === "detach" ? live?.generation ?? 0 : nextAttachmentGeneration(database, command.agentId), expectedSourceDigest, restoreBytes: source };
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
    // A model-first plan intentionally omits tools. It still runs a real model
    // canary; tool absence is recorded as `not_configured`, never as a pass.
    const selectedToolkit = command.kind === "attach" || command.kind === "repair" ? command.toolkitId ?? defaultToolkitId : defaultToolkitId;
    const surface = surfaceNow(command.kind !== "attach_model", selectedToolkit, adapterCapabilities.model);
    if (surface === "model_selection_required") return { reason: "model_selection_required" };
    if (surface === undefined) return { reason: "conflict" };
    const fragment = adapter.compileManagedFragment(installation, modelOnlyUpgrade ? live.restoreBytes : source, surface);
    if (fragment === undefined) return { reason: "unsupported_in_c0" };
    return { ...shared, bytes: fragment.bytes, changes: fragment.redactedChanges, surface };
  };

  /** Build the four Connect-owned binary lifecycle plans, if this is one. */
  const prepareInstallationPlan = async (planId: string, command: AgentCommandV1, at: Date): Promise<AgentPlanV1 | undefined> => {
    if (command.kind === "update_agent") {
      const previousVersion = previousTrustedVersion(command.agentId);
      if (previousVersion === undefined || command.installationId === undefined || command.installationGeneration === undefined) return rejectedPlan(planId, "invalid_command");
      const adapter = byId.get(command.agentId);
      if (adapter === undefined) return rejectedPlan(planId, "unsupported_in_c0");
      const installation = await resolveOwnedInstallation(database, adapter, command.installationId, command.installationGeneration);
      if (installation === undefined || installation.binaryVersion !== previousVersion || !isExactOwnedTarget(installation, previousVersion)) return rejectedPlan(planId, "conflict");
      const live = findLiveAttachment(database, command.agentId);
      if (live !== undefined && (live.binaryPath !== installation.binaryPath || live.binaryVersion !== installation.binaryVersion || live.configPath !== installation.configPath)) return rejectedPlan(planId, "conflict");
      const acquisition = trustedPlan(command.agentId);
      if (acquisition === undefined) return rejectedPlan(planId, "unsupported_in_c0");
      const expiresAtMs = at.getTime() + planTimeToLiveMs;
      const newInstallationId = newId(); const newGeneration = nextAgentInstallationGeneration(database, command.agentId);
      const planDigest = digest(JSON.stringify({ planId, command, acquisition, previousInstallationId: command.installationId, previousGeneration: command.installationGeneration, previousVersion: installation.binaryVersion, previousBinaryPath: installation.binaryPath, newInstallationId, newGeneration, expiresAtMs }));
      pendingUpdates.set(planId, { plan: acquisition, previousInstallationId: command.installationId, previousGeneration: command.installationGeneration, previousVersion: installation.binaryVersion, previousBinaryPath: installation.binaryPath, newInstallationId, newGeneration, planDigest, expiresAtMs, issuedAtMs: at.getTime() });
      return { schema: "AgentPlanV1", planId, status: "ready", command, planDigest, expiresAt: new Date(expiresAtMs).toISOString(), expectedGeneration: live?.generation ?? 0, nextGeneration: live?.generation ?? 0, expectedSourceDigest: sourceDigest(await adapter.readSource(installation)), changeSummary: { redactedChanges: [`Acquires and verifies pinned ${adapter.displayName} ${acquisition.version}.`, `Retains the previous Connect-owned ${adapter.displayName} leaf until the new receipt settles; attachment configuration is unchanged.`] } };
    }
    if (command.kind === "repair_agent_installation") {
      if (trustedPlan(command.agentId) === undefined || command.installationId === undefined || command.installationGeneration === undefined) return rejectedPlan(planId, "invalid_command");
      const adapter = byId.get(command.agentId);
      if (adapter === undefined) return rejectedPlan(planId, "unsupported_in_c0");
      const installation = await resolveOwnedInstallation(database, adapter, command.installationId, command.installationGeneration);
      if (installation === undefined || !isExactOwnedTarget(installation, installation.binaryVersion)) return rejectedPlan(planId, "conflict");
      const live = findLiveAttachment(database, command.agentId);
      if (live !== undefined && (live.binaryPath !== installation.binaryPath || live.binaryVersion !== installation.binaryVersion || live.configPath !== installation.configPath)) return rejectedPlan(planId, "conflict");
      const acquisition = trustedPlan(command.agentId);
      if (acquisition === undefined || acquisition.version !== installation.binaryVersion) return rejectedPlan(planId, "conflict");
      const expiresAtMs = at.getTime() + planTimeToLiveMs;
      const planDigest = digest(JSON.stringify({ planId, command, acquisition, installationId: command.installationId, generation: command.installationGeneration, binaryPath: installation.binaryPath, expiresAtMs }));
      pendingRepairs.set(planId, { plan: acquisition, installationId: command.installationId, generation: command.installationGeneration, binaryPath: installation.binaryPath, planDigest, expiresAtMs, issuedAtMs: at.getTime() });
      return { schema: "AgentPlanV1", planId, status: "ready", command, planDigest, expiresAt: new Date(expiresAtMs).toISOString(), expectedGeneration: live?.generation ?? 0, nextGeneration: live?.generation ?? 0, expectedSourceDigest: sourceDigest(await adapter.readSource(installation)), changeSummary: { redactedChanges: [`Re-downloads and verifies the pinned ${adapter.displayName} ${acquisition.version} archive.`, `Atomically replaces only the Connect-owned ${adapter.displayName} binary; attachment configuration is unchanged.`] } };
    }
    if (command.kind === "uninstall_agent") {
      if (trustedPlan(command.agentId) === undefined || command.installationId === undefined || command.installationGeneration === undefined) return rejectedPlan(planId, "invalid_command");
      const adapter = byId.get(command.agentId);
      if (adapter === undefined) return rejectedPlan(planId, "unsupported_in_c0");
      const installation = await resolveOwnedInstallation(database, adapter, command.installationId, command.installationGeneration);
      if (installation === undefined || !isExactOwnedTarget(installation, installation.binaryVersion)) return rejectedPlan(planId, "conflict");
      const source = await adapter.readSource(installation);
      const live = findLiveAttachment(database, command.agentId);
      if (live !== undefined && (live.binaryPath !== installation.binaryPath || live.binaryVersion !== installation.binaryVersion || live.configPath !== installation.configPath)) return rejectedPlan(planId, "conflict");
      let detach: PreparedPlan | undefined;
      if (live !== undefined) {
        if (command.detachAttachment !== true) return rejectedPlan(planId, "conflict");
        const removal = adapter.removeManagedFragment(installation, source, { fileExistedBefore: live.sourceDigest !== sourceDigest(undefined), restoreBytes: live.restoreBytes, sourceMatchesManaged: sourceDigest(source) === live.managedDigest && live.restoreDigest !== live.managedDigest });
        if (removal === undefined) return rejectedPlan(planId, "conflict");
        detach = { command: { kind: "detach", agentId: command.agentId, installationId: command.installationId, installationGeneration: command.installationGeneration }, installation, expectedGeneration: live.generation, nextGeneration: live.generation, expectedSourceDigest: sourceDigest(source), bytes: removal.bytes, restoreBytes: source, changes: removal.redactedChanges, surface: undefined };
      }
      const expiresAtMs = at.getTime() + planTimeToLiveMs;
      const planDigest = digest(JSON.stringify({ planId, command, installationId: command.installationId, generation: command.installationGeneration, detach, expiresAtMs }));
      pendingUninstalls.set(planId, { installationId: command.installationId, generation: command.installationGeneration, installation, planDigest, expiresAtMs, issuedAtMs: at.getTime(), detach });
      return { schema: "AgentPlanV1", planId, status: "ready", command, planDigest, expiresAt: new Date(expiresAtMs).toISOString(), expectedGeneration: live?.generation ?? 0, nextGeneration: live?.generation ?? 0, expectedSourceDigest: sourceDigest(source), changeSummary: { redactedChanges: [...(detach?.changes ?? []), `Removes the exact Connect-owned ${adapter.displayName} binary after receipt and digest reinspection.`] } };
    }
    if (command.kind !== "install_agent") return undefined;
    const acquisition = trustedPlan(command.agentId);
    const adapter = byId.get(command.agentId);
    if (acquisition === undefined) return rejectedPlan(planId, "unsupported_in_c0");
    const installationId = newId();
    const installationGeneration = nextAgentInstallationGeneration(database, command.agentId);
    if (command.desiredAttachment === "attached") {
      const surface = surfaceNow(true);
      if (surface === undefined || surface === "model_selection_required") return rejectedPlan(planId, surface === "model_selection_required" ? "model_selection_required" : "conflict");
      if (adapter === undefined || adapter.fromVerifiedInstallation === undefined) return rejectedPlan(planId, "unsupported_in_c0");
      const binaryPath = trustedBinary(acquisition);
      const installation = adapter.fromVerifiedInstallation(binaryPath, acquisition.version);
      if (installation === undefined) return rejectedPlan(planId, "unsupported_in_c0");
      const source = await adapter.readSource(installation);
      if (source !== undefined && source.length > longestRestorableSource) return rejectedPlan(planId, "unsupported_in_c0");
      const fragment = adapter.compileManagedFragment(installation, source, surface);
      if (fragment === undefined) return rejectedPlan(planId, "unsupported_in_c0");
      const attachment: PreparedPlan = { command, installation, expectedGeneration: 0, nextGeneration: nextAttachmentGeneration(database, command.agentId), expectedSourceDigest: sourceDigest(source), bytes: fragment.bytes, restoreBytes: source, changes: fragment.redactedChanges, surface };
      const expiresAtMs = at.getTime() + planTimeToLiveMs;
      const planDigest = digest(JSON.stringify({ planId, command, acquisition, installationId, installationGeneration, attachment, expiresAtMs }));
      pendingInstallations.set(planId, { plan: acquisition, installationId, installationGeneration, planDigest, expiresAtMs, issuedAtMs: at.getTime(), attachment });
      return { schema: "AgentPlanV1", planId, status: "ready", command, planDigest, expiresAt: new Date(expiresAtMs).toISOString(), expectedGeneration: 0, nextGeneration: 1, expectedSourceDigest: sourceDigest(source), changeSummary: { redactedChanges: [...fragment.redactedChanges, `Downloads and verifies the pinned ${adapter.displayName} ${acquisition.version} before applying this attachment.`] } };
    }
    const expiresAtMs = at.getTime() + planTimeToLiveMs;
    if (adapter === undefined) return rejectedPlan(planId, "unsupported_in_c0");
    const planDigest = digest(JSON.stringify({ planId, command, acquisition, installationId, expiresAtMs }));
    pendingInstallations.set(planId, { plan: acquisition, installationId, installationGeneration, planDigest, expiresAtMs, issuedAtMs: at.getTime() });
    return { schema: "AgentPlanV1", planId, status: "ready", command, planDigest, expiresAt: new Date(expiresAtMs).toISOString(), expectedGeneration: 0, nextGeneration: 1, expectedSourceDigest: sourceDigest(undefined), changeSummary: { redactedChanges: [`Downloads the pinned ${adapter.displayName} ${acquisition.version} archive into Connect-owned storage.`, `Verifies archive and binary digests, ${acquisition.agentId === "opencode" ? "published ad-hoc signing state" : "Developer ID signature"}, and binary --version before activation.`] } };
  };

  /** Settle an approved Connect-owned binary lifecycle plan, if one is pending. */
  const applyInstallationPlan = async (planId: string, confirmation: OwnerConfirmationV1, at: Date, arrivedMs: number): Promise<AgentResultV1 | undefined> => {
    const expiredBeforeStart = (expiresAtMs: number): boolean => Date.now() > expiresAtMs || elapsedMs() - arrivedMs > startWaitBudgetMs;
    const deny = (): AgentResultV1 => {
      const result = rejectedResult(planId, "owner_denied");
      refused.set(planId, result);
      return result;
    };
    const updatePlan = pendingUpdates.get(planId);
    if (updatePlan !== undefined) {
      if (confirmation.planDigest !== updatePlan.planDigest || expiredBeforeStart(updatePlan.expiresAtMs)) { pendingUpdates.delete(planId); return rejectedResult(planId, "plan_expired"); }
      if (confirmation.decision === "deny") { pendingUpdates.delete(planId); return deny(); }
      pendingUpdates.delete(planId);
      const adapter = byId.get(updatePlan.plan.agentId);
      const old = adapter === undefined ? undefined : await resolveOwnedInstallation(database, adapter, updatePlan.previousInstallationId, updatePlan.previousGeneration);
      const live = findLiveAttachment(database, updatePlan.plan.agentId);
      if (adapter === undefined || old === undefined || old.binaryVersion !== updatePlan.previousVersion || old.binaryPath !== updatePlan.previousBinaryPath || !isExactOwnedTarget(old, updatePlan.previousVersion) || (live !== undefined && (live.binaryPath !== old.binaryPath || live.binaryVersion !== old.binaryVersion || live.configPath !== old.configPath))) return rejectedResult(planId, "generation_conflict");
      let newInstalled = false;
      try {
        updateAgentInstallation(database, updatePlan.previousInstallationId, "update_pending", at.toISOString());
        const updated = await installTrusted(updatePlan.plan, updatePlan.newInstallationId, at.toISOString());
        newInstalled = true;
        const newOwned = await resolveOwnedInstallation(database, adapter, updatePlan.newInstallationId, updatePlan.newGeneration);
        if (newOwned === undefined || newOwned.binaryPath !== updated.binaryPath || !isExactOwnedTarget(newOwned, updated.version)) throw new Error("new acquisition receipt did not resolve to its activated target");
        rmSync(trustedVersionRoot(old), { recursive: true, force: false });
        updateAgentInstallation(database, updatePlan.previousInstallationId, "removed", at.toISOString());
        const result: AgentResultV1 = { schema: "AgentResultV1", status: "updated", planId, planDigest: updatePlan.planDigest, previousInstallationId: updatePlan.previousInstallationId, installationId: updatePlan.newInstallationId, version: updated.version, binaryPath: updated.binaryPath, binaryVersionCheck: "pass" };
        answered.set(planId, result);
        return result;
      } catch {
        if (!newInstalled) updateAgentInstallation(database, updatePlan.previousInstallationId, "installed", at.toISOString());
        return rejectedResult(planId, "apply_failed");
      }
    }
    const repairPlan = pendingRepairs.get(planId);
    if (repairPlan !== undefined) {
      if (confirmation.planDigest !== repairPlan.planDigest || expiredBeforeStart(repairPlan.expiresAtMs)) { pendingRepairs.delete(planId); return rejectedResult(planId, "plan_expired"); }
      if (confirmation.decision === "deny") { pendingRepairs.delete(planId); return deny(); }
      pendingRepairs.delete(planId);
      const adapter = byId.get(repairPlan.plan.agentId);
      const owned = adapter === undefined ? undefined : await resolveOwnedInstallation(database, adapter, repairPlan.installationId, repairPlan.generation);
      const live = findLiveAttachment(database, repairPlan.plan.agentId);
      if (adapter === undefined || owned === undefined || owned.binaryPath !== repairPlan.binaryPath || !isExactOwnedTarget(owned, repairPlan.plan.version) || (live !== undefined && (live.binaryPath !== owned.binaryPath || live.binaryVersion !== owned.binaryVersion || live.configPath !== owned.configPath))) return rejectedResult(planId, "generation_conflict");
      try {
        const repaired = await installTrusted(repairPlan.plan, repairPlan.installationId, at.toISOString(), { repairGeneration: repairPlan.generation });
        const result: AgentResultV1 = { schema: "AgentResultV1", status: "repaired", planId, planDigest: repairPlan.planDigest, installationId: repairPlan.installationId, version: repaired.version, binaryPath: repaired.binaryPath, binaryVersionCheck: "pass" };
        answered.set(planId, result);
        return result;
      } catch { return rejectedResult(planId, "apply_failed"); }
    }
    const uninstallPlan = pendingUninstalls.get(planId);
    if (uninstallPlan !== undefined) {
      if (confirmation.planDigest !== uninstallPlan.planDigest || expiredBeforeStart(uninstallPlan.expiresAtMs)) { pendingUninstalls.delete(planId); return rejectedResult(planId, "plan_expired"); }
      if (confirmation.decision === "deny") { pendingUninstalls.delete(planId); return deny(); }
      pendingUninstalls.delete(planId);
      const adapter = byId.get(uninstallPlan.installation.agentId);
      const owned = adapter === undefined ? undefined : await resolveOwnedInstallation(database, adapter, uninstallPlan.installationId, uninstallPlan.generation);
      if (adapter === undefined || owned === undefined || owned.binaryPath !== uninstallPlan.installation.binaryPath || owned.binaryVersion !== uninstallPlan.installation.binaryVersion || owned.configPath !== uninstallPlan.installation.configPath) return rejectedResult(planId, "generation_conflict");
      const source = await adapter.readSource(owned);
      if (uninstallPlan.detach !== undefined) {
        if (sourceDigest(source) !== uninstallPlan.detach.expectedSourceDigest) return rejectedResult(planId, "generation_conflict");
        const detached = await runAttachmentEffect({ plan: { ...uninstallPlan.detach, planId, planDigest: uninstallPlan.planDigest, deadlineMs: elapsedMs() + planTimeToLiveMs, issuedAtMs: uninstallPlan.issuedAtMs, expiresAtMs: uninstallPlan.expiresAtMs }, adapter, installation: owned, source, live: findLiveAttachment(database, owned.agentId), at });
        if (detached.status !== "detached") return detached;
      }
      if (!isExactOwnedTarget(owned, owned.binaryVersion)) return rejectedResult(planId, "generation_conflict");
      try {
        updateAgentInstallation(database, uninstallPlan.installationId, "uninstall_pending", at.toISOString());
        rmSync(trustedVersionRoot(owned), { recursive: true, force: false });
        updateAgentInstallation(database, uninstallPlan.installationId, "removed", at.toISOString());
        const result: AgentResultV1 = { schema: "AgentResultV1", status: "uninstalled", planId, planDigest: uninstallPlan.planDigest, installationId: uninstallPlan.installationId, removedBinaryPath: owned.binaryPath };
        answered.set(planId, result);
        return result;
      } catch { return rejectedResult(planId, "apply_failed"); }
    }
    const installationPlan = pendingInstallations.get(planId);
    if (installationPlan === undefined) return undefined;
    if (confirmation.planDigest !== installationPlan.planDigest || expiredBeforeStart(installationPlan.expiresAtMs)) { pendingInstallations.delete(planId); return rejectedResult(planId, "plan_expired"); }
    if (confirmation.decision === "deny") { pendingInstallations.delete(planId); return deny(); }
    pendingInstallations.delete(planId);
    try {
      const installed = await installTrusted(installationPlan.plan, installationPlan.installationId, at.toISOString());
      if (installationPlan.attachment === undefined) {
        const result: AgentResultV1 = { schema: "AgentResultV1", status: "installed", planId, planDigest: installationPlan.planDigest, installationId: installationPlan.installationId, version: installed.version, binaryPath: installed.binaryPath, binaryVersionCheck: "pass" };
        answered.set(planId, result);
        return result;
      }
      const adapter = byId.get(installationPlan.plan.agentId);
      const owned = adapter === undefined ? undefined : await resolveOwnedInstallation(database, adapter, installationPlan.installationId, installationPlan.installationGeneration);
      if (adapter === undefined || owned === undefined || owned.binaryPath !== installed.binaryPath || owned.binaryVersion !== installed.version) throw new Error("installed acquisition receipt did not resolve to the activated target");
      const source = await adapter.readSource(owned);
      if (sourceDigest(source) !== installationPlan.attachment.expectedSourceDigest) throw new Error("agent attachment source changed during installation");
      const attachmentPlan: PendingPlan = { ...installationPlan.attachment, installation: owned, planId, planDigest: installationPlan.planDigest, deadlineMs: elapsedMs() + planTimeToLiveMs, issuedAtMs: installationPlan.issuedAtMs, expiresAtMs: installationPlan.expiresAtMs };
      const attachmentResult = await runAttachmentEffect({ plan: attachmentPlan, adapter, installation: owned, source, live: findLiveAttachment(database, installationPlan.plan.agentId), at });
      if (attachmentResult.status === "applied") {
        answered.set(planId, attachmentResult);
        return attachmentResult;
      }
      if (attachmentResult.status === "rolled_back") {
        const root = join(installationPlan.plan.targetRoot, installationPlan.plan.agentId, installationPlan.plan.version);
        if (owned.binaryPath.startsWith(`${root}/`) && owned.binaryPath === installed.binaryPath) {
          rmSync(root, { recursive: true, force: false });
          updateAgentInstallation(database, installationPlan.installationId, "removed", at.toISOString());
        }
      }
      return attachmentResult;
    } catch {
      const failed = rejectedResult(planId, "apply_failed");
      refused.set(planId, failed);
      return failed;
    }
  };

  /** Re-check an approved attachment before touching its configuration file. */
  const applyAttachmentPlan = async (planId: string, confirmation: OwnerConfirmationV1, at: Date, arrivedMs: number, arrivedAt: Date): Promise<AgentResultV1> => {
    const plan = pending.get(planId);
    if (plan === undefined) return rejectedResult(planId, "invalid_confirmation");
    if (expired(plan, arrivedMs, arrivedAt.getTime()) || elapsedMs() - arrivedMs > startWaitBudgetMs) {
      pending.delete(planId);
      return rejectedResult(planId, "plan_expired");
    }
    if (confirmation.planDigest !== plan.planDigest) return rejectedResult(planId, "invalid_confirmation");
    const confirmedAtMs = Date.parse(confirmation.confirmedAt);
    if (!Number.isFinite(confirmedAtMs) || confirmedAtMs < plan.issuedAtMs - confirmationSkewMs || confirmedAtMs > plan.expiresAtMs + confirmationSkewMs) return rejectedResult(planId, "invalid_confirmation");
    if (confirmation.decision === "deny") {
      pending.delete(planId);
      const denied = rejectedResult(planId, "owner_denied");
      refused.set(planId, denied);
      return denied;
    }

    const adapter = byId.get(plan.command.agentId);
    if (adapter === undefined) return rejectedResult(planId, "invalid_confirmation");
    const installation = await resolveInstallation(plan.command, adapter);
    if (installation === undefined || installation.binaryPath !== plan.installation.binaryPath || installation.binaryVersion !== plan.installation.binaryVersion || installation.configPath !== plan.installation.configPath) {
      pending.delete(planId);
      return rejectedResult(planId, "generation_conflict");
    }
    const source = await adapter.readSource(installation);
    if (sourceDigest(source) !== plan.expectedSourceDigest) {
      pending.delete(planId);
      return rejectedResult(planId, "generation_conflict");
    }
    const live = findLiveAttachment(database, plan.command.agentId);
    if ((live?.generation ?? 0) !== plan.expectedGeneration) {
      pending.delete(planId);
      return rejectedResult(planId, "generation_conflict");
    }
    return runAttachmentEffect({ plan, adapter, installation, source, live, at });
  };

  return {
    recover: () => serialize(recover),
    packageProjectionTargets,
    isAttached: async (agentId: string): Promise<boolean> => findLiveAttachment(database, agentId)?.lifecycleState === "attached",
    attachmentLeaf: async (agentId: string, requestedCwd?: string): Promise<AgentAttachmentLeafV1 | undefined> => {
      const herdrKind = herdrKinds[agentId];
      const adapter = byId.get(agentId);
      const live = findLiveAttachment(database, agentId);
      if (herdrKind === undefined || adapter === undefined || live?.lifecycleState !== "attached") return undefined;
      let installation: AgentInstallationV1 | undefined;
      try { installation = await adapter.detect(); } catch { return undefined; }
      if (installation === undefined || !installation.supported || installation.binaryPath !== live.binaryPath || installation.binaryVersion !== live.binaryVersion || installation.configPath !== live.configPath) return undefined;
      let executablePath: string;
      try {
        if (!isAbsolute(installation.binaryPath) || !(await stat(installation.binaryPath)).isFile()) return undefined;
        executablePath = await realpath(installation.binaryPath);
        if (executablePath !== installation.binaryPath) return undefined;
      } catch { return undefined; }
      let source: string | undefined;
      try { source = await adapter.readSource(installation); } catch { return undefined; }
      if (sourceDigest(source) !== live.managedDigest) return undefined;
      try {
        if (!adapter.holdsConnect(source, modelOrigin())) return undefined;
      } catch { return undefined; }
      let supplied: readonly string[] | undefined;
      try { supplied = adapter.launchArguments?.(installation, source, []); } catch { return undefined; }
      if (adapter.launchArguments !== undefined && supplied === undefined) return undefined;
      const argv = [executablePath, ...(supplied ?? [])];
      if (argv.some((value) => typeof value !== "string" || value.length === 0)) return undefined;
      const cwdInput = requestedCwd ?? process.cwd();
      let cwd: string;
      try {
        if (!isAbsolute(cwdInput) || !(await stat(cwdInput)).isDirectory()) return undefined;
        cwd = await realpath(cwdInput);
      } catch { return undefined; }
      return { attachmentGeneration: live.generation, installationVersion: installation.binaryVersion, herdrKind, executablePath, argv, cwd };
    },
    snapshot: async (query: AgentQueryV1): Promise<AgentSnapshotV1> => {
      await recoverWhenIdle();
      dropExpired(elapsedMs(), now().getTime());
      // Give normal, cheap version checks one bounded chance to settle.  The
      // timeout does not cancel discovery: a later read gets its real answer.
      await Promise.race([
        discoveries.initial,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, discoveryReadBudgetMs);
          timer.unref?.();
        }),
      ]);
      const { agents, degraded, stale } = summaries(query);
      if (agents.length === 0) return EMPTY_AGENTS;
      if (degraded) return { schema: "AgentSnapshotV1", status: "degraded", agents, degradation: stale ? "stale_projection" : "agent_unavailable" };
      return { schema: "AgentSnapshotV1", status: "ready", agents };
    },

    // SAFETY: implementation overloads are runtime-dispatched by the private
    // package brand before host commands enter this function.
    prepare: (async (command: AgentCommandV1 | SealedPackageProjectionCommandV1): Promise<AgentPlanV1 | SealedPackageProjectionPlanV1> => {
      if (isSealedPackageProjectionCommand(command)) return preparePackageProjection(command);
      await serialize(recover);
      const at = now();
      dropExpired(elapsedMs(), at.getTime());
      const planId = newId();
      const installationPlan = await prepareInstallationPlan(planId, command, at);
      if (installationPlan !== undefined) return installationPlan;
      if (command.kind !== "attach" && command.kind !== "attach_model" && command.kind !== "repair" && command.kind !== "detach") return rejectedPlan(planId, "invalid_command");
      const outcome = await prepareAttachmentTransition(command);
      if ("reason" in outcome) return rejectedPlan(planId, outcome.reason);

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
          await recover();
          // What the owner confirmed is read before anything is looked up, so no
          // durable record can answer for a change that was never approved.
          if (!validateOwnerConfirmation(confirmation) || confirmation.planId !== planId) return rejectedResult(planId, "invalid_confirmation");
          // The database answers next, so a lost response is answered with the
          // accepted outcome across a restart rather than repeated as a second
          // ambiguous change to the same file.
          const already = answered.get(planId) ?? refused.get(planId) ?? settledResult(planId, confirmation.planDigest);
          if (already !== undefined) return already;

          const at = now();
          const installationResult = await applyInstallationPlan(planId, confirmation, at, arrivedMs);
          if (installationResult !== undefined) return installationResult;
          return applyAttachmentPlan(planId, confirmation, at, arrivedMs, arrivedAt);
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
