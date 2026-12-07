import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { BoundedFileRefusal, containedFilePath } from "../internal/bounded-files.js";
import { canonicalJson } from "../internal/canonical-json.js";
import type { PackageCommandV1, PackageCopyMoveV1, PackageCopyTargetV1, PackageExecutableIntegrationContributionV1, PackageManifestV1, PackagePlanV1, PackageProjectionTargetV1, PackageRecoveryChoiceV1, PackageSourceInputV1, ReadyPackagePlanV1, RejectedPackagePlanV1 } from "../contracts/types.js";
import { findPackageRevision, findPackageTargetChoice, listPackageInstallations, nextPackageRevision } from "../internal/persistence/package-store.js";
import { normalizeSkillDirectory } from "./skill-normalizer.js";
import { normalizePackageSourceCandidate } from "./package-source-candidate-normalizer.js";
import { normalizeClaudePluginDirectory } from "./claude-plugin-normalizer.js";
import { normalizeCodexPluginDirectory } from "./codex-plugin-normalizer.js";
import { admitExternalPackageDescriptor, type AdmittedExternalPackageV1 } from "./external-descriptor-normalizer.js";
import { resolvePackageSourceCandidate } from "./source-candidate-directory.js";
import { normalizePublishedIntegrationSource, PublishedIntegrationSourceChangedError } from "./published-integration-source.js";
import { canonicalTargetPath, unfitTargetReason, type PackageProjectionReceiptV1 } from "../internal/agents/package-projection.js";
import { shownPath } from "../internal/agents/adapters/owned-file.js";
import { listPackageProjectionIntents, listPackageProjectionReceipts, type PackageProjectionIntentV1 } from "../internal/persistence/package-store.js";
import type { DatabaseSync } from "node:sqlite";
import type { PackageOwnerContext, PackagePlanRecord } from "./local-owner.js";

export const digest = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");
export const rejected = (planId: string, reason: RejectedPackagePlanV1["reason"], detail?: string): PackagePlanV1 => { const plan: RejectedPackagePlanV1 = { schema: "PackagePlanV1", planId, status: "rejected", reason }; return detail === undefined ? plan : { ...plan, detail }; };
/** What the owner approves: every field of a ready plan but its id, its expiry and the digest itself, so a field added later is covered too. */
const sealedPlan = (plan: Omit<ReadyPackagePlanV1, "planDigest">): ReadyPackagePlanV1 => {
  const { planId: _planId, expiresAt: _expiresAt, ...approved } = plan;
  return { ...plan, planDigest: digest(canonicalJson(approved) ?? "") };
};
const sourceRefused = (planId: string, cause: unknown): PackagePlanV1 => cause instanceof PublishedIntegrationSourceChangedError ? rejected(planId, "source_changed") : rejected(planId, "invalid_command", cause instanceof BoundedFileRefusal ? cause.message : undefined);
const leftoverDetail = (paths: readonly string[] | undefined): string | undefined => paths === undefined || paths.length === 0 ? undefined : `Connect left ${paths.join(", ")} in place, because what is inside does not match what Connect wrote. Look inside, move any file you want to keep somewhere else, delete ${paths.length === 1 ? "it" : "them"}, then recover again.`;
export const canonicalProjectionTargets = (targets: readonly PackageProjectionTargetV1[]): readonly PackageProjectionTargetV1[] => Object.freeze([...targets].map((target) => Object.freeze({ ...target, consumerAttachmentGenerations: Object.freeze([...target.consumerAttachmentGenerations].sort((left, right) => left.attachmentId.localeCompare(right.attachmentId) || left.generation - right.generation)) })).sort((left, right) => left.contributionId.localeCompare(right.contributionId) || left.attachmentId.localeCompare(right.attachmentId) || left.attachmentGeneration - right.attachmentGeneration));
/**
 * The notes a plan shows before approval, or, told as done, the ones its result shows. Each comes from what the plan holds:
 * a choice that leaves no copy, the harnesses that also see a Skill through a folder they read and do not get their own copy,
 * each copy moved, each edited copy written over and each copy left in place and no longer managed.
 */
export const packageNotes = (plan: Pick<ReadyPackagePlanV1, "command" | "projectionTargets" | "moves" | "overwrittenTargets" | "releasedTargets" | "removedTargets">, done: boolean): readonly string[] => {
  const targets = plan.projectionTargets ?? [];
  const written = new Set(targets.flatMap((target) => [target.attachmentId, ...target.consumerAttachmentGenerations.map((consumer) => consumer.attachmentId)]));
  const alsoSeen = new Set(targets.flatMap((target) => target.alsoSeenBy ?? []).filter((reader) => !written.has(reader.agentId)).map((reader) => reader.displayName));
  const edited = plan.command.kind === "disable";
  return [
    ...plan.projectionTargets?.length === 0 ? [plan.command.kind === "install" ? `Each harness has this Skill already in the folder it reads, so Connect ${done ? "wrote" : "writes"} no copy.` : plan.command.kind === "set_targets" ? `Connect keeps no copy of this Package for any harness ${done ? "now" : "after this"}. It stays on. Choose its harnesses to give it a copy.` : `Connect manages no copy of this Package, so turning it on ${done ? "wrote" : "writes"} none. Choose its harnesses to give it a copy.`] : [],
    ...[...alsoSeen].map((name) => done ? `${name} also sees this Skill, because it reads the folder Connect wrote it to.` : `${name} will also see this Skill, because it reads the folder Connect writes it to.`),
    ...(plan.removedTargets ?? []).flatMap((target) => (target.alsoSeenBy ?? []).map((reader) => done ? `${reader.displayName} read the copy in ${target.folder}, so it no longer sees this Skill. Choose ${reader.displayName} on the Package to give it its own copy.` : `${reader.displayName} reads the copy in ${target.folder}, so it stops seeing this Skill too. Choose ${reader.displayName} as well to give it its own copy.`)),
    ...(plan.moves ?? []).map((move) => done ? `Connect took the copy out of ${move.from} and wrote it to ${move.to}, the folder that harness reads now.` : `Connect takes the copy out of ${move.from} and writes it to ${move.to}, the folder that harness reads now.`),
    ...(plan.overwrittenTargets ?? []).map((target) => `Connect ${done ? "wrote" : "writes"} its own copy over the changes in ${target.folder}.`),
    ...(plan.releasedTargets ?? []).map((target) => `${edited ? `The copy in ${target.folder} was changed after Connect wrote it, so Connect ${done ? "left it in place and stopped" : "leaves it in place and stops"} managing it.` : `Connect ${done ? "stopped" : "stops"} managing the copy in ${target.folder}.`} It stays as it is, with any change you made, and Connect will not update it or take it out.${target.readers.length > 1 ? " Every harness that reads that folder keeps seeing it." : ""}`),
  ];
};
/** The harnesses a retarget or set_targets command keeps. Every other command keeps them all. */
export const chosenAgents = (command: PackageCommandV1): readonly string[] | undefined => command.kind === "retarget" ? [command.targetAttachmentId] : command.kind === "set_targets" ? command.agentIds : undefined;
export const keptTargets = <Target extends { readonly attachmentId: string; readonly consumerAttachmentGenerations: readonly { readonly attachmentId: string }[] }>(targets: readonly Target[], chosen: readonly string[] | undefined): readonly Target[] =>
  chosen === undefined ? targets : targets.filter((target) => chosen.includes(target.attachmentId) || target.consumerAttachmentGenerations.some((consumer) => chosen.includes(consumer.attachmentId)));
/** The folders a change writes for one contribution: the kept targets, less each folder that holds the Skill already as its harness's own. */
export const writtenTargets = (targets: readonly (Omit<PackageProjectionTargetV1, "contributionId"> & { readonly inPlace?: true })[], contributionId: string): readonly PackageProjectionTargetV1[] =>
  targets.filter((target) => target.inPlace !== true).map(({ inPlace: _inPlace, ...target }) => ({ contributionId, ...target }));
/** Every harness the copies are held for: the one each was written for and every one that shares its folder. */
export const heldAgents = (intents: readonly PackageProjectionIntentV1[]): readonly string[] => [...new Set(intents.flatMap((intent) => [intent.targetId, ...intent.consumerAttachmentGenerations.map((consumer) => consumer.attachmentId)]))].sort();
/**
 * The harnesses a plan writes to: the owner's choice in a retarget or set_targets, the harnesses that hold copies now for an update,
 * and the ones kept when the Package was turned off for an enable. Undefined means every harness that can take it, for a first install or enable.
 */
export const targetChoice = (database: DatabaseSync, command: PackageCommandV1, installationId: string | undefined, inPlace: readonly PackageProjectionIntentV1[]): readonly string[] | undefined =>
  chosenAgents(command) ?? (installationId === undefined ? undefined : command.kind === "update" ? heldAgents(inPlace) : command.kind === "enable" ? findPackageTargetChoice(database, installationId) : undefined);
/** Whether a copy is one this harness reads: Connect wrote it for that harness or for a folder it shares. */
export const heldFor = (intent: PackageProjectionIntentV1, agentId: string): boolean => intent.targetId === agentId || intent.consumerAttachmentGenerations.some((consumer) => consumer.attachmentId === agentId);
export const copyTarget = (intent: PackageProjectionIntentV1): PackageCopyTargetV1 => ({ contributionId: intent.contributionId, attachmentId: intent.targetId, folder: shownPath(canonicalTargetPath(intent.canonicalTarget)), readers: [...new Set(intent.consumerAttachmentGenerations.map((consumer) => consumer.attachmentId))].sort() });
/** What one settled generation wrote and took out, from its durable records. */
export const settledCopies = (intents: readonly PackageProjectionIntentV1[], written: (intent: PackageProjectionIntentV1) => boolean): { readonly written?: readonly PackageCopyTargetV1[]; readonly removed?: readonly PackageCopyTargetV1[] } =>
  intents.length === 0 ? {} : { written: intents.filter(written).map(copyTarget), removed: intents.filter((intent) => !written(intent)).map(copyTarget) };
interface ResolvedPackageSourceV1 { readonly manifest: PackageManifestV1; readonly snapshotRootPath?: string; readonly admittedExternal?: AdmittedExternalPackageV1 }
export const resolveSource = async (source: PackageSourceInputV1, metadata: { readonly packageId?: string; readonly label: string; readonly license: string }): Promise<ResolvedPackageSourceV1> => {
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

/** Plans a Package change. Nothing on disk or in the records changes until the owner confirms it. */
export const createPackagePrepare = (ctx: PackageOwnerContext) => {
  const { options, clock, plans, dropExpired, supersede, inspectIntent, reinspect, projectionInPlace, copiesInPlace, stateOf } = ctx;
  /** Copies in place in a folder this change does not write, for a harness it writes elsewhere: each leaves its old folder once the new copy lands. */
  const copyMoves = (inPlace: readonly PackageProjectionIntentV1[], targets: readonly PackageProjectionTargetV1[]): readonly PackageCopyMoveV1[] => inPlace.flatMap((intent) => {
    const from = shownPath(canonicalTargetPath(intent.canonicalTarget));
    const forContribution = targets.filter((target) => target.contributionId === intent.contributionId);
    const to = forContribution.find((target) => target.attachmentId === intent.targetId || target.consumerAttachmentGenerations.some((consumer) => consumer.attachmentId === intent.targetId))?.folder;
    return to === undefined || forContribution.some((target) => target.folder === from) ? [] : [{ contributionId: intent.contributionId, attachmentId: intent.targetId, from, to }];
  });
  const harnessName = (agentId: string): string => options.agentAccess.agentDisplayName?.(agentId) ?? "That harness";
  return async (command: PackageCommandV1, session: string | undefined): Promise<PackagePlanV1> => {
    dropExpired();
    const holdNewest = supersede.claim();
    const planId = randomUUID();
    // Read before anything else, so a change that lands while this plan is made still makes it stale.
    const madeAgainst = command.kind === "install" ? undefined : await stateOf(command.packageId);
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
        // Only the change that stopped is recovered; an earlier generation's settled folder is not this change's.
        const receipts = listPackageProjectionReceipts(options.database, installation.installationId).filter((receipt) => receipt.installationGeneration === installation.generation);
        const intents = listPackageProjectionIntents(options.database, installation.installationId).filter((intent) => intent.installationGeneration === installation.generation);
        if (intents.length === 0 || receipts.length !== intents.length) return rejected(planId, "conflict");
        for (const intent of intents) {
          const receipt = receipts.find((candidate) => candidate.attachmentId === intent.targetId && candidate.contributionId === intent.contributionId && candidate.canonicalTargetId === intent.canonicalTarget.canonicalTargetId);
          if (receipt === undefined) return rejected(planId, "conflict");
          const projectionRevision = findPackageRevision(options.database, intent.packageId, intent.packageRevision);
          if (projectionRevision === undefined) return rejected(planId, "conflict");
          const inspection = await inspectIntent(installation, intent, receipt, projectionRevision);
          if (inspection.status !== "ready" || inspection.inspection === undefined || inspection.inspection.state === "conflict") return rejected(planId, "conflict", leftoverDetail(inspection.status === "ready" ? inspection.inspection?.leftoverPaths : undefined));
        }
        manifest = revision.manifest;
        const recoveryChoices: readonly PackageRecoveryChoiceV1[] = ["complete_original_generation", "rollback_original_generation"];
        const recoveryPlan = sealedPlan({ schema: "PackagePlanV1", planId, status: "ready", command, manifest: Object.freeze({ ...manifest }), expiresAt: new Date(Date.parse(clock()) + 5 * 60_000).toISOString(), recoveryChoices });
        plans.open(planId, { plan: recoveryPlan, planDigest: recoveryPlan.planDigest, madeAgainst });
        holdNewest(session, [manifest.packageId], planId);
        return recoveryPlan;
      }
      if (command.kind === "release_copy") {
        if (installation.lifecycleState !== "enabled" && installation.lifecycleState !== "disabled") return rejected(planId, "conflict");
        const releasedTargets = copiesInPlace(installation.installationId).filter((intent) => heldFor(intent, command.agentId)).map(copyTarget);
        if (releasedTargets.length === 0) return rejected(planId, "conflict", "Connect keeps no copy of this Package for that harness, so there is nothing to let go.");
        const releasePlan = sealedPlan({ schema: "PackagePlanV1", planId, status: "ready", command, manifest: revision.manifest, expiresAt: new Date(Date.parse(clock()) + 5 * 60_000).toISOString(), notes: packageNotes({ command, releasedTargets }, false), releasedTargets });
        plans.open(planId, { plan: releasePlan, planDigest: releasePlan.planDigest, madeAgainst });
        holdNewest(session, [command.packageId], planId);
        return releasePlan;
      }
      if (command.kind === "enable" && installation.lifecycleState !== "disabled" && installation.lifecycleState !== "failed") return rejected(planId, "conflict");
      // A disabled Package can still have copies, so turning it off again takes them out.
      if (command.kind === "disable" && installation.lifecycleState !== "enabled" && (installation.lifecycleState !== "disabled" || copiesInPlace(installation.installationId).length === 0)) return rejected(planId, "conflict");
      if (command.kind === "uninstall" && installation.lifecycleState !== "enabled" && installation.lifecycleState !== "disabled" && installation.lifecycleState !== "failed") return rejected(planId, "conflict");
      if ((command.kind === "retarget" || command.kind === "set_targets") && installation.lifecycleState !== "enabled") return rejected(planId, "conflict");
      // A retarget moves the Package off another target. When the new target already reads every copy, there is nothing to move.
      // With no copy at all there is nothing it reads yet, so the plan writes the copies for it.
      if (command.kind === "retarget") {
        const intents = listPackageProjectionIntents(options.database, installation.installationId);
        const readByTarget = (receipt: PackageProjectionReceiptV1) => receipt.attachmentId === command.targetAttachmentId || intents.some((intent) => intent.targetId === receipt.attachmentId && intent.contributionId === receipt.contributionId && intent.canonicalTarget.canonicalTargetId === receipt.canonicalTargetId && intent.consumerAttachmentGenerations.some((consumer) => consumer.attachmentId === command.targetAttachmentId));
        const placed = projectionInPlace(installation.installationId);
        if (placed.length > 0 && placed.every(readByTarget)) return rejected(planId, "conflict", `${harnessName(command.targetAttachmentId)} has this Package already, in the folders it reads. Nothing changes.`);
      }
      manifest = revision.manifest;
    }
    const revision = command.kind === "install" || command.kind === "update" ? nextPackageRevision(options.database, manifest.packageId) : manifest.revision;
    // Revision is part of immutable Package identity. Recompute the root over
    // the exact revision that will be persisted and later bound to trust.
    const frozenManifest = Object.freeze({ ...manifest, revision, rootSha256: digest(canonicalJson({ ...manifest, revision, rootSha256: undefined }) ?? "") });
    const projectableContributions = frozenManifest.contributions.filter((entry) => entry.kind === "skill" || entry.kind === "engine_extension");
    const installation = command.kind === "update" ? listPackageInstallations(options.database).find((row) => row.packageId === command.packageId && row.revision === command.revision) : undefined;
    const enabledProjection = command.kind === "install" ? command.desiredState === "enabled" : command.kind === "update" ? installation?.desiredState === "enabled" : command.kind === "enable" || command.kind === "retarget" || command.kind === "set_targets";
    let projectionTargets: readonly PackageProjectionTargetV1[] | undefined;
    // A harness the owner chose that gets no copy is named, with why and what to do.
    const refuseChoice = async (agentId: string | undefined): Promise<PackagePlanV1> => rejected(planId, "conflict", agentId === undefined ? undefined : await options.agentAccess.packageTargetRefusal?.(agentId).catch(() => undefined));
    let unmetChoice: string | undefined;
    let kept: readonly string[] | undefined;
    // Every folder this Package could go to, with the harnesses that only read it, so a folder the change empties names who loses the Skill with it.
    let offered: readonly PackageProjectionTargetV1[] = [];
    if (enabledProjection && projectableContributions.length > 0) {
      if (options.agentAccess.packageProjectionTargets === undefined) return rejected(planId, "conflict");
      const choosing = command.kind === "install" ? undefined : listPackageInstallations(options.database).find((row) => row.packageId === command.packageId && row.revision === command.revision && row.lifecycleState !== "uninstalled");
      kept = targetChoice(options.database, command, choosing?.installationId, choosing === undefined ? [] : copiesInPlace(choosing.installationId));
      if (command.kind === "update" && kept?.length === 0) return rejected(planId, "conflict", "Connect manages no copy of this Package now, so the update has no harness to go to. Choose its harnesses, then update it.");
      // Every copy was let go before the Package was turned off, so turning it on writes none until the owner chooses a harness.
      // A detach that takes out the last copy chooses no harness the same way, and the Package stays on.
      if ((command.kind === "enable" || command.kind === "set_targets") && kept?.length === 0) projectionTargets = [];
      else try {
        const targetSets = await Promise.all(projectableContributions.map(async (contribution) => {
          const targets = await options.agentAccess.packageProjectionTargets!(frozenManifest, contribution.contributionId);
          offered = [...offered, ...targets.map((target) => ({ contributionId: contribution.contributionId, ...target }))];
          const selected = keptTargets(targets, kept);
          if (selected.length === 0) { unmetChoice = chosenAgents(command)?.[0]; throw new Error("Package projection has no eligible target"); }
          return writtenTargets(selected, contribution.contributionId);
        }));
        projectionTargets = canonicalProjectionTargets(targetSets.flat());
      } catch {
        return await refuseChoice(unmetChoice);
      }
    }
    // A retarget names the attachment the owner chose. One attached again since is not that choice, so the plan stops here.
    if (command.kind === "retarget" && projectionTargets !== undefined) {
      const generation = projectionTargets.flatMap((target) => [{ attachmentId: target.attachmentId, generation: target.attachmentGeneration }, ...target.consumerAttachmentGenerations]).find((held) => held.attachmentId === command.targetAttachmentId)?.generation;
      if (generation !== command.targetAttachmentGeneration) return rejected(planId, "conflict", `${harnessName(command.targetAttachmentId)} was attached again after you chose it, so Connect did not plan this change. Plan again.`);
    }
    const planBase = { schema: "PackagePlanV1", planId, status: "ready", command, manifest: frozenManifest, expiresAt: new Date(Date.parse(clock()) + 5 * 60_000).toISOString() } as const;
    const changingInstallation = command.kind === "install" || command.kind === "enable" ? undefined : listPackageInstallations(options.database).find((row) => row.packageId === command.packageId && row.revision === command.revision && row.lifecycleState !== "uninstalled");
    const inPlace = changingInstallation === undefined ? [] : copiesInPlace(changingInstallation.installationId);
    const moves = projectionTargets === undefined ? [] : copyMoves(inPlace, projectionTargets);
    const writtenFolders = new Set((projectionTargets ?? []).map((target) => `${target.contributionId}\u0000${target.folder ?? ""}`));
    const folderOf = (intent: PackageProjectionIntentV1): string => `${intent.contributionId}\u0000${shownPath(canonicalTargetPath(intent.canonicalTarget))}`;
    let overwrittenTargets: readonly PackageCopyTargetV1[] = [];
    if (command.kind === "set_targets" && projectionTargets !== undefined && changingInstallation !== undefined) {
      const kept = projectionTargets;
      const unmet = command.agentIds.find((agentId) => !kept.some((target) => target.attachmentId === agentId || target.consumerAttachmentGenerations.some((consumer) => consumer.attachmentId === agentId)));
      if (unmet !== undefined) return await refuseChoice(unmet);
      const before = new Set(inPlace.map(folderOf));
      if (before.size === writtenFolders.size && [...writtenFolders].every((folder) => before.has(folder))) {
        // The same harnesses again puts Connect's copy back over a copy someone edited.
        await reinspect(changingInstallation);
        const edited = copiesInPlace(changingInstallation.installationId).filter((intent) => intent.inspectionState === "conflict");
        if (edited.length === 0) return rejected(planId, "conflict", "Those harnesses have this Package already, in the folders they read. Nothing changes.");
        overwrittenTargets = edited.map(copyTarget);
      }
    }
    // Turning a Package off leaves a copy the owner edited where it is, no longer managed, so the edit is never lost and the change still goes ahead.
    // Removing the Package keeps Connect's records until each copy is gone, so it stops at an edited copy and the plan says so first.
    const edited = command.kind === "disable" || command.kind === "uninstall" ? inPlace.filter((intent) => intent.inspectionState === "conflict") : [];
    // A link or a file where a copy was is not a copy the owner edited, and Connect does not touch it, so the plan names it.
    const unfit = command.kind === "disable" || command.kind === "uninstall" ? inPlace.map((intent) => unfitTargetReason(canonicalTargetPath(intent.canonicalTarget))).find((reason) => reason !== undefined) : undefined;
    if (unfit !== undefined) return rejected(planId, "conflict", unfit);
    const leftInPlace = command.kind === "disable" ? edited : [];
    // A harness that only reads a folder a retarget or set_targets empties stops seeing the Skill, unless a copy that stays is in a folder it reads.
    const stillSeen = new Set((projectionTargets ?? []).flatMap((target) => [target.attachmentId, ...target.consumerAttachmentGenerations.map((consumer) => consumer.attachmentId), ...(target.alsoSeenBy ?? []).map((reader) => reader.agentId)]));
    const losing = (copy: PackageCopyTargetV1): PackageCopyTargetV1 => {
      const readers = chosenAgents(command) === undefined ? [] : [...new Map(offered.filter((target) => target.contributionId === copy.contributionId && target.folder === copy.folder).flatMap((target) => target.alsoSeenBy ?? []).filter((reader) => !stillSeen.has(reader.agentId)).map((reader) => [reader.agentId, reader])).values()];
      return readers.length === 0 ? copy : { ...copy, alsoSeenBy: readers };
    };
    const removedTargets = inPlace.filter((intent) => !leftInPlace.includes(intent) && !writtenFolders.has(folderOf(intent)) && !moves.some((move) => move.attachmentId === intent.targetId && move.contributionId === intent.contributionId)).map(copyTarget).map(losing);
    const releasedTargets = leftInPlace.map(copyTarget);
    const notes = [...packageNotes({ command, projectionTargets, moves, overwrittenTargets, releasedTargets, removedTargets }, false), ...command.kind === "uninstall" ? edited.map((intent) => `The copy in ${copyTarget(intent).folder} was changed after Connect wrote it, so Connect cannot remove this Package while that copy is there. Let Connect stop managing that copy, or put Connect's copy back, then remove the Package.`) : []];
    const plan = sealedPlan({ ...planBase, ...projectionTargets === undefined ? {} : { projectionTargets }, ...notes.length === 0 ? {} : { notes }, ...moves.length === 0 ? {} : { moves }, ...removedTargets.length === 0 ? {} : { removedTargets }, ...overwrittenTargets.length === 0 ? {} : { overwrittenTargets }, ...releasedTargets.length === 0 ? {} : { releasedTargets } });
    // The plan opens only once its source bytes are held, so a plan closed while they are read cannot leave them behind.
    let snapshot: PackagePlanRecord["snapshot"];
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
        snapshot = [...projectedSnapshots, ...executableSnapshots];
      } catch {
        return rejected(planId, "source_changed");
      }
    }
    plans.open(planId, { plan, planDigest: plan.planDigest, madeAgainst, ...snapshot === undefined ? {} : { snapshot } });
    holdNewest(session, [manifest.packageId], planId);
    return plan;
  };
};
