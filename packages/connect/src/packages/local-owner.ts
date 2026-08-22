import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { canonicalJson } from "../internal/canonical-json.js";
import { validateOwnerConfirmation } from "../contracts/validation.js";
import type { OwnerConfirmationV1, PackageCommandV1, PackageManifestV1, PackagePlanV1, PackageResultV1, PackageSnapshotV1, PackageSummaryV1, ReadyPackagePlanV1 } from "../contracts/types.js";
import { findPackageRevision, insertPackageRevision, insertPackageRevisionFiles, listPackageInstallations, listPackageRevisionFiles, nextPackageInstallationGeneration, nextPackageRevision, stagePackageInstallation, stagePackageInstallationTransition, setPackageInstallationState, updatePackageProjectionIntentInspection, upsertPackageProjectionIntent } from "../internal/persistence/package-store.js";
import type { Packages } from "./index.js";
import { normalizeSkillDirectory } from "./skill-normalizer.js";
import { packageReceiptDigest, type PackageProjectionEffectV1, type PackageProjectionSnapshotFileV1 } from "../internal/agents/package-projection.js";
import { listPackageProjectionIntents, listPackageProjectionReceipts, settlePackageProjectionReceipt, stagePackageProjectionReceipt } from "../internal/persistence/package-store.js";

const digest = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");
const now = (): string => new Date().toISOString();
const rejected = (planId: string, reason: "invalid_command" | "source_changed" | "conflict"): PackagePlanV1 => ({ schema: "PackagePlanV1", planId, status: "rejected", reason });

/** Owner-local Package implementation. Native writes are deliberately delegated to AgentAccess. */
export const createLocalPackages = (options: { readonly database: DatabaseSync; readonly now?: () => string; readonly projectionEffect?: PackageProjectionEffectV1; readonly projectionEffectFactory?: (manifest: PackageManifestV1, installationId: string, installationGeneration: number) => Promise<PackageProjectionEffectV1 | undefined> }): Packages => {
  const clock = options.now ?? now;
  const pending = new Map<string, ReadyPackagePlanV1>();
  const pendingEffects = new Map<string, PackageProjectionEffectV1 | undefined>();
  const pendingSnapshots = new Map<string, readonly PackageProjectionSnapshotFileV1[]>();
  const snapshot = async (): Promise<PackageSnapshotV1> => ({
    schema: "PackageSnapshotV1",
    packages: listPackageInstallations(options.database).map((row): PackageSummaryV1 => {
      const revision = findPackageRevision(options.database, row.packageId, row.revision);
      return { packageId: row.packageId, revision: row.revision, label: revision?.manifest.label ?? row.packageId, rootSha256: revision?.rootSha256 ?? "0".repeat(64), desiredState: row.desiredState, lifecycleState: row.lifecycleState };
    }),
  });
  const prepare = async (command: PackageCommandV1): Promise<PackagePlanV1> => {
    const planId = randomUUID();
    let manifest: PackageManifestV1;
    if (command.kind === "install") {
      if (command.source.kind !== "local_directory") return rejected(planId, "invalid_command");
      try {
        manifest = normalizeSkillDirectory({ rootPath: command.source.rootPath, locator: command.source.locator, label: command.label, license: command.license });
      } catch {
        return rejected(planId, "invalid_command");
      }
    } else {
      const installation = listPackageInstallations(options.database).find((row) => row.packageId === command.packageId && row.revision === command.revision && row.lifecycleState !== "uninstalled");
      const revision = findPackageRevision(options.database, command.packageId, command.revision);
      if (installation === undefined || revision === undefined) return rejected(planId, "conflict");
      if (command.kind === "enable" && installation.lifecycleState === "enabled") return rejected(planId, "conflict");
      if ((command.kind === "disable" || command.kind === "uninstall") && installation.lifecycleState !== "enabled") return rejected(planId, "conflict");
      manifest = revision.manifest;
    }
    const revision = command.kind === "install" ? nextPackageRevision(options.database, manifest.packageId) : manifest.revision;
    const frozenManifest = Object.freeze({ ...manifest, revision });
    const planDigest = digest(canonicalJson({ command, manifest: frozenManifest }) ?? "");
    const plan: ReadyPackagePlanV1 = { schema: "PackagePlanV1", planId, status: "ready", command, manifest: frozenManifest, planDigest, expiresAt: new Date(Date.parse(clock()) + 5 * 60_000).toISOString() };
    let effect = options.projectionEffect;
    if (effect === undefined && options.projectionEffectFactory !== undefined && (command.kind === "install" ? command.desiredState === "enabled" : true)) {
      effect = await options.projectionEffectFactory(frozenManifest, planId, 0);
      if (effect === undefined) return rejected(planId, "conflict");
    }
    pending.set(planId, plan);
    pendingEffects.set(planId, effect);
    if (command.kind === "install") {
      try {
        const contribution = manifest.contributions.find((entry) => entry.kind === "skill");
        if (contribution === undefined || contribution.kind !== "skill") throw new Error("missing skill contribution");
        pendingSnapshots.set(planId, contribution.files.map((file) => {
          const bytes = readFileSync(join(command.source.rootPath, file.path));
          if (digest(bytes) !== file.sha256 || bytes.byteLength !== file.size) throw new Error("source changed");
          return { path: file.path, bytes, sha256: file.sha256, size: file.size };
        }));
      } catch {
        pending.delete(planId); pendingEffects.delete(planId);
        return rejected(planId, "source_changed");
      }
    }
    return plan;
  };
  const apply = async (planId: string, confirmation: OwnerConfirmationV1): Promise<PackageResultV1> => {
    const plan = pending.get(planId);
    if (plan === undefined) return { schema: "PackageResultV1", status: "rejected", planId, reason: "invalid_confirmation" };
    pending.delete(planId);
    const pendingEffect = pendingEffects.get(planId);
    pendingEffects.delete(planId);
    const pendingSnapshot = pendingSnapshots.get(planId);
    pendingSnapshots.delete(planId);
    if (!validateOwnerConfirmation(confirmation) || confirmation.planId !== plan.planId || confirmation.planDigest !== plan.planDigest) return { schema: "PackageResultV1", status: "rejected", planId, reason: "invalid_confirmation" };
    if (confirmation.decision !== "approve") return { schema: "PackageResultV1", status: "rejected", planId, reason: "owner_denied" };
    if (Date.parse(plan.expiresAt) <= Date.parse(clock())) return { schema: "PackageResultV1", status: "rejected", planId, reason: "plan_expired" };
    if (plan.command.kind === "install") {
      try {
        const current = normalizeSkillDirectory({ rootPath: plan.command.source.rootPath, locator: plan.command.source.locator, packageId: plan.manifest.packageId, label: plan.command.label, license: plan.command.license });
        if (current.rootSha256 !== plan.manifest.rootSha256) return { schema: "PackageResultV1", status: "rejected", planId, reason: "source_changed" };
      } catch {
        return { schema: "PackageResultV1", status: "rejected", planId, reason: "source_changed" };
      }
    }
    const manifest = plan.manifest;
    const revision = manifest.revision;
    const lifecycleCommand = plan.command.kind === "install" ? undefined : plan.command;
    const desiredState = plan.command.kind === "install" ? plan.command.desiredState : plan.command.kind === "enable" ? "enabled" : "disabled";
    const existing = lifecycleCommand === undefined ? undefined : listPackageInstallations(options.database).find((row) => row.packageId === lifecycleCommand.packageId && row.revision === lifecycleCommand.revision && row.lifecycleState !== "uninstalled");
    if (lifecycleCommand !== undefined && existing === undefined) return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
    const installationId = existing?.installationId ?? randomUUID();
    const generation = nextPackageInstallationGeneration(options.database, manifest.packageId);
    const snapshotFiles = pendingSnapshot ?? listPackageRevisionFiles(options.database, manifest.packageId, revision);
    if (snapshotFiles.length === 0) return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
    let projectionEffect = pendingEffect;
    if (desiredState === "enabled" && options.projectionEffect === undefined && options.projectionEffectFactory !== undefined) {
      projectionEffect = await options.projectionEffectFactory(manifest, installationId, generation);
      if (projectionEffect === undefined) return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
    }
    if (desiredState === "disabled" && lifecycleCommand !== undefined && options.projectionEffect === undefined && options.projectionEffectFactory !== undefined) {
      projectionEffect = await options.projectionEffectFactory(manifest, installationId, generation);
      if (projectionEffect === undefined) return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
    }
    if (lifecycleCommand !== undefined && desiredState === "disabled" && projectionEffect?.prepareRemoval === undefined) {
      return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
    }
    options.database.exec("BEGIN IMMEDIATE");
    try {
      if (lifecycleCommand === undefined) {
        insertPackageRevision(options.database, { packageId: manifest.packageId, revision, manifest, rootSha256: manifest.rootSha256, sourceLocator: manifest.source.locator, license: manifest.license }, clock());
        insertPackageRevisionFiles(options.database, manifest.packageId, revision, snapshotFiles, clock());
        stagePackageInstallation(options.database, { installationId, packageId: manifest.packageId, revision, generation, desiredState }, clock());
      } else {
        stagePackageInstallationTransition(options.database, installationId, generation, desiredState, clock());
      }
      setPackageInstallationState(options.database, installationId, lifecycleCommand === undefined && desiredState === "disabled" ? "disabled" : "staged", undefined, clock());
      options.database.exec("COMMIT");
    } catch {
      options.database.exec("ROLLBACK");
      return { schema: "PackageResultV1", status: "rejected", planId, reason: "apply_failed" };
    }
    if (projectionEffect === undefined) {
      const lifecycleState = lifecycleCommand?.kind === "uninstall" ? "uninstalled" : desiredState === "disabled" ? "disabled" : "staged";
      setPackageInstallationState(options.database, installationId, lifecycleState, lifecycleState === "staged" ? undefined : revision, clock());
      return { schema: "PackageResultV1", status: "applied", planId, packageId: manifest.packageId, revision, installationId, lifecycleState };
    }
    let prepared;
    try {
      const preparedPromise = lifecycleCommand !== undefined && desiredState === "disabled"
        ? projectionEffect.prepareRemoval?.(manifest, installationId, generation, snapshotFiles)
        : projectionEffect.prepare(manifest, installationId, generation, snapshotFiles);
      if (preparedPromise === undefined) throw new Error("Package projection removal is unsupported");
      prepared = await preparedPromise;
      options.database.exec("BEGIN IMMEDIATE");
      try {
        stagePackageProjectionReceipt(options.database, prepared.receipt, clock());
        upsertPackageProjectionIntent(options.database, { installationId, packageId: prepared.receipt.packageId, packageRevision: prepared.receipt.packageRevision, installationGeneration: prepared.receipt.installationGeneration, targetId: prepared.receipt.attachmentId, contributionId: prepared.receipt.contributionId, ownershipMarker: "enclavis-connect:package-projection:v1", desiredState: desiredState === "enabled" ? "present" : "absent", expectedDigest: prepared.receipt.afterDigest, inspectionState: "not_applied" }, clock());
        setPackageInstallationState(options.database, installationId, "applying", undefined, clock());
        options.database.exec("COMMIT");
      } catch (error) {
        options.database.exec("ROLLBACK");
        throw error;
      }
      const settled = await projectionEffect.apply(prepared);
      options.database.exec("BEGIN IMMEDIATE");
      try {
        settlePackageProjectionReceipt(options.database, { installationId, attachmentId: prepared.receipt.attachmentId, contributionId: prepared.receipt.contributionId, status: settled.status, receiptDigest: settled.receiptDigest }, clock());
        updatePackageProjectionIntentInspection(options.database, { installationId, targetId: prepared.receipt.attachmentId, contributionId: prepared.receipt.contributionId }, settled.status === "applied" || settled.status === "removed" ? "settled_exact" : "not_applied", clock());
        const lifecycleState = lifecycleCommand?.kind === "uninstall" ? "uninstalled" : desiredState === "enabled" ? "enabled" : settled.status === "removed" ? "disabled" : "disabled";
        setPackageInstallationState(options.database, installationId, lifecycleState, revision, clock());
        options.database.exec("COMMIT");
      } catch (error) {
        options.database.exec("ROLLBACK");
        throw error;
      }
      return { schema: "PackageResultV1", status: "applied", planId, packageId: manifest.packageId, revision, installationId, lifecycleState: lifecycleCommand?.kind === "uninstall" ? "uninstalled" : desiredState };
    } catch {
      const recovery = prepared === undefined ? "rolled_back" : await projectionEffect.rollback(prepared);
      if (prepared !== undefined) {
        const terminalReceipt = { ...prepared.receipt, status: recovery, receiptDigest: packageReceiptDigest({ ...prepared.receipt, status: recovery }) };
        options.database.exec("BEGIN IMMEDIATE");
        try {
          settlePackageProjectionReceipt(options.database, { installationId, attachmentId: prepared.receipt.attachmentId, contributionId: prepared.receipt.contributionId, status: recovery, receiptDigest: terminalReceipt.receiptDigest }, clock());
          updatePackageProjectionIntentInspection(options.database, { installationId, targetId: prepared.receipt.attachmentId, contributionId: prepared.receipt.contributionId }, recovery === "recovery_required" ? "conflict" : "not_applied", clock());
          setPackageInstallationState(options.database, installationId, recovery === "recovery_required" ? "recovery_required" : "failed", undefined, clock());
          options.database.exec("COMMIT");
        } catch (error) {
          options.database.exec("ROLLBACK");
          throw error;
        }
      } else {
        // Preparation can fail before a receipt exists (for example because a
        // user edited the native Skill). The staged row must not remain
        // misleadingly in `applying`; no native change was proved.
        try { setPackageInstallationState(options.database, installationId, "failed", revision, clock()); } catch { /* preserve the durable applying state for recovery */ }
      }
      return { schema: "PackageResultV1", status: "rejected", planId, reason: recovery === "recovery_required" ? "apply_failed" : "apply_failed" };
    }
  };
  const reconcile = async (): Promise<void> => {
    for (const installation of listPackageInstallations(options.database)) {
      const revision = findPackageRevision(options.database, installation.packageId, installation.revision);
      if (revision === undefined) continue;
      const receipts = listPackageProjectionReceipts(options.database, installation.installationId);
      for (const intent of listPackageProjectionIntents(options.database, installation.installationId)) {
        const receipt = receipts.find((candidate) => candidate.attachmentId === intent.targetId && candidate.contributionId === intent.contributionId);
        if (receipt === undefined) continue;
        const effect = options.projectionEffect ?? (options.projectionEffectFactory === undefined ? undefined : await options.projectionEffectFactory(revision.manifest, installation.installationId, installation.generation));
        if (effect?.inspect === undefined) continue;
        const inspection = await effect.inspect(revision.manifest, receipt);
        updatePackageProjectionIntentInspection(options.database, { installationId: intent.installationId, targetId: intent.targetId, contributionId: intent.contributionId }, inspection.state, clock());
        if (inspection.state === "settled_exact") {
          setPackageInstallationState(options.database, installation.installationId, intent.desiredState === "present" ? "enabled" : "disabled", installation.revision, clock());
        } else {
          setPackageInstallationState(options.database, installation.installationId, "recovery_required", installation.revision, clock());
        }
      }
    }
  };
  return { snapshot, prepare, apply, reconcile };
};
