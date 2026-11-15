import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { EMPTY_AGENTS } from "../contracts/empty.js";
import { validateOwnerConfirmation } from "../contracts/validation.js";
import type { AgentAccess } from "./index.js";
import type {
  AgentCommandV1,
  AgentPlanV1,
  AgentQueryV1,
  AgentResultV1,
  ReadyAgentPlanV1,
  AgentSnapshotV1,
  OwnerConfirmationV1,
} from "../contracts/types.js";
import { defaultToolkitId, type CanaryStopV1 } from "../contracts/types.js";
import { AgentApplyError, agentGrantTokenEnvironment, launchLeafIsSound, type AgentAdapter, type CanaryKindV1, type CanaryRequestV1 } from "../internal/agents/agent-adapter.js";
import { grantLifetimeMs } from "../internal/agents/grants.js";
import {
  findLiveAttachment,
  insertStagedAttachment,
  lastAttachmentGeneration,
  liveAttachments,
  nextAttachmentGeneration,
  recordAttachmentCanaries,
  recordAttachmentLeftChanged,
  replaceVendorPendingAttachment,
  releaseAttachment,
  releaseStagedAttachment,
  rewriteAttachedManaged,
  settleStagedAttachment,
  supersedeAttachment,
  type AttachmentApplyFailure,
  type AttachmentRow,
  type CanaryOutcomeV1,
} from "../internal/persistence/attachment-store.js";
import { proveToolCanary } from "./tool-canary-retry.js";
import { rejectPendingForAttachmentRelease } from "../internal/persistence/invocation-store.js";
import { isSealedPackageAuthorization, isSealedPackageProjectionCommand, type PackageProjectionReceiptV1, type SealedPackageProjectionCommandV1, type SealedPackageProjectionPlanV1 } from "../internal/agents/package-projection.js";
import { createAgentAcquisitionManager } from "./acquisition-installer.js";
import { dataDirectory } from "../internal/persistence/owner-database.js";
import { createPlanSupersede } from "../internal/plan-supersede.js";
import { createPlanTombstones } from "../internal/plan-tombstones.js";
import { findAgentAcquisition } from "./acquisition-registry.js";
import type { VendorManagedAgentAcquisition } from "./acquisition-registry.js";
import { attachmentCredentialBindingDigest, attachmentCredentialEffectDigest, attachmentCredentialLocator, credentialVerifierDigest, forgetAttachmentSecrets, issueAttachmentCredential, readAttachmentCredential } from "../internal/agents/attachment-credentials.js";
import { createPackageProjectionOwner } from "./package-projection-owner.js";
import { createAgentDiscoveryOwner } from "./agent-discovery-owner.js";
import { createAgentSurfaceResolver } from "./agent-surface-resolver.js";
import { createAttachmentRecovery } from "./attachment-recovery.js";
import { createAttachmentResults } from "./attachment-results.js";
import { createAgentSummaries } from "./agent-summaries.js";
import { createAgentPlanner } from "./agent-plan.js";
import { wakeCurrentCertifiedAgent } from "./channel-wake.js";
import { externalMcpAgentId, externalMcpDeliveryMode, externalMcpDisplayName, externalMcpMarker, externalMcpScopedPath, isExternalMcpAttachment } from "../internal/agents/external-mcp-client.js";
/**
 * The one attachment transition.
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
import { binaryIdentity, changedWhileChecking, keepCopy, keptForRepair, canaryDiagnosticDetail, canonicalExecutablePath, confirmationSkewMs, defaultCanaryBudgetMs, digest, discoveryReadBudgetMs, elapsedMs, applyFailureOf, failedApply, keychainRefusal, longestWaitBeforeStartMs, planTimeToLiveMs, rejectedPlan, rejectedResult, sourceDigest, sweepIntervalMs, within, type LocalAgentAccess, type LocalAgentAccessOptions, type PendingPlan } from "./agent-access-primitives.js";
export type { LocalAgentAccess, LocalAgentAccessOptions } from "./agent-access-primitives.js";
export const createLocalAgentAccess = ({
  database,
  catalogue,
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
  const vendorAcquisitions = new Map<string, { readonly record: VendorManagedAgentAcquisition; readonly planDigest: string; readonly expiresAtMs: number; readonly generation: number; readonly kind: "acquire" | "update" }>();
  const acquisition = createAgentAcquisitionManager({ database, root: acquisitionRoot, now, newId });
  const refused = createPlanTombstones<AgentResultV1>();
  const answered = createPlanTombstones<AgentResultV1>();
  const externalHandshakeStages = new Map<string, ReadonlySet<"initialize" | "tools_list">>();
  const surfaceNow = createAgentSurfaceResolver({ database, modelOrigin, catalogue });
  const discoveryOwner = createAgentDiscoveryOwner({ database, adapters, witness, modelOrigin, credentials });
  const { byId, capabilities, discoveries, discover, initialDiscovery, attachmentCredentials, attestedAttachment, cachedAttachmentCredential, rehydrateAttachmentCredentials, installationFor } = discoveryOwner;
  const arriving = new Map<string, readonly number[]>();
  const expired = (plan: PendingPlan, atMs: number, wallMs: number): boolean => plan.deadlineMs <= atMs || plan.expiresAtMs <= wallMs;
  const held = (planId: string, atMs: number): boolean => (arriving.get(planId) ?? []).some((arrivedMs) => atMs - arrivedMs <= startWaitBudgetMs);
  // An expired plan of any kind leaves memory and only its answer stays a while, so a late confirmation is told it expired.
  const dropExpired = (atMs: number, wallMs: number): void => { const close = (planId: string): void => refused.set(planId, rejectedResult(planId, "plan_expired")); for (const [planId, plan] of pending) if (!held(planId, atMs) && expired(plan, atMs, wallMs)) { pending.delete(planId); close(planId); } for (const [planId, plan] of vendorAcquisitions) if (plan.expiresAtMs <= wallMs) { vendorAcquisitions.delete(planId); close(planId); } for (const planId of acquisition.expire(wallMs)) close(planId); };
  const supersede = createPlanSupersede((planId) => pending.has(planId) || vendorAcquisitions.has(planId) || acquisition.pending(planId) !== undefined, (planId) => { pending.delete(planId); vendorAcquisitions.delete(planId); acquisition.cancel(planId); refused.set(planId, rejectedResult(planId, "plan_expired")); });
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
  const { restore, recoverStaged, reconcileDetached } = createAttachmentRecovery({ database, adapters, grants, now, modelOrigin, acquisition, byId, installationFor, credentials });

  const packageProjectionOwner = createPackageProjectionOwner({ database, byId, initialDiscovery, newId });
  const { packageProjectionTargets, preparePackageProjection, applyPackageProjection } = packageProjectionOwner;

  /**
   * Whether one canary proved what it was meant to prove.
   *
   * The adapter's report is not the evidence. What this daemon saw arrive, on
   * this exact pass and for this exact name, is: a command can print a
   * convincing transcript without one call reaching connectd. Each canary gets
   * a fresh window, so a call the other one made can never stand in for it.
   */
  const proves = async (adapter: AgentAdapter, request: CanaryRequestV1, kind: CanaryKindV1, operationKey: string): Promise<{ readonly outcome: CanaryOutcomeV1; readonly detail?: string; readonly stop?: CanaryStopV1 }> => {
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
    return { outcome: observed ? "pass" : "fail", ...(report?.detail === undefined ? {} : { detail: canaryDiagnosticDetail(report.detail, request.grantToken) }), ...(observed || report?.stop === undefined ? {} : { stop: report.stop }) };
  };

  const summaries = createAgentSummaries({ database, adapters, modelOrigin, credentials, discoveries, discover, attachmentCredentials, cachedAttachmentCredential, capabilities });

  const { externalPendingResult, settledResult } = createAttachmentResults({ database, modelOrigin, byId });

  const planned = createAgentPlanner({ database, modelOrigin, credentials, toolkits, byId, installationFor, capabilities, surfaceNow });

  let attachmentLeaf: NonNullable<AgentAccess["attachmentLeaf"]>;
  return {
    recover: async () => { await initialDiscovery; await serialize(recoverStaged); await serialize(rehydrateAttachmentCredentials); },
    packageProjectionTargets,

    attachmentLeaf: attachmentLeaf = async (agentId: string, cwd?: string, supplied: readonly string[] = []): Promise<import("./index.js").AgentAttachmentLeafV1 | undefined> => {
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
        if (!adapter.holdsConnect(source, modelOrigin(), row.generation)) return undefined;
        const runtime = agentId === "pi" ? (() => { const path = process.env.ENCLAVIS_CONNECT_PI_EXTENSION; return path !== undefined && isAbsolute(path) ? { piExtensionPath: path } : undefined; })() : undefined;
        if (agentId === "pi" && runtime === undefined) return undefined;
        const argv = adapter.launchArguments?.(installation, source, supplied, runtime);
        if (argv === undefined) return undefined;
        const environment = adapter.launchEnvironment?.({ installation, source, modelOrigin: modelOrigin(), grantToken: "" });
        if (adapter.launchEnvironment !== undefined && environment === undefined) return undefined;
        const current = findLiveAttachment(database, agentId);
        if (current?.attachmentId !== row.attachmentId
          || current.generation !== row.generation
          || current.lifecycleState !== "attached"
          || current.modelCanary !== "pass"
          || (current.toolCanary !== "pass" && current.toolCanary !== "skipped")) return undefined;
        const executablePath = canonicalExecutablePath(installation.binaryPath);
        if (executablePath === undefined) return undefined;
        const launchLeaf = { attachmentGeneration: row.generation, installationVersion: installation.binaryVersion, executablePath, configPath: installation.configPath, argv: [executablePath, ...argv], cwd: cwd ?? homedir(), ...(adapter.attachmentCredentialLeaf === undefined ? { connectTokenEnvironment: true as const } : { credentialHelper: true as const }) };
        const grantTokenEnvironmentVariable = agentGrantTokenEnvironment(agentId);
        const leaf = { ...launchLeaf, ...(environment === undefined ? {} : { environment }), ...(grantTokenEnvironmentVariable === undefined ? {} : { grantTokenEnvironmentVariable }) };
        return launchLeafIsSound(leaf) ? leaf : undefined;
      } catch { return undefined; }
    },

    channelWake: (request) => wakeCurrentCertifiedAgent({ database, attachmentLeaf, grants, ...request }),
    roomWakeInstallation: (agentId) => { const found = discoveries.get(agentId); return found?.status === "ready" ? found.installation : undefined; },

    observeExternalMcpHandshake: async (attachmentId, generation, stage) => serialize(async () => {
      const row = liveAttachments(database).find((candidate) => candidate.attachmentId === attachmentId && candidate.generation === generation);
      if (row === undefined || row.lifecycleState !== "staging" || !isExternalMcpAttachment(row) || row.modelCanary !== "skipped" || row.toolCanary !== "pending") return false;
      if (stage === "initialize") {
        externalHandshakeStages.set(row.attachmentId, new Set(["initialize"]));
        return false;
      }
      if (!externalHandshakeStages.get(row.attachmentId)?.has("initialize")) return false;
      if (credentials === undefined || row.verifierDigest === undefined || await readAttachmentCredential(credentials, row.attachmentId, row.generation, row.verifierDigest) === undefined) return false;
      const selected = await toolkits.snapshot({ toolkitId: row.toolkitId });
      if (selected.toolkits.length !== 1 || selected.toolkits[0]?.toolkitId !== row.toolkitId || selected.toolkits[0].lifecycleState !== "active") return false;
      verifyDatabaseIdentity();
      settleStagedAttachment(database, row.attachmentId, "skipped", "pass", { restoreDigest: row.restoreDigest, restoreBytes: row.restoreBytes }, now().toISOString());
      externalHandshakeStages.delete(row.attachmentId);
      return true;
    }),

    readAttachmentCredential: async (agentId, generation) => {
      if (agentId !== externalMcpAgentId) return cachedAttachmentCredential(agentId, generation);
      const row = liveAttachments(database).find((candidate) => candidate.agentId === agentId && candidate.generation === generation && isExternalMcpAttachment(candidate));
      return credentials === undefined || row?.verifierDigest === undefined ? undefined : readAttachmentCredential(credentials, row.attachmentId, row.generation, row.verifierDigest);
    },

    isAttached: async (agentId: string): Promise<boolean> => {
      const row = findLiveAttachment(database, agentId);
      if (agentId === externalMcpAgentId) return credentials !== undefined && row?.lifecycleState === "attached" && isExternalMcpAttachment(row) && row.verifierDigest !== undefined && await readAttachmentCredential(credentials, row.attachmentId, row.generation, row.verifierDigest) !== undefined;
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
    prepare: (async (command: AgentCommandV1 | SealedPackageProjectionCommandV1, session: string | undefined): Promise<AgentPlanV1 | SealedPackageProjectionPlanV1> => {
      if (isSealedPackageProjectionCommand(command)) return preparePackageProjection(command);
      const holdNewest = supersede.claim();
      await serialize(recoverStaged);
      // A legacy detached fragment is relevant only to the agent the owner is
      // preparing. Keep that compatibility repair targeted; probing every
      // installed CLI here is what made an ordinary prepare hang.
      if (command.agentId !== undefined) await serialize(() => reconcileDetached(command.agentId));
      const at = now();
      dropExpired(elapsedMs(), at.getTime());
      const planId = newId();
      const subject = [command.kind === "update" ? "agents.update" : "agents.attach", command.agentId];
      if (command.kind === "acquire" || command.kind === "update") {
        const expiresAt = new Date(at.getTime() + planTimeToLiveMs).toISOString();
        const vendorRecord = findAgentAcquisition(command.agentId);
        if (vendorRecord !== undefined && "acquisition" in vendorRecord) {
          const existing = findLiveAttachment(database, command.agentId);
          if (command.kind === "acquire" && existing !== undefined && !existing.binaryPath.startsWith("vendor-acquisition:")) return rejectedPlan(planId, "conflict");
          const generation = existing?.generation ?? nextAttachmentGeneration(database, command.agentId);
          const acquisition = { agentId: vendorRecord.agentId, displayName: vendorRecord.displayName, officialUrl: vendorRecord.officialUrl, distribution: "vendor" as const, vendorJourneyUrl: vendorRecord.vendorJourneyUrl, journey: vendorRecord.journey, detection: vendorRecord.detection, normalAttachmentRequired: true as const };
          const planDigest = digest(JSON.stringify({ planId, command, expiresAt, generation, acquisition }));
          vendorAcquisitions.set(planId, { record: vendorRecord, planDigest, expiresAtMs: Date.parse(expiresAt), generation, kind: command.kind });
          holdNewest(session, subject, planId);
          return {
            schema: "AgentPlanV1", planId, status: "ready", command, planDigest, expiresAt,
            expectedGeneration: existing?.generation ?? 0, nextGeneration: generation,
            expectedSourceDigest: sourceDigest(undefined),
            changeSummary: { redactedChanges: [command.kind === "update" ? `Opens ${vendorRecord.displayName}'s own update page. Connect does not install, update or remove ${vendorRecord.displayName} itself.` : `Opens ${vendorRecord.displayName}'s own install page. Connect does not install, update or remove ${vendorRecord.displayName} itself.`, vendorRecord.detection] },
            acquisition,
          };
        }
        const acquisitionPlan = await acquisition.prepare(command.agentId, planId, expiresAt, command.kind);
        if ("reason" in acquisitionPlan) return rejectedPlan(planId, acquisitionPlan.reason, acquisitionPlan.detail);
        const planDigest = acquisition.pending(planId)?.planDigest;
        if (planDigest === undefined) return rejectedPlan(planId, "conflict");
        holdNewest(session, subject, planId);
        return {
          schema: "AgentPlanV1",
          planId,
          status: "ready",
          command,
          planDigest,
          expiresAt,
          expectedGeneration: command.kind === "update" ? (findLiveAttachment(database, command.agentId)?.generation ?? 0) : 0,
          nextGeneration: command.kind === "update" ? (findLiveAttachment(database, command.agentId)?.generation ?? 0) : 1,
          expectedSourceDigest: sourceDigest(undefined),
          changeSummary: { redactedChanges: [command.kind === "update" ? `Updates ${acquisitionPlan.displayName} to version ${acquisitionPlan.distribution === "npm" ? acquisitionPlan.packageVersion : acquisitionPlan.archiveVersion} in a new folder that Connect keeps. The version you have now stays until the update has finished.` : `Installs ${acquisitionPlan.displayName} version ${acquisitionPlan.distribution === "npm" ? acquisitionPlan.packageVersion : acquisitionPlan.archiveVersion} from its official source into a folder that Connect keeps.`] },
          acquisition: acquisitionPlan,
        };
      }
      if (command.kind !== "attach" && command.kind !== "attach_model" && command.kind !== "repair" && command.kind !== "detach") return rejectedPlan(planId, "invalid_command");
      const outcome = await planned(command);
      if ("reason" in outcome) {
        console.error(JSON.stringify({ event: "agent_plan_rejected", agentId: command.agentId, kind: command.kind, reason: outcome.reason }));
        return rejectedPlan(planId, outcome.reason, outcome.detail);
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
      holdNewest(session, subject, planId);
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
      return command.kind === "attach_model"
        ? { ...readyPlan, attachmentMode: "model_only" as const }
        : command.kind === "attach" && (command.agentId === externalMcpAgentId || byId.get(command.agentId)?.capabilities?.model === false)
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
      // The copies of the files this attempt keeps. They stay only when the change
      // committed or when the file could not be put back; every other end removes them.
      const kept: string[] = [];
      let keepBackup = false;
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
          const vendorAcquisition = vendorAcquisitions.get(planId);
          if (vendorAcquisition !== undefined) {
            if (!Number.isFinite(vendorAcquisition.expiresAtMs) || vendorAcquisition.expiresAtMs <= at.getTime()) { vendorAcquisitions.delete(planId); return rejectedResult(planId, "plan_expired"); }
            if (confirmation.planDigest !== vendorAcquisition.planDigest) return rejectedResult(planId, "invalid_confirmation");
            if (confirmation.decision === "deny") { vendorAcquisitions.delete(planId); const denied = rejectedResult(planId, "owner_denied"); refused.set(planId, denied); return denied; }
            const current = findLiveAttachment(database, vendorAcquisition.record.agentId);
            if (vendorAcquisition.kind === "acquire" && current === undefined) {
              const marker = `vendor-acquisition:${vendorAcquisition.record.agentId}:${planId}`;
              const staged: AttachmentRow = {
                attachmentId: newId(), toolkitId: defaultToolkitId, agentId: vendorAcquisition.record.agentId,
                generation: vendorAcquisition.generation, lifecycleState: "staging", binaryPath: marker,
                binaryVersion: "vendor-pending", configPath: marker, sourceDigest: sourceDigest(undefined),
                managedDigest: sourceDigest(undefined), restoreDigest: sourceDigest(undefined), restoreBytes: undefined,
                modelCanary: "pending", toolCanary: "pending", planId, planDigest: vendorAcquisition.planDigest,
              };
              try { insertStagedAttachment(database, staged, at.toISOString()); }
              catch { return rejectedResult(planId, "generation_conflict"); }
            } else if (vendorAcquisition.kind === "acquire" && (current === undefined || !current.binaryPath.startsWith("vendor-acquisition:") || current.generation !== vendorAcquisition.generation)) return rejectedResult(planId, "generation_conflict");
            vendorAcquisitions.delete(planId);
            return { schema: "AgentResultV1", status: "vendor_acquisition_pending", planId, planDigest: confirmation.planDigest, agentId: vendorAcquisition.record.agentId, attachmentGeneration: vendorAcquisition.generation, vendorJourneyUrl: vendorAcquisition.record.vendorJourneyUrl, detection: vendorAcquisition.record.detection };
          }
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

          if (plan.command.agentId === externalMcpAgentId) {
            if (credentials === undefined || (plan.command.kind !== "attach" && plan.command.kind !== "repair" && plan.command.kind !== "detach")) return rejectedResult(planId, "invalid_confirmation");
            const live = findLiveAttachment(database, externalMcpAgentId);
            if ((live?.generation ?? 0) !== plan.expectedGeneration || (live !== undefined && !isExternalMcpAttachment(live))) { pending.delete(planId); return rejectedResult(planId, "generation_conflict"); }
            pending.delete(planId);
            // Attach, repair and detach each write or remove the app's pass in the keychain, so one check stops all three before anything changes.
            const keychainBlocked = await keychainRefusal(planId, externalMcpDisplayName, true); if (keychainBlocked !== undefined) return keychainBlocked;
            if (plan.command.kind === "detach") {
              if (live === undefined) return rejectedResult(planId, "generation_conflict");
              rejectPendingForAttachmentRelease(database, live.attachmentId, at.toISOString());
              releaseAttachment(database, live.attachmentId, { model: live.modelCanary, tool: live.toolCanary }, at.toISOString());
              externalHandshakeStages.delete(live.attachmentId);
              try { await credentials.remove(attachmentCredentialLocator(live.attachmentId, live.generation)); }
              catch { console.error(JSON.stringify({ event: "external_mcp_credential_cleanup_deferred", generation: live.generation })); }
              return { schema: "AgentResultV1", status: "detached", planId, planDigest: plan.planDigest, releasedGeneration: live.generation, restoredStateDigest: sourceDigest(undefined) };
            }
            const selected = await toolkits.snapshot({ toolkitId: plan.toolkitId });
            if (selected.toolkits.length !== 1 || selected.toolkits[0]?.toolkitId !== plan.toolkitId || selected.toolkits[0].lifecycleState !== "active") return rejectedResult(planId, "generation_conflict");
            if (lastAttachmentGeneration(database, externalMcpAgentId) !== plan.nextGeneration - 1) return rejectedResult(planId, "generation_conflict");
            const secret = issueAttachmentCredential();
            const attachmentId = newId();
            const row: AttachmentRow = {
              attachmentId,
              toolkitId: plan.toolkitId,
              agentId: externalMcpAgentId,
              generation: plan.nextGeneration,
              lifecycleState: "staging",
              binaryPath: externalMcpMarker,
              binaryVersion: "MCP Streamable HTTP",
              configPath: externalMcpMarker,
              sourceDigest: sourceDigest(undefined),
              managedDigest: digest(JSON.stringify({ kind: "external_mcp_client", toolkitId: plan.toolkitId, generation: plan.nextGeneration })),
              restoreDigest: sourceDigest(undefined),
              restoreBytes: undefined,
              modelCanary: "skipped",
              toolCanary: "pending",
              planId,
              planDigest: plan.planDigest,
              verifierDigest: credentialVerifierDigest(secret),
              deliveryMode: externalMcpDeliveryMode,
              credentialToolKey: "invoke",
              credentialBindingDigest: attachmentCredentialBindingDigest({ schema: "AttachmentCredentialBindingV1", attachmentId, agentId: externalMcpAgentId, generation: plan.nextGeneration, toolkitId: plan.toolkitId, toolKey: "invoke" }),
              managedEffectDigest: digest(JSON.stringify({ kind: "external_mcp_client", path: externalMcpScopedPath(plan.toolkitId), header: "Authorization", scheme: "Bearer" })),
            };
            try {
              if (live === undefined) insertStagedAttachment(database, row, at.toISOString());
              else supersedeAttachment(database, live, row, at.toISOString());
            } catch { return rejectedResult(planId, "generation_conflict"); }
            try { await credentials.put(attachmentCredentialLocator(row.attachmentId, row.generation), secret); }
            catch (error) {
              console.error(JSON.stringify({ event: "external_mcp_credential_store_failed", generation: row.generation }));
              // No pass was issued, so nothing stays staged: a proven earlier generation is live again and a retry can plan.
              const reinstated = releaseStagedAttachment(database, row, { model: "skipped", tool: "fail" }, at.toISOString(), true, applyFailureOf(error));
              if (live !== undefined && !reinstated) await credentials.remove(attachmentCredentialLocator(live.attachmentId, live.generation)).catch(() => undefined);
              return settledResult(planId, plan.planDigest) ?? rejectedResult(planId, "apply_failed");
            }
            if (live !== undefined) {
              externalHandshakeStages.delete(live.attachmentId);
              try { await credentials.remove(attachmentCredentialLocator(live.attachmentId, live.generation)); }
              catch { console.error(JSON.stringify({ event: "external_mcp_prior_credential_cleanup_deferred", generation: live.generation })); }
            }
            return externalPendingResult(row, secret);
          }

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
          const resumingVendorAcquisition = live?.lifecycleState === "staging" && live.binaryPath.startsWith("vendor-acquisition:");
          if (plan.command.kind !== "detach" && !resumingVendorAcquisition && lastAttachmentGeneration(database, plan.command.agentId) !== plan.nextGeneration - 1) { pending.delete(planId); return rejectedResult(planId, "generation_conflict"); }
          pending.delete(planId);

          if (plan.command.kind === "detach") {
            if (live === undefined) return rejectedResult(planId, "generation_conflict");
            // A stored pass is removed with the lines, so a keychain that cannot remove it stops the detach before anything changes.
            // The row's verifier is the durable sign of that pass; an agent with none needs the keychain only if it opens it itself.
            const holdsSecret = credentials !== undefined && live.verifierDigest !== undefined;
            const keychainBlocked = await keychainRefusal(planId, installation.displayName, adapter.opensKeychain === true || holdsSecret); if (keychainBlocked !== undefined) return keychainBlocked;
            try { await adapter.applyManagedFragment(installation, plan.bytes, source); }
            catch (error) { const failed = failedApply(planId, installation.displayName, error); refused.set(planId, failed); return failed; }
            rejectPendingForAttachmentRelease(database, live.attachmentId, at.toISOString());
            releaseAttachment(database, live.attachmentId, { model: live.modelCanary, tool: live.toolCanary }, at.toISOString());
            attachmentCredentials.delete(live.agentId);
            // The file is back, so the passes that file was for end here. An
            // agent already running would otherwise keep reaching this daemon
            // on a pass issued while it was attached, which is not what the
            // owner asked for when they detached it.
            grants.revokeFor(plan.command.agentId);
            if (holdsSecret) await forgetAttachmentSecrets(credentials, live);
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
          const keychainBlocked = await keychainRefusal(planId, installation.displayName, adapter.opensKeychain === true || (credentials !== undefined && adapter.attachmentCredentialLeaf !== undefined));
          if (keychainBlocked !== undefined) return keychainBlocked;

          // The durable record is written before the file is touched. From here
          // on, a daemon that dies has everything it needs to put the file back.
          verifyDatabaseIdentity();
          const attachmentLeaf = adapter.attachmentCredentialLeaf;
          const attachmentSecret = credentials === undefined || attachmentLeaf === undefined ? undefined : issueAttachmentCredential();
          const attachmentId = resumingVendorAcquisition ? live!.attachmentId : newId();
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
            if (resumingVendorAcquisition) replaceVendorPendingAttachment(database, row, at.toISOString());
            else if (live === undefined) insertStagedAttachment(database, row, at.toISOString());
            else supersedeAttachment(database, live, row, at.toISOString());
          }
          catch (error) {
            const codeValue = error instanceof Error ? Object.getOwnPropertyDescriptor(error, "code")?.value : undefined;
            const code = Object.prototype.toString.call(codeValue) === "[object String]" ? String(codeValue) : "unknown";
            const message = error instanceof Error ? error.message.slice(0, 256) : "database write failed";
            console.error(JSON.stringify({ event: "attachment_stage_failed", code, message }));
            return rejectedResult(planId, code === "SQLITE_CONSTRAINT" ? "generation_conflict" : "apply_failed");
          }

          // Ends an attempt whose file is as Connect found it: the row and its secret go,
          // and nothing this attempt issued may still be used. `restoredSource` is the file as last
          // read and verified, so no read here can stop what follows the release.
          const releaseStaged = async (canaries: { readonly model: CanaryOutcomeV1; readonly tool: CanaryOutcomeV1 }, restoredSource: string | undefined, failure?: AttachmentApplyFailure): Promise<void> => {
            // A tools upgrade keeps the preceding managed configuration, so its
            // proven predecessor can become live again. A failed repair does so
            // only when its restored bytes still carry that projection; owner
            // drift has no Connect fragment and must remain detached.
            try { releaseStagedAttachment(database, row, canaries, at.toISOString(), plan.command.kind !== "repair" || adapter.holdsConnect(restoredSource, modelOrigin()), failure); }
            finally {
              grants.revokeFor(plan.command.agentId);
              await rehydrateAttachmentCredentials();
              // Last, so a keychain that refuses cannot stop the steps above. The released row keeps the secret's name for credentials prune.
              await forgetAttachmentSecrets(credentials, row);
            }
          };

          // Keep the staged row as the recovery record before touching Keychain.
          // A failed write therefore cannot leave a credential without an owner.
          if (credentials !== undefined && attachmentSecret !== undefined) {
            try {
              await credentials.put(attachmentCredentialLocator(row.attachmentId, row.generation), attachmentSecret);
              if (row.verifierDigest !== undefined) attachmentCredentials.set(row.agentId, { attachmentId: row.attachmentId, generation: row.generation, verifierDigest: row.verifierDigest, managedDigest: row.managedDigest, secret: attachmentSecret });
            } catch (error) {
              // No file was touched yet, so the attempt ends like any unproved one, on the bytes read for this apply.
              await releaseStaged({ model: row.modelCanary, tool: row.toolCanary }, source, applyFailureOf(error));
              return settledResult(planId, plan.planDigest) ?? failedApply(planId, installation.displayName, error);
            }
          }

          let model: CanaryOutcomeV1 = capabilities(adapter).model ? "pending" : "skipped";
          let tool: CanaryOutcomeV1 = plan.surface?.toolKey === undefined ? "skipped" : "pending";
          const canaryDetail: { model?: string; tool?: string } = {};
          const canaryStop: { model?: CanaryStopV1; tool?: CanaryStopV1 } = {};
          let applyFailure: AttachmentApplyFailure | undefined;
          let wrote = false;
          try {
            // The surface is the one the owner's plan was composed against. The
            // canaries must prove the model and the tool this file names, not
            // whatever the catalogue happens to hold now.
            const surface = plan.surface;
            if (surface === undefined) throw new Error("connectd has no model to prove this attachment with");
            for (const backup of plan.backups ?? []) if (existsSync(backup.from)) kept.push(keepCopy(backup.from, backup.to));
            await adapter.applyManagedFragment(installation, plan.bytes, source);
            wrote = true;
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
            const prove = async (kind: CanaryKindV1, operationKey: string, proofSurface = surface): Promise<{ readonly outcome: CanaryOutcomeV1; readonly detail?: string; readonly stop?: CanaryStopV1 }> => {
              const legacy = attachmentSecret === undefined ? grants.issue(plan.command.agentId) : undefined;
              const authority = attachmentSecret ?? legacy?.token;
              if (authority === undefined) return { outcome: "fail" };
              try { return await proves(adapter, { installation, surface: proofSurface, grantToken: authority, toolCanaryRequestId: kind === "tool" ? `canary-${randomUUID()}` : undefined, budgetMs: canaryBudgetMs }, kind, operationKey); }
              finally { witness.forget(authority); if (legacy !== undefined) grants.revoke(legacy.token); }
            };
            if (capabilities(adapter).model) {
              const proof = await prove("model", surface.modelKey);
              model = proof.outcome;
              if (proof.detail !== undefined) canaryDetail.model = proof.detail;
              if (proof.stop !== undefined) canaryStop.model = proof.stop;
            }
            if (surface.toolKey !== undefined && (model === "pass" || model === "skipped")) {
              // A catalogue revision is intentionally a snapshot boundary. A
              // model canary is long enough for a background source refresh to
              // advance that boundary, so do not hand the subsequent tool
              // canary the address captured before the model ran. The generic
              // MCP server and the configured model must still be exactly the
              // planned ones; only its safe, read-only probe is re-read.
              const proveCurrentTool = async (): Promise<CanaryOutcomeV1> => {
                const current = await surfaceNow(true, capabilities(adapter).model);
                if (typeof current !== "object" || current.toolKey === undefined
                  || current.modelOrigin !== surface.modelOrigin || current.modelKey !== surface.modelKey) {
                  canaryDetail.tool = "the current tool surface was unavailable before the harness check";
                  return "fail";
                }
                const toolSurface = {
                  ...surface,
                  toolKey: current.toolKey,
                  toolInvocation: current.toolInvocation,
                  toolCanaryRetrySafe: current.toolCanaryRetrySafe,
                };
                const proof = await prove("tool", current.toolKey, toolSurface);
                if (proof.detail === undefined) delete canaryDetail.tool; else canaryDetail.tool = proof.detail;
                if (proof.stop === undefined) delete canaryStop.tool; else canaryStop.tool = proof.stop;
                return proof.outcome;
              };
              tool = await proveToolCanary(proveCurrentTool, surface.toolCanaryRetrySafe === true);
            }
            else if (surface.toolKey !== undefined) tool = "skipped";
          } catch (error) {
            // A write that could not finish ran no check, so its own reason is the answer.
            if (!wrote || error instanceof AgentApplyError) applyFailure = error instanceof AgentApplyError ? { kind: "write", detail: error.message } : applyFailureOf(error);
            model = model === "pass" || model === "skipped" ? model : "fail";
            tool = tool === "skipped" ? "skipped" : "fail";
          }

          if ((model === "pass" || model === "skipped") && (tool === "pass" || tool === "skipped")) {
            // The file is read once more before anything is called attached. An
            // agent that rewrote it while proving itself would leave the owner
            // told they are attached through a file that no longer says so.
            const after = await adapter.readSource(installation).catch(() => undefined);
            // A repair's source is the owner's current drifted file. Once
            // its canaries pass, that is the exact pre-image a later detach
            // owes the owner. Carrying an older attachment's pre-image here
            // would make a successful repair silently erase their edits on
            // detach. A model-only tools upgrade is different: it starts
            // from the exact previous managed file and retains that earlier
            // owner pre-image.
            const restore = plan.restoreAfterApply !== undefined
              ? { restoreDigest: sourceDigest(plan.restoreAfterApply.bytes), restoreBytes: plan.restoreAfterApply.bytes }
              : plan.command.kind === "repair"
              ? { restoreDigest: plan.expectedSourceDigest, restoreBytes: plan.restoreBytes }
              : { restoreDigest: live?.restoreDigest ?? plan.expectedSourceDigest, restoreBytes: live?.restoreBytes ?? plan.restoreBytes };
            const rewrite = sourceDigest(after) === row.managedDigest ? undefined : adapter.acceptCanaryRewrite?.(plan.bytes, after, restore.restoreBytes);
            const holds = sourceDigest(after) === row.managedDigest || (rewrite !== undefined && adapter.holdsConnect(after, modelOrigin(), row.generation))
              || adapter.holdsConnectAfterCanary?.(after, modelOrigin()) === true;
            if (holds) {
              settleStagedAttachment(database, row.attachmentId, model, tool, rewrite === undefined || rewrite.restore === restore.restoreBytes ? restore : { restoreDigest: sourceDigest(rewrite.restore), restoreBytes: rewrite.restore }, at.toISOString());
              keepBackup = true;
              // The agent's own rewrite is now the file on record, for launch, attest and detach alike.
              if (rewrite !== undefined && rewriteAttachedManaged(database, { ...row, lifecycleState: "attached" }, sourceDigest(after), row.managedEffectDigest === undefined || attachmentLeaf === undefined ? undefined : attachmentCredentialEffectDigest(attachmentLeaf, after), at.toISOString())) {
                const cached = attachmentCredentials.get(row.agentId); if (cached?.attachmentId === row.attachmentId) attachmentCredentials.set(row.agentId, { ...cached, managedDigest: sourceDigest(after) });
              }
              if (live !== undefined && (live.attachmentId !== row.attachmentId || live.generation !== row.generation)) await forgetAttachmentSecrets(credentials, live);
              return { schema: "AgentResultV1", status: "applied", planId, planDigest: plan.planDigest, currentGeneration: row.generation, verification: { modelCanary: model === "skipped" ? "not_configured" : "pass", mcpToolCanary: tool === "skipped" ? "not_configured" : "pass", attachmentMode: model === "skipped" ? "mcp_only" : tool === "skipped" ? "model_only" : "model_and_tools" } };
            }
          }

          // Nothing was proved, so nothing stays. What the canaries said is
          // recorded before the file is touched, so a daemon that dies here still
          // finds the truth. The generation is spent either way: it is never
          // handed out again, so a stale file can always be told from a live one.
          recordAttachmentCanaries(database, row.attachmentId, { model, tool }, at.toISOString(), { stop: canaryStop, detail: canaryDetail, failure: applyFailure });
          let restored: Awaited<ReturnType<typeof restore>> = "changed";
          try { restored = await restore(adapter, installation, row); } catch { restored = "changed"; }
          if (restored === "changed") {
            // The file is not what Connect wrote and not what it found. It is not
            // Connect's to overwrite, so the record stays open: the owner still
            // sees the change, and a detach can still take the fragment out.
            keepBackup = true;
            recordAttachmentLeftChanged(database, row.attachmentId, kept, at.toISOString());
            const failed = adapter.restoreLeansOnClearedLogin?.(row.restoreBytes) === true ? keptForRepair(planId, adapter.displayName) : changedWhileChecking(planId, installation.configPath, adapter.displayName, kept);
            refused.set(planId, failed);
            return failed;
          }
          await releaseStaged({ model, tool }, restored.source, applyFailure);
          // The released record is the answer, so a replay says what this reply says.
          return settledResult(planId, plan.planDigest) ?? rejectedResult(planId, "apply_failed");
        });
      } finally {
        if (!keepBackup) for (const copy of kept) rmSync(copy, { force: true });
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
