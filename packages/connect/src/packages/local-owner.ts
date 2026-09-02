import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { ArtifactStore } from "../internal/artifacts/local-owner.js";
import { join, resolve } from "node:path";
import { canonicalJson } from "../internal/canonical-json.js";
import { validateOwnerConfirmation } from "../contracts/validation.js";
import type { OwnerConfirmationV1, PackageCommandV1, PackageConnectionRecipeContributionV1, PackageExecutableIntegrationContributionV1, PackageManifestV1, PackagePlanV1, PackageRecipeIdentityV1, PackageRecipeRefV1, PackageRecoveryChoiceV1, PackageResultV1, PackageSnapshotV1, PackageSourceInputV1, PackageSummaryV1, ReadyPackagePlanV1 } from "../contracts/types.js";
import { bindPackageInstallationTrust, canonicalPackageTrustDocument, deleteDisabledPackage, findPackageInstallationTrust, findPackageRevision, insertPackageRevision, insertPackageRevisionFiles, listPackageInstallations, listPackageRevisionFiles, markPackageInstallationUpdating, nextPackageInstallationGeneration, nextPackageRevision, settlePackageInstallationRollback, stagePackageInstallation, stagePackageInstallationTransition, setPackageInstallationState, updatePackageProjectionIntentInspection, upsertPackageProjectionIntent } from "../internal/persistence/package-store.js";
import { hasBoundExecutableToolConnection } from "../internal/persistence/tool-connection-store.js";
import type { Packages } from "./index.js";
import { normalizeSkillDirectory } from "./skill-normalizer.js";
import { normalizeExecutorPackageDescriptor } from "./executor-descriptor-normalizer.js";
import { normalizeClaudePluginDirectory } from "./claude-plugin-normalizer.js";
import { normalizeCodexPluginDirectory } from "./codex-plugin-normalizer.js";
import { admitExternalPackageDescriptor, type AdmittedExternalPackageV1 } from "./external-descriptor-normalizer.js";
import { resolveExecutorDescriptor } from "./executor-directory.js";
import { sealPackageAuthorization, sealPackageProjectionCommand, type PackageProjectionReceiptV1, type PackageProjectionSnapshotFileV1 } from "../internal/agents/package-projection.js";
import type { AgentAccess } from "../agent-access/index.js";
import { listPackageProjectionIntents, listPackageProjectionReceipts, settlePackageProjectionReceipt, stagePackageProjectionReceipt } from "../internal/persistence/package-store.js";
import type { PackageExecutionHostV1 } from "../internal/host/package-execution-host-v1.js";

const digest = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");
const now = (): string => new Date().toISOString();
const rejected = (planId: string, reason: "invalid_command" | "source_changed" | "conflict"): PackagePlanV1 => ({ schema: "PackagePlanV1", planId, status: "rejected", reason });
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
const resolveSource = async (source: PackageSourceInputV1, metadata: { readonly packageId?: string; readonly label: string; readonly license: string }): Promise<ResolvedPackageSourceV1> => {
  if (source.kind === "generated_descriptor") return { manifest: normalizeExecutorPackageDescriptor(resolveExecutorDescriptor(source.capabilityId)) };
  if (source.kind === "claude_plugin_directory") {
    const resolved = normalizeClaudePluginDirectory(source);
    return { manifest: resolved.manifest, snapshotRootPath: resolved.snapshotRootPath };
  }
  if (source.kind === "codex_plugin_directory") { const resolved = normalizeCodexPluginDirectory(source); return { manifest: resolved.manifest, snapshotRootPath: resolved.manifest.source.rootPath }; }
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
  const snapshot = async (): Promise<PackageSnapshotV1> => ({
    schema: "PackageSnapshotV1",
    packages: listPackageInstallations(options.database).map((row): PackageSummaryV1 => {
      const revision = findPackageRevision(options.database, row.packageId, row.revision);
      const recipeRefs = row.lifecycleState === "enabled" ? revision?.manifest.contributions.filter((contribution): contribution is PackageConnectionRecipeContributionV1 => contribution.kind === "connection_recipe").map((contribution): PackageRecipeRefV1 => ({ packageId: row.packageId, revision: row.revision, contributionId: contribution.contributionId, label: contribution.label, protocol: contribution.protocol })) : undefined;
      const summary: PackageSummaryV1 = { packageId: row.packageId, revision: row.revision, label: revision?.manifest.label ?? row.packageId, rootSha256: revision?.rootSha256 ?? "0".repeat(64), desiredState: row.desiredState, lifecycleState: row.lifecycleState };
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
  const prepare = async (command: PackageCommandV1): Promise<PackagePlanV1> => {
    const planId = randomUUID();
    let manifest: PackageManifestV1;
    if (command.kind === "install") {
      try {
        manifest = (await resolveSource(command.source, { label: command.label, license: command.license })).manifest;
      } catch {
        return rejected(planId, "invalid_command");
      }
    } else if (command.kind === "update") {
      const installation = listPackageInstallations(options.database).find((row) => row.packageId === command.packageId && row.revision === command.revision && (row.lifecycleState === "enabled" || row.lifecycleState === "disabled"));
      if (installation === undefined || findPackageRevision(options.database, command.packageId, command.revision) === undefined) return rejected(planId, "conflict");
      try {
        manifest = (await resolveSource(command.source, { packageId: command.packageId, label: command.label, license: command.license })).manifest;
      } catch {
        return rejected(planId, "invalid_command");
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
        const inspection = await options.agentAccess.prepare(sealPackageProjectionCommand({ kind: "inspect_package_fragment", packageId: revision.manifest.packageId, packageRevision: revision.manifest.revision, installationId: installation.installationId, installationGeneration: installation.generation, attachmentId: intent.targetId, attachmentGeneration: receipt.attachmentGeneration, contributionId: intent.contributionId, manifest: revision.manifest, snapshotFiles: listPackageRevisionFiles(options.database, revision.manifest.packageId, revision.manifest.revision, intent.contributionId), desiredState: intent.desiredState === "present" ? "enabled" : "disabled", receipt, canonicalProjectionTarget: intent.canonicalTarget, consumerAttachmentGenerations: intent.consumerAttachmentGenerations, projectionIntentId: intent.effectIdentity }));
          if (inspection.status !== "ready" || inspection.inspection === undefined || inspection.inspection.state === "conflict") return rejected(planId, "conflict");
        }
        manifest = revision.manifest;
        const recoveryChoices: readonly PackageRecoveryChoiceV1[] = ["complete_original_generation", "rollback_original_generation"];
        const recoveryPlan: ReadyPackagePlanV1 = { schema: "PackagePlanV1", planId, status: "ready", command, manifest: Object.freeze({ ...manifest }), planDigest: digest(canonicalJson({ command, manifest }) ?? ""), expiresAt: new Date(Date.parse(clock()) + 5 * 60_000).toISOString(), recoveryChoices };
        pending.set(planId, recoveryPlan);
        return recoveryPlan;
      }
      if (command.kind === "enable" && installation.lifecycleState !== "disabled" && installation.lifecycleState !== "failed") return rejected(planId, "conflict");
      if (command.kind === "disable" && installation.lifecycleState !== "enabled") return rejected(planId, "conflict");
      if (command.kind === "uninstall" && installation.lifecycleState !== "enabled" && installation.lifecycleState !== "disabled" && installation.lifecycleState !== "failed") return rejected(planId, "conflict");
      if (command.kind === "retarget" && installation.lifecycleState !== "enabled") return rejected(planId, "conflict");
      manifest = revision.manifest;
    }
    const revision = command.kind === "install" || command.kind === "update" ? nextPackageRevision(options.database, manifest.packageId) : manifest.revision;
    // Revision is part of immutable Package identity. Recompute the root over
    // the exact revision that will be persisted and later bound to trust.
    const frozenManifest = Object.freeze({ ...manifest, revision, rootSha256: digest(canonicalJson({ ...manifest, revision, rootSha256: undefined }) ?? "") });
    const planDigest = digest(canonicalJson({ command, manifest: frozenManifest }) ?? "");
    const plan: ReadyPackagePlanV1 = { schema: "PackagePlanV1", planId, status: "ready", command, manifest: frozenManifest, planDigest, expiresAt: new Date(Date.parse(clock()) + 5 * 60_000).toISOString() };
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
          const sourcePath = join(sourceRootPath, sourceRelativePath);
          const sourceStat = lstatSync(sourcePath);
          const bytes = readFileSync(sourcePath);
          if (digest(bytes) !== file.sha256 || bytes.byteLength !== file.size || ((sourceStat.mode & 0o111) !== 0) !== file.executable) throw new Error("source changed");
          return { contributionId: contribution.contributionId, path: file.path, bytes, sha256: file.sha256, size: file.size, executable: file.executable === true };
        }));
        const executableSnapshots = executableContributions.flatMap((contribution) => {
          const root = resolved.admittedExternal?.executableRoots.get(contribution.contributionId);
          if (root === undefined) throw new Error("missing admitted executable root");
          const manifestBytes = readFileSync(join(root, "manifest.json"));
          if (digest(manifestBytes) !== contribution.manifestDigest) throw new Error("admitted executable manifest changed");
          return [{ contributionId: contribution.contributionId, path: "manifest.json", bytes: manifestBytes, sha256: contribution.manifestDigest, size: manifestBytes.byteLength, executable: false }, ...contribution.admittedFiles.map((file) => {
            const sourcePath = resolve(root, file.path);
            const sourceStat = lstatSync(sourcePath);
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
    return plan;
  };
  const apply = async (planId: string, confirmation: OwnerConfirmationV1): Promise<PackageResultV1> => {
    const plan = pending.get(planId);
    if (plan === undefined) return { schema: "PackageResultV1", status: "rejected", planId, reason: "invalid_confirmation" };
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
      const intents = listPackageProjectionIntents(options.database, installation.installationId);
      const receipts = listPackageProjectionReceipts(options.database, installation.installationId);
      const settle = (receipt: PackageProjectionReceiptV1, status: PackageProjectionReceiptV1["status"]): void => {
        const terminal = { ...receipt, status, receiptDigest: digest(JSON.stringify({ ...receipt, status })) };
        settlePackageProjectionReceipt(options.database, { installationId: receipt.installationId, attachmentId: receipt.attachmentId, contributionId: receipt.contributionId, status, receiptDigest: terminal.receiptDigest }, clock(), true);
      };
      try {
        for (const intent of intents) {
          const receipt = receipts.find((candidate) => candidate.attachmentId === intent.targetId && candidate.contributionId === intent.contributionId);
          if (receipt === undefined) throw new Error("missing recovery receipt");
          const inspectionCommand = sealPackageProjectionCommand({ kind: "inspect_package_fragment", packageId: revision.manifest.packageId, packageRevision: revision.manifest.revision, installationId: installation.installationId, installationGeneration: installation.generation, attachmentId: intent.targetId, attachmentGeneration: receipt.attachmentGeneration, contributionId: intent.contributionId, manifest: revision.manifest, snapshotFiles: listPackageRevisionFiles(options.database, revision.manifest.packageId, revision.manifest.revision, intent.contributionId), desiredState: intent.desiredState === "present" ? "enabled" : "disabled", receipt, canonicalProjectionTarget: intent.canonicalTarget, consumerAttachmentGenerations: intent.consumerAttachmentGenerations, projectionIntentId: intent.effectIdentity });
          const inspected = await options.agentAccess.prepare(inspectionCommand);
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
          const projectionCommand = sealPackageProjectionCommand({ kind: desiredState === "disabled" ? "remove_package_fragment" : "install_package_fragment", packageId: revision.manifest.packageId, packageRevision: revision.manifest.revision, installationId: installation.installationId, installationGeneration: installation.generation, attachmentId: intent.targetId, attachmentGeneration: receipt.attachmentGeneration, contributionId: intent.contributionId, manifest: revision.manifest, snapshotFiles: listPackageRevisionFiles(options.database, revision.manifest.packageId, revision.manifest.revision, intent.contributionId), rollbackArtifact: choice === "rollback_original_generation" ? intent.rollbackArtifact : undefined, desiredState, canonicalProjectionTarget: intent.canonicalTarget, consumerAttachmentGenerations: intent.consumerAttachmentGenerations, projectionIntentId: intent.effectIdentity });
          const prepared = await options.agentAccess.prepare(projectionCommand);
          if (prepared.status !== "ready") throw new Error("recovery projection preparation failed");
          const authorization = sealPackageAuthorization({ planDigest: prepared.planDigest, packageId: revision.manifest.packageId, packageRevision: revision.manifest.revision, installationGeneration: installation.generation, installationId: installation.installationId, targetId: intent.targetId, contributionId: intent.contributionId, projectionIntentId: intent.effectIdentity });
          const settled = await options.agentAccess.apply(prepared.planId, authorization);
          if (choice === "rollback_original_generation") settle(settled, "rolled_back");
          else if (settled.status !== "applied" && settled.status !== "removed") throw new Error("recovery projection did not settle");
          else settle(settled, settled.status);
          updatePackageProjectionIntentInspection(options.database, { installationId: installation.installationId, targetId: intent.targetId, contributionId: intent.contributionId }, choice === "rollback_original_generation" ? "not_applied" : "settled_exact", clock());
        }
        const updatingGeneration = installation.currentRevision !== undefined && installation.currentRevision !== installation.revision;
        const retargetingGeneration = installation.currentRevision === installation.revision && intents.length > 1;
        const lifecycleState = choice === "rollback_original_generation" ? (updatingGeneration || retargetingGeneration ? installation.desiredState : "disabled") : installation.desiredState;
        if (choice === "rollback_original_generation" && updatingGeneration) settlePackageInstallationRollback(options.database, installation.installationId, installation.desiredState, clock(), installation.generation);
        else setPackageInstallationState(options.database, installation.installationId, lifecycleState, installation.revision, clock());
        const settledRevision = choice === "rollback_original_generation" ? installation.currentRevision ?? installation.revision : installation.revision;
        return { schema: "PackageResultV1", status: "applied", planId, packageId: installation.packageId, revision: settledRevision, installationId: installation.installationId, lifecycleState };
      } catch {
        try { setPackageInstallationState(options.database, installation.installationId, "recovery_required", installation.revision, clock()); } catch { /* preserve durable recovery state */ }
        return { schema: "PackageResultV1", status: "rejected", planId, reason: "apply_failed" };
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
      catch { options.database.exec("ROLLBACK"); return { schema: "PackageResultV1", status: "rejected", planId, reason: "apply_failed" }; }
      return { schema: "PackageResultV1", status: "applied", planId, packageId: manifest.packageId, revision, installationId, lifecycleState: "uninstalled" };
    }
    const snapshotFiles = pendingSnapshot ?? listPackageRevisionFiles(options.database, manifest.packageId, revision);
    const hasProjection = manifest.contributions.some((contribution) => contribution.kind === "skill" || contribution.kind === "engine_extension");
    if (snapshotFiles.length === 0 && hasProjection) return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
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
        stagePackageInstallationTransition(options.database, installationId, generation, desiredState, clock(), lifecycleCommand?.kind === "retarget" ? revision : undefined, lifecycleCommand?.kind === "retarget" ? existingTrust : undefined);
        if (lifecycleCommand?.kind === "enable" && installationTrust !== undefined && !bindPackageInstallationTrust(options.database, installationId, installationTrust, clock())) throw new Error("Package executable trust rebind was rejected");
      }
      if (lifecycleCommand?.kind === "update" || lifecycleCommand?.kind === "retarget") markPackageInstallationUpdating(options.database, installationId, clock());
      else setPackageInstallationState(options.database, installationId, lifecycleCommand === undefined && desiredState === "disabled" ? "disabled" : "staged", undefined, clock());
      options.database.exec("COMMIT");
    } catch {
      options.database.exec("ROLLBACK");
      try { options.artifacts?.reconcile(); } catch { /* leave explicit artifact recovery to the next owner start */ }
      return { schema: "PackageResultV1", status: "rejected", planId, reason: "apply_failed" };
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
        return { schema: "PackageResultV1", status: "rejected", planId, reason: "apply_failed" };
      }
      if (plan.command.kind === "uninstall") {
        try {
          setPackageInstallationState(options.database, installationId, "disabled", revision, clock());
          options.database.exec("BEGIN IMMEDIATE");
          if (!deleteDisabledPackage(options.database, installationId, manifest.packageId)) throw new Error("Package uninstall generation changed");
          options.database.exec("COMMIT");
        } catch { try { options.database.exec("ROLLBACK"); } catch {} await compensateFinalStateFailure(); return { schema: "PackageResultV1", status: "rejected", planId, reason: "apply_failed" }; }
        return { schema: "PackageResultV1", status: "applied", planId, packageId: manifest.packageId, revision, installationId, lifecycleState: "uninstalled" };
      }
      const lifecycleState = desiredState === "enabled" ? "enabled" : "disabled";
      try { setPackageInstallationState(options.database, installationId, lifecycleState, revision, clock()); }
      catch { await compensateFinalStateFailure(); return { schema: "PackageResultV1", status: "rejected", planId, reason: "apply_failed" }; }
      return { schema: "PackageResultV1", status: "applied", planId, packageId: manifest.packageId, revision, installationId, lifecycleState };
    }
    let prepared: import("../internal/agents/package-projection.js").SealedPackageProjectionPlanV1 | undefined;
    let preparedReceipt: Omit<PackageProjectionReceiptV1, "status" | "receiptDigest"> | undefined;
    const additionalPrepared: Extract<import("../internal/agents/package-projection.js").SealedPackageProjectionPlanV1, { readonly status: "ready" }>[] = [];
    try {
      const priorReceipts = (plan.command.kind === "update" || plan.command.kind === "retarget") && existing !== undefined ? listPackageProjectionReceipts(options.database, existing.installationId).filter((receipt) => receipt.status === "applied") : [];
      const priorIntents = (plan.command.kind === "update" || plan.command.kind === "retarget") && existing !== undefined ? listPackageProjectionIntents(options.database, existing.installationId) : [];
      const priorReceipt = priorReceipts[0];
      const priorIntent = priorIntents.find((intent) => intent.targetId === priorReceipt?.attachmentId && intent.contributionId === priorReceipt?.contributionId);
      if (plan.command.kind === "update" && (priorReceipt === undefined || priorIntent === undefined)) throw new Error("Package update has no durable prior projection");
      if (plan.command.kind === "retarget" && (priorReceipt === undefined || priorIntent === undefined || priorReceipt.attachmentId === plan.command.targetAttachmentId)) throw new Error("Package retarget has no distinct prior projection");
      const skillContribution = manifest.contributions.find((entry) => entry.kind === "skill");
      const fanoutTargets = (plan.command.kind === "install" || plan.command.kind === "update") && skillContribution !== undefined && options.agentAccess.packageProjectionTargets !== undefined
        ? await options.agentAccess.packageProjectionTargets(manifest, skillContribution.contributionId)
        : [];
      const currentTargetFor = (receipt: PackageProjectionReceiptV1 | undefined) => receipt === undefined ? undefined : fanoutTargets.find((target) => target.attachmentId === receipt.attachmentId || target.consumerAttachmentGenerations.some((consumer) => consumer.attachmentId === receipt.attachmentId));
      const priorTarget = currentTargetFor(priorReceipt);
      const primaryTarget = plan.command.kind === "update" ? priorTarget : fanoutTargets[0];
      const targetAttachmentId = plan.command.kind === "retarget" ? plan.command.targetAttachmentId : priorReceipt?.attachmentId ?? primaryTarget?.attachmentId ?? "pending";
      const targetAttachmentGeneration = plan.command.kind === "retarget" ? plan.command.targetAttachmentGeneration : priorTarget?.attachmentGeneration ?? priorReceipt?.attachmentGeneration ?? primaryTarget?.attachmentGeneration ?? 0;
      const projectionCommand = sealPackageProjectionCommand({
        kind: desiredState === "disabled" ? "remove_package_fragment" : "install_package_fragment",
        packageId: manifest.packageId,
        packageRevision: revision,
        installationId,
        installationGeneration: generation,
        attachmentId: targetAttachmentId,
        attachmentGeneration: targetAttachmentGeneration,
        contributionId: manifest.contributions.find((entry) => entry.kind === "skill")?.contributionId ?? manifest.contributions.find((entry) => entry.kind === "engine_extension")?.contributionId ?? "",
        manifest,
        snapshotFiles,
        desiredState,
        canonicalProjectionTarget: plan.command.kind === "retarget" ? undefined : priorIntent?.canonicalTarget,
        consumerAttachmentGenerations: plan.command.kind === "retarget" ? [{ attachmentId: targetAttachmentId, generation: targetAttachmentGeneration }] : priorTarget?.consumerAttachmentGenerations ?? primaryTarget?.consumerAttachmentGenerations ?? priorIntent?.consumerAttachmentGenerations,
      });
      const projectionPlan = await options.agentAccess.prepare(projectionCommand);
      if (projectionPlan.status !== "ready" || projectionPlan.receipt === undefined) throw new Error("Package projection preparation was rejected");
      prepared = projectionPlan;
      preparedReceipt = projectionPlan.receipt;
      if (plan.command.kind === "install" && skillContribution !== undefined) {
        for (const target of fanoutTargets.slice(1)) {
          const extra = await options.agentAccess.prepare(sealPackageProjectionCommand({
            kind: "install_package_fragment", packageId: manifest.packageId, packageRevision: revision,
            installationId, installationGeneration: generation, attachmentId: target.attachmentId,
            attachmentGeneration: target.attachmentGeneration, contributionId: skillContribution.contributionId,
            manifest, snapshotFiles, desiredState: "enabled", consumerAttachmentGenerations: target.consumerAttachmentGenerations,
          }));
          if (extra.status !== "ready" || extra.receipt === undefined || extra.intent === undefined) throw new Error("Package Skill projection fan-out was rejected");
          additionalPrepared.push(extra);
        }
      }
      if (plan.command.kind === "update") {
        for (const receipt of priorReceipts.slice(1)) {
          const intent = priorIntents.find((candidate) => candidate.targetId === receipt.attachmentId && candidate.contributionId === receipt.contributionId);
          if (intent === undefined) throw new Error("Package update has no durable target intent");
          const target = currentTargetFor(receipt);
          const extra = await options.agentAccess.prepare(sealPackageProjectionCommand({
            kind: "install_package_fragment", packageId: manifest.packageId, packageRevision: revision,
            installationId, installationGeneration: generation, attachmentId: receipt.attachmentId,
            attachmentGeneration: target?.attachmentGeneration ?? receipt.attachmentGeneration, contributionId: receipt.contributionId,
            manifest, snapshotFiles, desiredState: "enabled", canonicalProjectionTarget: intent.canonicalTarget,
            consumerAttachmentGenerations: target?.consumerAttachmentGenerations ?? intent.consumerAttachmentGenerations,
          }));
          if (extra.status !== "ready" || extra.receipt === undefined || extra.intent === undefined) throw new Error("Package update projection preparation was rejected");
          additionalPrepared.push(extra);
        }
      }
      if (plan.command.kind === "install") {
        for (const contribution of manifest.contributions.filter((entry) => entry.kind === "engine_extension")) {
          const extra = await options.agentAccess.prepare(sealPackageProjectionCommand({ kind: "install_package_fragment", packageId: manifest.packageId, packageRevision: revision, installationId, installationGeneration: generation, attachmentId: "pending", attachmentGeneration: 0, contributionId: contribution.contributionId, manifest, snapshotFiles, desiredState: "enabled", consumerAttachmentGenerations: undefined }));
          if (extra.status !== "ready" || extra.receipt === undefined || extra.intent === undefined) throw new Error("Package extension projection preparation was rejected");
          additionalPrepared.push(extra);
        }
      }
      const oldRemovalPlan = plan.command.kind === "retarget" && priorReceipt !== undefined && priorIntent !== undefined ? await options.agentAccess.prepare(sealPackageProjectionCommand({
        kind: "remove_package_fragment", packageId: manifest.packageId, packageRevision: revision,
        installationId, installationGeneration: generation, attachmentId: priorReceipt.attachmentId,
        attachmentGeneration: priorReceipt.attachmentGeneration, contributionId: priorReceipt.contributionId,
        manifest, snapshotFiles, desiredState: "disabled", canonicalProjectionTarget: priorIntent.canonicalTarget,
        consumerAttachmentGenerations: priorIntent.consumerAttachmentGenerations, projectionIntentId: priorIntent.effectIdentity,
      })) : undefined;
      if (plan.command.kind === "retarget" && (oldRemovalPlan?.status !== "ready" || oldRemovalPlan.receipt === undefined || oldRemovalPlan.intent === undefined)) throw new Error("Package old target removal preparation was rejected");
      options.database.exec("BEGIN IMMEDIATE");
      try {
        if (preparedReceipt === undefined) throw new Error("Package projection receipt disappeared");
        stagePackageProjectionReceipt(options.database, preparedReceipt, clock());
        if (prepared.intent === undefined) throw new Error("Package projection intent was not returned by AgentAccess");
        upsertPackageProjectionIntent(options.database, { installationId, packageId: preparedReceipt.packageId, packageRevision: preparedReceipt.packageRevision, installationGeneration: preparedReceipt.installationGeneration, targetId: preparedReceipt.attachmentId, contributionId: preparedReceipt.contributionId, ownershipMarker: "enclavis-connect:package-projection:v1", desiredState: desiredState === "enabled" ? "present" : "absent", expectedDigest: preparedReceipt.afterDigest, inspectionState: "not_applied", ...prepared.intent }, clock());
        for (const extra of additionalPrepared) {
          if (extra.receipt === undefined || extra.intent === undefined) throw new Error("Package extension receipt disappeared");
          stagePackageProjectionReceipt(options.database, extra.receipt, clock());
          upsertPackageProjectionIntent(options.database, { installationId, packageId: extra.receipt.packageId, packageRevision: extra.receipt.packageRevision, installationGeneration: extra.receipt.installationGeneration, targetId: extra.receipt.attachmentId, contributionId: extra.receipt.contributionId, ownershipMarker: "enclavis-connect:package-projection:v1", desiredState: "present", expectedDigest: extra.receipt.afterDigest, inspectionState: "not_applied", ...extra.intent }, clock());
        }
        if (oldRemovalPlan?.status === "ready" && oldRemovalPlan.receipt !== undefined && oldRemovalPlan.intent !== undefined) {
          stagePackageProjectionReceipt(options.database, oldRemovalPlan.receipt, clock());
          upsertPackageProjectionIntent(options.database, { installationId, packageId: oldRemovalPlan.receipt.packageId, packageRevision: oldRemovalPlan.receipt.packageRevision, installationGeneration: oldRemovalPlan.receipt.installationGeneration, targetId: oldRemovalPlan.receipt.attachmentId, contributionId: oldRemovalPlan.receipt.contributionId, ownershipMarker: "enclavis-connect:package-projection:v1", desiredState: "absent", expectedDigest: oldRemovalPlan.receipt.afterDigest, inspectionState: "not_applied", ...oldRemovalPlan.intent }, clock());
        }
        if (plan.command.kind === "update" || plan.command.kind === "retarget") markPackageInstallationUpdating(options.database, installationId, clock());
        else setPackageInstallationState(options.database, installationId, "applying", undefined, clock());
        options.database.exec("COMMIT");
      } catch (error) {
        options.database.exec("ROLLBACK");
        throw error;
      }
      if (preparedReceipt === undefined) throw new Error("Package projection receipt disappeared");
      const authorization = sealPackageAuthorization({ planDigest: prepared.planDigest, packageId: manifest.packageId, packageRevision: revision, installationGeneration: generation, installationId, targetId: preparedReceipt.attachmentId, contributionId: preparedReceipt.contributionId });
      const settled = await options.agentAccess.apply(prepared.planId, authorization);
      if (settled.status !== "applied" && settled.status !== "removed") throw new Error("Package projection did not settle");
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
        if (extra.receipt === undefined) throw new Error("Package extension receipt disappeared");
        const extraAuthorization = sealPackageAuthorization({ planDigest: extra.planDigest, packageId: manifest.packageId, packageRevision: revision, installationGeneration: generation, installationId, targetId: extra.receipt.attachmentId, contributionId: extra.receipt.contributionId });
        const extraSettled = await options.agentAccess.apply(extra.planId, extraAuthorization);
        if (extraSettled.status !== "applied") throw new Error("Package extension projection did not settle");
        options.database.exec("BEGIN IMMEDIATE");
        try {
          settlePackageProjectionReceipt(options.database, { installationId, attachmentId: extra.receipt.attachmentId, contributionId: extra.receipt.contributionId, status: extraSettled.status, receiptDigest: extraSettled.receiptDigest }, clock());
          updatePackageProjectionIntentInspection(options.database, { installationId, targetId: extra.receipt.attachmentId, contributionId: extra.receipt.contributionId }, "settled_exact", clock());
          options.database.exec("COMMIT");
        } catch (error) { options.database.exec("ROLLBACK"); throw error; }
      }
      if (plan.command.kind === "retarget" && priorReceipt !== undefined && priorIntent !== undefined) {
        if (oldRemovalPlan === undefined || oldRemovalPlan.status !== "ready" || oldRemovalPlan.receipt === undefined) throw new Error("Package old target removal plan disappeared");
        const oldReceipt = oldRemovalPlan.receipt;
        const oldAuthorization = sealPackageAuthorization({ planDigest: oldRemovalPlan.planDigest, packageId: manifest.packageId, packageRevision: revision, installationGeneration: generation, installationId, targetId: oldReceipt.attachmentId, contributionId: oldReceipt.contributionId });
        const oldSettled = await options.agentAccess.apply(oldRemovalPlan.planId, oldAuthorization);
        if (oldSettled.status !== "removed") throw new Error("Package old target removal did not settle");
        options.database.exec("BEGIN IMMEDIATE");
        try {
          settlePackageProjectionReceipt(options.database, { installationId, attachmentId: oldReceipt.attachmentId, contributionId: oldReceipt.contributionId, status: oldSettled.status, receiptDigest: oldSettled.receiptDigest }, clock());
          updatePackageProjectionIntentInspection(options.database, { installationId, targetId: oldReceipt.attachmentId, contributionId: oldReceipt.contributionId }, "settled_exact", clock());
          options.database.exec("COMMIT");
        } catch (error) { options.database.exec("ROLLBACK"); throw error; }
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
        return { schema: "PackageResultV1", status: "rejected", planId, reason: "apply_failed" };
      }
      return { schema: "PackageResultV1", status: "applied", planId, packageId: manifest.packageId, revision, installationId, lifecycleState: lifecycleCommand?.kind === "uninstall" ? "uninstalled" : desiredState };
    } catch {
      const recovery = plan.command.kind === "update" || plan.command.kind === "retarget" ? "recovery_required" as const : "rolled_back" as const;
      if (additionalPrepared.length > 0) {
        try {
          setPackageInstallationState(options.database, installationId, "recovery_required", existing?.revision, clock());
        } catch { /* preserve the staged ledger for startup reconciliation */ }
        return { schema: "PackageResultV1", status: "rejected", planId, reason: "apply_failed" };
      }
      if (preparedReceipt !== undefined) {
        const terminalReceipt = { ...preparedReceipt, status: recovery, receiptDigest: digest(JSON.stringify({ ...preparedReceipt, status: recovery })) };
        options.database.exec("BEGIN IMMEDIATE");
        try {
          settlePackageProjectionReceipt(options.database, { installationId, attachmentId: preparedReceipt.attachmentId, contributionId: preparedReceipt.contributionId, status: recovery, receiptDigest: terminalReceipt.receiptDigest }, clock(), plan.command.kind === "update" || plan.command.kind === "retarget");
          updatePackageProjectionIntentInspection(options.database, { installationId, targetId: preparedReceipt.attachmentId, contributionId: preparedReceipt.contributionId }, "not_applied", clock());
          if (plan.command.kind === "update" || plan.command.kind === "retarget") setPackageInstallationState(options.database, installationId, "recovery_required", existing?.revision, clock());
          else setPackageInstallationState(options.database, installationId, "failed", undefined, clock());
          options.database.exec("COMMIT");
        } catch (error) {
          options.database.exec("ROLLBACK");
          throw error;
        }
      } else {
        // Preparation can fail before a receipt exists (for example because a
        // user edited the native Skill). The staged row must not remain
        // misleadingly in `applying`; no native change was proved.
        try {
          if (plan.command.kind === "update" || plan.command.kind === "retarget") setPackageInstallationState(options.database, installationId, "recovery_required", existing?.revision, clock());
          else setPackageInstallationState(options.database, installationId, "failed", revision, clock());
        } catch { /* preserve the durable applying state for recovery */ }
      }
      return { schema: "PackageResultV1", status: "rejected", planId, reason: "apply_failed" };
    }
  };
  const reconcile = async (): Promise<void> => {
    for (const installation of listPackageInstallations(options.database)) {
      const revision = findPackageRevision(options.database, installation.packageId, installation.revision);
      if (revision === undefined) continue;
      const receipts = listPackageProjectionReceipts(options.database, installation.installationId);
      const intents = listPackageProjectionIntents(options.database, installation.installationId);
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
      for (const intent of intents) {
        const receipt = receipts.find((candidate) => candidate.attachmentId === intent.targetId && candidate.contributionId === intent.contributionId);
        if (receipt === undefined) continue;
        const inspectionCommand = sealPackageProjectionCommand({ kind: "inspect_package_fragment", packageId: revision.manifest.packageId, packageRevision: revision.manifest.revision, installationId: installation.installationId, installationGeneration: installation.generation, attachmentId: intent.targetId, attachmentGeneration: receipt.attachmentGeneration, contributionId: intent.contributionId, manifest: revision.manifest, snapshotFiles: listPackageRevisionFiles(options.database, revision.manifest.packageId, revision.manifest.revision, intent.contributionId), desiredState: intent.desiredState === "present" ? "enabled" : "disabled", receipt, canonicalProjectionTarget: intent.canonicalTarget, consumerAttachmentGenerations: intent.consumerAttachmentGenerations, projectionIntentId: intent.effectIdentity });
        const inspectionPlan = await options.agentAccess.prepare(inspectionCommand);
        if (inspectionPlan.status !== "ready" || inspectionPlan.inspection === undefined) continue;
        updatePackageProjectionIntentInspection(options.database, { installationId: intent.installationId, targetId: intent.targetId, contributionId: intent.contributionId }, inspectionPlan.inspection.state, clock());
        if (inspectionPlan.inspection.state === "settled_exact") {
          setPackageInstallationState(options.database, installation.installationId, intent.desiredState === "present" ? "enabled" : "disabled", installation.revision, clock());
        } else {
          setPackageInstallationState(options.database, installation.installationId, "recovery_required", installation.revision, clock());
        }
      }
    }
  };
  return { snapshot, prepare, apply, resolveRecipe, reconcile };
};
