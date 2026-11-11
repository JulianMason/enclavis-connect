import { randomUUID } from "node:crypto";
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
  AgentSkillProjectionV1,
  ReadyAgentPlanV1,
  AgentSnapshotV1,
  AgentSummaryV1,
  OwnerConfirmationV1,
  PlanRejectReasonV1,
} from "../contracts/types.js";
import { defaultToolkitId } from "../contracts/types.js";
import { agentGrantTokenEnvironment, type AgentAdapter, type AgentInstallationV1, type CanaryKindV1, type CanaryRequestV1 } from "../internal/agents/agent-adapter.js";
import { grantLifetimeMs } from "../internal/agents/grants.js";
import {
  findAttachmentByPlan,
  findLiveAttachment,
  detachedAttachments,
  insertStagedAttachment,
  lastAttachmentGeneration,
  liveAttachments,
  nextAttachmentGeneration,
  recordAttachmentCanaries,
  replaceVendorPendingAttachment,
  releaseAttachment,
  reinstateSupersededAttachment,
  settleStagedAttachment,
  supersedeAttachment,
  stagedAttachments,
  type AttachmentRow,
  type CanaryOutcomeV1,
} from "../internal/persistence/attachment-store.js";
import { proveToolCanary } from "./tool-canary-retry.js";
import { rejectPendingForAttachmentRelease } from "../internal/persistence/invocation-store.js";
import { isSealedPackageAuthorization, isSealedPackageProjectionCommand, type PackageProjectionReceiptV1, type SealedPackageProjectionCommandV1, type SealedPackageProjectionPlanV1 } from "../internal/agents/package-projection.js";
import { createAgentAcquisitionManager } from "./acquisition-installer.js";
import { dataDirectory } from "../internal/persistence/owner-database.js";
import { findAgentAcquisition, findConnectManagedAgentAcquisition, findConnectManagedAgentAcquisitionRelease } from "./acquisition-registry.js";
import type { VendorManagedAgentAcquisition } from "./acquisition-registry.js";
import { currentAgentInstallation } from "../internal/persistence/agent-installation-store.js";
import { attachmentCredentialBindingDigest, attachmentCredentialEffectDigest, attachmentCredentialLocator, credentialVerifierDigest, issueAttachmentCredential, readAttachmentCredential } from "../internal/agents/attachment-credentials.js";
import { controlSocketPath } from "../internal/control/control-client.js";
import { createPackageProjectionOwner } from "./package-projection-owner.js";
import { createAgentDiscoveryOwner } from "./agent-discovery-owner.js";
import { createAgentSurfaceResolver } from "./agent-surface-resolver.js";
import { wakeCurrentCertifiedAgent } from "./channel-wake.js";
import { externalMcpAgentId, externalMcpDeliveryMode, externalMcpDisplayName, externalMcpMarker, externalMcpScopedPath, isExternalMcpAttachment } from "../internal/agents/external-mcp-client.js";
import { listPackageInstallations, listPackageProjectionIntents, listPackageProjectionReceipts } from "../internal/persistence/package-store.js";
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
import { binaryIdentity, canaryDiagnosticDetail, canonicalExecutablePath, confirmationSkewMs, defaultCanaryBudgetMs, digest, discoveryReadBudgetMs, elapsedMs, longestRestorableSource, longestWaitBeforeStartMs, planTimeToLiveMs, rejectedPlan, rejectedResult, rollbackReason, sourceDigest, sweepIntervalMs, within, type LocalAgentAccess, type LocalAgentAccessOptions, type PendingPlan, type PreparedPlan } from "./agent-access-primitives.js";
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
  const refused = new Map<string, AgentResultV1>();
  const answered = new Map<string, AgentResultV1>();
  const externalHandshakeStages = new Map<string, ReadonlySet<"initialize" | "tools_list">>();
  const surfaceNow = createAgentSurfaceResolver({ database, modelOrigin, catalogue });
  const discoveryOwner = createAgentDiscoveryOwner({ database, adapters, witness, modelOrigin, credentials });
  const { byId, capabilities, discoveries, discover, initialDiscovery, attachmentCredentials, attestedAttachment, cachedAttachmentCredential, rehydrateAttachmentCredentials, installationFor } = discoveryOwner;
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
        restoreBytes: row.restoreBytes, generation: row.generation,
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
        // A vendor journey has not touched configuration yet. It is a durable
        // continuation, not a broken managed fragment to roll back.
        if (row.binaryPath.startsWith("vendor-acquisition:")) continue;
        // A configurable MCP client intentionally remains staged until the
        // client itself authenticates and completes initialize + tools/list.
        // It has no native file to roll back on daemon restart.
        if (isExternalMcpAttachment(row)) continue;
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
          restoreBytes: row.restoreBytes, generation: row.generation,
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
  const proves = async (adapter: AgentAdapter, request: CanaryRequestV1, kind: CanaryKindV1, operationKey: string): Promise<{ readonly outcome: CanaryOutcomeV1; readonly detail?: string }> => {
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
    return { outcome: observed ? "pass" : "fail", ...(report?.detail === undefined ? {} : { detail: canaryDiagnosticDetail(report.detail, request.grantToken) }) };
  };

  interface AgentSummaryProjectionV1 { readonly agents: readonly AgentSummaryV1[]; readonly degraded: boolean; readonly stale: boolean }
  const summaries = async (query: AgentQueryV1): Promise<AgentSummaryProjectionV1> => {
    const live = new Map(liveAttachments(database).map((row) => [row.agentId, row]));
    const skillProjections = new Map<string, AgentSkillProjectionV1[]>();
    for (const installation of listPackageInstallations(database)) {
      if (installation.lifecycleState === "uninstalled") continue;
      const receipts = new Map(listPackageProjectionReceipts(database, installation.installationId).map((receipt) => [`${receipt.attachmentId}:${receipt.contributionId}`, receipt]));
      for (const intent of listPackageProjectionIntents(database, installation.installationId)) {
        const receipt = receipts.get(`${intent.targetId}:${intent.contributionId}`);
        for (const consumer of intent.consumerAttachmentGenerations) {
          const attachment = live.get(consumer.attachmentId);
          if (attachment?.lifecycleState !== "attached" || attachment.generation !== consumer.generation) continue;
          const managedCopyState: AgentSkillProjectionV1["managedCopyState"] = intent.inspectionState === "conflict"
            ? "edited"
            : receipt === undefined || receipt.status === "staged"
              ? "pending"
              : receipt.status === "applied" && intent.desiredState === "present"
                ? "present"
                : receipt.status === "removed" && intent.desiredState === "absent"
                  ? "withdrawn"
                  : receipt.status === "recovery_required"
                    ? "recovery_required"
                    : "failed";
          const projection: AgentSkillProjectionV1 = {
            packageId: intent.packageId,
            packageRevision: intent.packageRevision,
            contributionId: intent.contributionId,
            targetId: intent.targetId,
            attachmentGeneration: consumer.generation,
            targetEligibility: "certified",
            managedCopyState,
            desiredState: intent.desiredState,
            ...(receipt === undefined || receipt.status === "staged" ? {} : { outcome: receipt.status }),
            ...(intent.inspectionState === "conflict"
              ? { reason: "projection_conflict" as const }
              : managedCopyState === "recovery_required"
                ? { reason: "recovery_required" as const }
                : managedCopyState === "failed"
                  ? { reason: "projection_write_failed" as const }
                  : {}),
            projectScope: { status: "unavailable", reason: "project_scope_not_projected", provenance: "herdr" },
          };
          const current = skillProjections.get(consumer.attachmentId) ?? [];
          current.push(projection);
          skillProjections.set(consumer.attachmentId, current);
        }
      }
    }
    const agents: AgentSummaryV1[] = [];
    let degraded = false;
    let stale = false;
    for (const adapter of adapters) {
      const acquired = currentAgentInstallation(database, adapter.agentId);
      let discovery = discoveries.get(adapter.agentId);
      // A successful acquisition can replace startup's settled "not found"
      // answer. Refresh that stale answer from the adapter so the public
      // snapshot converges on the acquired binary's exact version and support
      // range without treating the durable receipt itself as certification.
      if (acquired?.lifecycleState === "installed" && discovery?.status === "ready" && discovery.installation === undefined) {
        void discover(adapter);
        discovery = discoveries.get(adapter.agentId);
      }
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
          if (!adapter.holdsConnect(await adapter.readSource(installation), modelOrigin(), row?.generation)) { attachmentCredentials.delete(adapter.agentId); attached = false; needsRepair = true; }
        } catch { attached = false; needsRepair = true; }
      }
      const adapterCapabilities = capabilities(adapter);
      let summary: AgentSummaryV1 = {
        agentId: adapter.agentId,
        displayName: adapter.displayName,
        ...(row?.attachmentId === undefined ? {} : { attachmentId: row.attachmentId }),
        attachmentKind: "certified_agent",
        binaryVersion: installation?.binaryVersion,
        supported: installation?.supported,
        certified: installation?.supported === true,
        // An existing attachment remains actionable while a new process probe
        // is in flight. Never turn a known connected agent into a false
        // "missing" state during daemon startup.
        installed: installation !== undefined || row?.lifecycleState === "attached" || acquired?.lifecycleState === "installed",
        attached,
        modelCapable: adapterCapabilities.model,
        toolsCapable: adapterCapabilities.tools,
        generation: row?.generation ?? 0,
        lastGeneration: lastAttachmentGeneration(database, adapter.agentId),
      };
      if ((attached || needsRepair) && row?.toolkitId !== undefined) summary = { ...summary, toolkitId: row.toolkitId };
      if (needsRepair) summary = { ...summary, needsRepair: true };
      const targetAcquisition = findConnectManagedAgentAcquisition(adapter.agentId); const sourceAcquisition = acquired?.lifecycleState === "installed" && acquired.receipt !== undefined ? findConnectManagedAgentAcquisitionRelease(adapter.agentId, acquired.receipt) : undefined; const targetVersion = targetAcquisition === undefined ? undefined : targetAcquisition.distribution === "npm" ? targetAcquisition.packageVersion : targetAcquisition.archiveVersion; const sourceVersion = sourceAcquisition === undefined ? undefined : sourceAcquisition.distribution === "npm" ? sourceAcquisition.packageVersion : sourceAcquisition.archiveVersion; const availableAcquisition = findAgentAcquisition(adapter.agentId);
      if (summary.installed && targetVersion !== undefined && sourceVersion !== undefined && sourceVersion !== targetVersion) summary = { ...summary, updateAvailable: true, update: { management: "connect_managed", targetVersion } }; else if (summary.installed && availableAcquisition !== undefined && "acquisition" in availableAcquisition) summary = { ...summary, updateAvailable: true, update: { management: "vendor_managed", journeyUrl: availableAcquisition.vendorJourneyUrl } };
      if (!summary.installed && availableAcquisition?.platform === process.platform && availableAcquisition.architecture === process.arch) {
        summary = "installer" in availableAcquisition
          ? { ...summary, acquisitionAvailable: true, acquisition: { kind: "connect_managed_install", officialUrl: availableAcquisition.officialUrl } }
          : { ...summary, acquisition: { kind: "vendor_managed_acquisition", officialUrl: availableAcquisition.officialUrl, journeyUrl: availableAcquisition.vendorJourneyUrl, journey: availableAcquisition.journey, detection: availableAcquisition.detection } };
      }
      if (detecting) summary = { ...summary, detecting: true };
      if (attached) summary = { ...summary, modelAttached: row?.modelCanary === "pass", toolsAttached: row?.toolCanary === "pass", attachmentMode: row?.modelCanary === "skipped" ? "mcp_only" : row?.toolCanary === "skipped" ? "model_only" : "model_and_tools" };
      const projectedSkills = skillProjections.get(adapter.agentId);
      if (projectedSkills !== undefined && projectedSkills.length > 0) summary = { ...summary, skillProjections: Object.freeze(projectedSkills) };
      agents.push(summary);
    }
    const external = findLiveAttachment(database, externalMcpAgentId);
    let externalAttached = external?.lifecycleState === "attached";
    let externalNeedsRepair = false;
    if (externalAttached) {
      const secret = credentials === undefined || external?.verifierDigest === undefined
        ? undefined
        : await readAttachmentCredential(credentials, external.attachmentId, external.generation, external.verifierDigest).catch(() => undefined);
      if (secret === undefined) { externalAttached = false; externalNeedsRepair = true; }
    }
    const externalSummary: AgentSummaryV1 = {
      agentId: externalMcpAgentId,
      displayName: externalMcpDisplayName,
      ...(external?.attachmentId === undefined ? {} : { attachmentId: external.attachmentId }),
      attachmentKind: "external_mcp_client",
      binaryVersion: "MCP Streamable HTTP",
      supported: true,
      certified: true,
      installed: true,
      attached: externalAttached,
      modelCapable: false,
      toolsCapable: true,
      generation: external?.generation ?? 0,
      lastGeneration: lastAttachmentGeneration(database, externalMcpAgentId),
      modelAttached: false,
      toolsAttached: externalAttached,
      attachmentMode: "mcp_only",
      ...(external?.toolkitId === undefined ? {} : { toolkitId: external.toolkitId }),
      ...(external?.lifecycleState === "staging" ? { configurationPending: true as const, needsRepair: true } : {}),
      ...(externalNeedsRepair ? { needsRepair: true } : {}),
    };
    agents.push(externalSummary);
    return { agents, degraded, stale };
  };

  const externalPendingResult = (row: AttachmentRow, credential?: string): AgentResultV1 => ({
    schema: "AgentResultV1",
    status: "external_configuration_pending",
    planId: row.planId,
    planDigest: row.planDigest,
    agentId: externalMcpAgentId,
    currentGeneration: row.generation,
    toolkitId: row.toolkitId,
    endpoint: `${modelOrigin()}${externalMcpScopedPath(row.toolkitId)}`,
    headerName: "Authorization",
    authorizationScheme: "Bearer",
    ...(credential === undefined ? {} : { credential }),
    credentialDelivered: credential !== undefined,
    activation: "initialize_and_tools_list",
  });

  /** The settled outcome of a plan that is already in the database. */
  const settledResult = (planId: string, planDigest: string): AgentResultV1 | undefined => {
    const row = findAttachmentByPlan(database, planId);
    if (row === undefined) return undefined;
    // The durable record answers only for the change the owner confirmed.
    if (row.planDigest !== planDigest) return rejectedResult(planId, "invalid_confirmation");
    if (row.lifecycleState === "staging") {
      if (isExternalMcpAttachment(row)) return externalPendingResult(row);
      // A change still in progress has no outcome to give. One whose canaries
      // are already recorded is a rollback that could not put the file back:
      // the record is deliberately still open, and saying it was rolled back
      // would claim the owner's file is something it is not.
      return (row.modelCanary === "pending" || row.modelCanary === "skipped") && row.toolCanary === "pending" ? undefined : rejectedResult(planId, "apply_failed");
    }
    if (row.lifecycleState === "attached") {
      return { schema: "AgentResultV1", status: "applied", planId, planDigest: row.planDigest, currentGeneration: row.generation, verification: { modelCanary: row.modelCanary === "skipped" ? "not_configured" : "pass", mcpToolCanary: row.toolCanary === "skipped" ? "not_configured" : "pass", attachmentMode: row.modelCanary === "skipped" ? "mcp_only" : row.toolCanary === "skipped" ? "model_only" : "model_and_tools" } };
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
    if (command.agentId === externalMcpAgentId) {
      if (command.kind !== "attach" && command.kind !== "repair" && command.kind !== "detach") return { reason: "invalid_command" };
      if (credentials === undefined || modelOrigin().length === 0) return { reason: "conflict" };
      const live = findLiveAttachment(database, externalMcpAgentId);
      if (live !== undefined && !isExternalMcpAttachment(live)) return { reason: "conflict" };
      if (command.kind === "attach" && live !== undefined) return { reason: "conflict" };
      if (command.kind !== "attach" && live === undefined) return { reason: "conflict" };
      const selectedToolkitId = command.kind === "detach" ? live!.toolkitId : command.toolkitId ?? live?.toolkitId ?? defaultToolkitId;
      if (command.kind !== "detach") {
        const selected = await toolkits.snapshot({ toolkitId: selectedToolkitId });
        if (selected.toolkits.length !== 1 || selected.toolkits[0]?.toolkitId !== selectedToolkitId || selected.toolkits[0].lifecycleState !== "active") return { reason: "conflict" };
      }
      const nextGeneration = command.kind === "detach" ? live!.generation : nextAttachmentGeneration(database, externalMcpAgentId);
      const installation: AgentInstallationV1 = {
        agentId: externalMcpAgentId,
        displayName: externalMcpDisplayName,
        binaryPath: externalMcpMarker,
        binaryVersion: "MCP Streamable HTTP",
        configPath: externalMcpMarker,
        supported: true,
      };
      const action = command.kind === "detach" ? "Revoke this external client's current generation credential and remove its Toolkit binding."
        : command.kind === "repair" ? `Rotate the external client's credential into generation ${nextGeneration}; the prior credential stops working immediately.`
        : `Create external MCP attachment generation ${nextGeneration} and show its random credential once.`;
      return {
        command,
        toolkitId: selectedToolkitId,
        installation,
        binaryIdentity: externalMcpMarker,
        expectedGeneration: live?.generation ?? 0,
        nextGeneration,
        expectedSourceDigest: sourceDigest(undefined),
        bytes: undefined,
        restoreBytes: undefined,
        changes: command.kind === "detach" ? [action] : [action, `Scope the client to Toolkit ${selectedToolkitId}.`, "Keep the attachment pending until the real client completes MCP initialize and tools/list."],
        surface: undefined,
      };
    }
    const adapter = byId.get(command.agentId);
    if (adapter === undefined) return { reason: "invalid_command" };
    const discovered = await installationFor(adapter);
    if ("reason" in discovered) return discovered;
    const installation = discovered;
    if (!installation.supported) return { reason: "unsupported_in_c0" };

    const live = findLiveAttachment(database, command.agentId);
    const resumingVendorAcquisition = live?.lifecycleState === "staging" && live.binaryPath.startsWith("vendor-acquisition:");
    const modelOnlyUpgrade = command.kind === "attach" && live?.toolCanary === "skipped";
    if ((command.kind === "attach" || command.kind === "attach_model") && live !== undefined && !modelOnlyUpgrade && !resumingVendorAcquisition) return { reason: "conflict" };
    if (command.kind !== "attach" && command.kind !== "attach_model" && live === undefined) return { reason: "conflict" };
    // Repair and detach belong to the exact owner profile recorded by the
    // live attachment. A changed launch environment can make discovery point
    // at another profile; never read or edit that profile under the old row.
    if (live !== undefined && !resumingVendorAcquisition && installation.configPath !== live.configPath) return { reason: "conflict" };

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
      const removal = adapter.removeManagedFragment(installation, source, { fileExistedBefore: true, restoreBytes: undefined, sourceMatchesManaged: false, generation: live?.generation });
      if (removal === undefined) return { reason: "conflict" };
      baseline = removal.bytes;
      restoreAfterApply = baseline;
    }
    const installationIdentity = binaryIdentity(installation.binaryPath);
    if (installationIdentity === undefined) return { reason: "conflict" };
    const sharedBase = { command, toolkitId: selectedToolkitId, installation, binaryIdentity: installationIdentity, expectedGeneration: live?.generation ?? 0, nextGeneration: command.kind === "detach" ? live?.generation ?? 0 : resumingVendorAcquisition ? live!.generation : nextAttachmentGeneration(database, command.agentId), expectedSourceDigest, restoreBytes: source };
    const shared = restoreAfterApply === undefined ? sharedBase : { ...sharedBase, restoreAfterApply };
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
        restoreBytes: live?.restoreBytes, generation: live?.generation,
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
    const surface = await surfaceNow(command.kind !== "attach_model", capabilities(adapter).model);
    if (surface === "model_selection_required") return { reason: "model_selection_required" };
    if (surface === undefined) return { reason: "conflict" };
    const credentialLeafFor = (generation: number) => adapter.attachmentCredentialLeaf === undefined ? undefined : { ...adapter.attachmentCredentialLeaf, args: [...adapter.attachmentCredentialLeaf.args ?? [], "--generation", String(generation), "--socket", controlSocketPath()] };
    const credentialLeaf = credentialLeafFor(shared.nextGeneration);
    const mcpOAuth = adapter.agentId === "codex" && surface.toolUrl !== undefined
      ? { clientId: "com.enclavis.connect.codex", callbackUrl: `http://127.0.0.1:${49152 + (Number.parseInt(randomUUID().slice(0, 4), 16) % 16384)}/callback/${randomUUID().replaceAll("-", "")}` }
      : undefined;
    const plannedSurface = mcpOAuth === undefined
      ? { ...surface, credentialLeaf }
      : { ...surface, credentialLeaf, mcpOAuth };
    let fragment = adapter.compileManagedFragment(installation, baseline, plannedSurface, live?.generation);
    if (fragment === undefined) return { reason: adapter.holdsOwnFragment(source) ? "conflict" : "unsupported_in_c0" };
    if (repairingExactManagedSource && repairBaseline === undefined) {
      // A restart deliberately leaves an accepted attachment alone. An owner
      // can explicitly repair it when the current deterministic projection no
      // longer matches the exact bytes Connect recorded as its own.
      if (mcpOAuth !== undefined || live?.restoreBytes === undefined) return { reason: "conflict" };
      const current = adapter.compileManagedFragment(installation, live.restoreBytes, { ...surface, credentialLeaf: credentialLeafFor(live.generation) }, live.generation);
      if (current === undefined || sourceDigest(current.bytes) === expectedSourceDigest) return { reason: "conflict" };
      repairBaseline = live.restoreBytes;
      restoreAfterApply = repairBaseline;
      fragment = adapter.compileManagedFragment(installation, repairBaseline, plannedSurface, live.generation);
      if (fragment === undefined) return { reason: "unsupported_in_c0" };
    }
    const completedPlan = { ...shared, bytes: fragment.bytes, changes: [`Uses Toolkit ${selectedToolkitId}.`, ...fragment.redactedChanges], surface: plannedSurface };
    return restoreAfterApply === undefined ? completedPlan : { ...completedPlan, restoreAfterApply };
  };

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
        if (!adapter.holdsConnect(source, modelOrigin(), row.generation)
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
        const launchLeaf = { attachmentGeneration: row.generation, installationVersion: installation.binaryVersion, herdrKind, executablePath, configPath: installation.configPath, argv: [executablePath, ...argv], cwd: cwd ?? homedir() };
        const withEnvironment = environment === undefined ? launchLeaf : { ...launchLeaf, environment };
        const grantTokenEnvironmentVariable = agentGrantTokenEnvironment(agentId);
        return grantTokenEnvironmentVariable === undefined
          ? withEnvironment
          : { ...withEnvironment, grantTokenEnvironmentVariable };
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
          return {
            schema: "AgentPlanV1", planId, status: "ready", command, planDigest, expiresAt,
            expectedGeneration: existing?.generation ?? 0, nextGeneration: generation,
            expectedSourceDigest: sourceDigest(undefined),
            changeSummary: { redactedChanges: [command.kind === "update" ? `Open ${vendorRecord.displayName}'s official vendor update journey. Connect will not install, own, update, or remove the vendor binary.` : `Open ${vendorRecord.displayName}'s official vendor journey. Connect will not install, own, update, or remove the vendor binary.`, vendorRecord.detection] },
            acquisition,
          };
        }
        const acquisitionPlan = await acquisition.prepare(command.agentId, planId, expiresAt, command.kind);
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
          expectedGeneration: command.kind === "update" ? (findLiveAttachment(database, command.agentId)?.generation ?? 0) : 0,
          nextGeneration: command.kind === "update" ? (findLiveAttachment(database, command.agentId)?.generation ?? 0) : 1,
          expectedSourceDigest: sourceDigest(undefined),
          changeSummary: { redactedChanges: [command.kind === "update" ? `Update the receipt-owned ${acquisitionPlan.displayName} to ${acquisitionPlan.distribution === "npm" ? acquisitionPlan.packageVersion : acquisitionPlan.archiveVersion} in a distinct Connect-owned directory. The verified prior directory remains available until settlement.` : `Install ${acquisitionPlan.displayName} ${acquisitionPlan.distribution === "npm" ? acquisitionPlan.packageVersion : acquisitionPlan.archiveVersion} from its pinned official distribution into Connect-owned data.`] },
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
            catch {
              console.error(JSON.stringify({ event: "external_mcp_credential_store_failed", generation: row.generation }));
              return rejectedResult(planId, "apply_failed");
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
          const canaryDetail: { model?: string; tool?: string } = {};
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
            const prove = async (kind: CanaryKindV1, operationKey: string, proofSurface = surface): Promise<{ readonly outcome: CanaryOutcomeV1; readonly detail?: string }> => {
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
                if (current === undefined || current === "model_selection_required" || current.toolKey === undefined
                  || current.modelOrigin !== surface.modelOrigin || current.modelKey !== surface.modelKey) {
                  canaryDetail.tool = "the current tool surface was unavailable before the agent check";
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
                return proof.outcome;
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
              return { schema: "AgentResultV1", status: "applied", planId, planDigest: plan.planDigest, currentGeneration: row.generation, verification: { modelCanary: model === "skipped" ? "not_configured" : "pass", mcpToolCanary: tool === "skipped" ? "not_configured" : "pass", attachmentMode: model === "skipped" ? "mcp_only" : tool === "skipped" ? "model_only" : "model_and_tools" } };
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
          return { schema: "AgentResultV1", status: "rolled_back", planId, planDigest: plan.planDigest, reason: rollbackReason(model, tool), restoredStateDigest: row.restoreDigest, ...(Object.keys(canaryDetail).length === 0 ? {} : { canaryDetail }) };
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
