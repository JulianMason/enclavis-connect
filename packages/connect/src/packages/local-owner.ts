import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { canonicalJson } from "../internal/canonical-json.js";
import { validateOwnerConfirmation } from "../contracts/validation.js";
import type { OwnerConfirmationV1, PackageCommandV1, PackageManifestV1, PackagePlanV1, PackageResultV1, PackageSnapshotV1, PackageSummaryV1, ReadyPackagePlanV1 } from "../contracts/types.js";
import { findPackageRevision, insertPackageRevision, listPackageInstallations, nextPackageInstallationGeneration, nextPackageRevision, stagePackageInstallation, setPackageInstallationState } from "../internal/persistence/package-store.js";
import type { Packages } from "./index.js";
import { normalizeSkillDirectory } from "./skill-normalizer.js";
import { packageReceiptDigest, type PackageProjectionEffectV1 } from "../internal/agents/package-projection.js";
import { settlePackageProjectionReceipt, stagePackageProjectionReceipt } from "../internal/persistence/package-store.js";

const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
const now = (): string => new Date().toISOString();
const rejected = (planId: string, reason: "invalid_command" | "source_changed" | "conflict"): PackagePlanV1 => ({ schema: "PackagePlanV1", planId, status: "rejected", reason });

/** Owner-local Package implementation. Native writes are deliberately delegated to AgentAccess. */
export const createLocalPackages = (options: { readonly database: DatabaseSync; readonly now?: () => string; readonly projectionEffect?: PackageProjectionEffectV1; readonly projectionEffectFactory?: (manifest: PackageManifestV1, installationId: string, installationGeneration: number) => Promise<PackageProjectionEffectV1 | undefined> }): Packages => {
  const clock = options.now ?? now;
  const pending = new Map<string, ReadyPackagePlanV1>();
  const pendingEffects = new Map<string, PackageProjectionEffectV1 | undefined>();
  const snapshot = async (): Promise<PackageSnapshotV1> => ({
    schema: "PackageSnapshotV1",
    packages: listPackageInstallations(options.database).map((row): PackageSummaryV1 => {
      const revision = findPackageRevision(options.database, row.packageId, row.revision);
      return { packageId: row.packageId, revision: row.revision, label: revision?.manifest.label ?? row.packageId, rootSha256: revision?.rootSha256 ?? "0".repeat(64), desiredState: row.desiredState, lifecycleState: row.lifecycleState };
    }),
  });
  const prepare = async (command: PackageCommandV1): Promise<PackagePlanV1> => {
    const planId = randomUUID();
    if (command.kind !== "install") return rejected(planId, "invalid_command");
    if (command.source.kind !== "local_directory") return rejected(planId, "invalid_command");
    let manifest;
    try {
      manifest = normalizeSkillDirectory({ rootPath: command.source.rootPath, locator: command.source.locator, label: command.label, license: command.license });
    } catch {
      return rejected(planId, "invalid_command");
    }
    const revision = nextPackageRevision(options.database, manifest.packageId);
    const frozenManifest = Object.freeze({ ...manifest, revision });
    const planDigest = digest(canonicalJson({ command, manifest: frozenManifest }) ?? "");
    const plan: ReadyPackagePlanV1 = { schema: "PackagePlanV1", planId, status: "ready", command, manifest: frozenManifest, planDigest, expiresAt: new Date(Date.parse(clock()) + 5 * 60_000).toISOString() };
    let effect = options.projectionEffect;
    if (effect === undefined && options.projectionEffectFactory !== undefined && command.desiredState === "enabled") {
      effect = await options.projectionEffectFactory(frozenManifest, planId, 0);
      if (effect === undefined) return rejected(planId, "conflict");
    }
    pending.set(planId, plan);
    pendingEffects.set(planId, effect);
    return plan;
  };
  const apply = async (planId: string, confirmation: OwnerConfirmationV1): Promise<PackageResultV1> => {
    const plan = pending.get(planId);
    if (plan === undefined) return { schema: "PackageResultV1", status: "rejected", planId, reason: "invalid_confirmation" };
    pending.delete(planId);
    const pendingEffect = pendingEffects.get(planId);
    pendingEffects.delete(planId);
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
    const desiredState = plan.command.kind === "install" ? plan.command.desiredState : "enabled";
    const installationId = randomUUID();
    const generation = nextPackageInstallationGeneration(options.database, manifest.packageId);
    let projectionEffect = pendingEffect;
    if (desiredState === "enabled" && options.projectionEffect === undefined && options.projectionEffectFactory !== undefined) {
      projectionEffect = await options.projectionEffectFactory(manifest, installationId, generation);
      if (projectionEffect === undefined) return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
    }
    options.database.exec("BEGIN IMMEDIATE");
    try {
      insertPackageRevision(options.database, { packageId: manifest.packageId, revision, manifest, rootSha256: manifest.rootSha256, sourceLocator: manifest.source.locator, license: manifest.license }, clock());
      stagePackageInstallation(options.database, { installationId, packageId: manifest.packageId, revision, generation, desiredState }, clock());
      setPackageInstallationState(options.database, installationId, desiredState === "disabled" ? "disabled" : "staged", undefined, clock());
      options.database.exec("COMMIT");
    } catch {
      options.database.exec("ROLLBACK");
      return { schema: "PackageResultV1", status: "rejected", planId, reason: "apply_failed" };
    }
    if (desiredState === "disabled" || projectionEffect === undefined) {
      return { schema: "PackageResultV1", status: "applied", planId, packageId: manifest.packageId, revision, installationId, lifecycleState: desiredState === "disabled" ? "disabled" : "staged" };
    }
    let prepared;
    try {
      const installation = await projectionEffect.prepare(manifest, installationId, generation);
      prepared = installation;
      options.database.exec("BEGIN IMMEDIATE");
      try {
        stagePackageProjectionReceipt(options.database, installation.receipt, clock());
        setPackageInstallationState(options.database, installationId, "applying", undefined, clock());
        options.database.exec("COMMIT");
      } catch (error) {
        options.database.exec("ROLLBACK");
        throw error;
      }
      const settled = await projectionEffect.apply(installation);
      options.database.exec("BEGIN IMMEDIATE");
      try {
        settlePackageProjectionReceipt(options.database, { installationId, attachmentId: installation.receipt.attachmentId, contributionId: installation.receipt.contributionId, status: settled.status, receiptDigest: settled.receiptDigest }, clock());
        setPackageInstallationState(options.database, installationId, desiredState === "enabled" ? "enabled" : "disabled", revision, clock());
        options.database.exec("COMMIT");
      } catch (error) {
        options.database.exec("ROLLBACK");
        throw error;
      }
      return { schema: "PackageResultV1", status: "applied", planId, packageId: manifest.packageId, revision, installationId, lifecycleState: desiredState };
    } catch {
      const recovery = prepared === undefined ? "rolled_back" : await projectionEffect.rollback(prepared);
      if (prepared !== undefined) {
        const terminalReceipt = { ...prepared.receipt, status: recovery, receiptDigest: packageReceiptDigest({ ...prepared.receipt, status: recovery }) };
        options.database.exec("BEGIN IMMEDIATE");
        try {
          settlePackageProjectionReceipt(options.database, { installationId, attachmentId: prepared.receipt.attachmentId, contributionId: prepared.receipt.contributionId, status: recovery, receiptDigest: terminalReceipt.receiptDigest }, clock());
          setPackageInstallationState(options.database, installationId, recovery === "recovery_required" ? "recovery_required" : "failed", undefined, clock());
          options.database.exec("COMMIT");
        } catch (error) {
          options.database.exec("ROLLBACK");
          throw error;
        }
      }
      return { schema: "PackageResultV1", status: "rejected", planId, reason: recovery === "recovery_required" ? "apply_failed" : "apply_failed" };
    }
  };
  return { snapshot, prepare, apply };
};
