import { realpathSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { PackageManifestV1, PackageSkillReaderV1 } from "../contracts/types.js";
import type { AgentAdapter, AgentInstallationV1 } from "../internal/agents/agent-adapter.js";
import { findLiveAttachment } from "../internal/persistence/attachment-store.js";
import { attachmentUsable } from "../internal/persistence/attachment-repair-store.js";
import {
  createNativeSkillsPackageProjectionEffect,
  holdsInPlace,
  canonicalProjectionTarget,
  canonicalTargetPath,
  isSealedPackageAuthorization,
  isSealedPackageProjectionCommand,
  PackageProjectionRefusal,
  sealPackageProjectionPlan,
  packageReceiptDigest,
  type PackageProjectionEffectV1,
  type PackageProjectionReceiptV1,
  type SealedPackageProjectionCommandV1,
  type SealedPackageProjectionPlanV1,
} from "../internal/agents/package-projection.js";
import { createClaudeNativeEngineExtensionLeaf, nativeSkillsLeaves } from "../internal/agents/native-skills.js";
import { digest, nativeProjectionHome } from "./agent-access-primitives.js";
import { shownPath } from "../internal/agents/adapters/owned-file.js";

interface PackageProjectionOwnerOptions {
  readonly database: DatabaseSync;
  readonly byId: ReadonlyMap<string, AgentAdapter>;
  readonly initialDiscovery: Promise<unknown>;
  readonly newId: () => string;
}

/**
 * A Skill root by its real path, so a link and its target compare equal. A root
 * not made yet, or gone or unreadable as it is read, compares by name. Roots are
 * compared only to name who else sees a copy, never to decide where one is written.
 */
export const realRoot = (root: string): string => { try { return realpathSync(root); } catch { return root; } };

export const createPackageProjectionOwner = ({ database, byId, initialDiscovery, newId }: PackageProjectionOwnerOptions) => {
  const pendingPackageProjections = new Map<string, { readonly command: SealedPackageProjectionCommandV1; readonly effect: PackageProjectionEffectV1; readonly prepared?: Awaited<ReturnType<PackageProjectionEffectV1["prepare"]>>; readonly plan: SealedPackageProjectionPlanV1; readonly untilMs: number }>();
  // Packages applies a copy it prepared within the same change. One it gave up on, with its files, leaves memory a while later.
  const dropAbandoned = (): void => { for (const [planId, held] of pendingPackageProjections) if (held.untilMs <= Date.now()) pendingPackageProjections.delete(planId); };
  setInterval(dropAbandoned, 60_000).unref();
/**
 * The effect for one harness, or what stops it in the owner's words. A copy
 * already written is Connect's by its mark and stored folder, not by the
 * attachment it was written under: a harness attached again, or detached
 * since, still has that copy taken out and inspected where it is.
 */
const findPackageProjectionEffect = async (manifest: PackageManifestV1, existingCopy: boolean, requestedAttachmentId?: string, requestedAttachmentGeneration?: number, requestedContributionId?: string, consumerAttachmentGenerations?: readonly { readonly attachmentId: string; readonly generation: number }[]): Promise<PackageProjectionEffectV1 | string> => {
  // A discovered executable is not an eligible target by itself. Packages
  // may project only into an attachment that AgentAccess has already proved.
  await initialDiscovery;
  // Keep one durable Package/intents store. Select the first attached native
  // Skills leaf whose exact installation still matches its attachment. Codex
  // remains first for compatibility; Claude is the grounded fallback.
  const requestedContribution = manifest.contributions.find((entry) => entry.contributionId === requestedContributionId);
  const extensionRequested = requestedContribution?.kind === "engine_extension";
  let refusal = "Connect found no attached agent that can read this Skill. Attach one, then try again.";
  for (const candidate of nativeSkillsLeaves) {
    if (requestedAttachmentId !== undefined && candidate.agentId !== requestedAttachmentId) continue;
    const adapter = byId.get(candidate.agentId);
    if (adapter === undefined) continue;
    let installation: AgentInstallationV1 | undefined;
    try { installation = await adapter.detect(); } catch { installation = undefined; }
    if (installation === undefined || !installation.supported) { refusal = `Connect cannot find a version of ${adapter.displayName} it supports on this Mac. Install it again, then try again.`; continue; }
    const live = findLiveAttachment(database, candidate.agentId);
    // A copy already there can still be removed from a harness that needs repair; a new one waits for the repair.
    const attached = live !== undefined && attachmentUsable(database, live) ? live : undefined;
    if (attached === undefined && !existingCopy) { refusal = live?.lifecycleState === "attached" ? `${adapter.displayName} needs repair. Repair ${adapter.displayName} in Connect, then try again.` : `${adapter.displayName} is not attached to Connect. Attach it, then try again.`; continue; }
    if (attached !== undefined && !existingCopy && requestedAttachmentGeneration !== undefined && attached.generation !== requestedAttachmentGeneration) { refusal = `${adapter.displayName} was attached again while Connect planned this change. Try again.`; continue; }
    if (attached !== undefined && (attached.binaryPath !== installation.binaryPath || attached.binaryVersion !== installation.binaryVersion || attached.configPath !== installation.configPath)) { refusal = `${adapter.displayName} changed since it was attached. Repair ${adapter.displayName}, then try again.`; continue; }
    const home = nativeProjectionHome(candidate.agentId, installation.configPath);
    const leaf = extensionRequested
      ? candidate.agentId === "claude-code" ? createClaudeNativeEngineExtensionLeaf(installation, home) : undefined
      : candidate.leaf(installation, home);
    if (leaf === undefined) { refusal = `Connect cannot write Skills for this version of ${adapter.displayName}, ${installation.binaryVersion}. Remove the Skill folder yourself, or install a version Connect supports.`; continue; }
    try { return createNativeSkillsPackageProjectionEffect({ installation, home, attachmentGeneration: requestedAttachmentGeneration ?? attached?.generation ?? 0, contributionId: requestedContributionId, consumerAttachmentGenerations, leaf }); } catch { continue; }
  }
  return refusal;
};

/** The owner's words for a projection step that stopped: its own refusal, or a plain fallback. */
const refusalDetail = (error: unknown, agentId: string): string => error instanceof PackageProjectionRefusal ? error.message
  : `Connect could not change the Skill for ${byId.get(agentId)?.displayName ?? "this agent"}. Restart Connect, then try again.`;

/**
 * Return every already-attached, version-certified native Skills consumer.
 * The Package owner still prepares and applies each target separately; this
 * method only lets one immutable Package revision fan out without teaching
 * Packages about binaries, paths, or adapter formats. A folder that holds
 * this Skill already as the harness's own is marked in place: no copy goes there.
 */
const packageProjectionTargets = async (manifest: PackageManifestV1, contributionId: string): Promise<readonly { readonly attachmentId: string; readonly attachmentGeneration: number; readonly consumerAttachmentGenerations: readonly { readonly attachmentId: string; readonly generation: number }[]; readonly folder: string; readonly alsoSeenBy?: readonly PackageSkillReaderV1[]; readonly inPlace?: true }[]> => {
  await initialDiscovery;
  const contribution = manifest.contributions.find((entry) => entry.contributionId === contributionId);
  const extensionRequested = contribution?.kind === "engine_extension";
  const targets = new Map<string, { attachmentId: string; attachmentGeneration: number; consumerAttachmentGenerations: { attachmentId: string; generation: number }[]; folder: string; root: string; inPlace?: true }>();
  // Every installed harness that reads Skills, attached or not, with the other roots it reads.
  const readers: { readonly agentId: string; readonly displayName: string; readonly roots: readonly string[] }[] = [];
  for (const candidate of nativeSkillsLeaves) {
    const adapter = byId.get(candidate.agentId);
    if (adapter === undefined) continue;
    let installation: AgentInstallationV1 | undefined;
    try { installation = await adapter.detect(); } catch { continue; }
    if (installation === undefined || !installation.supported) continue;
    const home = nativeProjectionHome(candidate.agentId, installation.configPath);
    const skillLeaf = candidate.leaf(installation, home);
    if (skillLeaf !== undefined) readers.push({ agentId: candidate.agentId, displayName: adapter.displayName, roots: skillLeaf.alsoReads.map(realRoot) });
    const live = findLiveAttachment(database, candidate.agentId);
    if (live === undefined || !attachmentUsable(database, live) || live.binaryPath !== installation.binaryPath || live.binaryVersion !== installation.binaryVersion || live.configPath !== installation.configPath) continue;
    const leaf = extensionRequested ? candidate.agentId === "claude-code" ? createClaudeNativeEngineExtensionLeaf(installation, home) : undefined : skillLeaf;
    if (leaf === undefined) continue;
    try {
      createNativeSkillsPackageProjectionEffect({ installation, home, attachmentGeneration: live.generation, contributionId, leaf });
      const targetRoot = leaf.targetRoot?.(manifest.packageId, contributionId) ?? dirname(leaf.projectionPath(manifest.packageId, contributionId));
      const canonical = canonicalProjectionTarget(targetRoot, leaf.contributionKind === "engine_extension" ? "native_claude_plugin_directory" : "native_skill_directory");
      const canonicalTargetId = canonical.canonicalTargetId;
      const existing = targets.get(canonicalTargetId);
      if (existing !== undefined) existing.consumerAttachmentGenerations.push({ attachmentId: candidate.agentId, generation: live.generation });
      else targets.set(canonicalTargetId, { attachmentId: candidate.agentId, attachmentGeneration: live.generation, consumerAttachmentGenerations: [{ attachmentId: candidate.agentId, generation: live.generation }], folder: shownPath(canonicalTargetPath(canonical)), root: realRoot(leaf.discoveryRoot), ...contribution !== undefined && "files" in contribution && holdsInPlace(targetRoot, contribution.files) ? { inPlace: true as const } : {} });
    } catch { continue; }
  }
  return [...targets.values()].map(({ root, ...target }) => {
    const alsoSeenBy = readers.filter((reader) => reader.roots.includes(root) && !target.consumerAttachmentGenerations.some((consumer) => consumer.attachmentId === reader.agentId)).map(({ agentId, displayName }) => Object.freeze({ agentId, displayName }));
    return { ...target, consumerAttachmentGenerations: Object.freeze([...target.consumerAttachmentGenerations]), ...alsoSeenBy.length === 0 ? {} : { alsoSeenBy: Object.freeze(alsoSeenBy) } };
  });
};

/** Why a harness the owner chose gets no copy of a Package, in the owner's words and naming the harness. */
const packageTargetRefusal = async (agentId: string): Promise<string> => {
  await initialDiscovery;
  const adapter = byId.get(agentId);
  const candidate = nativeSkillsLeaves.find((entry) => entry.agentId === agentId);
  if (adapter === undefined) return "Connect does not know one of the harnesses you chose. Choose again from the list.";
  if (candidate === undefined) return `${adapter.displayName} does not read Skills, so Connect cannot add this Package to it. Choose another harness.`;
  let installation: AgentInstallationV1 | undefined;
  try { installation = await adapter.detect(); } catch { installation = undefined; }
  if (installation === undefined || !installation.supported) return `Connect cannot find a version of ${adapter.displayName} it supports on this Mac. Install it again, then try again.`;
  const live = findLiveAttachment(database, agentId);
  if (live === undefined || live.lifecycleState !== "attached") return `${adapter.displayName} is not attached to Connect. Attach it, then try again.`;
  if (!attachmentUsable(database, live)) return `${adapter.displayName} needs repair. Repair ${adapter.displayName} in Connect, then try again.`;
  if (live.binaryPath !== installation.binaryPath || live.binaryVersion !== installation.binaryVersion || live.configPath !== installation.configPath) return `${adapter.displayName} changed since it was attached. Repair ${adapter.displayName}, then try again.`;
  return `Connect knows no Skills folder that ${adapter.displayName} ${installation.binaryVersion} reads with its settings at ${shownPath(installation.configPath)}, so it cannot add this Package to it. Choose another harness.`;
};

/**
 * Package projection deliberately enters through the same AgentAccess
 * prepare/apply seam as a host transition. The adapter effect is selected
 * here, never returned to Packages, and the prepared effect is retained only
 * behind the opaque plan id until its matching sealed authorization arrives.
 */
const preparePackageProjection = async (command: SealedPackageProjectionCommandV1): Promise<SealedPackageProjectionPlanV1> => {
  if (!isSealedPackageProjectionCommand(command)) return sealPackageProjectionPlan({ schema: "AgentPackageProjectionPlanV1", planId: newId(), status: "rejected", planDigest: "", reason: "invalid_command" });
  const planId = newId();
  const existingCopy = command.kind !== "install_package_fragment";
  const effect = await findPackageProjectionEffect(command.manifest, existingCopy, command.attachmentId === "pending" ? undefined : command.attachmentId, command.attachmentGeneration > 0 ? command.attachmentGeneration : undefined, command.contributionId, command.consumerAttachmentGenerations);
  if (typeof effect === "string") return sealPackageProjectionPlan({ schema: "AgentPackageProjectionPlanV1", planId, status: "rejected", planDigest: "", reason: "conflict", detail: effect });
  try {
    if (command.kind === "inspect_package_fragment") {
      if (command.receipt === undefined || effect.inspect === undefined) return sealPackageProjectionPlan({ schema: "AgentPackageProjectionPlanV1", planId, status: "rejected", planDigest: "", reason: "invalid_command" });
      const inspection = await effect.inspect(command.manifest, command.receipt, command.canonicalProjectionTarget);
      const planDigest = digest(JSON.stringify({ planId, command, inspection }));
      return sealPackageProjectionPlan({ schema: "AgentPackageProjectionPlanV1", planId, status: "ready", planDigest, inspection });
    }
    const prepared = command.desiredState === "disabled"
      ? await effect.prepareRemoval?.(command.manifest, command.installationId, command.installationGeneration, command.snapshotFiles, command.rollbackArtifact, command.canonicalProjectionTarget, command.projectionIntentId)
      : await effect.prepare(command.manifest, command.installationId, command.installationGeneration, command.snapshotFiles, command.rollbackArtifact, command.canonicalProjectionTarget);
    if (prepared === undefined) return sealPackageProjectionPlan({ schema: "AgentPackageProjectionPlanV1", planId, status: "rejected", planDigest: "", reason: "conflict", detail: refusalDetail(undefined, command.attachmentId) });
    const receipt = prepared.receipt;
    if (command.projectionIntentId !== undefined && prepared.intent?.effectIdentity !== command.projectionIntentId) return sealPackageProjectionPlan({ schema: "AgentPackageProjectionPlanV1", planId, status: "rejected", planDigest: "", reason: "generation_conflict", detail: "The Skill copy Connect found is not the one it recorded. Restart Connect so it can check it, then try again." });
    const planDigest = digest(JSON.stringify({ planId, command, receipt, intent: prepared.intent }));
    const plan = sealPackageProjectionPlan({ schema: "AgentPackageProjectionPlanV1", planId, status: "ready", planDigest, receipt, intent: prepared.intent });
    dropAbandoned();
    pendingPackageProjections.set(planId, { command, effect, prepared, plan, untilMs: Date.now() + 5 * 60_000 });
    return plan;
  } catch (error) {
    return sealPackageProjectionPlan({ schema: "AgentPackageProjectionPlanV1", planId, status: "rejected", planDigest: "", reason: "conflict", detail: refusalDetail(error, command.attachmentId) });
  }
};

const applyPackageProjection = async (planId: string, authorization: import("../internal/agents/package-projection.js").SealedPackageAuthorizationV1): Promise<PackageProjectionReceiptV1> => {
  if (!isSealedPackageAuthorization(authorization)) throw new Error("invalid sealed Package authorization");
  const pendingProjection = pendingPackageProjections.get(planId);
  if (pendingProjection === undefined || pendingProjection.plan.status !== "ready" || authorization.planDigest !== pendingProjection.plan.planDigest || authorization.packageId !== pendingProjection.command.packageId || authorization.packageRevision !== pendingProjection.command.packageRevision || authorization.installationGeneration !== pendingProjection.command.installationGeneration || (authorization.installationId !== undefined && authorization.installationId !== pendingProjection.command.installationId) || (authorization.targetId !== undefined && authorization.targetId !== pendingProjection.plan.receipt?.attachmentId) || (authorization.contributionId !== undefined && authorization.contributionId !== pendingProjection.plan.receipt?.contributionId) || (authorization.projectionIntentId !== undefined && authorization.projectionIntentId !== pendingProjection.command.projectionIntentId)) throw new Error("invalid sealed Package authorization");
  pendingPackageProjections.delete(planId);
  const prepared = pendingProjection.prepared;
  if (prepared === undefined) throw new Error("Package inspection cannot be applied");
  try {
    const settled = await pendingProjection.effect.apply(prepared);
    return { ...settled, receiptDigest: settled.receiptDigest || packageReceiptDigest({ ...settled, status: settled.status }) };
  } catch (error) {
    const recovery = await pendingProjection.effect.rollback(prepared);
    return { ...prepared.receipt, status: recovery, receiptDigest: packageReceiptDigest({ ...prepared.receipt, status: recovery }), detail: refusalDetail(error, prepared.receipt.attachmentId) };
  }
};


  return { packageProjectionTargets, packageTargetRefusal, preparePackageProjection, applyPackageProjection };
};
