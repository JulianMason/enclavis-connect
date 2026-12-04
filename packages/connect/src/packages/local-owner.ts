import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ArtifactStore } from "../internal/artifacts/local-owner.js";
import type { OwnerConfirmationV1, PackageConnectionRecipeContributionV1, PackageContributionSummaryV1, PackageManifestV1, PackageRecipeIdentityV1, PackageRecipeRefV1, PackageRequirementSummaryV1, PackageSnapshotV1, PackageSourceSummaryV1, PackageSummaryV1, ReadyPackagePlanV1, SkillCopiesInspectionV1, PackageResultV1 } from "../contracts/types.js";
import { findPackageInstallationTrust, findPackageRevision, findPackageStagedOperation, findPackageTargetChoice, listPackageInstallations, listPackageRevisionFiles, recordPackageTargetChoice, movePackageInstallation, restorePackageInstallationPredecessor, settlePackageInstallationRollback, updatePackageProjectionIntentInspection } from "../internal/persistence/package-store.js";
import type { Packages } from "./index.js";
import { createPlanSupersede } from "../internal/plan-supersede.js";
import { createPlanLifecycle } from "../internal/plan-lifecycle.js";
import { searchPackageSourceCandidates } from "./source-candidate-directory.js";
import { catalogueFeed } from "./catalogue-feed.js";
import { searchPublishedIntegrationSources } from "./published-integration-source.js";
import { sealPackageProjectionCommand, type PackageProjectionReceiptV1, type PackageProjectionSnapshotFileV1 } from "../internal/agents/package-projection.js";
import type { AgentAccess } from "../agent-access/index.js";
import { listPackageProjectionInPlace, listPackageProjectionIntents, listPackageProjectionReceipts, type PackageInstallationRowV1, type PackageProjectionIntentV1 } from "../internal/persistence/package-store.js";
import type { PackageExecutionHostV1 } from "../internal/host/package-execution-host-v1.js";
import { createPackagePrepare, heldAgents } from "./package-plan.js";
import { createPackageApply } from "./package-apply.js";

export interface PackageOwnerOptions { readonly database: DatabaseSync; readonly agentAccess: AgentAccess; readonly artifacts?: ArtifactStore; readonly now?: () => string; readonly executionHost?: Pick<PackageExecutionHostV1, "sync"> & Partial<Pick<PackageExecutionHostV1, "rehydrate">> }
/** An open plan: what was shown, the state it was made against and the source bytes it holds, if any. */
export interface PackagePlanRecord { readonly plan: ReadyPackagePlanV1; readonly planDigest: string; readonly madeAgainst: string | undefined; readonly snapshot?: readonly PackageProjectionSnapshotFileV1[] }
/** What the plan and apply halves of the Package owner share: its records, its plans and how it reads a copy. */
export interface PackageOwnerContext {
  readonly options: PackageOwnerOptions;
  readonly clock: () => string;
  readonly plans: ReturnType<typeof createPlanLifecycle<PackagePlanRecord, PackageResultV1, OwnerConfirmationV1>>;
  readonly closePlan: (planId: string) => void;
  readonly dropExpired: () => void;
  readonly supersede: ReturnType<typeof createPlanSupersede>;
  readonly inspectIntent: (installation: PackageInstallationRowV1, intent: PackageProjectionIntentV1, receipt: PackageProjectionReceiptV1, projectionRevision: NonNullable<ReturnType<typeof findPackageRevision>>) => ReturnType<AgentAccess["prepare"]>;
  readonly reinspect: (installation: PackageInstallationRowV1) => Promise<{ readonly looked: number; readonly changed: number }>;
  readonly projectionInPlace: (installationId: string) => readonly PackageProjectionReceiptV1[];
  /** The record of each copy Connect has in place now. */
  readonly copiesInPlace: (installationId: string) => readonly PackageProjectionIntentV1[];
  readonly settleRolledBackGeneration: (installation: PackageInstallationRowV1, intents: readonly PackageProjectionIntentV1[]) => "enabled" | "disabled" | "failed";
  /** Whether the change this row staged is an uninstall, which finishes with the Package gone rather than turned off. */
  readonly uninstalling: (installation: PackageInstallationRowV1, intents: readonly PackageProjectionIntentV1[]) => boolean;
  /** A digest of a Package's installation generation and the copies Connect has in place for it. A plan applies only while it is unchanged. */
  readonly stateOf: (packageId: string) => Promise<string | undefined>;
}
const now = (): string => new Date().toISOString();
const sourcePublisher = (source: PackageManifestV1["source"]): string | undefined => {
  const candidate = source.kind === "generated_descriptor" ? source.descriptor.source_repository : source.kind === "integrations_surface" ? source.domain : undefined;
  if (candidate === undefined) return undefined;
  try { const address = new URL(candidate); return `${address.host}${address.pathname.replace(/\/$/, "")}` || candidate; } catch { return candidate; }
};
const sourceSummary = (source: PackageManifestV1["source"]): PackageSourceSummaryV1 => ({
  kind: source.kind,
  locator: source.locator,
  ...(sourcePublisher(source) === undefined ? {} : { publisher: sourcePublisher(source) }),
  scope: source.kind === "local_directory" ? "local" : source.kind === "generated_descriptor" ? "generated" : source.kind === "external_descriptor" ? "external" : "published",
});
const contributionSummary = (contribution: PackageManifestV1["contributions"][number]): PackageContributionSummaryV1 => {
  if (contribution.kind === "skill") return { kind: contribution.kind, contributionId: contribution.contributionId, label: contribution.name, description: contribution.description, files: contribution.files };
  if (contribution.kind === "connection_recipe") return { kind: contribution.kind, contributionId: contribution.contributionId, label: contribution.label, files: [], protocol: contribution.protocol, source: contribution.source };
  if (contribution.kind === "engine_extension") return { kind: contribution.kind, contributionId: contribution.contributionId, label: contribution.contributionId, files: contribution.files, agentId: contribution.agentId, agentVersion: contribution.agentVersion };
  return { kind: contribution.kind, contributionId: contribution.contributionId, label: contribution.integrationId, files: contribution.admittedFiles, source: contribution.entryPoint };
};
const requirementSummary = (manifest: PackageManifestV1): readonly PackageRequirementSummaryV1[] => manifest.contributions.filter((entry): entry is PackageConnectionRecipeContributionV1 => entry.kind === "connection_recipe").map((entry) => ({ label: entry.label, protocol: entry.protocol, source: entry.source, selectionState: "waiting" }));

/** Owner-local Package implementation. Native writes are deliberately delegated to AgentAccess. */
export const createLocalPackages = (options: PackageOwnerOptions): Packages => {
  const clock = options.now ?? now;
  const plans = createPlanLifecycle<PackagePlanRecord, PackageResultV1, OwnerConfirmationV1>({ failed: (planId) => ({ schema: "PackageResultV1", status: "rejected", planId, reason: "apply_failed", detail: "Connect could not finish this change. Check the Package, then try again." }) });
  // A plan the owner never confirms leaves memory, files and all, once it is withdrawn or expires.
  // A late approval is told first whether its Package changed since, then that the plan expired.
  const closePlan = (planId: string): void => {
    const held = plans.plan(planId);
    if (held === undefined) return;
    // The kept answer holds scalars only, so the plan record and its files leave memory with the plan.
    const command = held.plan.command;
    const packageId = command.kind === "install" ? undefined : command.packageId;
    const madeAgainst = held.madeAgainst;
    plans.close(planId, async (ask): Promise<PackageResultV1> => {
      if (ask.decision === "approve" && packageId !== undefined && await stateOf(packageId) !== madeAgainst) return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
      return { schema: "PackageResultV1", status: "rejected", planId, reason: "plan_expired", ...supersede.withdrew(planId) ? { detail: "A newer plan for this Package replaced this one, so nothing changed. Plan again." } : {} };
    });
  };
  const dropExpired = (): void => { const atMs = Date.parse(clock()); for (const [planId, held] of plans.plans()) if (Date.parse(held.plan.expiresAt) <= atMs) closePlan(planId); };
  setInterval(dropExpired, 30_000).unref();
  const supersede = createPlanSupersede((planId) => { const held = plans.plan(planId); return held !== undefined && Date.parse(held.plan.expiresAt) > Date.parse(clock()); }, closePlan);
  const inspectionFor = (installation: PackageInstallationRowV1, intent: PackageProjectionIntentV1, receipt: PackageProjectionReceiptV1, projectionRevision: NonNullable<ReturnType<typeof findPackageRevision>>) => sealPackageProjectionCommand({ kind: "inspect_package_fragment", packageId: projectionRevision.manifest.packageId, packageRevision: projectionRevision.manifest.revision, installationId: installation.installationId, installationGeneration: installation.generation, attachmentId: intent.targetId, attachmentGeneration: receipt.attachmentGeneration, contributionId: intent.contributionId, manifest: projectionRevision.manifest, snapshotFiles: listPackageRevisionFiles(options.database, projectionRevision.manifest.packageId, projectionRevision.manifest.revision, intent.contributionId), desiredState: intent.desiredState === "present" ? "enabled" : "disabled", receipt, canonicalProjectionTarget: intent.canonicalTarget, consumerAttachmentGenerations: intent.consumerAttachmentGenerations, projectionIntentId: intent.effectIdentity });
  const inspectIntent = (...input: Parameters<typeof inspectionFor>) => options.agentAccess.prepare(inspectionFor(...input));
  /** After a refused change, record what each current copy holds, so a copy the owner edited shows as edited at once. */
  const reinspect = async (installation: PackageInstallationRowV1): Promise<{ readonly looked: number; readonly changed: number }> => {
    let looked = 0;
    let changed = 0;
    const receipts = listPackageProjectionReceipts(options.database, installation.installationId);
    // A refused change moves the generation on but leaves each copy with the intent that wrote it, so look at the copies in place.
    for (const intent of copiesInPlace(installation.installationId)) {
      const receipt = receipts.find((candidate) => candidate.attachmentId === intent.targetId && candidate.contributionId === intent.contributionId && candidate.canonicalTargetId === intent.canonicalTarget.canonicalTargetId);
      const projectionRevision = findPackageRevision(options.database, intent.packageId, intent.packageRevision);
      if (receipt === undefined || projectionRevision === undefined) continue;
      try {
        const inspected = await inspectIntent(installation, intent, receipt, projectionRevision);
        if (inspected.status !== "ready" || inspected.inspection === undefined) continue;
        looked += 1;
        if (inspected.inspection.state !== intent.inspectionState) changed += 1;
        updatePackageProjectionIntentInspection(options.database, { installationId: installation.installationId, targetId: intent.targetId, contributionId: intent.contributionId, canonicalTargetId: intent.canonicalTarget.canonicalTargetId }, inspected.inspection.state, clock());
      } catch { /* the next start inspects it again */ }
    }
    return { looked, changed };
  };
  const projectionInPlace = (installationId: string): readonly PackageProjectionReceiptV1[] => listPackageProjectionInPlace(options.database, installationId);
  const copiesInPlace = (installationId: string): readonly PackageProjectionIntentV1[] => {
    const intents = listPackageProjectionIntents(options.database, installationId);
    return projectionInPlace(installationId).flatMap((receipt) => intents.filter((candidate) => candidate.targetId === receipt.attachmentId && candidate.contributionId === receipt.contributionId && candidate.canonicalTarget.canonicalTargetId === receipt.canonicalTargetId).slice(0, 1));
  };
  /**
   * Every target of the change is back where it started, so the installation goes back too:
   * an update to the revision it started from, any other change to the state it had before.
   */
  const settleRolledBackGeneration = (installation: PackageInstallationRowV1, intents: readonly PackageProjectionIntentV1[]): "enabled" | "disabled" | "failed" => {
    const updatingGeneration = installation.currentRevision !== undefined && installation.currentRevision !== installation.revision;
    // A Package turned on before Connect kept target choices goes back to the harnesses this change was for, not to every one.
    const changed = intents.filter((intent) => intent.installationGeneration === installation.generation);
    if (changed.length > 0 && findPackageTargetChoice(options.database, installation.installationId) === undefined) recordPackageTargetChoice(options.database, installation.installationId, heldAgents(changed), clock());
    // An update goes back to the state its predecessor had, which is the one it staged.
    if (updatingGeneration) {
      settlePackageInstallationRollback(options.database, installation.installationId, installation.desiredState, clock(), installation.generation);
      return installation.desiredState;
    }
    // The staged change kept the state and trust it found, and those are put back.
    const restored = restorePackageInstallationPredecessor(options.database, installation.installationId, installation.generation, clock());
    if (restored !== undefined) return restored;
    // A row staged before Connect kept that state: only a change from enabled removes a target or rewrites a copy Connect already holds.
    const lifecycleState = changed.some((intent) => intent.desiredState === "absent" || intent.preimageState === "present") ? "enabled" : "disabled";
    movePackageInstallation(options.database, "rollback", installation.installationId, lifecycleState, installation.revision, clock(), lifecycleState);
    return lifecycleState;
  };
  const uninstalling = (installation: PackageInstallationRowV1, intents: readonly PackageProjectionIntentV1[]): boolean => {
    const operation = findPackageStagedOperation(options.database, installation.installationId);
    // A row staged before Connect kept its change: only an uninstall kept the wish to be on while it took every copy out.
    return operation === "uninstall" || (operation === undefined && installation.desiredState === "enabled" && intents.length > 0 && intents.every((intent) => intent.desiredState === "absent"));
  };
  // What a plan was made against: the installation and each copy in place, with whether the owner has edited it, looked at now.
  const stateOf = async (packageId: string): Promise<string | undefined> => {
    const installation = listPackageInstallations(options.database).find((row) => row.packageId === packageId && row.lifecycleState !== "uninstalled");
    if (installation === undefined) return undefined;
    if (installation.lifecycleState === "enabled" || installation.lifecycleState === "disabled") await reinspect(installation);
    const copies = copiesInPlace(installation.installationId).map((intent) => [intent.targetId, intent.contributionId, intent.canonicalTarget.canonicalTargetId, intent.packageRevision, intent.installationGeneration, intent.inspectionState].join("\u0000")).sort();
    return createHash("sha256").update(JSON.stringify([installation.installationId, installation.generation, installation.revision, copies])).digest("hex");
  };
  const ctx: PackageOwnerContext = { options, clock, plans, closePlan, dropExpired, supersede, inspectIntent, reinspect, projectionInPlace, copiesInPlace, settleRolledBackGeneration, uninstalling, stateOf };
  // A Package change made while written copies are still being looked at waits for that look.
  let reconciled: Promise<void> = Promise.resolve();
  const afterReconcile = <A extends unknown[], R>(work: (...input: A) => Promise<R>) => async (...input: A): Promise<R> => { await reconciled.catch(() => undefined); return work(...input); };
  const prepare = afterReconcile(createPackagePrepare(ctx));
  const apply = afterReconcile(createPackageApply(ctx));
  const snapshot = async (): Promise<PackageSnapshotV1> => ({
    schema: "PackageSnapshotV1",
    packages: listPackageInstallations(options.database).map((row): PackageSummaryV1 => {
      const revision = findPackageRevision(options.database, row.packageId, row.revision);
      const recipeRefs = row.lifecycleState === "enabled" ? revision?.manifest.contributions.filter((contribution): contribution is PackageConnectionRecipeContributionV1 => contribution.kind === "connection_recipe").map((contribution): PackageRecipeRefV1 => ({ packageId: row.packageId, revision: row.revision, contributionId: contribution.contributionId, label: contribution.label, protocol: contribution.protocol })) : undefined;
      const manifest = revision?.manifest;
      const summary: PackageSummaryV1 = {
        packageId: row.packageId,
        revision: row.revision,
        label: manifest?.label ?? row.packageId,
        rootSha256: revision?.rootSha256 ?? "0".repeat(64),
        desiredState: row.desiredState,
        lifecycleState: row.lifecycleState,
        ...(manifest === undefined ? {} : {
          source: sourceSummary(manifest.source),
          ...(sourcePublisher(manifest.source) === undefined ? {} : { publisher: sourcePublisher(manifest.source) }),
          license: manifest.license,
          ...(manifest.sourceDigest === undefined ? {} : { sourceDigest: manifest.sourceDigest }),
          ...(manifest.contributions.length === 0 ? {} : { contributions: manifest.contributions.map(contributionSummary) }),
          ...(requirementSummary(manifest).length === 0 ? {} : { requiredConnections: requirementSummary(manifest) }),
          ...(manifest.unsupported === undefined || manifest.unsupported.length === 0 ? {} : { unsupported: manifest.unsupported }),
          ...(manifest.source.kind !== "generated_descriptor" || catalogueFeed()?.revoked.get(manifest.source.capabilityId) === undefined ? {} : { withdrawn: catalogueFeed()!.revoked.get(manifest.source.capabilityId)! }),
        }),
        lifecycle: {
          generation: row.generation,
          ...(row.currentRevision === undefined ? {} : { currentRevision: row.currentRevision }),
          recovery: row.lifecycleState === "recovery_required" ? "required" : "none",
          update: row.lifecycleState === "updating" ? "in_progress" : "none",
        },
      };
      return recipeRefs === undefined || recipeRefs.length === 0 ? summary : { ...summary, recipeRefs };
    }),
  });
  const resolveRecipe = (reference: PackageRecipeIdentityV1): PackageConnectionRecipeContributionV1 | undefined => {
    const installation = listPackageInstallations(options.database).find((row) => row.packageId === reference.packageId && row.revision === reference.revision && row.lifecycleState === "enabled");
    if (installation === undefined) return undefined;
    const revision = findPackageRevision(options.database, reference.packageId, reference.revision);
    const contribution = revision?.manifest.contributions.find((entry): entry is PackageConnectionRecipeContributionV1 => entry.kind === "connection_recipe" && entry.contributionId === reference.contributionId);
    if (contribution === undefined) return undefined;
    return contribution;
  };
  /** Nothing changed on disk, so the row goes back to what it was: an update to the revision it started from, any other change to the state it found. */
  const goBack = (installation: PackageInstallationRowV1, revision: NonNullable<ReturnType<typeof findPackageRevision>>): void => {
    try {
      if (installation.lifecycleState === "updating" && installation.currentRevision !== undefined) settlePackageInstallationRollback(options.database, installation.installationId, installation.desiredState === "enabled" ? "enabled" : "disabled", clock(), installation.generation, installation.desiredState);
      else if (restorePackageInstallationPredecessor(options.database, installation.installationId, installation.generation, clock()) === undefined) {
        // A first install has nothing to go back to. A Skill without its copies failed; any other Package settles as asked, on only once its tool is trusted.
        const hasProjection = revision.manifest.contributions.some((entry) => entry.kind === "skill" || entry.kind === "engine_extension");
        const trusted = !revision.manifest.contributions.some((entry) => entry.kind === "executable_integration") || findPackageInstallationTrust(options.database, installation.installationId) !== undefined;
        movePackageInstallation(options.database, "restart", installation.installationId, hasProjection ? "failed" : installation.desiredState === "enabled" && trusted ? "enabled" : "disabled", installation.revision, clock());
      }
    } catch { /* preserve the durable staged row for a later recovery attempt */ }
  };
  const recordedChange = (installation: PackageInstallationRowV1) => {
    const revision = findPackageRevision(options.database, installation.packageId, installation.revision);
    // An uninstalled row is finished: it stays only as the record of its copies taken out.
    if (revision === undefined || installation.lifecycleState === "uninstalled") return undefined;
    const receipts = listPackageProjectionReceipts(options.database, installation.installationId).filter((receipt) => receipt.installationGeneration === installation.generation);
    // An earlier generation's settled target is not part of the change this row records.
    const intents = listPackageProjectionIntents(options.database, installation.installationId).filter((intent) => intent.installationGeneration === installation.generation);
    const inFlight = installation.lifecycleState === "staged" || installation.lifecycleState === "applying" || installation.lifecycleState === "updating";
    return { revision, receipts, intents, inFlight };
  };
  // A change can stop after it is recorded and before any copy is, for every kind of Package. No harness holds anything of it, so it goes back at once.
  const goBackUnwritten = (): void => {
    for (const installation of listPackageInstallations(options.database)) {
      const change = recordedChange(installation);
      if (change !== undefined && change.intents.length === 0 && change.inFlight) goBack(installation, change.revision);
    }
  };
  const inspectWritten = async (): Promise<void> => {
    for (const installation of listPackageInstallations(options.database)) {
      const change = recordedChange(installation);
      if (change === undefined || change.intents.length === 0) continue;
      const { revision, receipts, intents, inFlight } = change;
      let inspectedAll = true;
      let settledAll = true;
      let rolledBackCount = 0;
      for (const intent of intents) {
        const receipt = receipts.find((candidate) => candidate.attachmentId === intent.targetId && candidate.contributionId === intent.contributionId && candidate.canonicalTargetId === intent.canonicalTarget.canonicalTargetId);
        if (receipt === undefined) { inspectedAll = false; settledAll = false; continue; }
        const projectionRevision = findPackageRevision(options.database, intent.packageId, intent.packageRevision);
        if (projectionRevision === undefined) { inspectedAll = false; settledAll = false; continue; }
        const inspectionCommand = inspectionFor(installation, intent, receipt, projectionRevision);
        let inspectionPlan: Awaited<ReturnType<typeof options.agentAccess.prepare>>;
        try { inspectionPlan = await options.agentAccess.prepare(inspectionCommand); } catch { inspectedAll = false; settledAll = false; continue; }
        if (inspectionPlan.status !== "ready" || inspectionPlan.inspection === undefined) { inspectedAll = false; settledAll = false; continue; }
        updatePackageProjectionIntentInspection(options.database, { installationId: intent.installationId, targetId: intent.targetId, contributionId: intent.contributionId, canonicalTargetId: intent.canonicalTarget.canonicalTargetId }, inspectionPlan.inspection.state, clock());
        // A settled rollback still holds the exact preimage. Recovery accepts
        // that same proof, and it already wrote the state the owner sees.
        const rolledBack = receipt.status === "rolled_back" && inspectionPlan.inspection.state === "not_applied";
        if (rolledBack) rolledBackCount += 1;
        // A copy Connect finished writing and the owner then edited is settled too: it stays marked edited for the owner to keep or replace.
        const editedAfterWrite = receipt.status === "applied" && inspectionPlan.inspection.state === "conflict";
        settledAll = settledAll && (inspectionPlan.inspection.state === "settled_exact" || rolledBack || editedAfterWrite);
      }
      if (!inspectedAll) continue;
      // Every target rolled back. A row already settled shows that; a change
      // still in flight goes back as if no copy was written, and a row
      // waiting for recovery goes back the way the owner's rollback would.
      if (settledAll && rolledBackCount === intents.length) {
        if (inFlight) goBack(installation, revision);
        else if (installation.lifecycleState === "recovery_required") {
          try { settleRolledBackGeneration(installation, intents); } catch { /* keep the row waiting for the owner's recovery */ }
        }
        continue;
      }
      // An unfinished update keeps its old revision as the anchor recovery rolls
      // back to. Some targets rolled back and others on the new revision is not
      // finished either: only every target settled on it records the new revision.
      if (!settledAll || rolledBackCount > 0) movePackageInstallation(options.database, "hold", installation.installationId, "recovery_required", installation.currentRevision ?? installation.revision, clock());
      // A settled row already says what the owner chose: copies that settled exactly do not turn an off Package back on.
      // An uninstall that took every copy out is finished as the change itself would have finished it.
      else if (installation.lifecycleState !== "enabled" && installation.lifecycleState !== "disabled") movePackageInstallation(options.database, "restart", installation.installationId, uninstalling(installation, intents) ? "uninstalled" : intents.some((intent) => intent.desiredState === "present") ? "enabled" : "disabled", installation.revision, clock());
    }
  };
  // Looking at a written copy needs its harness's version answer, so it waits for `after`.
  const reconcile = (after: Promise<unknown> = Promise.resolve()): Promise<void> => {
    goBackUnwritten();
    reconciled = after.then(inspectWritten, inspectWritten);
    return reconciled;
  };
  const lookOnce = async (): Promise<SkillCopiesInspectionV1> => {
    let looked = 0;
    let changed = 0;
    for (const installation of listPackageInstallations(options.database)) {
      if ((installation.lifecycleState !== "enabled" && installation.lifecycleState !== "disabled") || copiesInPlace(installation.installationId).length === 0) continue;
      const look = await reinspect(installation);
      looked += look.looked;
      changed += look.changed;
    }
    return { schema: "SkillCopiesInspectionV1", looked, changed, lookedAt: clock() };
  };
  // ponytail: one look at a time, its answer reused for two seconds after it ends, so a page that opens twice reads the folders once.
  let looking: Promise<SkillCopiesInspectionV1> | undefined;
  const inspectCopies = (): Promise<SkillCopiesInspectionV1> => looking ??= afterReconcile(lookOnce)().finally(() => { setTimeout(() => { looking = undefined; }, 2_000).unref(); });
  return { snapshot, searchSources: async (query) => query.source === "executor" ? searchPackageSourceCandidates(query) : searchPublishedIntegrationSources(query), prepare, apply, resolveRecipe, reconcile, inspectCopies };
};
