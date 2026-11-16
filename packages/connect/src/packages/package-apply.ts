import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { canonicalJson } from "../internal/canonical-json.js";
import { validateOwnerConfirmation } from "../contracts/validation.js";
import type { OwnerConfirmationV1, PackageExecutableIntegrationContributionV1, PackageManifestV1, PackageProjectionTargetV1, PackageResultV1 } from "../contracts/types.js";
import type { PackageInstallationRowV1, PackageProjectionIntentV1 } from "../internal/persistence/package-store.js";
import { bindPackageInstallationTrust, canonicalPackageTrustDocument, deleteDisabledPackage, findPackageInstallationTrust, findPackageRevision, insertPackageRevision, insertPackageRevisionFiles, listPackageInstallations, listPackageRevisionFiles, markPackageInstallationUpdating, nextPackageInstallationGeneration, settlePackageInstallationRollback, stagePackageInstallation, stagePackageInstallationTransition, setPackageInstallationState, updatePackageProjectionIntentInspection, upsertPackageProjectionIntent } from "../internal/persistence/package-store.js";
import { hasBoundExecutableToolConnection } from "../internal/persistence/tool-connection-store.js";
import { PackageProjectionRefusal, releaseManagedCopy, sealPackageAuthorization, sealPackageProjectionCommand, type PackageProjectionReceiptV1, type PackageProjectionSnapshotFileV1 } from "../internal/agents/package-projection.js";
import { deletePackageProjectionTarget, findPackageTargetChoice, recordPackageTargetChoice, restorePackageTargetChoice, listPackageProjectionIntents, listPackageProjectionReceipts, settlePackageProjectionReceipt, stagePackageProjectionReceipt } from "../internal/persistence/package-store.js";
import { canonicalProjectionTargets, chosenAgents, copyTarget, digest, heldAgents, heldFor, keptTargets, packageNotes, resolveSource, settledCopies, targetChoice } from "./package-plan.js";
import type { PackageOwnerContext, PackagePlanRecord } from "./local-owner.js";

/** A failed apply always says what stopped it and what to do next. */
const applyFailed = (planId: string, detail: string): PackageResultV1 => ({ schema: "PackageResultV1", status: "rejected", planId, reason: "apply_failed", detail });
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

/** Applies a Package plan the owner confirmed: records the change, writes or removes each copy through AgentAccess, and settles or recovers it. */
export const createPackageApply = (ctx: PackageOwnerContext) => {
  const { options, clock, plans, closePlan, inspectIntent, reinspect, projectionInPlace, copiesInPlace, settleRolledBackGeneration, stateOf } = ctx;
  /**
   * Lets go of each copy and removes its records before the next, so a stop part way names what is let go and what Connect still
   * manages. The mark comes out inside the transaction that removes the records, and goes back if they stay, so the folder and the
   * records agree. Nothing comes back when every copy was let go.
   */
  const letGo = (planId: string, installation: PackageInstallationRowV1, released: readonly PackageProjectionIntentV1[], retry: string): PackageResultV1 | undefined => {
    for (const [index, intent] of released.entries()) {
      let putMarkBack: (() => void) | undefined;
      try {
        options.database.exec("BEGIN IMMEDIATE");
        // A copy let go is not written again when the Package is turned on. No choice means every harness, so an older
        // installation without one starts from the harnesses that hold its copies now.
        const choice = findPackageTargetChoice(options.database, installation.installationId) ?? heldAgents(copiesInPlace(installation.installationId));
        deletePackageProjectionTarget(options.database, { installationId: installation.installationId, targetId: intent.targetId, contributionId: intent.contributionId, canonicalTargetId: intent.canonicalTarget.canonicalTargetId });
        recordPackageTargetChoice(options.database, installation.installationId, choice.filter((agentId) => !heldAgents([intent]).includes(agentId)), clock());
        putMarkBack = releaseManagedCopy(intent.canonicalTarget);
        options.database.exec("COMMIT");
      } catch (error) {
        try { options.database.exec("ROLLBACK"); } catch { /* nothing was open */ }
        try { putMarkBack?.(); } catch { /* the next inspection reports the folder */ }
        const detail = error instanceof PackageProjectionRefusal ? error.message : `Connect could not take its mark out of ${copyTarget(intent).folder}, so it still manages that copy. Check the folder is still there, then ${retry}.`;
        if (index === 0) return applyFailed(planId, detail);
        return { schema: "PackageResultV1", status: "partially_applied", planId, packageId: installation.packageId, revision: installation.revision, installationId: installation.installationId, lifecycleState: installation.lifecycleState, released: released.slice(0, index).map(copyTarget), notReleased: released.slice(index).map(copyTarget), detail: `Connect let go of the copy in ${released.slice(0, index).map((entry) => copyTarget(entry).folder).join(" and ")}. ${detail}` };
      }
    }
    return undefined;
  };
  const invalid = (planId: string): PackageResultV1 => ({ schema: "PackageResultV1", status: "rejected", planId, reason: "invalid_confirmation" });
  // An approval must carry everything its plan asks for, a recovery choice the plan offers included, or the plan stays open for one that does.
  const matches = (held: PackagePlanRecord, confirmation: OwnerConfirmationV1): boolean => held.planDigest === confirmation.planDigest
    && (held.plan.command.kind !== "recover" || confirmation.decision !== "approve" || (confirmation.recoveryChoice !== undefined && held.plan.recoveryChoices?.includes(confirmation.recoveryChoice) === true));
  const applyOne = async (planId: string, confirmation: OwnerConfirmationV1): Promise<PackageResultV1> => {
    if (!validateOwnerConfirmation(confirmation) || confirmation.planId !== planId) return invalid(planId);
    // A plan a confirmation already reached, or one that closed, answers the same confirmation the same way.
    const already = await plans.answered(planId, confirmation);
    if (already !== undefined) return already;
    const open = plans.plan(planId);
    if (open === undefined) return invalid(planId);
    if (Date.parse(open.plan.expiresAt) <= Date.parse(clock())) { closePlan(planId); return await plans.answered(planId, confirmation) ?? invalid(planId); }
    // A confirmation of some other plan leaves this one open, so the window that made it can still confirm it.
    return await plans.take(planId, (held) => matches(held, confirmation), (held) => settlePlan(planId, held, confirmation)) ?? invalid(planId);
  };
  /** Carries out a plan a confirmation took. Every answer here is the plan's last. */
  const settlePlan = async (planId: string, { plan, snapshot: pendingSnapshot, madeAgainst }: PackagePlanRecord, confirmation: OwnerConfirmationV1): Promise<PackageResultV1> => {
    if (confirmation.decision !== "approve") return { schema: "PackageResultV1", status: "rejected", planId, reason: "owner_denied" };
    // A plan describes the installation and the copies it saw. Another change since, from any session, or an edit to a copy, makes it stale.
    if (plan.command.kind !== "install" && await stateOf(plan.command.packageId) !== madeAgainst) return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
    if (plan.command.kind === "recover") {
      const recoveryCommand = plan.command;
      const choice = confirmation.recoveryChoice;
      if (choice === undefined) return invalid(planId);
      const installation = listPackageInstallations(options.database).find((row) => row.packageId === recoveryCommand.packageId && row.revision === recoveryCommand.revision && row.lifecycleState === "recovery_required");
      if (installation === undefined) return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
      const revision = findPackageRevision(options.database, installation.packageId, installation.revision);
      if (revision === undefined) return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
      // Only the change that stopped is undone. A target an earlier generation
      // already removed keeps its old intent, and it is not this change's to touch.
      const intents = listPackageProjectionIntents(options.database, installation.installationId).filter((intent) => intent.installationGeneration === installation.generation);
      const receipts = listPackageProjectionReceipts(options.database, installation.installationId).filter((receipt) => receipt.installationGeneration === installation.generation);
      const settle = (receipt: PackageProjectionReceiptV1, status: PackageProjectionReceiptV1["status"]): void => {
        const terminal = { ...receipt, status, receiptDigest: digest(JSON.stringify({ ...receipt, status })) };
        settlePackageProjectionReceipt(options.database, { installationId: receipt.installationId, attachmentId: receipt.attachmentId, contributionId: receipt.contributionId, canonicalTargetId: receipt.canonicalTargetId, status, receiptDigest: terminal.receiptDigest }, clock(), true);
      };
      try {
        for (const intent of intents) {
          const receipt = receipts.find((candidate) => candidate.attachmentId === intent.targetId && candidate.contributionId === intent.contributionId && candidate.canonicalTargetId === intent.canonicalTarget.canonicalTargetId);
          if (receipt === undefined) throw new Error("missing recovery receipt");
          const intentKey = { installationId: installation.installationId, targetId: intent.targetId, contributionId: intent.contributionId, canonicalTargetId: intent.canonicalTarget.canonicalTargetId };
          const projectionRevision = findPackageRevision(options.database, intent.packageId, intent.packageRevision);
          if (projectionRevision === undefined) throw new Error("missing recovery revision");
          const inspected = await inspectIntent(installation, intent, receipt, projectionRevision);
          if (inspected.status !== "ready" || inspected.inspection === undefined || inspected.inspection.state === "conflict") throw new Error("recovery target conflict");
          if (choice === "complete_original_generation" && inspected.inspection.state === "settled_exact") {
            settle(receipt, intent.desiredState === "present" ? "applied" : "removed");
            updatePackageProjectionIntentInspection(options.database, intentKey, "settled_exact", clock());
            continue;
          }
          if (choice === "rollback_original_generation" && inspected.inspection.state === "not_applied") {
            settle(receipt, "rolled_back");
            updatePackageProjectionIntentInspection(options.database, intentKey, "not_applied", clock());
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
          if (restoresRemoval && prepared.receipt?.afterDigest !== intent.preimageDigest) throw new Error("recovery restore does not match the removed bytes");
          // A new copy goes only to the folder this build writes, so a change recorded for an older folder can be put back there but not finished there.
          if (prepared.intent?.canonicalTarget.canonicalTargetId !== intent.canonicalTarget.canonicalTargetId) throw new PackageProjectionRefusal(`Connect no longer writes ${projectionRevision.manifest.label} to the folder this change named, so it cannot finish it there. Choose to put back the earlier copy instead.`);
          const authorization = sealPackageAuthorization({ planDigest: prepared.planDigest, packageId: projectionRevision.manifest.packageId, packageRevision: projectionRevision.manifest.revision, installationGeneration: installation.generation, installationId: installation.installationId, targetId: intent.targetId, contributionId: intent.contributionId, projectionIntentId });
          const settled = await options.agentAccess.apply(prepared.planId, authorization);
          // The earlier or the planned state is in place only when its bytes were written, or its absence made,
          // exactly. Any other answer means the folder changed since the plan, so the choice stays open.
          if (settled.status !== (desiredState === "disabled" ? "removed" : "applied")) throw new PackageProjectionRefusal(settled.detail ?? `Connect could not ${choice === "rollback_original_generation" ? "put back the earlier copy of" : "finish"} ${projectionRevision.manifest.label}, because its folder changed after Connect planned this. Look in the folder, then recover the Skill again.`);
          settle({ ...settled, canonicalTargetId: receipt.canonicalTargetId }, choice === "rollback_original_generation" ? "rolled_back" : settled.status);
          updatePackageProjectionIntentInspection(options.database, intentKey, choice === "rollback_original_generation" ? "not_applied" : "settled_exact", clock());
        }
        const uninstallingGeneration = installation.desiredState === "enabled" && intents.length > 0 && intents.every((intent) => intent.desiredState === "absent");
        const lifecycleState = choice === "rollback_original_generation" ? settleRolledBackGeneration(installation, intents) : installation.desiredState;
        if (choice === "complete_original_generation" && uninstallingGeneration) {
          setPackageInstallationState(options.database, installation.installationId, "disabled", installation.revision, clock());
          try {
            options.database.exec("BEGIN IMMEDIATE");
            if (listPackageProjectionReceipts(options.database, installation.installationId).some((receipt) => receipt.installationGeneration === installation.generation && receipt.status !== "removed") || intents.some((intent) => intent.desiredState !== "absent") || !deleteDisabledPackage(options.database, installation.installationId, installation.packageId)) throw new Error("Package uninstall recovery generation changed");
            options.database.exec("COMMIT");
          } catch (error) {
            try { options.database.exec("ROLLBACK"); } catch { /* preserve durable recovery state */ }
            throw error;
          }
        } else if (choice === "complete_original_generation") setPackageInstallationState(options.database, installation.installationId, lifecycleState, installation.revision, clock());
        const settledRevision = choice === "rollback_original_generation" ? installation.currentRevision ?? installation.revision : installation.revision;
        // The host stopped this tool when the change began, so it loads whatever the owner chose.
        try { await options.executionHost?.sync(); } catch { /* start loads the settled row */ }
        return { schema: "PackageResultV1", status: "applied", planId, packageId: installation.packageId, revision: settledRevision, installationId: installation.installationId, lifecycleState: choice === "complete_original_generation" && uninstallingGeneration ? "uninstalled" : lifecycleState, ...settledCopies(intents, (intent) => choice === "rollback_original_generation" ? intent.preimageState === "present" : intent.desiredState === "present") };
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
    if (plan.command.kind === "release_copy") {
      const releaseCommand = plan.command;
      const installation = listPackageInstallations(options.database).find((row) => row.packageId === releaseCommand.packageId && row.revision === releaseCommand.revision && (row.lifecycleState === "enabled" || row.lifecycleState === "disabled"));
      if (installation === undefined) return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
      const released = copiesInPlace(installation.installationId).filter((intent) => heldFor(intent, releaseCommand.agentId));
      if (canonicalJson(released.map(copyTarget)) !== canonicalJson(plan.releasedTargets ?? [])) return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
      return letGo(planId, installation, released, "let go of it again") ?? { schema: "PackageResultV1", status: "applied", planId, packageId: installation.packageId, revision: installation.revision, installationId: installation.installationId, lifecycleState: installation.lifecycleState, notes: packageNotes(plan, true), released: released.map(copyTarget) };
    }
    const manifest = plan.manifest;
    const revision = manifest.revision;
    const lifecycleCommand = plan.command.kind === "install" ? undefined : plan.command;
    const chosen = chosenAgents(plan.command);
    const isUpdatingTransition = plan.command.kind === "update" || chosen !== undefined;
    const existing = lifecycleCommand === undefined ? undefined : listPackageInstallations(options.database).find((row) => row.packageId === lifecycleCommand.packageId && row.revision === lifecycleCommand.revision && row.lifecycleState !== "uninstalled");
    if (plan.command.kind === "update" && (existing === undefined || (existing.lifecycleState !== "enabled" && existing.lifecycleState !== "disabled"))) return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
    const desiredState = plan.command.kind === "install" ? plan.command.desiredState : isUpdatingTransition ? existing!.desiredState : plan.command.kind === "enable" ? "enabled" : "disabled";
    if (lifecycleCommand !== undefined && existing === undefined) return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
    const existingTrust = existing === undefined ? undefined : findPackageInstallationTrust(options.database, existing.installationId);
    const existingRevision = existing === undefined ? undefined : findPackageRevision(options.database, existing.packageId, existing.revision);
    if ((lifecycleCommand?.kind === "disable" || lifecycleCommand?.kind === "uninstall" || lifecycleCommand?.kind === "update") && existing !== undefined && hasReferencedExecutableConnection(options.database, existing)) return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
    // Turning a Package off lets go of each copy the owner edited, as the plan said, so the edit is never removed.
    const leftInPlace = existing !== undefined && lifecycleCommand?.kind === "disable" ? copiesInPlace(existing.installationId).filter((intent) => intent.inspectionState === "conflict") : [];
    if (canonicalJson(leftInPlace.map(copyTarget)) !== canonicalJson(plan.releasedTargets ?? [])) return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
    const released = leftInPlace.length === 0 ? {} : { released: leftInPlace.map(copyTarget) };
    const doneNotes = packageNotes(plan, true);
    const notes = doneNotes.length === 0 ? {} : { notes: doneNotes };
    const installationId = existing?.installationId ?? randomUUID();
    const generation = nextPackageInstallationGeneration(options.database, manifest.packageId);
    // A disabled Package with copies still in place takes them out the way an enabled one does.
    if (lifecycleCommand?.kind === "uninstall" && existing?.lifecycleState === "disabled" && projectionInPlace(installationId).length === 0) {
      // No copy is on disk. A change still open stops the uninstall; a copy taken out, or one a rollback took back, does not.
      if (listPackageProjectionReceipts(options.database, installationId).some((receipt) => receipt.status !== "removed" && receipt.status !== "rolled_back")) return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
      options.database.exec("BEGIN IMMEDIATE");
      try {
        if (!deleteDisabledPackage(options.database, installationId, manifest.packageId)) {
          options.database.exec("ROLLBACK");
          return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
        }
        options.database.exec("COMMIT");
      }
      catch { options.database.exec("ROLLBACK"); return applyFailed(planId, `Connect could not take ${manifest.label} out of its records, so it is still listed. Restart Connect, then try again.`); }
      return { schema: "PackageResultV1", status: "applied", planId, packageId: manifest.packageId, revision, installationId, lifecycleState: "uninstalled", ...notes, ...released };
    }
    const snapshotFiles = pendingSnapshot ?? listPackageRevisionFiles(options.database, manifest.packageId, revision);
    const hasProjection = manifest.contributions.some((contribution) => contribution.kind === "skill" || contribution.kind === "engine_extension");
    if (snapshotFiles.length === 0 && hasProjection) return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
    if (plan.projectionTargets !== undefined) {
      const projectableContributions = manifest.contributions.filter((entry) => entry.kind === "skill" || entry.kind === "engine_extension");
      if (projectableContributions.length === 0 || options.agentAccess.packageProjectionTargets === undefined) return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
      try {
        const kept = targetChoice(options.database, plan.command, existing?.installationId, existing === undefined ? [] : copiesInPlace(existing.installationId));
        const targetSets = await Promise.all(projectableContributions.map(async (contribution) => {
          const targets = await options.agentAccess.packageProjectionTargets!(manifest, contribution.contributionId);
          const selected = keptTargets(targets, kept);
          return selected.map((target): PackageProjectionTargetV1 => ({ contributionId: contribution.contributionId, ...target }));
        }));
        const currentTargets = canonicalProjectionTargets(targetSets.flat());
        if (digest(canonicalJson(currentTargets) ?? "") !== digest(canonicalJson(plan.projectionTargets) ?? "")) return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
      } catch {
        return { schema: "PackageResultV1", status: "rejected", planId, reason: "generation_conflict" };
      }
    }
    // A change that does not land puts back the target choice it found, less the harnesses of any copy it let go.
    const priorChoice = existing === undefined ? undefined : findPackageTargetChoice(options.database, existing.installationId);
    const priorCopies = existing === undefined ? [] : copiesInPlace(existing.installationId);
    let letGone: readonly PackageProjectionIntentV1[] = [];
    const restoredChoice = (): { readonly agentIds: readonly string[] | undefined } => ({ agentIds: letGone.length === 0 ? priorChoice : (priorChoice ?? heldAgents(priorCopies)).filter((agentId) => !heldAgents(letGone).includes(agentId)) });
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
        // An uninstall with copies keeps its wish so recovery can tell it from a disable; one with none asks the host to stop its tool.
        const stagedDesiredState = lifecycleCommand?.kind === "uninstall" && hasProjection ? existing?.desiredState ?? desiredState : desiredState;
        stagePackageInstallationTransition(options.database, installationId, generation, stagedDesiredState, clock(), chosen !== undefined ? revision : undefined, existingTrust);
        // Turning the Package on again writes to the harnesses the owner chose, or to those holding copies when it was turned off.
        if (chosen !== undefined) recordPackageTargetChoice(options.database, installationId, chosen, clock());
        else if (lifecycleCommand.kind === "disable" && existing?.lifecycleState === "enabled") recordPackageTargetChoice(options.database, installationId, heldAgents(copiesInPlace(installationId)), clock());
        // A change of targets keeps the same revision, so the trust approved for it still holds and is bound again in this write.
        const reboundTrust = lifecycleCommand?.kind === "enable" ? installationTrust : chosen !== undefined ? existingTrust : undefined;
        if (reboundTrust !== undefined && !bindPackageInstallationTrust(options.database, installationId, reboundTrust, clock())) throw new Error("Package executable trust rebind was rejected");
      }
      if (isUpdatingTransition) markPackageInstallationUpdating(options.database, installationId, clock());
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
        } else if (existing === undefined) {
          setPackageInstallationState(options.database, installationId, "failed", undefined, clock());
        } else {
          restorePredecessor();
        }
        await syncExecutionHost();
      } catch { /* preserve durable recovery evidence for startup reconciliation */ }
    };
    /** Puts the row back as it was before this change: its state, its wish and its trust. A first install has nothing before it. */
    const restorePredecessor = (): void => {
      if (existing === undefined) { setPackageInstallationState(options.database, installationId, "failed", revision, clock()); return; }
      if (isUpdatingTransition) { settlePackageInstallationRollback(options.database, installationId, existing.desiredState === "enabled" ? "enabled" : "disabled", clock(), generation, existing.desiredState, restoredChoice()); return; }
      options.database.exec("BEGIN IMMEDIATE");
      try {
        setPackageInstallationState(options.database, installationId, existing.lifecycleState, existing.currentRevision, clock(), existing.desiredState);
        restorePackageTargetChoice(options.database, installationId, restoredChoice().agentIds, clock());
        if (existingTrust !== undefined && !bindPackageInstallationTrust(options.database, installationId, existingTrust, clock())) throw new Error("Package predecessor trust could not be bound again");
        options.database.exec("COMMIT");
      } catch (error) { options.database.exec("ROLLBACK"); throw error; }
    };
    // The edited copies are let go once the change is recorded and before any other copy is taken out. If one stays, the row goes back.
    const notLetGo = existing === undefined ? undefined : letGo(planId, existing, leftInPlace, `turn off ${manifest.label} again`);
    letGone = notLetGo === undefined ? leftInPlace : notLetGo.status === "partially_applied" ? leftInPlace.slice(0, notLetGo.released.length) : [];
    if (notLetGo !== undefined) {
      try { restorePredecessor(); } catch { /* start finds the staged row and settles it */ }
      return notLetGo;
    }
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
        await compensateFinalStateFailure();
        return applyFailed(planId, `Connect could not load ${manifest.label} into its tool host, so nothing changed. Restart Connect, then try again.`);
      }
      if (plan.command.kind === "uninstall") {
        try {
          options.database.exec("BEGIN IMMEDIATE");
          setPackageInstallationState(options.database, installationId, "disabled", revision, clock());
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
      // An uninstall stops the tool before any copy changes, so a host that fails puts the whole Package back.
      if (plan.command.kind === "uninstall") await syncExecutionHost();
      const readsPriorProjection = isUpdatingTransition || plan.command.kind === "disable" || plan.command.kind === "uninstall";
      const priorIntents = readsPriorProjection && existing !== undefined ? listPackageProjectionIntents(options.database, existing.installationId) : [];
      const intentForReceipt = (receipt: PackageProjectionReceiptV1): typeof priorIntents[number] | undefined => priorIntents.find((intent) => intent.targetId === receipt.attachmentId && intent.contributionId === receipt.contributionId && intent.canonicalTarget.canonicalTargetId === receipt.canonicalTargetId);
      const priorReceipts = readsPriorProjection && existing !== undefined ? projectionInPlace(existing.installationId) : [];
      const currentTargets = (plan.projectionTargets ?? []);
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
        return { ...projectionPlan, receipt: { ...projectionPlan.receipt, canonicalTargetId: projectionPlan.intent.canonicalTarget.canonicalTargetId } };
      };
      if (desiredState === "enabled") {
        if (plan.command.kind === "update" && priorReceipts.length === 0) throw new Error("Package update has no durable prior projection");
        for (const target of currentTargets) {
          // A folder that several agents read is kept under the agent that already holds it for a chosen agent, so the change does not take it out again.
          const holder = chosen === undefined ? undefined : priorReceipts.find((receipt) => receipt.contributionId === target.contributionId && target.consumerAttachmentGenerations.some((consumer) => consumer.attachmentId === receipt.attachmentId) && intentForReceipt(receipt)?.consumerAttachmentGenerations.some((consumer) => chosen.includes(consumer.attachmentId)));
          const requested = chosen === undefined ? undefined : target.consumerAttachmentGenerations.find((consumer) => consumer.attachmentId === holder?.attachmentId) ?? target.consumerAttachmentGenerations.find((consumer) => chosen.includes(consumer.attachmentId));
          const projection = await prepareProjection({ kind: "install_package_fragment", attachmentId: requested?.attachmentId ?? target.attachmentId, attachmentGeneration: requested?.generation ?? target.attachmentGeneration, contributionId: target.contributionId, desiredState: "enabled", consumerAttachmentGenerations: target.consumerAttachmentGenerations });
          preparedProjections.push(projection);
        }
      } else {
        for (const receipt of priorReceipts) {
          const intent = intentForReceipt(receipt);
          if (intent === undefined) throw new Error("Package projection has no durable target intent");
          preparedProjections.push(await prepareProjection({ kind: "remove_package_fragment", attachmentId: receipt.attachmentId, attachmentGeneration: receipt.attachmentGeneration, contributionId: receipt.contributionId, desiredState: "disabled", canonicalProjectionTarget: intent.canonicalTarget, consumerAttachmentGenerations: intent.consumerAttachmentGenerations, projectionIntentId: intent.effectIdentity }));
        }
      }
      // Host publication is part of the lifecycle transition: the Package
      // operation cannot report success while the private host still serves
      // the prior candidate or has not registered the new one.
      const finish = async (): Promise<PackageResultV1> => {
        await syncExecutionHost();
        options.database.exec("BEGIN IMMEDIATE");
        try {
          setPackageInstallationState(options.database, installationId, lifecycleCommand?.kind === "uninstall" ? "uninstalled" : desiredState, revision, clock());
          options.database.exec("COMMIT");
        } catch {
          options.database.exec("ROLLBACK");
          // Once copies changed, the row cannot go back to what it said before: the owner recovers it.
          throw new PackageProjectionRefusal(`Connect could not save the result of this change to ${manifest.label}.`);
        }
        const copies = settledCopies(listPackageProjectionIntents(options.database, installationId).filter((intent) => intent.installationGeneration === generation), (intent) => intent.desiredState === "present");
        return { schema: "PackageResultV1", status: "applied", planId, packageId: manifest.packageId, revision, installationId, lifecycleState: lifecycleCommand?.kind === "uninstall" ? "uninstalled" : desiredState, ...notes, ...copies, ...released };
      };
      // With no copy in place, turning the Package on or off or taking it out changes no folder, so only its state changes.
      if (preparedProjections.length === 0 && (lifecycleCommand?.kind === "enable" || lifecycleCommand?.kind === "disable" || lifecycleCommand?.kind === "uninstall")) return await finish();
      // A change of harnesses may only take copies out, as a detach that takes the last copy does.
      const onlyRemoves = preparedProjections.length === 0;
      if (onlyRemoves && chosen === undefined) throw new Error("Package projection has no prepared target");
      prepared = preparedProjections[0];
      preparedReceipt = prepared?.receipt;
      additionalPrepared.push(...preparedProjections.slice(1).map((projection) => ({ plan: projection, desiredState })));
      // A prior copy in a folder this change does not write is taken out after the new copy lands, so a copy in an old or shared root moves to the folder the agent reads now.
      const folderKey = (receipt: Pick<PackageProjectionReceiptV1, "contributionId" | "canonicalTargetId">): string => `${receipt.contributionId}\u0000${receipt.canonicalTargetId}`;
      const writtenFolders = new Set(preparedProjections.map((projection) => folderKey(projection.receipt!)));
      if (plan.command.kind === "update") {
        for (const receipt of priorReceipts) {
          if (writtenFolders.has(folderKey(receipt))) continue;
          const intent = intentForReceipt(receipt);
          if (intent === undefined || existingRevision === undefined) throw new Error("Package update has no durable stale target intent");
          additionalPrepared.push({ plan: await prepareProjection({ kind: "remove_package_fragment", attachmentId: receipt.attachmentId, attachmentGeneration: receipt.attachmentGeneration, contributionId: receipt.contributionId, desiredState: "disabled", canonicalProjectionTarget: intent.canonicalTarget, consumerAttachmentGenerations: intent.consumerAttachmentGenerations, projectionIntentId: intent.effectIdentity, projectionManifest: existingRevision.manifest, projectionRevision: existingRevision.revision, projectionSnapshotFiles: listPackageRevisionFiles(options.database, existingRevision.packageId, existingRevision.revision, receipt.contributionId) }), desiredState: "disabled" });
        }
      }
      if (chosen !== undefined) {
        for (const receipt of priorReceipts) {
          // The new target may already hold the Package. Its folder is the one just written, so it stays.
          if (writtenFolders.has(folderKey(receipt))) continue;
          const intent = intentForReceipt(receipt);
          if (intent === undefined) throw new Error("Package target change has no durable prior target intent");
          oldRemovalPlans.push(await prepareProjection({ kind: "remove_package_fragment", attachmentId: receipt.attachmentId, attachmentGeneration: receipt.attachmentGeneration, contributionId: receipt.contributionId, desiredState: "disabled", canonicalProjectionTarget: intent.canonicalTarget, consumerAttachmentGenerations: intent.consumerAttachmentGenerations, projectionIntentId: intent.effectIdentity }));
        }
      }
      // Then its first removal is the copy the change is staged and settled under.
      if (onlyRemoves) { prepared = oldRemovalPlans.shift(); preparedReceipt = prepared?.receipt; }
      if (prepared === undefined) throw new Error("Package projection has no prepared target");
      options.database.exec("BEGIN IMMEDIATE");
      try {
        if (preparedReceipt === undefined) throw new Error("Package projection receipt disappeared");
        stagePackageProjectionReceipt(options.database, preparedReceipt, clock());
        if (prepared.intent === undefined) throw new Error("Package projection intent was not returned by AgentAccess");
        upsertPackageProjectionIntent(options.database, { installationId, packageId: preparedReceipt.packageId, packageRevision: preparedReceipt.packageRevision, installationGeneration: preparedReceipt.installationGeneration, targetId: preparedReceipt.attachmentId, contributionId: preparedReceipt.contributionId, ownershipMarker: "enclavis-connect:package-projection:v1", desiredState: desiredState === "enabled" && !onlyRemoves ? "present" : "absent", expectedDigest: preparedReceipt.afterDigest, inspectionState: "not_applied", ...prepared.intent }, clock());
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
        if (isUpdatingTransition) markPackageInstallationUpdating(options.database, installationId, clock());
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
      const expectedStatus = desiredState === "disabled" || onlyRemoves ? "removed" : "applied";
      if (settled.status !== expectedStatus) unsettled(settled);
      changedOnDisk = true;
      options.database.exec("BEGIN IMMEDIATE");
      try {
        settlePackageProjectionReceipt(options.database, { installationId, attachmentId: preparedReceipt.attachmentId, contributionId: preparedReceipt.contributionId, canonicalTargetId: preparedReceipt.canonicalTargetId, status: settled.status, receiptDigest: settled.receiptDigest }, clock());
        updatePackageProjectionIntentInspection(options.database, { installationId, targetId: preparedReceipt.attachmentId, contributionId: preparedReceipt.contributionId, canonicalTargetId: preparedReceipt.canonicalTargetId }, settled.status === "applied" || settled.status === "removed" ? "settled_exact" : "not_applied", clock());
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
          settlePackageProjectionReceipt(options.database, { installationId, attachmentId: extraPlan.receipt.attachmentId, contributionId: extraPlan.receipt.contributionId, canonicalTargetId: extraPlan.receipt.canonicalTargetId, status: extraSettled.status, receiptDigest: extraSettled.receiptDigest }, clock());
          updatePackageProjectionIntentInspection(options.database, { installationId, targetId: extraPlan.receipt.attachmentId, contributionId: extraPlan.receipt.contributionId, canonicalTargetId: extraPlan.receipt.canonicalTargetId }, "settled_exact", clock());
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
          settlePackageProjectionReceipt(options.database, { installationId, attachmentId: oldReceipt.attachmentId, contributionId: oldReceipt.contributionId, canonicalTargetId: oldReceipt.canonicalTargetId, status: oldSettled.status, receiptDigest: oldSettled.receiptDigest }, clock());
          updatePackageProjectionIntentInspection(options.database, { installationId, targetId: oldReceipt.attachmentId, contributionId: oldReceipt.contributionId, canonicalTargetId: oldReceipt.canonicalTargetId }, "settled_exact", clock());
          options.database.exec("COMMIT");
        } catch (error) { options.database.exec("ROLLBACK"); throw error; }
        }
      }
      return await finish();
    } catch (error) {
      const cause = error instanceof PackageProjectionRefusal ? error.message : `Connect could not finish this change to ${manifest.label}. Restart Connect, then try again.`;
      // Edited copies let go before this failed stay let go, so the answer names them as well as what stopped the rest.
      const failed = (detail = cause): PackageResultV1 => leftInPlace.length === 0 ? applyFailed(planId, detail) : {
        schema: "PackageResultV1", status: "partially_applied", planId, packageId: manifest.packageId, revision, installationId,
        lifecycleState: listPackageInstallations(options.database).find((row) => row.installationId === installationId)?.lifecycleState ?? existing!.lifecycleState,
        released: leftInPlace.map(copyTarget), notReleased: [],
        detail: `Connect let go of the copy in ${leftInPlace.map((intent) => copyTarget(intent).folder).join(" and ")}, so your edit stays there and Connect no longer manages it. ${detail}`,
      };
      // Nothing was staged, so no copy changed: the row says again what it said before.
      if (!staged) {
        // The tool host may already serve what the change asked for, so it reads the restored row again.
        // A row that stays staged is settled at start; a restored one is what the host loads at start.
        try { restorePredecessor(); await syncExecutionHost(); } catch { /* the staged row stays for startup reconciliation */ }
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
            settlePackageProjectionReceipt(options.database, { installationId, attachmentId: receipt.attachmentId, contributionId: receipt.contributionId, canonicalTargetId: receipt.canonicalTargetId, status: "rolled_back", receiptDigest: digest(JSON.stringify({ ...receipt, status: "rolled_back" })) }, clock());
            updatePackageProjectionIntentInspection(options.database, { installationId, targetId: receipt.attachmentId, contributionId: receipt.contributionId, canonicalTargetId: receipt.canonicalTargetId }, "not_applied", clock());
          }
          options.database.exec("COMMIT");
        } catch (settleError) { options.database.exec("ROLLBACK"); throw settleError; }
        restorePredecessor();
      } catch { return needsRecovery(); }
      try { await syncExecutionHost(); } catch { /* start loads the restored row */ }
      return failed();
    }
  };
  // One change at a time, so the state a plan is checked against stays the state it applies to.
  let queue: Promise<unknown> = Promise.resolve();
  return (planId: string, confirmation: OwnerConfirmationV1): Promise<PackageResultV1> => {
    const run = queue.then(() => applyOne(planId, confirmation));
    queue = run.catch(() => undefined);
    return run;
  };
};
