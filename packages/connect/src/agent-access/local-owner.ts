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
import type { CanaryStopV1 } from "../contracts/types.js";
import { AgentApplyError, agentGrantTokenEnvironment, givesConnectModel, launchLeafIsSound, type AgentAdapter, type CanaryKindV1, type CanaryRequestV1 } from "../internal/agents/agent-adapter.js";
import { TRUST } from "../internal/trust/trust-settings.js";
import {
  findLiveAttachment,
  insertStagedAttachment,
  lastAttachmentGeneration,
  liveAttachments,
  recordAttachmentCanaries,
  recordAttachmentLeftChanged,
  replaceVendorPendingAttachment,
  releaseLiveAttachment,
  releaseStagedAttachment,
  settleStagedAttachment,
  supersedeAttachment,
  type AttachmentApplyFailure,
  type AttachmentRow,
  type CanaryOutcomeV1,
} from "../internal/persistence/attachment-store.js";
import { appliedVerification, createAttachmentCanaries, fileAfterCanaries, restoreOwed, type CanaryTally } from "./attachment-canaries.js";
import { afterPassChanged, createRepairInPlace } from "./running-harness.js";
import { repairSay, repairSteps, reportCheck, reportWrite, type RepairSteps } from "./repair-progress.js";
import { createAllowedModelChecks } from "./allowed-model-checks.js";
import { isSealedPackageAuthorization, isSealedPackageProjectionCommand, type PackageProjectionReceiptV1, type SealedPackageProjectionCommandV1, type SealedPackageProjectionPlanV1 } from "../internal/agents/package-projection.js";
import { createAgentAcquisitionManager } from "./acquisition-installer.js";
import { dataDirectory } from "../internal/persistence/owner-database.js";
import { attachmentUsable, enclavisModelsState } from "../internal/persistence/attachment-repair-store.js";
import { createPlanSupersede } from "../internal/plan-supersede.js";
import { createPlanLifecycle } from "../internal/plan-lifecycle.js";
import { createAcquisitionPlans, type HeldAgentPlan } from "./acquisition-plans.js";
import { createExternalMcpAccess } from "./external-mcp-access.js";
import { attachmentCredentialBindingDigest, attachmentCredentialEffectDigest, attachmentCredentialLocator, credentialVerifierDigest, forgetAttachmentSecrets, issueAttachmentCredential } from "../internal/agents/attachment-credentials.js";
import { createPackageProjectionOwner } from "./package-projection-owner.js";
import { createAgentDiscoveryOwner } from "./agent-discovery-owner.js";
import { createAgentSurfaceResolver } from "./agent-surface-resolver.js";
import { createVersionChecks } from "./version-checks.js";
import { createAttachmentRecovery } from "./attachment-recovery.js";
import { createAttachmentResults } from "./attachment-results.js";
import { createAgentSummaries } from "./agent-summaries.js";
import { createAgentPlanner } from "./agent-plan.js";
import { wakeCurrentCertifiedAgent } from "./channel-wake.js";
import { controlSocketPath } from "../internal/control/control-client.js";
import { externalMcpAgentId, signedInAppClientId } from "../internal/agents/external-mcp-client.js";
import { applySignedInApp } from "./signed-in-app-access.js";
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
import { binaryIdentity, changedWhileChecking, changedWhileDetaching, keepCopy, keptForRepair, canaryDiagnosticDetail, canonicalExecutablePath, confirmationSkewMs, defaultCanaryBudgetMs, digest, discoveryReadBudgetMs, elapsedMs, applyFailureOf, failedApply, keychainRefusal, opensKeychain, passesInKeychain, longestWaitBeforeStartMs, planTimeToLiveMs, rejectedPlan, rejectedResult, sourceDigest, sweepIntervalMs, untilStopped, within, type LocalAgentAccess, type LocalAgentAccessOptions, type PendingPlan } from "./agent-access-primitives.js";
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
  if (canaryBudgetMs >= TRUST.pass_lifetime.min) throw new Error("connectd cannot give a check longer than the pass it runs under");
  const acquisition = createAgentAcquisitionManager({ database, root: acquisitionRoot, now, newId });
  // The records a change leaves answer first, so a lost response is answered with the accepted outcome across a restart.
  const plans = createPlanLifecycle<HeldAgentPlan, AgentResultV1, OwnerConfirmationV1>({ failed: (planId) => rejectedResult(planId, "apply_failed"), durable: (planId, planDigest) => settledResult(planId, planDigest) ?? acquisition.settled(planId, planDigest) });
  const acquisitions = createAcquisitionPlans({ database, acquisition, newId, plans });
  const surfaceNow = createAgentSurfaceResolver({ database, modelOrigin, catalogue });
  // A harness found at a new version is checked at once, in the change queue, while it stays attached.
  const discoveryOwner = createAgentDiscoveryOwner({ database, adapters, witness, modelOrigin, credentials, versionMoved: (attachmentId, from) => { void serialize(() => versionChecks(attachmentId, from)).catch(() => undefined); }, whenIdle: (work) => changing === 0 ? serialize(work) : Promise.resolve(false) });
  const { byId, capabilities, discoveries, discover, initialDiscovery, attachmentCredentials, attestedAttachment, cachedAttachmentCredential, rehydrateAttachmentCredentials, installationFor } = discoveryOwner;
  const arriving = new Map<string, readonly number[]>();
  const expired = (plan: { readonly deadlineMs: number; readonly expiresAtMs: number }, atMs: number, wallMs: number): boolean => !(plan.deadlineMs > atMs) || !(plan.expiresAtMs > wallMs);
  const held = (planId: string, atMs: number): boolean => (arriving.get(planId) ?? []).some((arrivedMs) => atMs - arrivedMs <= startWaitBudgetMs);
  // An expired plan of any kind leaves memory and only its answer stays a while, so a late confirmation is told it expired.
  const closeExpired = (planId: string): AgentResultV1 => { const answer = rejectedResult(planId, "plan_expired"); plans.close(planId, answer); return answer; };
  const dropExpired = (atMs: number, wallMs: number): void => {
    for (const [planId, plan] of plans.plans()) if (!held(planId, atMs) && expired(plan, atMs, wallMs)) closeExpired(planId);
  };
  const supersede = createPlanSupersede(plans.isOpen, closeExpired);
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
  const { restore, recoverStaged, reconcileDetached, clearUnrecorded } = createAttachmentRecovery({ database, adapters, grants, now, modelOrigin, acquisition, byId, installationFor, credentials });

  const packageProjectionOwner = createPackageProjectionOwner({ database, byId, initialDiscovery, newId });
  const { packageProjectionTargets, packageTargetRefusal, preparePackageProjection, applyPackageProjection } = packageProjectionOwner;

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
  const externalMcp = createExternalMcpAccess({ database, credentials, toolkits, now, newId, verifyDatabaseIdentity, settledResult, externalPendingResult });

  const checking = new Map<string, string>();
  const runCanaries = createAttachmentCanaries({ proves, grants, witness, surfaceNow, capabilities, canaryBudgetMs, checking });
  const repairInPlace = createRepairInPlace({ database, credentials, modelOrigin, runCanaries, attachmentCredentials, capabilities });
  const allowedModelChecks = createAllowedModelChecks({ database, byId, installationFor, cachedAttachmentCredential, runCanaries, surfaceNow, now });
  const versionChecks = createVersionChecks({ database, byId, installationFor, cachedAttachmentCredential, runCanaries, surfaceNow, now });

  const planned = createAgentPlanner({ database, modelOrigin, credentials, toolkits, byId, installationFor, capabilities, surfaceNow });

  let attachmentLeaf: NonNullable<AgentAccess["attachmentLeaf"]>;
  return {
    detectForImport: async (adapter) => {
      // Preview already checks each binary. Refresh unattached apps in that
      // same pass. A vendor install marker reserves a generation, not a live app.
      const live = findLiveAttachment(database, adapter.agentId);
      if (live && !(live.lifecycleState === "staging" && live.binaryPath.startsWith("vendor-acquisition:"))) return adapter.detect();
      await discover(adapter);
      const found = discoveries.get(adapter.agentId);
      return found?.status === "ready" ? found.installation : undefined;
    },
    // Recovery takes the first place in the change queue when called, so no change runs before it, and there it waits for the version checks of harnesses with a record alone.
    // A stop ends that wait. Undoing a change the last run left is finished once begun, because it changes a harness's file and its row together.
    recover: async (stopping) => {
      await serialize(async () => {
        await untilStopped(Promise.all(liveAttachments(database).map((row) => { const found = discoveries.get(row.agentId); return found?.status === "pending" ? found.work : undefined; })), stopping);
        if (stopping?.aborted === true) return;
        await recoverStaged();
        await rehydrateAttachmentCredentials(stopping);
      });
      void initialDiscovery.then(() => stopping?.aborted === true ? undefined : serialize(clearUnrecorded)).catch(() => undefined);
    },
    packageProjectionTargets,
    packageTargetRefusal,
    agentDisplayName: (agentId: string) => byId.get(agentId)?.displayName,
    planOpen: plans.isOpen,
    closePlan: (planId: string) => { if (plans.plan(planId) !== undefined) closeExpired(planId); },
    planCommand: (planId: string) => { const held = plans.plan(planId); return held !== undefined && "command" in held ? held.command : undefined; },

    attachmentLeaf: attachmentLeaf = async (agentId: string, cwd?: string, supplied: readonly string[] = []): Promise<import("./index.js").AgentAttachmentLeafV1 | undefined> => {
      const adapter = byId.get(agentId);
      const row = findLiveAttachment(database, agentId);
      // A launch needs the model check itself, not only a usable attachment.
      if (adapter === undefined || row === undefined || !attachmentUsable(database, row) || row.modelCanary !== "pass") return undefined;
      try {
        const installation = await adapter.detect();
        if (installation === undefined || !installation.supported
          || installation.binaryPath !== row.binaryPath
          || installation.configPath !== row.configPath
          // A version the agent moved to by itself is checked and recorded where every pass is.
          || (installation.binaryVersion !== row.binaryVersion && await attestedAttachment(row) === undefined)) return undefined;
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
          || !attachmentUsable(database, current)
          || current.modelCanary !== "pass") return undefined;
        const executablePath = canonicalExecutablePath(installation.binaryPath);
        if (executablePath === undefined) return undefined;
        const launchLeaf = { attachmentGeneration: row.generation, installationVersion: installation.binaryVersion, executablePath, configPath: installation.configPath, argv: [executablePath, ...argv], cwd: cwd ?? homedir(), ...(adapter.attachmentCredentialLeaf === undefined ? { connectTokenEnvironment: true as const } : { credentialHelper: true as const }) };
        const grantTokenEnvironmentVariable = agentGrantTokenEnvironment(agentId);
        const leaf = { ...launchLeaf, ...(environment === undefined ? {} : { environment }), ...(grantTokenEnvironmentVariable === undefined ? {} : { grantTokenEnvironmentVariable }) };
        return launchLeafIsSound(leaf) ? leaf : undefined;
      } catch { return undefined; }
    },

    checkAllowedModel: (attachmentId) => serialize(() => allowedModelChecks(attachmentId)),
    channelWake: (request) => wakeCurrentCertifiedAgent({ database, attachmentLeaf, grants, ...request }),
    roomWakeInstallation: (agentId) => { const found = discoveries.get(agentId); return found?.status === "ready" ? found.installation : undefined; },
    // The same provider, model and helper attach writes, read from Connect's own state, never from the owner's file.
    roomWakeConnect: async (agentId) => {
      const leaf = byId.get(agentId)?.attachmentCredentialLeaf;
      const row = findLiveAttachment(database, agentId);
      const command = leaf?.command;
      if (command === undefined || command === "" || row?.lifecycleState !== "attached" || !attachmentUsable(database, row) || row.modelCanary !== "pass" || await cachedAttachmentCredential(agentId, row.generation) === undefined) return undefined;
      const surface = await surfaceNow(false);
      return typeof surface !== "object" ? undefined : { modelOrigin: surface.modelOrigin, modelKey: surface.modelKey, ...(surface.toolUrl === undefined ? {} : { toolUrl: surface.toolUrl }), helper: [command, ...(leaf?.args ?? []), "--generation", String(row.generation), "--socket", controlSocketPath()] };
    },

    observeExternalMcpHandshake: async (attachmentId, generation, stage) => serialize(() => externalMcp.observeHandshake(attachmentId, generation, stage)),

    readAttachmentCredential: async (agentId, generation) => agentId === externalMcpAgentId ? externalMcp.readCredential(generation) : cachedAttachmentCredential(agentId, generation),

    enclavisModels: (agentId: string) => { const row = findLiveAttachment(database, agentId); return row !== undefined && attachmentUsable(database, row) ? enclavisModelsState(row) : undefined; },

    checkingPass: (agentId: string) => checking.get(agentId),

    isAttached: async (agentId: string): Promise<boolean> => {
      if (agentId === externalMcpAgentId) return externalMcp.isAttached();
      const row = findLiveAttachment(database, agentId);
      if (row === undefined || !attachmentUsable(database, row)) return false;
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
      // Attach, repair and detach of one harness share one subject on purpose: they change the same attachment, the window shows one sheet at a time,
      // and an older plan would answer generation_conflict once the newer one applies.
      const subject = [command.kind === "update" ? "agents.update" : "agents.attach", command.agentId];
      if (command.kind === "acquire" || command.kind === "update") {
        const acquiring = await acquisitions.prepare(command, planId, at);
        if (acquiring.status === "ready") holdNewest(session, subject, planId);
        return acquiring;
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
      plans.open(planId, { ...outcome, planId, planDigest, deadlineMs: elapsedMs() + planTimeToLiveMs, issuedAtMs: at.getTime(), expiresAtMs });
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
        : command.kind === "attach" && (command.agentId === externalMcpAgentId || signedInAppClientId(command.agentId) !== undefined || !givesConnectModel(byId.get(command.agentId)?.capabilities?.model ?? true, outcome.surface))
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
      // The steps of a repair, as the window shows them while it waits.
      let steps: RepairSteps | undefined;
      let result: AgentResultV1 | undefined;
      try {
        return result = await change(async () => {
          // Anything an earlier change left unfinished is undone before this one
          // reads the world, so no plan is judged against a half changed state.
          await recoverStaged();
          // What the owner confirmed is read before anything is looked up, so no
          // durable record can answer for a change that was never approved.
          if (!validateOwnerConfirmation(confirmation) || confirmation.planId !== planId) return rejectedResult(planId, "invalid_confirmation");
          // The database answers next, so a lost response is answered with the
          // accepted outcome across a restart rather than repeated as a second
          // ambiguous change to the same file.
          const already = await plans.answered(planId, confirmation);
          if (already !== undefined) return already;
          const at = now();
          const plan = plans.plan(planId);
          if (plan === undefined) return rejectedResult(planId, "invalid_confirmation");
          // The wait is judged as well as the plan. A change that has waited
          // this long can no longer finish inside the window the owner is
          // waiting on, and connectd will not touch an agent's file after the
          // owner has been told their answer was lost.
          if (elapsedMs() - arrivedMs > startWaitBudgetMs) return closeExpired(planId);
          if ("acquiring" in plan) return await acquisitions.apply(planId, plan, confirmation, at, arrivedAt, arrivedMs);
          if (expired(plan, arrivedMs, arrivedAt.getTime())) return closeExpired(planId);
          // A confirmation that does not match in full leaves the plan open, so the window that made it can still confirm it.
          const confirmedAtMs = Date.parse(confirmation.confirmedAt);
          const adapter = byId.get(plan.command.agentId);
          const matches = (): boolean => confirmation.planDigest === plan.planDigest && Number.isFinite(confirmedAtMs) && confirmedAtMs >= plan.issuedAtMs - confirmationSkewMs && confirmedAtMs <= plan.expiresAtMs + confirmationSkewMs
            && (plan.command.agentId === externalMcpAgentId || signedInAppClientId(plan.command.agentId) !== undefined || adapter !== undefined);
          // From here every answer is the plan's last and is kept, so the same confirmation is told it again.
          return await plans.take(planId, matches, async (): Promise<AgentResultV1> => {
            if (confirmation.decision === "deny") return rejectedResult(planId, "owner_denied");

            if (plan.command.agentId === externalMcpAgentId) return await externalMcp.apply(plan, planId, at);
            if (signedInAppClientId(plan.command.agentId) !== undefined) return applySignedInApp(database, plan, planId, at, newId());

            if (adapter === undefined) return rejectedResult(planId, "invalid_confirmation");
            // The world is read again, after the approval. An agent that has been
            // upgraded, or a file that has changed since the owner looked, is not
            // the thing they agreed to.
            if (binaryIdentity(plan.installation.binaryPath) !== plan.binaryIdentity) return rejectedResult(planId, "generation_conflict");
            // An update keeps the old version's folder, so the planned binary can still be there and no longer be the one discovery finds.
            // Detach leaves the harness's own copy alone and works from the recorded settings file, whichever version is found now.
            if (plan.command.kind !== "detach") {
              const current = await installationFor(adapter, false);
              if ("reason" in current || current.binaryPath !== plan.installation.binaryPath || current.binaryVersion !== plan.installation.binaryVersion
                || current.configPath !== plan.installation.configPath) return rejectedResult(planId, "generation_conflict");
            }
            const installation = plan.installation;
            const source = await adapter.readSource(plan.installation);
            if (sourceDigest(source) !== plan.expectedSourceDigest) return rejectedResult(planId, "generation_conflict");
            const live = findLiveAttachment(database, plan.command.agentId);
            if ((live?.generation ?? 0) !== plan.expectedGeneration) return rejectedResult(planId, "generation_conflict");
            const resumingVendorAcquisition = live?.lifecycleState === "staging" && live.binaryPath.startsWith("vendor-acquisition:");
            // A repair that keeps its pass stays at the generation it was planned on; every other change takes the next one.
            const keepsPass = plan.command.kind === "repair" && plan.nextGeneration === plan.expectedGeneration;
            if (plan.command.kind !== "detach" && !resumingVendorAcquisition && lastAttachmentGeneration(database, plan.command.agentId) !== plan.nextGeneration - (keepsPass ? 0 : 1)) return rejectedResult(planId, "generation_conflict");

            if (plan.command.kind === "detach") {
              if (live === undefined) return rejectedResult(planId, "generation_conflict");
              // A stored pass is removed with the lines, so a keychain that cannot remove it stops the detach before anything changes.
              // The row's verifier is the durable sign of that pass; an agent with none needs the keychain only if it opens it itself.
              const holdsSecret = credentials !== undefined && live.verifierDigest !== undefined;
              const keychainBlocked = await keychainRefusal(planId, installation.displayName, opensKeychain(adapter, installation, plan.bytes, source), holdsSecret && passesInKeychain()); if (keychainBlocked !== undefined) return keychainBlocked;
              try { await adapter.applyManagedFragment(installation, plan.bytes, source); }
              catch (error) { return failedApply(planId, installation.displayName, error); }
              // The file is read back and the record moves in one transaction, so
              // the file and the record never part ways. If either fails, the
              // exact bytes Connect found go back and the agent stays attached.
              // A harness or the owner can write Connect's lines back before the
              // read. Those lines are still the record's to take out, so the
              // record and its passes stay, and the file stays as they left it.
              let after: string | undefined;
              let returned = false;
              try {
                after = await adapter.readSource(installation);
                returned = sourceDigest(after) !== sourceDigest(plan.bytes) && adapter.holdsOwnFragment(after);
                if (!returned) releaseLiveAttachment(database, live.attachmentId, { model: live.modelCanary, tool: live.toolCanary }, at.toISOString());
              } catch {
                const put = adapter.restoreManagedFragment !== undefined ? adapter.restoreManagedFragment(installation, source, after ?? plan.bytes) : adapter.applyManagedFragment(installation, source, after ?? plan.bytes);
                const restored = await put.then(() => true, () => false);
                return rejectedResult(planId, "apply_failed", restored
                  ? `Connect could not record that ${installation.displayName} is detached, so it put the settings back as they were. ${installation.displayName} is still attached. Try again.`
                  : `Connect could not record that ${installation.displayName} is detached, and the settings file changed before Connect could put it back. Repair ${installation.displayName} or detach it again.`);
              }
              if (returned) return changedWhileDetaching(planId, installation.configPath, installation.displayName);
              attachmentCredentials.delete(live.agentId);
              // The file is back, so the passes that file was for end here. An
              // agent already running would otherwise keep reaching this daemon
              // on a pass issued while it was attached, which is not what the
              // owner asked for when they detached it.
              grants.revokeFor(plan.command.agentId);
              if (holdsSecret) await forgetAttachmentSecrets(credentials, live);
              // Read off the file that is there now, not off what was planned. A
              // detach that could not take Connect's lines out says so, so the
              // owner is never told their settings were put back when they were
              // not.
              const leftBehind = adapter.holdsOwnBody(after);
              let detached: AgentResultV1 = { schema: "AgentResultV1", status: "detached", planId, planDigest: plan.planDigest, releasedGeneration: live.generation, restoredStateDigest: sourceDigest(after) };
              if (leftBehind) detached = { ...detached, settingsLeftBehind: true };
              return detached;
            }

            if (plan.command.kind === "repair") steps = repairSteps(planId, plan.command.agentId);
            const selected = await toolkits.snapshot({ toolkitId: plan.toolkitId });
            if (selected.toolkits.length !== 1 || selected.toolkits[0]?.toolkitId !== plan.toolkitId || selected.toolkits[0].lifecycleState !== "active") return rejectedResult(planId, "generation_conflict");
            // A repair that keeps its pass writes no pass and uses the one its plan just read, so only an agent that opens the keychain needs it.
            const keychainBlocked = await keychainRefusal(planId, installation.displayName, opensKeychain(adapter, installation, plan.bytes, source), !keepsPass && credentials !== undefined && adapter.attachmentCredentialLeaf !== undefined && passesInKeychain());
            if (keychainBlocked !== undefined) return keychainBlocked;
            if (keepsPass && live !== undefined) { verifyDatabaseIdentity(); return await repairInPlace(adapter, plan, planId, live, source, at, steps); }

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
              modelCanary: givesConnectModel(capabilities(adapter).model, plan.surface) ? "pending" : "skipped",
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
            steps?.start("copy");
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
              try { releaseStagedAttachment(database, row, canaries, at.toISOString(), plan.command.kind !== "repair" || adapter.holdsConnect(restoredSource, modelOrigin()), failure, sourceDigest(restoredSource)); }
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

            const tally: CanaryTally = { model: givesConnectModel(capabilities(adapter).model, plan.surface) ? "pending" : "skipped", tool: plan.surface?.toolKey === undefined ? "skipped" : "pending", detail: {}, stop: {} };
            let applyFailure: AttachmentApplyFailure | undefined;
            let wrote = false;
            try {
              // The surface is the one the owner's plan was composed against. The
              // canaries must prove the model and the tool this file names, not
              // whatever the catalogue happens to hold now.
              const surface = plan.surface;
              if (surface === undefined) throw new Error("connectd has no model to prove this attachment with");
              for (const backup of plan.backups ?? []) if (existsSync(backup.from)) kept.push(keepCopy(backup.from, backup.to));
              steps?.done("copy", repairSay.copy);
              steps?.start("write");
              await adapter.applyManagedFragment(installation, plan.bytes, source);
              wrote = true;
              reportWrite(steps, adapter, installation, source, plan.bytes);
              await runCanaries(adapter, plan.command.agentId, installation, surface, attachmentSecret, tally, false, steps, { digest: row.managedDigest, generation: row.generation });
            } catch (error) {
              if (!wrote) steps?.fail("write", repairSay.notWritten);
              steps?.stop();
              // A write that could not finish ran no check, so its own reason is the answer.
              if (!wrote || error instanceof AgentApplyError) applyFailure = error instanceof AgentApplyError ? { kind: "write", detail: error.message } : applyFailureOf(error);
              tally.model = tally.model === "pass" || tally.model === "skipped" ? tally.model : "fail";
              tally.tool = tally.tool === "skipped" ? "skipped" : "fail";
            }
            const { model, tool, detail: canaryDetail, stop: canaryStop } = tally;

            if ((model === "pass" || model === "skipped") && (tool === "pass" || tool === "skipped")) {
              const restore = restoreOwed(plan, live);
              steps?.start("check");
              const { after, rewrite, holds } = await fileAfterCanaries(adapter, installation, plan.bytes, row.managedDigest, restore.restoreBytes, row.generation, modelOrigin());
              reportCheck(steps, installation.displayName, holds, rewrite !== undefined);
              // The agent's own rewrite becomes the file on record, for launch, attest and detach alike, in the same write that settles it.
              // A record that cannot be written ends the attempt like a failed check, so the file goes back too.
              let settled = false;
              if (holds) {
                try {
                  settleStagedAttachment(database, row.attachmentId, model, tool, rewrite === undefined || rewrite.restore === restore.restoreBytes ? restore : { restoreDigest: sourceDigest(rewrite.restore), restoreBytes: rewrite.restore }, at.toISOString(),
                    rewrite === undefined ? undefined : { managedDigest: sourceDigest(after), managedEffectDigest: row.managedEffectDigest === undefined || attachmentLeaf === undefined ? undefined : attachmentCredentialEffectDigest(attachmentLeaf, after) });
                  settled = true;
                } catch { applyFailure = { kind: "write", detail: `Connect could not record the new setup for ${installation.displayName}, so it put the settings back as they were. Try again.` }; }
              }
              if (settled) {
                keepBackup = true;
                if (rewrite !== undefined) { const cached = attachmentCredentials.get(row.agentId); if (cached?.attachmentId === row.attachmentId) attachmentCredentials.set(row.agentId, { ...cached, managedDigest: sourceDigest(after) }); }
                if (live !== undefined && (live.attachmentId !== row.attachmentId || live.generation !== row.generation)) await forgetAttachmentSecrets(credentials, live);
                const applied: AgentResultV1 = { schema: "AgentResultV1", status: "applied", planId, planDigest: plan.planDigest, currentGeneration: row.generation, verification: appliedVerification(model, tool) };
                return live?.lifecycleState !== "attached" || adapter.attachmentCredentialLeaf === undefined ? applied : { ...applied, ...await afterPassChanged(adapter, installation) };
              }
            }

            // Nothing was proved, so nothing stays. What the canaries said is
            // recorded before the file is touched, so a daemon that dies here still
            // finds the truth. The generation is spent either way: it is never
            // handed out again, so a stale file can always be told from a live one.
            // A record that cannot be written here must not stop the file going back; the staged row still says what to undo.
            try { recordAttachmentCanaries(database, row.attachmentId, { model, tool }, at.toISOString(), { stop: canaryStop, detail: canaryDetail, failure: applyFailure }); } catch { /* recovery reads the staged row */ }
            let restored: Awaited<ReturnType<typeof restore>> = "changed";
            steps?.start("restore");
            try { restored = await restore(adapter, installation, row); } catch { restored = "changed"; }
            if (restored === "changed") {
              steps?.fail("restore", adapter.restoreLeansOnClearedLogin?.(row.restoreBytes) === true ? repairSay.keptNew(installation.displayName) : repairSay.notBack);
              // The file is not what Connect wrote and not what it found. It is not
              // Connect's to overwrite, so the record stays open: the owner still
              // sees the change, and a detach can still take the fragment out.
              keepBackup = true;
              recordAttachmentLeftChanged(database, row.attachmentId, kept, at.toISOString());
              return adapter.restoreLeansOnClearedLogin?.(row.restoreBytes) === true ? keptForRepair(planId, adapter.displayName) : changedWhileChecking(planId, installation.configPath, adapter.displayName, kept);
            }
            steps?.done("restore", repairSay.back);
            await releaseStaged({ model, tool }, restored.source, applyFailure);
            // The released record is the answer, so a replay says what this reply says.
            return settledResult(planId, plan.planDigest) ?? rejectedResult(planId, "apply_failed");
          }) ?? rejectedResult(planId, "invalid_confirmation");
        });
      } finally {
        steps?.end(result);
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
