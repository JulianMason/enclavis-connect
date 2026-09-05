import { createHash, randomUUID } from "node:crypto";
import type { AgentAccess } from "../../../packages/connect/src/agent-access/index.js";
import { canonicalProjectionTarget, isSealedPackageAuthorization, isSealedPackageProjectionCommand, packageReceiptDigest, sealPackageProjectionPlan, type PackageProjectionEffectV1, type PackageProjectionReceiptV1, type ProjectionIntentV1, type SealedPackageProjectionCommandV1 } from "../../../packages/connect/src/internal/agents/package-projection.js";
import type { AgentSnapshotV1, AgentQueryV1, OwnerConfirmationV1 } from "../../../packages/connect/src/contracts/types.js";
import type { SealedPackageAuthorizationV1 } from "../../../packages/connect/src/internal/agents/package-projection.js";

/** Test-only adapter proving Packages can exercise the same sealed seam. */
export const createProjectionOnlyAgentAccess = (effect: PackageProjectionEffectV1, selectEffect?: (command: SealedPackageProjectionCommandV1) => PackageProjectionEffectV1, projectionTargets: readonly { readonly attachmentId: string; readonly attachmentGeneration: number; readonly consumerAttachmentGenerations: readonly { readonly attachmentId: string; readonly generation: number }[] }[] = [{ attachmentId: "codex", attachmentGeneration: 1, consumerAttachmentGenerations: [{ attachmentId: "codex", generation: 1 }] }]): AgentAccess => {
  const plans = new Map<string, { readonly command: SealedPackageProjectionCommandV1; readonly prepared: Awaited<ReturnType<PackageProjectionEffectV1["prepare"]>>; readonly digest: string; readonly effect: PackageProjectionEffectV1 }>();
  const rejectHost = async (): Promise<never> => { throw new Error("host AgentAccess is not configured in this fixture"); };
  const prepare = async (command: SealedPackageProjectionCommandV1): Promise<ReturnType<typeof sealPackageProjectionPlan>> => {
    if (!isSealedPackageProjectionCommand(command)) return sealPackageProjectionPlan({ schema: "AgentPackageProjectionPlanV1", planId: randomUUID(), status: "rejected", planDigest: "", reason: "invalid_command" });
    const planId = randomUUID();
    const selectedEffect = selectEffect?.(command) ?? effect;
    if (command.kind === "inspect_package_fragment") {
      if (command.receipt === undefined || selectedEffect.inspect === undefined) return sealPackageProjectionPlan({ schema: "AgentPackageProjectionPlanV1", planId, status: "rejected", planDigest: "", reason: "invalid_command" });
      return sealPackageProjectionPlan({ schema: "AgentPackageProjectionPlanV1", planId, status: "ready", planDigest: createHash("sha256").update(JSON.stringify(command)).digest("hex"), inspection: await selectedEffect.inspect(command.manifest, command.receipt) });
    }
    const prepared = command.desiredState === "disabled" ? await selectedEffect.prepareRemoval?.(command.manifest, command.installationId, command.installationGeneration, command.snapshotFiles, command.rollbackArtifact) : await selectedEffect.prepare(command.manifest, command.installationId, command.installationGeneration, command.snapshotFiles, command.rollbackArtifact);
    if (prepared === undefined) return sealPackageProjectionPlan({ schema: "AgentPackageProjectionPlanV1", planId, status: "rejected", planDigest: "", reason: "conflict" });
    const intent: ProjectionIntentV1 | undefined = prepared.intent ?? { schema: "ProjectionIntentV1", effectIdentity: createHash("sha256").update(JSON.stringify(prepared.receipt)).digest("hex"), canonicalTarget: prepared.canonicalTarget ?? canonicalProjectionTarget(prepared.targetRoot), preimageDigest: prepared.receipt.beforeDigest, preimageState: "present", desiredDigest: prepared.receipt.afterDigest, rollbackReference: prepared.receipt.rollbackDigest, rollbackArtifact: { schema: "ProjectionRollbackArtifactV1", reference: prepared.receipt.rollbackDigest, state: "present", files: [] }, consumerAttachmentGenerations: [{ attachmentId: prepared.receipt.attachmentId, generation: prepared.receipt.attachmentGeneration }] };
    if (command.projectionIntentId !== undefined && command.projectionIntentId !== intent.effectIdentity) return sealPackageProjectionPlan({ schema: "AgentPackageProjectionPlanV1", planId, status: "rejected", planDigest: "", reason: "generation_conflict" });
    const planDigest = createHash("sha256").update(JSON.stringify({ planId, command, receipt: prepared.receipt, intent })).digest("hex");
    plans.set(planId, { command, prepared, digest: planDigest, effect: selectedEffect });
    return sealPackageProjectionPlan({ schema: "AgentPackageProjectionPlanV1", planId, status: "ready", planDigest, receipt: prepared.receipt, intent });
  };
  const apply = async (planId: string, authorization: import("../../../packages/connect/src/internal/agents/package-projection.js").SealedPackageAuthorizationV1): Promise<PackageProjectionReceiptV1> => {
    if (!isSealedPackageAuthorization(authorization)) throw new Error("invalid authorization");
    const pending = plans.get(planId);
    if (pending === undefined || pending.digest !== authorization.planDigest) throw new Error("invalid authorization");
    plans.delete(planId);
    try { return await pending.effect.apply(pending.prepared); }
    catch { const status = await pending.effect.rollback(pending.prepared); return { ...pending.prepared.receipt, status, receiptDigest: packageReceiptDigest({ ...pending.prepared.receipt, status }) }; }
  };
  const prepareAccess = async (command: AgentCommandV1 | SealedPackageProjectionCommandV1) => isSealedPackageProjectionCommand(command) ? prepare(command) : sealPackageProjectionPlan({ schema: "AgentPackageProjectionPlanV1", planId: randomUUID(), status: "rejected", planDigest: "", reason: "invalid_command" });
  const applyAccess = async (planId: string, confirmation: OwnerConfirmationV1 | SealedPackageAuthorizationV1) => isSealedPackageAuthorization(confirmation) ? apply(planId, confirmation) : rejectHost();
  return {
    snapshot: async (_query: AgentQueryV1): Promise<AgentSnapshotV1> => ({ schema: "AgentSnapshotV1", status: "empty", agents: [] }),
    // SAFETY: this fixture has the same private-brand runtime dispatch as the owner.
    prepare: prepareAccess as AgentAccess["prepare"],
    // SAFETY: this fixture has the same private-brand runtime dispatch as the owner.
    apply: applyAccess as AgentAccess["apply"],
    packageProjectionTargets: async (_manifest, _contributionId) => projectionTargets,
  };
};

export const createUnavailableAgentAccess = (): AgentAccess => ({
  snapshot: async (_query: AgentQueryV1): Promise<AgentSnapshotV1> => ({ schema: "AgentSnapshotV1", status: "empty", agents: [] }),
  // SAFETY: the fixture intentionally rejects both overloads.
  prepare: (async (_command: AgentCommandV1 | SealedPackageProjectionCommandV1) => { throw new Error("unavailable"); }) as AgentAccess["prepare"],
  // SAFETY: the fixture intentionally rejects both overloads.
  apply: (async (_planId: string, _confirmation: OwnerConfirmationV1) => { throw new Error("unavailable"); }) as AgentAccess["apply"],
});

type AgentCommandV1 = import("../../../packages/connect/src/contracts/types.js").AgentCommandV1;
