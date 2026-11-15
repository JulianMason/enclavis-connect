import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { ArtifactStore } from "../internal/artifacts/local-owner.js";
import { BoundedFileRefusal, containedFilePath } from "../internal/bounded-files.js";
import { canonicalJson } from "../internal/canonical-json.js";
import { validateOwnerConfirmation } from "../contracts/validation.js";
import type { OwnerConfirmationV1, PackageCommandV1, PackageConnectionRecipeContributionV1, PackageContributionSummaryV1, PackageExecutableIntegrationContributionV1, PackageManifestV1, PackagePlanV1, PackageProjectionTargetV1, PackageRecipeIdentityV1, PackageRecipeRefV1, PackageRecoveryChoiceV1, PackageRequirementSummaryV1, PackageResultV1, PackageSnapshotV1, PackageSourceInputV1, PackageSourceSummaryV1, PackageSummaryV1, ReadyPackagePlanV1, RejectedPackagePlanV1 } from "../contracts/types.js";
import { bindPackageInstallationTrust, canonicalPackageTrustDocument, deleteDisabledPackage, findPackageInstallationTrust, findPackageRevision, insertPackageRevision, insertPackageRevisionFiles, listPackageInstallations, listPackageRevisionFiles, markPackageInstallationUpdating, nextPackageInstallationGeneration, nextPackageRevision, settlePackageInstallationRollback, stagePackageInstallation, stagePackageInstallationTransition, setPackageInstallationState, updatePackageProjectionIntentInspection, upsertPackageProjectionIntent } from "../internal/persistence/package-store.js";
import { hasBoundExecutableToolConnection } from "../internal/persistence/tool-connection-store.js";
import type { Packages } from "./index.js";
import { createPlanSupersede } from "../internal/plan-supersede.js";
import { createPlanTombstones } from "../internal/plan-tombstones.js";
import { normalizeSkillDirectory } from "./skill-normalizer.js";
import { normalizePackageSourceCandidate } from "./package-source-candidate-normalizer.js";
import { normalizeClaudePluginDirectory } from "./claude-plugin-normalizer.js";
import { normalizeCodexPluginDirectory } from "./codex-plugin-normalizer.js";
import { admitExternalPackageDescriptor, type AdmittedExternalPackageV1 } from "./external-descriptor-normalizer.js";
import { resolvePackageSourceCandidate, searchPackageSourceCandidates } from "./source-candidate-directory.js";
import { normalizePublishedIntegrationSource, PublishedIntegrationSourceChangedError, searchPublishedIntegrationSources } from "./published-integration-source.js";
import { PackageProjectionRefusal, sealPackageAuthorization, sealPackageProjectionCommand, type PackageProjectionReceiptV1, type PackageProjectionSnapshotFileV1 } from "../internal/agents/package-projection.js";
import type { AgentAccess } from "../agent-access/index.js";
import { listPackageProjectionIntents, listPackageProjectionReceipts, settlePackageProjectionReceipt, stagePackageProjectionReceipt, type PackageInstallationRowV1, type PackageProjectionIntentV1 } from "../internal/persistence/package-store.js";
import type { PackageExecutionHostV1 } from "../internal/host/package-execution-host-v1.js";

const digest = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");
const now = (): string => new Date().toISOString();
const rejected = (planId: string, reason: RejectedPackagePlanV1["reason"], detail?: string): PackagePlanV1 => { const plan: RejectedPackagePlanV1 = { schema: "PackagePlanV1", planId, status: "rejected", reason }; return detail === undefined ? plan : { ...plan, detail }; };
/** A failed apply always says what stopped it and what to do next. */
const applyFailed = (planId: string, detail: string): PackageResultV1 => ({ schema: "PackageResultV1", status: "rejected", planId, reason: "apply_failed", detail });
const sourceRefused = (planId: string, cause: unknown): PackagePlanV1 => cause instanceof PublishedIntegrationSourceChangedError ? rejected(planId, "source_changed") : rejected(planId, "invalid_command", cause instanceof BoundedFileRefusal ? cause.message : undefined);
const leftoverDetail = (paths: readonly string[] | undefined): string | undefined => paths === undefined || paths.length === 0 ? undefined : `Connect left ${paths.join(", ")} in place, because what is inside does not match what Connect wrote. Look inside, move any file you want to keep somewhere else, delete ${paths.length === 1 ? "it" : "them"}, then recover again.`;
const canonicalProjectionTargets = (targets: readonly PackageProjectionTargetV1[]): readonly PackageProjectionTargetV1[] => Object.freeze([...targets].map((target) => Object.freeze({ ...target, consumerAttachmentGenerations: Object.freeze([...target.consumerAttachmentGenerations].sort((left, right) => left.attachmentId.localeCompare(right.attachmentId) || left.generation - right.generation)) })).sort((left, right) => left.contributionId.localeCompare(right.contributionId) || left.attachmentId.localeCompare(right.attachmentId) || left.attachmentGeneration - right.attachmentGeneration));
/** Which other harnesses will see a Skill because they read a folder it is written to, not counting harnesses that get their own copy. */
const skillAlsoSeenNotes = (targets: readonly PackageProjectionTargetV1[]): readonly string[] => {
  const written = new Set(targets.flatMap((target) => [target.attachmentId, ...target.consumerAttachmentGenerations.map((consumer) => consumer.attachmentId)]));
  const names = new Set(targets.flatMap((target) => target.alsoSeenBy ?? []).filter((reader) => !written.has(reader.agentId)).map((reader) => reader.displayName));
  return [...names].map((name) => `${name} will also see this Skill, because it reads the folder Connect writes it to.`);
};
interface ResolvedPackageSourceV1 { readonly manifest: PackageManifestV1; readonly snapshotRootPath?: string; readonly admittedExternal?: AdmittedExternalPackageV1 }
const executableTrust = (manifest: PackageManifestV1, rootArtifactId: string, at: string) => {
  const contribution = manifest.contributions.find((entry) => entry.kind === "executable_integration");
  if (contribution === undefined) return undefined;
  const grant = {
    schema: "PackageTrustGrantV1" as const, packageId: manifest.packageId, packageRevision: manifest.revision, rootArtifactId,
    contentSha256: manifest.rootSha256, dependencyLockSha256: contribution.dependencyLockDigest, sbomSha256: contribution.sbomDigest,
    grantDigest: "", entryPoint: contribution.entryPoint, runtimeIdentity: `${contribution.runtime.kind}@${contribution.runtime.version}`,
    allowedHosts: contribution.allowedHosts, filesystemNeeds: contribution.filesystem, storageNeeds: contribution.storage,
    credentialFields: contribution.credentialFields, rawSecretFields: contribution.rawSecretFields, oauthCallback: contribution.oauthCallback,
    mode: "trusted_local" as const, approvedAt: at, integrationId: contribution.integrationId, manifestSha256: contribution.manifestDigest,
    admittedTreeSha256: contribution.admittedTreeDigest, bundleSha256: contribution.bundleDigest, contractSha256: contribution.contractDigest,
    compatibilitySha256: contribution.compatibilityDigest, operations: contribution.operations,
  };
  const canonical = canonicalPackageTrustDocument(grant);
  return { grant: canonical.grant, documentJson: canonical.documentJson, digest: canonical.digest, createdAt: at };
};
const hasReferencedExecutableConnection = (database: DatabaseSync, installation: { readonly installationId: string; readonly packageId: string; readonly revision: number }): boolean => {
  const trust = findPackageInstallationTrust(database, installation.installationId);
  return trust !== undefined && hasBoundExecutableToolConnection(database, { packageId: installation.packageId, packageRevision: installation.revision, trustGrantDigest: trust.grant.grantDigest });
};
const sourcePublisher = (source: PackageManifestV1["source"]): string | undefined => {
  const candidate = source.kind === "generated_descriptor" ? source.descriptor.source_repository : source.kind === "integrations_surface" ? source.domain : undefined;
  if (candidate === undefined) return undefined;
  try { return new URL(candidate).host || candidate; } catch { return candidate; }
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
const resolveSource = async (source: PackageSourceInputV1, metadata: { readonly packageId?: string; readonly label: string; readonly license: string }): Promise<ResolvedPackageSourceV1> => {
  if (source.kind === "generated_descriptor") return { manifest: normalizePackageSourceCandidate(resolvePackageSourceCandidate(source.capabilityId)) };
  if (source.kind === "integrations_surface") return { manifest: await normalizePublishedIntegrationSource(source) };
  if (source.kind === "claude_plugin_directory") {
    const resolved = normalizeClaudePluginDirectory(source);
    return { manifest: resolved.manifest, snapshotRootPath: resolved.snapshotRootPath };
  }
  if (source.kind === "codex_plugin_directory") { const resolved = normalizeCodexPluginDirectory(source); if (!("rootPath" in resolved.manifest.source)) throw new Error("missing Codex Package source root"); return { manifest: resolved.manifest, snapshotRootPath: resolved.manifest.source.rootPath }; }
  if (source.kind === "external_descriptor") {
    const admitted = await admitExternalPackageDescriptor(source, { packageId: metadata.packageId, label: metadata.label, license: metadata.license });
    const manifest = admitted.manifest;
    if (manifest.source.kind !== "external_descriptor") throw new Error("missing external Package source");
    return { manifest, snapshotRootPath: manifest.source.rootPath, admittedExternal: admitted };
  }
  return { manifest: normalizeSkillDirectory({ rootPath: source.rootPath, locator: source.locator, packageId: metadata.packageId, label: metadata.label, license: metadata.license }), snapshotRootPath: source.rootPath };
};

/** Owner-local Package implementation. Native writes are deliberately delegated to AgentAccess. */
export const createLocalPackages = (options: { readonly database: DatabaseSync; readonly agentAccess: AgentAccess; readonly artifacts?: ArtifactStore; readonly now?: () => string; readonly executionHost?: Pick<PackageExecutionHostV1, "sync"> & Partial<Pick<PackageExecutionHostV1, "rehydrate">> }): Packages => {
  const clock = options.now ?? now;
  const pending = new Map<string, ReadyPackagePlanV1>();
  const pendingSnapshots = new Map<string, readonly PackageProjectionSnapshotFileV1[]>();
  // A plan the owner never confirms leaves memory, files and all, once it is withdrawn or expires.
  // Only its id stays a while, so a late confirmation is still told the plan expired.
  const closedPlans = createPlanTombstones<true>();
  const closePlan = (planId: string): void => { if (pending.delete(planId)) closedPlans.set(planId, true); pendingSnapshots.delete(planId); };
  const dropExpired = (): void => { const atMs = Date.parse(clock()); for (const [planId, plan] of pending) if (Date.parse(plan.expiresAt) <= atMs) closePlan(planId); };
  setInterval(dropExpired, 30_000).unref();
  const supersede = createPlanSupersede((planId) => { const plan = pending.get(planId); return plan !== undefined && Date.parse(plan.expiresAt) > Date.parse(clock()); }, closePlan);
  const inspectionFor = (installation: PackageInstallationRowV1, intent: PackageProjectionIntentV1, receipt: PackageProjectionReceiptV1, projectionRevision: NonNullable<ReturnType<typeof findPackageRevision>>) => sealPackageProjectionCommand({ kind: "inspect_package_fragment", packageId: projectionRevision.manifest.packageId, packageRevision: projectionRevision.manifest.revision, installationId: installation.installationId, installationGeneration: installation.generation, attachmentId: intent.targetId, attachmentGeneration: receipt.attachmentGeneration, contributionId: intent.contributionId, manifest: projectionRevision.manifest, snapshotFiles: listPackageRevisionFiles(options.database, projectionRevision.manifest.packageId, projectionRevision.manifest.revision, intent.contributionId), desiredState: intent.desiredState === "present" ? "enabled" : "disabled", receipt, canonicalProjectionTarget: intent.canonicalTarget, consumerAttachmentGenerations: intent.consumerAttachmentGenerations, projectionIntentId: intent.effectIdentity });
  const inspectIntent = (...input: Parameters<typeof inspectionFor>) => options.agentAccess.prepare(inspectionFor(...input));
  /** After a refused change, record what each current copy holds, so a copy the owner edited shows as edited at once. */
  const reinspect = async (installation: PackageInstallationRowV1): Promise<void> => {
    const receipts = listPackageProjectionReceipts(options.database, installation.installationId);
    for (const intent of listPackageProjectionIntents(options.database, installation.installationId).filter((row) => row.installationGeneration === installation.generation)) {
      const receipt = receipts.find((candidate) => candidate.attachmentId === intent.targetId && candidate.contributionId === intent.contributionId);
      const projectionRevision = findPackageRevision(options.database, intent.packageId, intent.packageRevision);
      if (receipt === undefined || projectionRevision === undefined) continue;
      try {
        const inspected = await inspectIntent(installation, intent, receipt, projectionRevision);
        if (inspected.status === "ready" && inspected.inspection !== undefined) updatePackageProjectionIntentInspection(options.database, { installationId: installation.installationId, targetId: intent.targetId, contributionId: intent.contributionId }, inspected.inspection.state, clock());
      } catch { /* the next start inspects it again */ }
    }
  };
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
  const prepare = async (command: PackageCommandV1, session: string | undefined): Promise<PackagePlanV1> => {
    dropExpired();
    const holdNewest = supersede.claim();
    const planId = randomUUID();
    let manifest: PackageManifestV1;
    if (command.kind === "install") {
      try {
        manifest = (await resolveSource(command.source, { label: command.label, license: command.license })).manifest;
      } catch (cause) {
        return sourceRefused(planId, cause);
      }
    } else if (command.kind === "update") {
      const installation = listPackageInstallations(options.database).find((row) => row.packageId === command.packageId && row.revision === command.revision && (row.lifecycleState === "enabled" || row.lifecycleState === "disabled"));
      if (installation === undefined || findPackageRevision(options.database, command.packageId, command.revision) === undefined) return rejected(planId, "conflict");
      try {
        manifest = (await resolveSource(command.source, { packageId: command.packageId, label: command.label, license: command.license })).manifest;
      } catch (cause) {
        return sourceRefused(planId, cause);
      }
    } else {
      const installation = listPackageInstallations(options.database).find((row) => row.packageId === command.packageId && row.revision === command.revision && row.lifecycleState !== "uninstalled");
      const revision = findPackageRevision(options.database, command.packageId, command.revision);
      if (installation === undefined || revision === undefined) return rejected(planId, "conflict");
      if (command.kind === "recover") {
        if (installation.lifecycleState !== "recovery_required") return rejected(planId, "conflict");
        const receipts = listPackageProjectionReceipts(options.database, installation.installationId);
        const intents = listPackageProjectionIntents(options.database, installation.installationId);
        if (intents.length === 0 || receipts.length !== intents.length) return rejected(planId, "conflict");
        for (const intent of intents) {
          const receipt = receipts.find((candidate) => candidate.attachmentId === intent.targetId && candidate.contributionId === intent.contributionId);
          if (receipt === undefined) return rejected(planId, "conflict");
          const projectionRevision = findPackageRevision(options.database, intent.packageId, intent.packageRevision);
          if (projectionRevision === undefined) return rejected(planId, "conflict");
          const inspection = await inspectIntent(installation, intent, receipt, projectionRevision);
          if (inspection.status !== "ready" || inspection.inspection === undefined || inspection.inspection.state === "conflict") return rejected(planId, "conflict", leftoverDetail(inspection.status === "ready" ? inspection.inspection?.leftoverPaths : undefined));
        }
        manifest = revision.manifest;
        const recoveryChoices: readonly PackageRecoveryChoiceV1[] = ["complete_original_generation", "rollback_original_generation"];
        const recoveryPlan: ReadyPackagePlanV1 = { schema: "PackagePlanV1", planId, status: "ready", command, manifest: Object.freeze({ ...manifest }), planDigest: digest(canonicalJson({ command, manifest }) ?? ""), expiresAt: new Date(Date.parse(clock()) + 5 * 60_000).toISOString(), recoveryChoices };
        pending.set(planId, recoveryPlan);
        holdNewest(session, [manifest.packageId], planId);
        return recoveryPlan;
      }
      if (command.kind === "enable" && installation.lifecycleState !== "disabled" && installation.lifecycleState !== "failed") return rejected(planId, "conflict");
      if (command.kind === "disable" && installation.lifecycleState !== "enabled") return rejected(planId, "conflict");
      if (command.kind === "uninstall" && installation.lifecycleState !== "enabled" && installation.lifecycleState !== "disabled" && installation.lifecycleState !== "failed") return rejected(planId, "conflict");
      if (command.kind === "retarget" && installation.lifecycleState !== "enabled") return rejected(planId, "conflict");
      // A retarget moves the Package off another target. When the new target already reads every copy, there is nothing to move.
      if (command.kind === "retarget") {
        const intents = listPackageProjectionIntents(options.database, installation.installationId);
        const readByTarget = (receipt: PackageProjectionReceiptV1) => receipt.attachmentId === command.targetAttachmentId || intents.some((intent) => intent.targetId === receipt.attachmentId && intent.contributionId === receipt.contributionId && intent.consumerAttachmentGenerations.some((consumer) => consumer.attachmentId === command.targetAttachmentId));
        if (projectionInPlace(installation.installationId).every(readByTarget)) return rejected(planId, "conflict");
      }
      manifest = revision.manifest;
    }
    const revision = command.kind === "install" || command.kind === "update" ? nextPackageRevision(options.database, manifest.packageId) : manifest.revision;
    // Revision is part of immutable Package identity. Recompute the root over
    // the exact revision that will be persisted and later bound to trust.
    const frozenManifest = Object.freeze({ ...manifest, revision, rootSha256: digest(canonicalJson({ ...manifest, revision, rootSha256: undefined }) ?? "") });
    const projectableContributions = frozenManifest.contributions.filter((entry) => entry.kind === "skill" || entry.kind === "engine_extension");
    const installation = command.kind === "update" ? listPackageInstallations(options.database).find((row) => row.packageId === command.packageId && row.revision === command.revision) : undefined;
    const enabledProjection = command.kind === "install" ? command.desiredState === "enabled" : command.kind === "update" ? installation?.desiredState === "enabled" : command.kind === "enable" || command.kind === "retarget";
    let projectionTargets: readonly PackageProjectionTargetV1[] | undefined;
    if (enabledProjection && projectableContributions.length > 0) {
      if (options.agentAccess.packageProjectionTargets === undefined) return rejected(planId, "conflict");
      try {
        const targetSets = await Promise.all(projectableContributions.map(async (contribution) => {
          const targets = await options.agentAccess.packageProjectionTargets!(frozenManifest, contribution.contributionId);
          const selected = command.kind === "retarget" ? targets.filter((target) => target.attachmentId === command.targetAttachmentId || target.consumerAttachmentGenerations.some((consumer) => consumer.attachmentId === command.targetAttachmentId)) : targets;
          if (selected.length === 0) throw new Error("Package projection has no eligible target");
          return selected.map((target): PackageProjectionTargetV1 => ({ contributionId: contribution.contributionId, ...target }));
        }));
        projectionTargets = canonicalProjectionTargets(targetSets.flat());
      } catch {
        return rejected(planId, "conflict");
      }
    }
    const planDigest = digest(canonicalJson({ command, manifest: frozenManifest, projectionTargets }) ?? "");
    const planBase: ReadyPackagePlanV1 = { schema: "PackagePlanV1", planId, status: "ready", command, manifest: frozenManifest, planDigest, expiresAt: new Date(Date.parse(clock()) + 5 * 60_000).toISOString() };
    const notes = skillAlsoSeenNotes(projectionTargets ?? []);
    const plan: ReadyPackagePlanV1 = projectionTargets === undefined ? planBase : { ...planBase, projectionTargets, ...notes.length === 0 ? {} : { notes } };
    pending.set(planId, plan);
    if ((command.kind === "install" || command.kind === "update") && (command.source.kind === "local_directory" || command.source.kind === "claude_plugin_directory" || command.source.kind === "codex_plugin_directory" || command.source.kind === "external_descriptor")) {
      try {
        const contributions = manifest.contributions.filter((entry) => entry.kind === "skill" || entry.kind === "engine_extension");
        const executableContributions = manifest.contributions.filter((entry): entry is PackageExecutableIntegrationContributionV1 => entry.kind === "executable_integration");
        if (contributions.length === 0 && executableContributions.length === 0) throw new Error("missing Package contribution");
        if (manifest.source.kind !== "local_directory" && manifest.source.kind !== "external_descriptor") throw new Error("missing filesystem Package source");
        const sourceRootPath = manifest.source.rootPath;
        const resolved = await resolveSource(command.source, { packageId: command.kind === "update" ? command.packageId : undefined, label: command.label, license: command.license });
        const projectedSnapshots = contributions.flatMap((contribution) => contribution.files.map((file) => {
          const sourceRelativePath = file.sourcePath ?? file.path;
          const sourcePath = containedFilePath(sourceRootPath, sourceRelativePath);
          const sourceStat = lstatSync(sourcePath);
          if (!sourceStat.isFile() || sourceStat.size !== file.size) throw new Error("source changed");
          const bytes = readFileSync(sourcePath);
          if (digest(bytes) !== file.sha256 || bytes.byteLength !== file.size || ((sourceStat.mode & 0o111) !== 0) !== file.executable) throw new Error("source changed");
          return { contributionId: contribution.contributionId, path: file.path, bytes, sha256: file.sha256, size: file.size, executable: file.executable === true };
        }));
        const executableSnapshots = executableContributions.flatMap((contribution) => {
          const root = resolved.admittedExternal?.executableRoots.get(contribution.contributionId);
          if (root === undefined) throw new Error("missing admitted executable root");
          const manifestBytes = readFileSync(containedFilePath(root, "manifest.json"));
          if (digest(manifestBytes) !== contribution.manifestDigest) throw new Error("admitted executable manifest changed");
          return [{ contributionId: contribution.contributionId, path: "manifest.json", bytes: manifestBytes, sha256: contribution.manifestDigest, size: manifestBytes.byteLength, executable: false }, ...contribution.admittedFiles.map((file) => {
            const sourcePath = containedFilePath(root, file.path);
            const sourceStat = lstatSync(sourcePath);
            if (!sourceStat.isFile() || sourceStat.size !== file.size) throw new Error("admitted executable source changed");
            const bytes = readFileSync(sourcePath);
            if (!sourceStat.isFile() || sourceStat.isSymbolicLink() || digest(bytes) !== file.sha256 || bytes.byteLength !== file.size || ((sourceStat.mode & 0o111) !== 0) !== file.executable) throw new Error("admitted executable source changed");
            return { contributionId: contribution.contributionId, path: file.path, bytes, sha256: file.sha256, size: file.size, executable: file.executable };
          })];
        });
        pendingSnapshots.set(planId, [...projectedSnapshots, ...executableSnapshots]);
      } catch {
        pending.delete(planId);
        return rejected(planId, "source_changed");
      }
    }
    holdNewest(session, [manifest.packageId], planId);
    return plan;
  };
  // A settled rollback put back what was there before it, so an earlier revision it put back is the projection in place.
  const projectionInPlace = (installationId: string): readonly PackageProjectionReceiptV1[] => {
    const intents = listPackageProjectionIntents(options.database, installationId);
    return listPackageProjectionReceipts(options.database, installationId).filter((receipt) => receipt.status === "applied" || (receipt.status === "rolled_back" && intents.find((intent) => intent.targetId === receipt.attachmentId && intent.contributionId === receipt.contributionId)?.preimageState === "present"));
  };
  /**
   * Every target of the change is back where it started, so the installation goes back too:
   * an update to the revision it started from, any other change to the state it had before.
   */
  const settleRolledBackGeneration = (installation: PackageInstallationRowV1, intents: readonly PackageProjectionIntentV1[]): "enabled" | "disabled" => {
    const updatingGeneration = installation.currentRevision !== undefined && installation.currentRevision !== installation.revision;
    // Only a change from enabled removes a target: a disable or uninstall removes every one, a retarget removes the old one.
    const removedTarget = intents.some((intent) => intent.installationGeneration === installation.generation && intent.desiredState === "absent");
    const lifecycleState = updatingGeneration || removedTarget ? "enabled" : "disabled";
    if (updatingGeneration) settlePackageInstallationRollback(options.database, installation.installationId, installation.desiredState, clock(), installation.generation);
    else setPackageInstallationState(options.database, installation.installationId, lifecycleState, installation.revision, clock(), lifecycleState);
    return lifecycleState;
  };
  const apply = async (planId: string, confirmation: OwnerConfirmationV1): Promise<PackageResultV1> => {
    const plan = pending.get(planId);
    if (plan === undefined) return { schema: "PackageResultV1", status: "rejected", planId, reason: closedPlans.get(planId) === true && validateOwnerConfirmation(confirmation) && confirmation.planId === planId ? "plan_expired" : "invalid_confirmation" };
    pending.delete(planId);
    const pendingSnapshot = pendingSnapshots.get(planId);
    pendingSnapshots.delete(planId);
    if (!validateOwnerConfirmation(confirmation) || confirmation.planId !== plan.planId || confirmation.planDigest !== plan.planDigest) return { schema: "PackageResultV1", status: "rejected", planId, reason: "invalid_confirmation" };
    if (confirmation.decision !== "approve") return { schema: "PackageResultV1", status: "rejected", planId, reason: "owner_denied" };
    if (Date.parse(plan.expiresAt) <= Date.parse(clock())) return { schema: "PackageResultV1", status: "rejected", planId, reason: "plan_expired" };
    if (plan.command.kind === "recover") {
      const recoveryCommand = plan.command;
      const choice = confirmation.recoveryChoice;
      if (choice === undefined || !plan.recoveryChoices?.includes(choice)) return { schema: "PackageResultV1", status: "rejected", planId, reason: "invalid_confirmation" };
      const installation = listPackageInstallations(options.database).find((row) => row.packageId === recoveryCommand.packageId && row.revision === recoveryCommand.revision && row.lifecycleState === "recovery_required");
      if (installation === undefined) return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
      const revision = findPackageRevision(options.database, installation.packageId, installation.revision);
      if (revision === undefined) return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
      // Only the change that stopped is undone. A target an earlier generation
      // already removed keeps its old intent, and it is not this change's to touch.
      const intents = listPackageProjectionIntents(options.database, installation.installationId).filter((intent) => intent.installationGeneration === installation.generation);
      const receipts = listPackageProjectionReceipts(options.database, installation.installationId);
      const settle = (receipt: PackageProjectionReceiptV1, status: PackageProjectionReceiptV1["status"]): void => {
        const terminal = { ...receipt, status, receiptDigest: digest(JSON.stringify({ ...receipt, status })) };
        settlePackageProjectionReceipt(options.database, { installationId: receipt.installationId, attachmentId: receipt.attachmentId, contributionId: receipt.contributionId, status, receiptDigest: terminal.receiptDigest }, clock(), true);
      };
      try {
        for (const intent of intents) {
          const receipt = receipts.find((candidate) => candidate.attachmentId === intent.targetId && candidate.contributionId === intent.contributionId);
          if (receipt === undefined) throw new Error("missing recovery receipt");
          const projectionRevision = findPackageRevision(options.database, intent.packageId, intent.packageRevision);
          if (projectionRevision === undefined) throw new Error("missing recovery revision");
          const inspected = await inspectIntent(installation, intent, receipt, projectionRevision);
          if (inspected.status !== "ready" || inspected.inspection === undefined || inspected.inspection.state === "conflict") throw new Error("recovery target conflict");
          if (choice === "complete_original_generation" && inspected.inspection.state === "settled_exact") {
            settle(receipt, intent.desiredState === "present" ? "applied" : "removed");
            updatePackageProjectionIntentInspection(options.database, { installationId: installation.installationId, targetId: intent.targetId, contributionId: intent.contributionId }, "settled_exact", clock());
            continue;
          }
          if (choice === "rollback_original_generation" && inspected.inspection.state === "not_applied") {
            settle(receipt, "rolled_back");
            updatePackageProjectionIntentInspection(options.database, { installationId: installation.installationId, targetId: intent.targetId, contributionId: intent.contributionId }, "not_applied", clock());
            continue;
          }
          const desiredState = choice === "rollback_original_generation" ? (intent.preimageState === "absent" ? "disabled" : "enabled") : intent.desiredState === "present" ? "enabled" : "disabled";
          // Undoing a removal writes back the exact bytes that removal recorded.
          // That restore is a new effect, so it is held to the recorded bytes and
          // target rather than to the identity of the install it removed.
          const restoresRemoval = choice === "rollback_original_generation" && intent.desiredState === "absent" && desiredState === "enabled";
          const projectionIntentId = restoresRemoval ? undefined : intent.effectIdentity;
          const projectionCommand = sealPackageProjectionCommand({ kind: desiredState === "disabled" ? "remove_package_fragment" : "install_package_fragment", packageId: projectionRevision.manifest.packageId, packageRevision: projectionRevision.manifest.revision, installationId: installation.installationId, installationGeneration: installation.generation, attachmentId: intent.targetId, attachmentGeneration: receipt.attachmentGeneration, contributionId: intent.contributionId, manifest: projectionRevision.manifest, snapshotFiles: listPackageRevisionFiles(options.database, projectionRevision.manifest.packageId, projectionRevision.manifest.revision, intent.contributionId), rollbackArtifact: choice === "rollback_original_generation" ? intent.rollbackArtifact : undefined, desiredState, canonicalProjectionTarget: intent.canonicalTarget, consumerAttachmentGenerations: intent.consumerAttachmentGenerations, projectionIntentId });
          const prepared = await options.agentAccess.prepare(projectionCommand);
          if (prepared.status !== "ready") throw new Error("recovery projection preparation failed");
          if (restoresRemoval && (prepared.receipt?.afterDigest !== intent.preimageDigest || prepared.intent?.canonicalTarget.canonicalTargetId !== intent.canonicalTarget.canonicalTargetId)) throw new Error("recovery restore does not match the removed bytes");
          const authorization = sealPackageAuthorization({ planDigest: prepared.planDigest, packageId: projectionRevision.manifest.packageId, packageRevision: projectionRevision.manifest.revision, installationGeneration: installation.generation, installationId: installation.installationId, targetId: intent.targetId, contributionId: intent.contributionId, projectionIntentId });
          const settled = await options.agentAccess.apply(prepared.planId, authorization);
          // The earlier or the planned state is in place only when its bytes were written, or its absence made,
          // exactly. Any other answer means the folder changed since the plan, so the choice stays open.
          if (settled.status !== (desiredState === "disabled" ? "removed" : "applied")) throw new PackageProjectionRefusal(settled.detail ?? `Connect could not ${choice === "rollback_original_generation" ? "put back the earlier copy of" : "finish"} ${projectionRevision.manifest.label}, because its folder changed after Connect planned this. Look in the folder, then recover the Skill again.`);
          settle(settled, choice === "rollback_original_generation" ? "rolled_back" : settled.status);
          updatePackageProjectionIntentInspection(options.database, { installationId: installation.installationId, targetId: intent.targetId, contributionId: intent.contributionId }, choice === "rollback_original_generation" ? "not_applied" : "settled_exact", clock());
        }
        const uninstallingGeneration = installation.desiredState === "enabled" && intents.length > 0 && intents.every((intent) => intent.desiredState === "absent");
        const lifecycleState = choice === "rollback_original_generation" ? settleRolledBackGeneration(installation, intents) : installation.desiredState;
        if (choice === "complete_original_generation" && uninstallingGeneration) {
          setPackageInstallationState(options.database, installation.installationId, "disabled", installation.revision, clock());
          try {
            options.database.exec("BEGIN IMMEDIATE");
            if (listPackageProjectionReceipts(options.database, installation.installationId).some((receipt) => receipt.status !== "removed") || intents.some((intent) => intent.desiredState !== "absent") || !deleteDisabledPackage(options.database, installation.installationId, installation.packageId)) throw new Error("Package uninstall recovery generation changed");
            options.database.exec("COMMIT");
          } catch (error) {
            try { options.database.exec("ROLLBACK"); } catch { /* preserve durable recovery state */ }
            throw error;
          }
        } else if (choice === "complete_original_generation") setPackageInstallationState(options.database, installation.installationId, lifecycleState, installation.revision, clock());
        const settledRevision = choice === "rollback_original_generation" ? installation.currentRevision ?? installation.revision : installation.revision;
        return { schema: "PackageResultV1", status: "applied", planId, packageId: installation.packageId, revision: settledRevision, installationId: installation.installationId, lifecycleState: choice === "complete_original_generation" && uninstallingGeneration ? "uninstalled" : lifecycleState };
      } catch (error) {
        try { setPackageInstallationState(options.database, installation.installationId, "recovery_required", installation.currentRevision ?? installation.revision, clock()); } catch { /* preserve durable recovery state */ }
        return applyFailed(planId, error instanceof PackageProjectionRefusal ? `${error.message} It still waits for your choice.` : "Connect could not finish recovering this Skill, so it still waits for your choice. Restart Connect, then open the Skill and recover it again.");
      }
    }
    if (plan.command.kind === "install" || plan.command.kind === "update") {
      try {
        const current = (await resolveSource(plan.command.source, { packageId: plan.command.kind === "update" ? plan.command.packageId : undefined, label: plan.command.label, license: plan.command.license })).manifest;
        const currentRootSha256 = digest(canonicalJson({ ...current, revision: plan.manifest.revision, rootSha256: undefined }) ?? "");
        if (currentRootSha256 !== plan.manifest.rootSha256) return { schema: "PackageResultV1", status: "rejected", planId, reason: "source_changed" };
      } catch {
        return { schema: "PackageResultV1", status: "rejected", planId, reason: "source_changed" };
      }
    }
    const manifest = plan.manifest;
    const revision = manifest.revision;
    const lifecycleCommand = plan.command.kind === "install" ? undefined : plan.command;
    const isUpdatingTransition = plan.command.kind === "update" || plan.command.kind === "retarget";
    const existing = lifecycleCommand === undefined ? undefined : listPackageInstallations(options.database).find((row) => row.packageId === lifecycleCommand.packageId && row.revision === lifecycleCommand.revision && row.lifecycleState !== "uninstalled");
    if (plan.command.kind === "update" && (existing === undefined || (existing.lifecycleState !== "enabled" && existing.lifecycleState !== "disabled"))) return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
    const desiredState = plan.command.kind === "install" ? plan.command.desiredState : plan.command.kind === "update" || plan.command.kind === "retarget" ? existing!.desiredState : plan.command.kind === "enable" ? "enabled" : "disabled";
    if (lifecycleCommand !== undefined && existing === undefined) return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
    const existingTrust = existing === undefined ? undefined : findPackageInstallationTrust(options.database, existing.installationId);
    const existingRevision = existing === undefined ? undefined : findPackageRevision(options.database, existing.packageId, existing.revision);
    if ((lifecycleCommand?.kind === "disable" || lifecycleCommand?.kind === "uninstall" || lifecycleCommand?.kind === "update") && existing !== undefined && hasReferencedExecutableConnection(options.database, existing)) return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
    const installationId = existing?.installationId ?? randomUUID();
    const generation = nextPackageInstallationGeneration(options.database, manifest.packageId);
    if (lifecycleCommand?.kind === "uninstall" && existing?.lifecycleState === "disabled") {
      const receipts = listPackageProjectionReceipts(options.database, installationId);
      const intents = listPackageProjectionIntents(options.database, installationId);
      if (receipts.some((receipt) => receipt.status !== "removed") || intents.some((intent) => intent.desiredState !== "absent")) return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
      options.database.exec("BEGIN IMMEDIATE");
      try {
        if (!deleteDisabledPackage(options.database, installationId, manifest.packageId)) {
          options.database.exec("ROLLBACK");
          return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
        }
        options.database.exec("COMMIT");
      }
      catch { options.database.exec("ROLLBACK"); return applyFailed(planId, `Connect could not take ${manifest.label} out of its records, so it is still listed. Restart Connect, then try again.`); }
      return { schema: "PackageResultV1", status: "applied", planId, packageId: manifest.packageId, revision, installationId, lifecycleState: "uninstalled" };
    }
    const snapshotFiles = pendingSnapshot ?? listPackageRevisionFiles(options.database, manifest.packageId, revision);
    const hasProjection = manifest.contributions.some((contribution) => contribution.kind === "skill" || contribution.kind === "engine_extension");
    if (snapshotFiles.length === 0 && hasProjection) return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
    if (plan.projectionTargets !== undefined) {
      const projectableContributions = manifest.contributions.filter((entry) => entry.kind === "skill" || entry.kind === "engine_extension");
      if (projectableContributions.length === 0 || options.agentAccess.packageProjectionTargets === undefined) return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
      try {
        const retargetTargetId = plan.command.kind === "retarget" ? plan.command.targetAttachmentId : undefined;
        const targetSets = await Promise.all(projectableContributions.map(async (contribution) => {
          const targets = await options.agentAccess.packageProjectionTargets!(manifest, contribution.contributionId);
          const selected = retargetTargetId === undefined ? targets : targets.filter((target) => target.attachmentId === retargetTargetId || target.consumerAttachmentGenerations.some((consumer) => consumer.attachmentId === retargetTargetId));
          return selected.map((target): PackageProjectionTargetV1 => ({ contributionId: contribution.contributionId, ...target }));
        }));
        const currentTargets = canonicalProjectionTargets(targetSets.flat());
        if (digest(canonicalJson(currentTargets) ?? "") !== digest(canonicalJson(plan.projectionTargets) ?? "")) return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
      } catch {
        return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
      }
    }
    // Artifact metadata and the revision/trust rows share one transaction. If
    // any authority check or insert fails, rollback removes the metadata and
    // reconcile removes any content-addressed bytes written by put().
    options.database.exec("BEGIN IMMEDIATE");
    try {
    const executable = manifest.contributions.find((entry): entry is PackageExecutableIntegrationContributionV1 => entry.kind === "executable_integration");
    const bindsExecutableTrust = executable !== undefined && (lifecycleCommand === undefined || lifecycleCommand.kind === "update" || lifecycleCommand.kind === "enable");
    let rootArtifactId: string | undefined;
    let installationTrust: ReturnType<typeof executableTrust>;
    if (bindsExecutableTrust) {
      if (options.artifacts === undefined) throw new Error("Package executable trust requires an artifact store");
      rootArtifactId = lifecycleCommand?.kind === "enable" ? existingRevision?.rootArtifactId : options.artifacts.put(Buffer.from(canonicalJson({ ...manifest, rootSha256: undefined }) ?? "", "utf8"), "application/vnd.enclavis.package+json", `${manifest.label} Package root`, clock()).artifactId;
      if (rootArtifactId === undefined) throw new Error("Package executable trust has no root artifact");
      installationTrust = executableTrust(manifest, rootArtifactId, clock());
      if (installationTrust === undefined) throw new Error("Package executable trust binding is unavailable");
    }
      if (lifecycleCommand === undefined) {
        insertPackageRevision(options.database, { packageId: manifest.packageId, revision, manifest, rootSha256: manifest.rootSha256, sourceLocator: manifest.source.locator, license: manifest.license, rootArtifactId }, clock());
        insertPackageRevisionFiles(options.database, manifest.packageId, revision, snapshotFiles, clock());
        stagePackageInstallation(options.database, { installationId, packageId: manifest.packageId, revision, generation, desiredState }, clock());
        if (installationTrust !== undefined && !bindPackageInstallationTrust(options.database, installationId, installationTrust, clock())) throw new Error("Package executable trust binding was rejected");
      } else if (lifecycleCommand.kind === "update") {
        insertPackageRevision(options.database, { packageId: manifest.packageId, revision, manifest, rootSha256: manifest.rootSha256, sourceLocator: manifest.source.locator, license: manifest.license, rootArtifactId }, clock());
        insertPackageRevisionFiles(options.database, manifest.packageId, revision, snapshotFiles, clock());
        stagePackageInstallationTransition(options.database, installationId, generation, desiredState, clock(), revision, existingTrust);
        if (installationTrust !== undefined && !bindPackageInstallationTrust(options.database, installationId, installationTrust, clock())) throw new Error("Package executable trust binding was rejected");
      } else {
        const stagedDesiredState = lifecycleCommand?.kind === "uninstall" ? existing?.desiredState ?? desiredState : desiredState;
        stagePackageInstallationTransition(options.database, installationId, generation, stagedDesiredState, clock(), lifecycleCommand?.kind === "retarget" ? revision : undefined, lifecycleCommand?.kind === "retarget" ? existingTrust : undefined);
        if (lifecycleCommand?.kind === "enable" && installationTrust !== undefined && !bindPackageInstallationTrust(options.database, installationId, installationTrust, clock())) throw new Error("Package executable trust rebind was rejected");
      }
      if (lifecycleCommand?.kind === "update" || lifecycleCommand?.kind === "retarget") markPackageInstallationUpdating(options.database, installationId, clock());
      else setPackageInstallationState(options.database, installationId, lifecycleCommand === undefined && desiredState === "disabled" ? "disabled" : "staged", undefined, clock());
      options.database.exec("COMMIT");
    } catch {
      options.database.exec("ROLLBACK");
      try { options.artifacts?.reconcile(); } catch { /* leave explicit artifact recovery to the next owner start */ }
      return applyFailed(planId, `Connect could not record this change to ${manifest.label}, so nothing changed. Restart Connect, then try again.`);
    }
    const syncExecutionHost = async (): Promise<void> => {
      if (options.executionHost !== undefined) await options.executionHost.sync();
    };
    const compensateFinalStateFailure = async (): Promise<void> => {
      try {
        if (plan.command.kind === "update" && existing !== undefined) {
          const predecessorState = existing.desiredState === "enabled" ? "enabled" : "disabled";
          settlePackageInstallationRollback(options.database, installationId, predecessorState, clock(), generation, existing.desiredState);
        } else {
          setPackageInstallationState(options.database, installationId, "failed", undefined, clock());
        }
        await syncExecutionHost();
      } catch { /* preserve durable recovery evidence for startup reconciliation */ }
    };
    /** Puts the row back as it was before this change: its state, its wish and its trust. A first install has nothing before it. */
    const restorePredecessor = (): void => {
      if (existing === undefined) { setPackageInstallationState(options.database, installationId, "failed", revision, clock()); return; }
      if (isUpdatingTransition) { settlePackageInstallationRollback(options.database, installationId, existing.desiredState === "enabled" ? "enabled" : "disabled", clock(), generation, existing.desiredState); return; }
      options.database.exec("BEGIN IMMEDIATE");
      try {
        setPackageInstallationState(options.database, installationId, existing.lifecycleState, existing.currentRevision, clock(), existing.desiredState);
        if (existingTrust !== undefined && !bindPackageInstallationTrust(options.database, installationId, existingTrust, clock())) throw new Error("Package predecessor trust could not be bound again");
        options.database.exec("COMMIT");
      } catch (error) { options.database.exec("ROLLBACK"); throw error; }
    };
    // A disabled install is a durable immutable revision only. It must not
    // probe, remove or otherwise touch a native target until enablement.
    if ((plan.command.kind === "install" || plan.command.kind === "update") && desiredState === "disabled") {
      if (plan.command.kind === "update") setPackageInstallationState(options.database, installationId, "disabled", revision, clock());
      return { schema: "PackageResultV1", status: "applied", planId, packageId: manifest.packageId, revision, installationId, lifecycleState: "disabled" };
    }
    if (!hasProjection) {
      try {
        await syncExecutionHost();
      } catch {
        try {
          if (plan.command.kind === "update" && existing !== undefined) settlePackageInstallationRollback(options.database, installationId, existing.desiredState === "enabled" ? "enabled" : "disabled", clock(), generation, existing.desiredState);
          else setPackageInstallationState(options.database, installationId, "failed", undefined, clock());
        } catch { /* preserve primary failure; startup reconciliation retains the staged evidence */ }
        return applyFailed(planId, `Connect could not load ${manifest.label} into its tool host, so nothing changed. Restart Connect, then try again.`);
      }
      if (plan.command.kind === "uninstall") {
        try {
          setPackageInstallationState(options.database, installationId, "disabled", revision, clock());
          options.database.exec("BEGIN IMMEDIATE");
          if (!deleteDisabledPackage(options.database, installationId, manifest.packageId)) throw new Error("Package uninstall generation changed");
          options.database.exec("COMMIT");
        } catch { try { options.database.exec("ROLLBACK"); } catch {} await compensateFinalStateFailure(); return applyFailed(planId, `Connect could not save the result of this change to ${manifest.label}. Restart Connect, then try again.`); }
        return { schema: "PackageResultV1", status: "applied", planId, packageId: manifest.packageId, revision, installationId, lifecycleState: "uninstalled" };
      }
      const lifecycleState = desiredState === "enabled" ? "enabled" : "disabled";
      try { setPackageInstallationState(options.database, installationId, lifecycleState, revision, clock()); }
      catch { await compensateFinalStateFailure(); return applyFailed(planId, `Connect could not save the result of this change to ${manifest.label}. Restart Connect, then try again.`); }
      return { schema: "PackageResultV1", status: "applied", planId, packageId: manifest.packageId, revision, installationId, lifecycleState };
    }
    let prepared: import("../internal/agents/package-projection.js").SealedPackageProjectionPlanV1 | undefined;
    // Whether the change was staged in the ledger, whether any copy changed, and what an undone copy holds now.
    let staged = false;
    let changedOnDisk = false;
    let undone: PackageProjectionReceiptV1["status"] | undefined;
    /** A copy that did not settle as asked: what it holds now is kept, and its own cause goes to the owner. */
    const unsettled = (receipt: PackageProjectionReceiptV1): never => { undone = receipt.status; throw new PackageProjectionRefusal(receipt.detail ?? `Connect could not finish changing the Skill. Restart Connect, then try again.`); };
    let preparedReceipt: Omit<PackageProjectionReceiptV1, "status" | "receiptDigest"> | undefined;
    type ReadyProjectionPlan = Extract<import("../internal/agents/package-projection.js").SealedPackageProjectionPlanV1, { readonly status: "ready" }>;
    const additionalPrepared: { readonly plan: ReadyProjectionPlan; readonly desiredState: "enabled" | "disabled" }[] = [];
    try {
      const readsPriorProjection = plan.command.kind === "update" || plan.command.kind === "retarget" || plan.command.kind === "disable" || plan.command.kind === "uninstall";
      const priorIntents = readsPriorProjection && existing !== undefined ? listPackageProjectionIntents(options.database, existing.installationId) : [];
      const intentForReceipt = (receipt: PackageProjectionReceiptV1): typeof priorIntents[number] | undefined => priorIntents.find((intent) => intent.targetId === receipt.attachmentId && intent.contributionId === receipt.contributionId);
      const priorReceipts = readsPriorProjection && existing !== undefined ? projectionInPlace(existing.installationId) : [];
      const currentTargets = (plan.projectionTargets ?? []);
      const retargetAttachmentId = plan.command.kind === "retarget" ? plan.command.targetAttachmentId : undefined;
      const coveredPriorPairs = new Set<string>();
      const currentPairKeys = new Set<string>();
      for (const target of currentTargets) {
        const key = `${target.attachmentId}\u0000${target.contributionId}`;
        if (currentPairKeys.has(key)) throw new Error("Package projection target pair is duplicated");
        currentPairKeys.add(key);
      }
      const preparedProjections: ReadyProjectionPlan[] = [];
      const oldRemovalPlans: ReadyProjectionPlan[] = [];
      const prepareProjection = async (input: { readonly kind: "install_package_fragment" | "remove_package_fragment"; readonly attachmentId: string; readonly attachmentGeneration: number; readonly contributionId: string; readonly desiredState: "enabled" | "disabled"; readonly canonicalProjectionTarget?: typeof priorIntents[number]["canonicalTarget"]; readonly consumerAttachmentGenerations?: readonly { readonly attachmentId: string; readonly generation: number }[]; readonly projectionIntentId?: string; readonly projectionManifest?: PackageManifestV1; readonly projectionRevision?: number; readonly projectionSnapshotFiles?: readonly PackageProjectionSnapshotFileV1[] }) => {
        const { projectionManifest, projectionRevision, projectionSnapshotFiles, ...commandInput } = input;
        const projectionPlan = await options.agentAccess.prepare(sealPackageProjectionCommand({ ...commandInput, packageId: (projectionManifest ?? manifest).packageId, packageRevision: projectionRevision ?? revision, installationId, installationGeneration: generation, manifest: projectionManifest ?? manifest, snapshotFiles: projectionSnapshotFiles ?? snapshotFiles }));
        if (projectionPlan.status !== "ready" || projectionPlan.receipt === undefined || projectionPlan.intent === undefined) throw new PackageProjectionRefusal(projectionPlan.status === "rejected" && projectionPlan.detail !== undefined ? projectionPlan.detail : "Connect could not get the Skill ready. Restart Connect, then try again.");
        return projectionPlan;
      };
      if (desiredState === "enabled") {
        if (plan.command.kind === "update" && priorReceipts.length === 0) throw new Error("Package update has no durable prior projection");
        for (const target of currentTargets) {
          const priorReceipt = plan.command.kind === "update" ? priorReceipts.find((receipt) => !coveredPriorPairs.has(`${receipt.attachmentId}\u0000${receipt.contributionId}`) && receipt.contributionId === target.contributionId && (receipt.attachmentId === target.attachmentId || target.consumerAttachmentGenerations.some((consumer) => consumer.attachmentId === receipt.attachmentId))) : undefined;
          const priorIntent = priorReceipt === undefined ? undefined : intentForReceipt(priorReceipt);
          if (plan.command.kind === "update" && priorReceipt !== undefined && priorIntent === undefined) throw new Error("Package update has no durable target intent");
          if (priorReceipt !== undefined) coveredPriorPairs.add(`${priorReceipt.attachmentId}\u0000${priorReceipt.contributionId}`);
          // A folder that several agents read is kept under the agent that already holds it, so the retarget does not take it out again.
          const holder = retargetAttachmentId === undefined ? undefined : priorReceipts.find((receipt) => receipt.contributionId === target.contributionId && intentForReceipt(receipt)?.consumerAttachmentGenerations.some((consumer) => consumer.attachmentId === retargetAttachmentId));
          const requested = retargetAttachmentId === undefined ? undefined : target.consumerAttachmentGenerations.find((consumer) => consumer.attachmentId === holder?.attachmentId) ?? target.consumerAttachmentGenerations.find((consumer) => consumer.attachmentId === retargetAttachmentId);
          const projection = await prepareProjection({ kind: "install_package_fragment", attachmentId: requested?.attachmentId ?? target.attachmentId, attachmentGeneration: requested?.generation ?? target.attachmentGeneration, contributionId: target.contributionId, desiredState: "enabled", canonicalProjectionTarget: priorIntent?.canonicalTarget, consumerAttachmentGenerations: target.consumerAttachmentGenerations });
          preparedProjections.push(projection);
        }
      } else {
        for (const receipt of priorReceipts) {
          const intent = intentForReceipt(receipt);
          if (intent === undefined) throw new Error("Package projection has no durable target intent");
          preparedProjections.push(await prepareProjection({ kind: "remove_package_fragment", attachmentId: receipt.attachmentId, attachmentGeneration: receipt.attachmentGeneration, contributionId: receipt.contributionId, desiredState: "disabled", canonicalProjectionTarget: intent.canonicalTarget, consumerAttachmentGenerations: intent.consumerAttachmentGenerations, projectionIntentId: intent.effectIdentity }));
        }
      }
      if (preparedProjections.length === 0) throw new Error("Package projection has no prepared target");
      prepared = preparedProjections[0];
      preparedReceipt = prepared.receipt;
      additionalPrepared.push(...preparedProjections.slice(1).map((projection) => ({ plan: projection, desiredState })));
      if (plan.command.kind === "update") {
        for (const receipt of priorReceipts) {
          if (coveredPriorPairs.has(`${receipt.attachmentId}\u0000${receipt.contributionId}`)) continue;
          const intent = intentForReceipt(receipt);
          if (intent === undefined || existingRevision === undefined) throw new Error("Package update has no durable stale target intent");
          additionalPrepared.push({ plan: await prepareProjection({ kind: "remove_package_fragment", attachmentId: receipt.attachmentId, attachmentGeneration: receipt.attachmentGeneration, contributionId: receipt.contributionId, desiredState: "disabled", canonicalProjectionTarget: intent.canonicalTarget, consumerAttachmentGenerations: intent.consumerAttachmentGenerations, projectionIntentId: intent.effectIdentity, projectionManifest: existingRevision.manifest, projectionRevision: existingRevision.revision, projectionSnapshotFiles: listPackageRevisionFiles(options.database, existingRevision.packageId, existingRevision.revision, receipt.contributionId) }), desiredState: "disabled" });
        }
      }
      if (plan.command.kind === "retarget") {
        const installing = new Set(preparedProjections.map((projection) => `${projection.receipt?.attachmentId}\u0000${projection.receipt?.contributionId}`));
        for (const receipt of priorReceipts) {
          // The new target may already hold the Package. Its fragment is the one just installed, so it stays.
          if (installing.has(`${receipt.attachmentId}\u0000${receipt.contributionId}`)) continue;
          const intent = intentForReceipt(receipt);
          if (intent === undefined) throw new Error("Package retarget has no durable prior target intent");
          oldRemovalPlans.push(await prepareProjection({ kind: "remove_package_fragment", attachmentId: receipt.attachmentId, attachmentGeneration: receipt.attachmentGeneration, contributionId: receipt.contributionId, desiredState: "disabled", canonicalProjectionTarget: intent.canonicalTarget, consumerAttachmentGenerations: intent.consumerAttachmentGenerations, projectionIntentId: intent.effectIdentity }));
        }
        if (oldRemovalPlans.length === 0) throw new Error("Package retarget has no distinct prior projection");
      }
      options.database.exec("BEGIN IMMEDIATE");
      try {
        if (preparedReceipt === undefined) throw new Error("Package projection receipt disappeared");
        stagePackageProjectionReceipt(options.database, preparedReceipt, clock());
        if (prepared.intent === undefined) throw new Error("Package projection intent was not returned by AgentAccess");
        upsertPackageProjectionIntent(options.database, { installationId, packageId: preparedReceipt.packageId, packageRevision: preparedReceipt.packageRevision, installationGeneration: preparedReceipt.installationGeneration, targetId: preparedReceipt.attachmentId, contributionId: preparedReceipt.contributionId, ownershipMarker: "enclavis-connect:package-projection:v1", desiredState: desiredState === "enabled" ? "present" : "absent", expectedDigest: preparedReceipt.afterDigest, inspectionState: "not_applied", ...prepared.intent }, clock());
        for (const extra of additionalPrepared) {
          const extraPlan = extra.plan;
          if (extraPlan.receipt === undefined || extraPlan.intent === undefined) throw new Error("Package projection receipt disappeared");
          stagePackageProjectionReceipt(options.database, extraPlan.receipt, clock());
          upsertPackageProjectionIntent(options.database, { installationId, packageId: extraPlan.receipt.packageId, packageRevision: extraPlan.receipt.packageRevision, installationGeneration: extraPlan.receipt.installationGeneration, targetId: extraPlan.receipt.attachmentId, contributionId: extraPlan.receipt.contributionId, ownershipMarker: "enclavis-connect:package-projection:v1", desiredState: extra.desiredState === "enabled" ? "present" : "absent", expectedDigest: extraPlan.receipt.afterDigest, inspectionState: "not_applied", ...extraPlan.intent }, clock());
        }
        for (const oldRemovalPlan of oldRemovalPlans) {
          if (oldRemovalPlan.receipt === undefined || oldRemovalPlan.intent === undefined) throw new Error("Package old target removal receipt disappeared");
          stagePackageProjectionReceipt(options.database, oldRemovalPlan.receipt, clock());
          upsertPackageProjectionIntent(options.database, { installationId, packageId: oldRemovalPlan.receipt.packageId, packageRevision: oldRemovalPlan.receipt.packageRevision, installationGeneration: oldRemovalPlan.receipt.installationGeneration, targetId: oldRemovalPlan.receipt.attachmentId, contributionId: oldRemovalPlan.receipt.contributionId, ownershipMarker: "enclavis-connect:package-projection:v1", desiredState: "absent", expectedDigest: oldRemovalPlan.receipt.afterDigest, inspectionState: "not_applied", ...oldRemovalPlan.intent }, clock());
        }
        if (plan.command.kind === "update" || plan.command.kind === "retarget") markPackageInstallationUpdating(options.database, installationId, clock());
        else setPackageInstallationState(options.database, installationId, "applying", undefined, clock());
        options.database.exec("COMMIT");
        staged = true;
      } catch (error) {
        options.database.exec("ROLLBACK");
        throw error;
      }
      if (preparedReceipt === undefined) throw new Error("Package projection receipt disappeared");
      const authorization = sealPackageAuthorization({ planDigest: prepared.planDigest, packageId: manifest.packageId, packageRevision: revision, installationGeneration: generation, installationId, targetId: preparedReceipt.attachmentId, contributionId: preparedReceipt.contributionId });
      const settled = await options.agentAccess.apply(prepared.planId, authorization);
      const expectedStatus = desiredState === "disabled" ? "removed" : "applied";
      if (settled.status !== expectedStatus) unsettled(settled);
      changedOnDisk = true;
      options.database.exec("BEGIN IMMEDIATE");
      try {
        settlePackageProjectionReceipt(options.database, { installationId, attachmentId: preparedReceipt.attachmentId, contributionId: preparedReceipt.contributionId, status: settled.status, receiptDigest: settled.receiptDigest }, clock());
        updatePackageProjectionIntentInspection(options.database, { installationId, targetId: preparedReceipt.attachmentId, contributionId: preparedReceipt.contributionId }, settled.status === "applied" || settled.status === "removed" ? "settled_exact" : "not_applied", clock());
        options.database.exec("COMMIT");
      } catch (error) {
        options.database.exec("ROLLBACK");
        throw error;
      }
      for (const extra of additionalPrepared) {
        const extraPlan = extra.plan;
        if (extraPlan.receipt === undefined) throw new Error("Package projection receipt disappeared");
        const extraAuthorization = sealPackageAuthorization({ planDigest: extraPlan.planDigest, packageId: extraPlan.receipt.packageId, packageRevision: extraPlan.receipt.packageRevision, installationGeneration: generation, installationId, targetId: extraPlan.receipt.attachmentId, contributionId: extraPlan.receipt.contributionId });
        const extraSettled = await options.agentAccess.apply(extraPlan.planId, extraAuthorization);
        const expectedExtraStatus = extra.desiredState === "disabled" ? "removed" : "applied";
        if (extraSettled.status !== expectedExtraStatus) unsettled(extraSettled);
        options.database.exec("BEGIN IMMEDIATE");
        try {
          settlePackageProjectionReceipt(options.database, { installationId, attachmentId: extraPlan.receipt.attachmentId, contributionId: extraPlan.receipt.contributionId, status: extraSettled.status, receiptDigest: extraSettled.receiptDigest }, clock());
          updatePackageProjectionIntentInspection(options.database, { installationId, targetId: extraPlan.receipt.attachmentId, contributionId: extraPlan.receipt.contributionId }, "settled_exact", clock());
          options.database.exec("COMMIT");
        } catch (error) { options.database.exec("ROLLBACK"); throw error; }
      }
      if (oldRemovalPlans.length > 0) {
        for (const oldRemovalPlan of oldRemovalPlans) {
          if (oldRemovalPlan.receipt === undefined) throw new Error("Package old target removal plan disappeared");
        const oldReceipt = oldRemovalPlan.receipt;
        const oldAuthorization = sealPackageAuthorization({ planDigest: oldRemovalPlan.planDigest, packageId: manifest.packageId, packageRevision: revision, installationGeneration: generation, installationId, targetId: oldReceipt.attachmentId, contributionId: oldReceipt.contributionId });
        const oldSettled = await options.agentAccess.apply(oldRemovalPlan.planId, oldAuthorization);
        if (oldSettled.status !== "removed") unsettled(oldSettled);
        options.database.exec("BEGIN IMMEDIATE");
        try {
          settlePackageProjectionReceipt(options.database, { installationId, attachmentId: oldReceipt.attachmentId, contributionId: oldReceipt.contributionId, status: oldSettled.status, receiptDigest: oldSettled.receiptDigest }, clock());
          updatePackageProjectionIntentInspection(options.database, { installationId, targetId: oldReceipt.attachmentId, contributionId: oldReceipt.contributionId }, "settled_exact", clock());
          options.database.exec("COMMIT");
        } catch (error) { options.database.exec("ROLLBACK"); throw error; }
        }
      }
      // Host publication is part of the lifecycle transition: the Package
      // operation cannot report success while the private host still serves
      // the prior candidate or has not registered the new one.
      await syncExecutionHost();
      options.database.exec("BEGIN IMMEDIATE");
      try {
        const lifecycleState = lifecycleCommand?.kind === "uninstall" ? "uninstalled" : desiredState === "enabled" ? "enabled" : settled.status === "removed" ? "disabled" : "disabled";
        setPackageInstallationState(options.database, installationId, lifecycleState, revision, clock());
        options.database.exec("COMMIT");
      } catch {
        options.database.exec("ROLLBACK");
        // If durable publication fails after the host cutover, restore the
        // predecessor ledger/trust first, then make the host converge back to
        // that exact registration before reporting rejection.
        await compensateFinalStateFailure();
        return applyFailed(planId, `Connect could not save the result of this change to ${manifest.label}. Restart Connect, then try again.`);
      }
      return { schema: "PackageResultV1", status: "applied", planId, packageId: manifest.packageId, revision, installationId, lifecycleState: lifecycleCommand?.kind === "uninstall" ? "uninstalled" : desiredState, ...plan.notes === undefined ? {} : { notes: plan.notes } };
    } catch (error) {
      const cause = error instanceof PackageProjectionRefusal ? error.message : `Connect could not finish this change to ${manifest.label}. Restart Connect, then try again.`;
      const failed = (detail = cause): PackageResultV1 => applyFailed(planId, detail);
      // Nothing was staged, so no copy changed: the row says again what it said before.
      if (!staged) {
        try { restorePredecessor(); } catch { /* the staged row stays for startup reconciliation */ }
        if (existing !== undefined) await reinspect(existing);
        return failed();
      }
      const needsRecovery = (): PackageResultV1 => {
        try { setPackageInstallationState(options.database, installationId, "recovery_required", existing?.revision, clock()); } catch { /* preserve the staged ledger for startup reconciliation */ }
        return failed(`${cause} Some copies may have changed already, so Connect needs you to choose how to finish. Open the Skill in Connect to recover it.`);
      };
      // Only a copy that answered rolled back is known to hold what it held before.
      // A lost answer or a changed copy may have landed, so the owner chooses.
      if (changedOnDisk || undone !== "rolled_back") return needsRecovery();
      // No copy changed, so the change is settled as rolled back and the row says again what it said before.
      try {
        options.database.exec("BEGIN IMMEDIATE");
        try {
          for (const receipt of listPackageProjectionReceipts(options.database, installationId).filter((candidate) => candidate.status === "staged")) {
            settlePackageProjectionReceipt(options.database, { installationId, attachmentId: receipt.attachmentId, contributionId: receipt.contributionId, status: "rolled_back", receiptDigest: digest(JSON.stringify({ ...receipt, status: "rolled_back" })) }, clock());
            updatePackageProjectionIntentInspection(options.database, { installationId, targetId: receipt.attachmentId, contributionId: receipt.contributionId }, "not_applied", clock());
          }
          options.database.exec("COMMIT");
        } catch (settleError) { options.database.exec("ROLLBACK"); throw settleError; }
        restorePredecessor();
      } catch { return needsRecovery(); }
      return failed();
    }
  };
  const reconcile = async (): Promise<void> => {
    for (const installation of listPackageInstallations(options.database)) {
      const revision = findPackageRevision(options.database, installation.packageId, installation.revision);
      if (revision === undefined) continue;
      const receipts = listPackageProjectionReceipts(options.database, installation.installationId);
      // An earlier generation's settled target is not part of the change this row records.
      const intents = listPackageProjectionIntents(options.database, installation.installationId).filter((intent) => intent.installationGeneration === installation.generation);
      const hasExecutable = revision.manifest.contributions.some((entry) => entry.kind === "executable_integration");
      // A process can stop after durable staging but before host publication.
      // Executable-only transitions have no AgentAccess receipt to inspect, so
      // settle the staged enablement or restore its predecessor explicitly;
      // rehydrate then sees exactly one enabled, trusted generation.
      if (hasExecutable && intents.length === 0 && (installation.lifecycleState === "staged" || installation.lifecycleState === "applying" || installation.lifecycleState === "updating")) {
        try {
          if (installation.lifecycleState === "updating" && installation.currentRevision !== undefined) settlePackageInstallationRollback(options.database, installation.installationId, installation.desiredState === "enabled" ? "enabled" : "disabled", clock(), installation.generation, installation.desiredState);
          else setPackageInstallationState(options.database, installation.installationId, installation.desiredState === "enabled" ? "enabled" : "disabled", installation.revision, clock());
        } catch { /* preserve the durable staged row for a later recovery attempt */ }
        continue;
      }
      let inspectedAll = true;
      let settledAll = true;
      let rolledBackCount = 0;
      for (const intent of intents) {
        const receipt = receipts.find((candidate) => candidate.attachmentId === intent.targetId && candidate.contributionId === intent.contributionId);
        if (receipt === undefined) { inspectedAll = false; settledAll = false; continue; }
        const projectionRevision = findPackageRevision(options.database, intent.packageId, intent.packageRevision);
        if (projectionRevision === undefined) { inspectedAll = false; settledAll = false; continue; }
        const inspectionCommand = inspectionFor(installation, intent, receipt, projectionRevision);
        let inspectionPlan: Awaited<ReturnType<typeof options.agentAccess.prepare>>;
        try { inspectionPlan = await options.agentAccess.prepare(inspectionCommand); } catch { inspectedAll = false; settledAll = false; continue; }
        if (inspectionPlan.status !== "ready" || inspectionPlan.inspection === undefined) { inspectedAll = false; settledAll = false; continue; }
        updatePackageProjectionIntentInspection(options.database, { installationId: intent.installationId, targetId: intent.targetId, contributionId: intent.contributionId }, inspectionPlan.inspection.state, clock());
        // A settled rollback still holds the exact preimage. Recovery accepts
        // that same proof, and it already wrote the state the owner sees.
        const rolledBack = receipt.status === "rolled_back" && inspectionPlan.inspection.state === "not_applied";
        if (rolledBack) rolledBackCount += 1;
        settledAll = settledAll && (inspectionPlan.inspection.state === "settled_exact" || rolledBack);
      }
      if (intents.length === 0 || !inspectedAll) continue;
      // Every target rolled back. A row already settled shows that; an update
      // still in flight goes back to the revision it started from, and a row
      // waiting for recovery goes back the way the owner's rollback would.
      if (settledAll && rolledBackCount === intents.length) {
        if (installation.lifecycleState === "updating" && installation.currentRevision !== undefined) {
          try { settlePackageInstallationRollback(options.database, installation.installationId, installation.desiredState === "enabled" ? "enabled" : "disabled", clock(), installation.generation, installation.desiredState); } catch { /* preserve the durable updating row for a later recovery attempt */ }
        } else if (installation.lifecycleState === "recovery_required") {
          try { settleRolledBackGeneration(installation, intents); } catch { /* keep the row waiting for the owner's recovery */ }
        }
        continue;
      }
      // An unfinished update keeps its old revision as the anchor recovery rolls
      // back to. Some targets rolled back and others on the new revision is not
      // finished either: only every target settled on it records the new revision.
      if (!settledAll || rolledBackCount > 0) setPackageInstallationState(options.database, installation.installationId, "recovery_required", installation.currentRevision ?? installation.revision, clock());
      else setPackageInstallationState(options.database, installation.installationId, intents.some((intent) => intent.desiredState === "present") ? "enabled" : "disabled", installation.revision, clock());
    }
  };
  return { snapshot, searchSources: async (query) => query.source === "executor" ? searchPackageSourceCandidates(query) : searchPublishedIntegrationSources(query), prepare, apply, resolveRecipe, reconcile };
};
