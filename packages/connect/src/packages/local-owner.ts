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
import { sealPackageAuthorization, sealPackageProjectionCommand, type PackageProjectionReceiptV1, type PackageProjectionSnapshotFileV1 } from "../internal/agents/package-projection.js";
import type { AgentAccess } from "../agent-access/index.js";
import { listPackageProjectionIntents, listPackageProjectionReceipts, settlePackageProjectionReceipt, stagePackageProjectionReceipt } from "../internal/persistence/package-store.js";

const digest = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");
const now = (): string => new Date().toISOString();
const rejected = (planId: string, reason: "invalid_command" | "source_changed" | "conflict"): PackagePlanV1 => ({ schema: "PackagePlanV1", planId, status: "rejected", reason });

/** Owner-local Package implementation. Native writes are deliberately delegated to AgentAccess. */
export const createLocalPackages = (options: { readonly database: DatabaseSync; readonly agentAccess: AgentAccess; readonly now?: () => string }): Packages => {
  const clock = options.now ?? now;
  const pending = new Map<string, ReadyPackagePlanV1>();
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
    pending.set(planId, plan);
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
    let prepared: import("../internal/agents/package-projection.js").SealedPackageProjectionPlanV1 | undefined;
    let preparedReceipt: Omit<PackageProjectionReceiptV1, "status" | "receiptDigest"> | undefined;
    try {
      const projectionCommand = sealPackageProjectionCommand({
        kind: desiredState === "disabled" ? "remove_package_fragment" : "install_package_fragment",
        packageId: manifest.packageId,
        packageRevision: revision,
        installationId,
        installationGeneration: generation,
        attachmentId: "pending",
        attachmentGeneration: 0,
        contributionId: manifest.contributions.find((entry) => entry.kind === "skill")?.contributionId ?? "",
        manifest,
        snapshotFiles,
        desiredState,
      });
      const projectionPlan = await options.agentAccess.prepare(projectionCommand);
      if (projectionPlan.status !== "ready" || projectionPlan.receipt === undefined) throw new Error("Package projection preparation was rejected");
      prepared = projectionPlan;
      preparedReceipt = projectionPlan.receipt;
      options.database.exec("BEGIN IMMEDIATE");
      try {
        if (preparedReceipt === undefined) throw new Error("Package projection receipt disappeared");
        stagePackageProjectionReceipt(options.database, preparedReceipt, clock());
        if (prepared.intent === undefined) throw new Error("Package projection intent was not returned by AgentAccess");
        upsertPackageProjectionIntent(options.database, { installationId, packageId: preparedReceipt.packageId, packageRevision: preparedReceipt.packageRevision, installationGeneration: preparedReceipt.installationGeneration, targetId: preparedReceipt.attachmentId, contributionId: preparedReceipt.contributionId, ownershipMarker: "enclavis-connect:package-projection:v1", desiredState: desiredState === "enabled" ? "present" : "absent", expectedDigest: preparedReceipt.afterDigest, inspectionState: "not_applied", ...prepared.intent }, clock());
        setPackageInstallationState(options.database, installationId, "applying", undefined, clock());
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
        const lifecycleState = lifecycleCommand?.kind === "uninstall" ? "uninstalled" : desiredState === "enabled" ? "enabled" : settled.status === "removed" ? "disabled" : "disabled";
        setPackageInstallationState(options.database, installationId, lifecycleState, revision, clock());
        options.database.exec("COMMIT");
      } catch (error) {
        options.database.exec("ROLLBACK");
        throw error;
      }
      return { schema: "PackageResultV1", status: "applied", planId, packageId: manifest.packageId, revision, installationId, lifecycleState: lifecycleCommand?.kind === "uninstall" ? "uninstalled" : desiredState };
    } catch {
      const recovery = "rolled_back" as const;
      if (preparedReceipt !== undefined) {
        const terminalReceipt = { ...preparedReceipt, status: recovery, receiptDigest: digest(JSON.stringify({ ...preparedReceipt, status: recovery })) };
        options.database.exec("BEGIN IMMEDIATE");
        try {
          settlePackageProjectionReceipt(options.database, { installationId, attachmentId: preparedReceipt.attachmentId, contributionId: preparedReceipt.contributionId, status: recovery, receiptDigest: terminalReceipt.receiptDigest }, clock());
          updatePackageProjectionIntentInspection(options.database, { installationId, targetId: preparedReceipt.attachmentId, contributionId: preparedReceipt.contributionId }, "not_applied", clock());
          setPackageInstallationState(options.database, installationId, "failed", undefined, clock());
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
      return { schema: "PackageResultV1", status: "rejected", planId, reason: "apply_failed" };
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
        const inspectionCommand = sealPackageProjectionCommand({ kind: "inspect_package_fragment", packageId: revision.manifest.packageId, packageRevision: revision.manifest.revision, installationId: installation.installationId, installationGeneration: installation.generation, attachmentId: intent.targetId, attachmentGeneration: receipt.attachmentGeneration, contributionId: intent.contributionId, manifest: revision.manifest, snapshotFiles: listPackageRevisionFiles(options.database, revision.manifest.packageId, revision.manifest.revision), desiredState: intent.desiredState === "present" ? "enabled" : "disabled", receipt, canonicalProjectionTarget: intent.canonicalTarget, consumerAttachmentGenerations: intent.consumerAttachmentGenerations, projectionIntentId: intent.effectIdentity, intentDigest: intent.effectIdentity });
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
  return { snapshot, prepare, apply, reconcile };
};
