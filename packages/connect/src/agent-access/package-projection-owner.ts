import { existsSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { PackageManifestV1, PackageSkillReaderV1 } from "../contracts/types.js";
import type { AgentAdapter, AgentInstallationV1 } from "../internal/agents/agent-adapter.js";
import { findLiveAttachment } from "../internal/persistence/attachment-store.js";
import {
  createNativeSkillsPackageProjectionEffect,
  canonicalProjectionTarget,
  isSealedPackageAuthorization,
  isSealedPackageProjectionCommand,
  sealPackageProjectionPlan,
  packageReceiptDigest,
  type PackageProjectionEffectV1,
  type PackageProjectionReceiptV1,
  type SealedPackageProjectionCommandV1,
  type SealedPackageProjectionPlanV1,
} from "../internal/agents/package-projection.js";
import { createClaudeNativeEngineExtensionLeaf, createClaudeNativeSkillsLeaf, createCodexNativeSkillsLeaf, createDroidNativeSkillsLeaf, createGrokNativeSkillsLeaf, createHermesNativeSkillsLeaf, createKiloNativeSkillsLeaf, createKimiNativeSkillsLeaf, createOpenCodeNativeSkillsLeaf, createPiNativeSkillsLeaf } from "../internal/agents/native-skills.js";
import { digest, nativeProjectionHome } from "./agent-access-primitives.js";

interface PackageProjectionOwnerOptions {
  readonly database: DatabaseSync;
  readonly byId: ReadonlyMap<string, AgentAdapter>;
  readonly initialDiscovery: Promise<unknown>;
  readonly newId: () => string;
}

/** A Skill root by its real path, so a link and its target compare equal; a root not made yet compares by name. */
const realRoot = (root: string): string => existsSync(root) ? realpathSync(root) : root;

export const createPackageProjectionOwner = ({ database, byId, initialDiscovery, newId }: PackageProjectionOwnerOptions) => {
  const pendingPackageProjections = new Map<string, { readonly command: SealedPackageProjectionCommandV1; readonly effect: PackageProjectionEffectV1; readonly prepared?: Awaited<ReturnType<PackageProjectionEffectV1["prepare"]>>; readonly plan: SealedPackageProjectionPlanV1 }>();
const findPackageProjectionEffect = async (manifest: PackageManifestV1, _installationId: string, _installationGeneration: number, requestedAttachmentId?: string, requestedAttachmentGeneration?: number, requestedContributionId?: string, consumerAttachmentGenerations?: readonly { readonly attachmentId: string; readonly generation: number }[]): Promise<PackageProjectionEffectV1 | undefined> => {
  // A discovered executable is not an eligible target by itself. Packages
  // may project only into an attachment that AgentAccess has already proved.
  await initialDiscovery;
  // Keep one durable Package/intents store. Select the first attached native
  // Skills leaf whose exact installation still matches its attachment. Codex
  // remains first for compatibility; Claude is the grounded fallback.
  const requestedContribution = manifest.contributions.find((entry) => entry.contributionId === requestedContributionId);
  const extensionRequested = requestedContribution?.kind === "engine_extension";
  for (const candidate of [
    { agentId: "codex", leaf: createCodexNativeSkillsLeaf },
    { agentId: "claude-code", leaf: createClaudeNativeSkillsLeaf },
    { agentId: "pi", leaf: createPiNativeSkillsLeaf },
    { agentId: "opencode", leaf: createOpenCodeNativeSkillsLeaf },
    { agentId: "hermes", leaf: createHermesNativeSkillsLeaf },
    { agentId: "grok-build", leaf: createGrokNativeSkillsLeaf },
    { agentId: "kimi-code", leaf: createKimiNativeSkillsLeaf },
    { agentId: "kilo-code", leaf: createKiloNativeSkillsLeaf },
    { agentId: "droid", leaf: createDroidNativeSkillsLeaf },
  ] as const) {
    if (requestedAttachmentId !== undefined && candidate.agentId !== requestedAttachmentId) continue;
    const adapter = byId.get(candidate.agentId);
    if (adapter === undefined) continue;
    let installation: AgentInstallationV1 | undefined;
    try { installation = await adapter.detect(); } catch { continue; }
    if (installation === undefined || !installation.supported) continue;
    const live = findLiveAttachment(database, candidate.agentId);
    if (live === undefined || live.lifecycleState !== "attached") continue;
    if (requestedAttachmentGeneration !== undefined && live.generation !== requestedAttachmentGeneration) continue;
    if (live.binaryPath !== installation.binaryPath || live.binaryVersion !== installation.binaryVersion || live.configPath !== installation.configPath) continue;
    const home = nativeProjectionHome(candidate.agentId, installation.configPath);
    const leaf = extensionRequested
      ? candidate.agentId === "claude-code" ? createClaudeNativeEngineExtensionLeaf(installation, home) : undefined
      : candidate.leaf(installation, home);
    if (leaf === undefined) continue;
    try { return createNativeSkillsPackageProjectionEffect({ installation, home, attachmentGeneration: live.generation, contributionId: requestedContributionId, consumerAttachmentGenerations, leaf }); } catch { continue; }
  }
  return undefined;
};

/**
 * Return every already-attached, version-certified native Skills consumer.
 * The Package owner still prepares and applies each target separately; this
 * method only lets one immutable Package revision fan out without teaching
 * Packages about binaries, paths, or adapter formats.
 */
const packageProjectionTargets = async (manifest: PackageManifestV1, contributionId: string): Promise<readonly { readonly attachmentId: string; readonly attachmentGeneration: number; readonly consumerAttachmentGenerations: readonly { readonly attachmentId: string; readonly generation: number }[]; readonly alsoSeenBy?: readonly PackageSkillReaderV1[] }[]> => {
  await initialDiscovery;
  const contribution = manifest.contributions.find((entry) => entry.contributionId === contributionId);
  const extensionRequested = contribution?.kind === "engine_extension";
  const targets = new Map<string, { attachmentId: string; attachmentGeneration: number; consumerAttachmentGenerations: { attachmentId: string; generation: number }[]; root: string }>();
  // Every installed harness that reads Skills, attached or not, with the other roots it reads.
  const readers: { readonly agentId: string; readonly displayName: string; readonly roots: readonly string[] }[] = [];
  for (const candidate of [
    { agentId: "codex", leaf: createCodexNativeSkillsLeaf },
    { agentId: "claude-code", leaf: createClaudeNativeSkillsLeaf },
    { agentId: "pi", leaf: createPiNativeSkillsLeaf },
    { agentId: "opencode", leaf: createOpenCodeNativeSkillsLeaf },
    { agentId: "hermes", leaf: createHermesNativeSkillsLeaf },
    { agentId: "grok-build", leaf: createGrokNativeSkillsLeaf },
    { agentId: "kimi-code", leaf: createKimiNativeSkillsLeaf },
    { agentId: "kilo-code", leaf: createKiloNativeSkillsLeaf },
    { agentId: "droid", leaf: createDroidNativeSkillsLeaf },
  ] as const) {
    const adapter = byId.get(candidate.agentId);
    if (adapter === undefined) continue;
    let installation: AgentInstallationV1 | undefined;
    try { installation = await adapter.detect(); } catch { continue; }
    if (installation === undefined || !installation.supported) continue;
    const home = nativeProjectionHome(candidate.agentId, installation.configPath);
    const skillLeaf = candidate.leaf(installation, home);
    if (skillLeaf !== undefined) readers.push({ agentId: candidate.agentId, displayName: adapter.displayName, roots: skillLeaf.alsoReads.map(realRoot) });
    const live = findLiveAttachment(database, candidate.agentId);
    if (live === undefined || live.lifecycleState !== "attached" || live.binaryPath !== installation.binaryPath || live.binaryVersion !== installation.binaryVersion || live.configPath !== installation.configPath) continue;
    const leaf = extensionRequested ? candidate.agentId === "claude-code" ? createClaudeNativeEngineExtensionLeaf(installation, home) : undefined : skillLeaf;
    if (leaf === undefined) continue;
    try {
      createNativeSkillsPackageProjectionEffect({ installation, home, attachmentGeneration: live.generation, contributionId, leaf });
      const targetRoot = leaf.targetRoot?.(manifest.packageId, contributionId) ?? dirname(leaf.projectionPath(manifest.packageId, contributionId));
      const canonicalTargetId = canonicalProjectionTarget(targetRoot, leaf.contributionKind === "engine_extension" ? "native_claude_plugin_directory" : "native_skill_directory").canonicalTargetId;
      const existing = targets.get(canonicalTargetId);
      if (existing !== undefined) existing.consumerAttachmentGenerations.push({ attachmentId: candidate.agentId, generation: live.generation });
      else targets.set(canonicalTargetId, { attachmentId: candidate.agentId, attachmentGeneration: live.generation, consumerAttachmentGenerations: [{ attachmentId: candidate.agentId, generation: live.generation }], root: realRoot(leaf.discoveryRoot) });
    } catch { continue; }
  }
  return [...targets.values()].map(({ root, ...target }) => {
    const alsoSeenBy = readers.filter((reader) => reader.roots.includes(root) && !target.consumerAttachmentGenerations.some((consumer) => consumer.attachmentId === reader.agentId)).map(({ agentId, displayName }) => Object.freeze({ agentId, displayName }));
    return { ...target, consumerAttachmentGenerations: Object.freeze([...target.consumerAttachmentGenerations]), ...alsoSeenBy.length === 0 ? {} : { alsoSeenBy: Object.freeze(alsoSeenBy) } };
  });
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
  const effect = await findPackageProjectionEffect(command.manifest, command.installationId, command.installationGeneration, command.attachmentId === "pending" ? undefined : command.attachmentId, command.attachmentGeneration > 0 ? command.attachmentGeneration : undefined, command.contributionId, command.consumerAttachmentGenerations);
  if (effect === undefined) return sealPackageProjectionPlan({ schema: "AgentPackageProjectionPlanV1", planId, status: "rejected", planDigest: "", reason: "conflict" });
  try {
    if (command.kind === "inspect_package_fragment") {
      if (command.receipt === undefined || effect.inspect === undefined) return sealPackageProjectionPlan({ schema: "AgentPackageProjectionPlanV1", planId, status: "rejected", planDigest: "", reason: "invalid_command" });
      const inspection = await effect.inspect(command.manifest, command.receipt, command.canonicalProjectionTarget);
      const planDigest = digest(JSON.stringify({ planId, command, inspection }));
      return sealPackageProjectionPlan({ schema: "AgentPackageProjectionPlanV1", planId, status: "ready", planDigest, inspection });
    }
    const prepared = command.desiredState === "disabled"
      ? await effect.prepareRemoval?.(command.manifest, command.installationId, command.installationGeneration, command.snapshotFiles, command.rollbackArtifact, command.canonicalProjectionTarget)
      : await effect.prepare(command.manifest, command.installationId, command.installationGeneration, command.snapshotFiles, command.rollbackArtifact, command.canonicalProjectionTarget);
    if (prepared === undefined) return sealPackageProjectionPlan({ schema: "AgentPackageProjectionPlanV1", planId, status: "rejected", planDigest: "", reason: "conflict" });
    const receipt = prepared.receipt;
    if (command.projectionIntentId !== undefined && prepared.intent?.effectIdentity !== command.projectionIntentId) return sealPackageProjectionPlan({ schema: "AgentPackageProjectionPlanV1", planId, status: "rejected", planDigest: "", reason: "generation_conflict" });
    const planDigest = digest(JSON.stringify({ planId, command, receipt, intent: prepared.intent }));
    const plan = sealPackageProjectionPlan({ schema: "AgentPackageProjectionPlanV1", planId, status: "ready", planDigest, receipt, intent: prepared.intent });
    pendingPackageProjections.set(planId, { command, effect, prepared, plan });
    return plan;
  } catch {
    return sealPackageProjectionPlan({ schema: "AgentPackageProjectionPlanV1", planId, status: "rejected", planDigest: "", reason: "conflict" });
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
  } catch {
    const recovery = await pendingProjection.effect.rollback(prepared);
    const receipt = { ...prepared.receipt, status: recovery, receiptDigest: packageReceiptDigest({ ...prepared.receipt, status: recovery }) };
    return receipt;
  }
};


  return { packageProjectionTargets, preparePackageProjection, applyPackageProjection };
};
