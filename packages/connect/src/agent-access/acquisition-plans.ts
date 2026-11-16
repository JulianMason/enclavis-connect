import type { DatabaseSync } from "node:sqlite";
import type { AgentCommandV1, AgentPlanV1, AgentResultV1, OwnerConfirmationV1 } from "../contracts/types.js";
import { defaultToolkitId } from "../contracts/types.js";
import { findLiveAttachment, insertStagedAttachment, nextAttachmentGeneration, type AttachmentRow } from "../internal/persistence/attachment-store.js";
import type { createPlanLifecycle } from "../internal/plan-lifecycle.js";
import type { AgentAcquisitionManager, HeldAcquisition } from "./acquisition-installer.js";
import { findAgentAcquisition, type VendorManagedAgentAcquisition } from "./acquisition-registry.js";
import { confirmationSkewMs, digest, elapsedMs, planTimeToLiveMs, rejectedPlan, rejectedResult, sourceDigest, type PendingPlan } from "./agent-access-primitives.js";

type AcquisitionCommand = Extract<AgentCommandV1, { readonly kind: "acquire" | "update" }>;
/** An acquisition plan held open: a vendor one opens the vendor's page, a managed one is installed by Connect. */
export type AcquisitionPlan =
  | { readonly acquiring: "vendor"; readonly planDigest: string; readonly expiresAtMs: number; readonly deadlineMs: number; readonly record: VendorManagedAgentAcquisition; readonly generation: number; readonly kind: "acquire" | "update" }
  | { readonly acquiring: "managed"; readonly planDigest: string; readonly expiresAtMs: number; readonly deadlineMs: number; readonly held: HeldAcquisition };
/** Every plan the agent owner holds. */
export type HeldAgentPlan = PendingPlan | AcquisitionPlan;

interface AcquisitionPlansOptions {
  readonly database: DatabaseSync;
  readonly acquisition: AgentAcquisitionManager;
  readonly newId: () => string;
  readonly plans: ReturnType<typeof createPlanLifecycle<HeldAgentPlan, AgentResultV1, OwnerConfirmationV1>>;
}

/**
 * Plans that get an agent onto the Mac or bring it up to date. A Connect
 * managed agent is installed by Connect from its official source; a vendor
 * managed one only opens the vendor's own page, and Connect then waits to
 * find it. Neither writes an agent's settings: a normal attachment follows.
 * The plans live in the agent owner's one plan lifecycle with every other plan.
 */
export const createAcquisitionPlans = ({ database, acquisition, newId, plans }: AcquisitionPlansOptions) => {
  const prepare = async (command: AcquisitionCommand, planId: string, at: Date): Promise<AgentPlanV1> => {
    const expiresAt = new Date(at.getTime() + planTimeToLiveMs).toISOString();
    // The plan's minutes are also counted on a clock that a change to the Mac's clock cannot move.
    const deadlineMs = elapsedMs() + planTimeToLiveMs;
    const vendorRecord = findAgentAcquisition(command.agentId);
    if (vendorRecord !== undefined && "acquisition" in vendorRecord) {
      const existing = findLiveAttachment(database, command.agentId);
      if (command.kind === "acquire" && existing !== undefined && !existing.binaryPath.startsWith("vendor-acquisition:")) return rejectedPlan(planId, "conflict");
      const generation = existing?.generation ?? nextAttachmentGeneration(database, command.agentId);
      const shown = { agentId: vendorRecord.agentId, displayName: vendorRecord.displayName, officialUrl: vendorRecord.officialUrl, distribution: "vendor" as const, vendorJourneyUrl: vendorRecord.vendorJourneyUrl, journey: vendorRecord.journey, detection: vendorRecord.detection, normalAttachmentRequired: true as const };
      const planDigest = digest(JSON.stringify({ planId, command, expiresAt, generation, acquisition: shown }));
      plans.open(planId, { acquiring: "vendor", record: vendorRecord, planDigest, expiresAtMs: Date.parse(expiresAt), deadlineMs, generation, kind: command.kind });
      return {
        schema: "AgentPlanV1", planId, status: "ready", command, planDigest, expiresAt,
        expectedGeneration: existing?.generation ?? 0, nextGeneration: generation,
        expectedSourceDigest: sourceDigest(undefined),
        changeSummary: { redactedChanges: [command.kind === "update" ? `Opens ${vendorRecord.displayName}'s own update page. Connect does not install, update or remove ${vendorRecord.displayName} itself.` : `Opens ${vendorRecord.displayName}'s own install page. Connect does not install, update or remove ${vendorRecord.displayName} itself.`, vendorRecord.detection] },
        acquisition: shown,
      };
    }
    const held = await acquisition.prepare(command.agentId, planId, expiresAt, command.kind);
    if ("reason" in held) return rejectedPlan(planId, held.reason, held.detail);
    const { plan: acquisitionPlan, planDigest } = held;
    plans.open(planId, { acquiring: "managed", planDigest, expiresAtMs: held.expiresAtMs, deadlineMs, held });
    return {
      schema: "AgentPlanV1",
      planId,
      status: "ready",
      command,
      planDigest,
      expiresAt,
      expectedGeneration: command.kind === "update" ? (findLiveAttachment(database, command.agentId)?.generation ?? 0) : 0,
      nextGeneration: command.kind === "update" ? (findLiveAttachment(database, command.agentId)?.generation ?? 0) : 1,
      expectedSourceDigest: sourceDigest(undefined),
      changeSummary: { redactedChanges: [command.kind === "update" ? `Updates ${acquisitionPlan.displayName} to version ${acquisitionPlan.distribution === "npm" ? acquisitionPlan.packageVersion : acquisitionPlan.archiveVersion} in a new folder that Connect keeps. The version you have now stays until the update has finished.` : `Installs ${acquisitionPlan.displayName} version ${acquisitionPlan.distribution === "npm" ? acquisitionPlan.packageVersion : acquisitionPlan.archiveVersion} from its official source into a folder that Connect keeps.`] },
      acquisition: acquisitionPlan,
    };
  };

  /** Opens the vendor's page for a confirmed vendor plan, once the attachment it was planned against is still the one there. */
  const vendorPending = (planId: string, plan: Extract<AcquisitionPlan, { readonly acquiring: "vendor" }>, at: Date): AgentResultV1 => {
    const current = findLiveAttachment(database, plan.record.agentId);
    if (plan.kind === "acquire" && current === undefined) {
      const marker = `vendor-acquisition:${plan.record.agentId}:${planId}`;
      const staged: AttachmentRow = {
        attachmentId: newId(), toolkitId: defaultToolkitId, agentId: plan.record.agentId,
        generation: plan.generation, lifecycleState: "staging", binaryPath: marker,
        binaryVersion: "vendor-pending", configPath: marker, sourceDigest: sourceDigest(undefined),
        managedDigest: sourceDigest(undefined), restoreDigest: sourceDigest(undefined), restoreBytes: undefined,
        modelCanary: "pending", toolCanary: "pending", planId, planDigest: plan.planDigest,
      };
      try { insertStagedAttachment(database, staged, at.toISOString()); }
      catch { return rejectedResult(planId, "generation_conflict"); }
    // Only this plan's own marker answers a repeat; another window's marker means that window's plan got there first.
    } else if (plan.kind === "acquire" && (current === undefined || current.planId !== planId || current.planDigest !== plan.planDigest || current.generation !== plan.generation)) return rejectedResult(planId, "generation_conflict");
    // An update is for the attachment it was planned against; one gone or replaced since has nothing to update.
    else if (plan.kind === "update" && (current?.lifecycleState !== "attached" || current.binaryPath.startsWith("vendor-acquisition:") || current.generation !== plan.generation)) return rejectedResult(planId, "generation_conflict");
    return { schema: "AgentResultV1", status: "vendor_acquisition_pending", planId, planDigest: plan.planDigest, agentId: plan.record.agentId, attachmentGeneration: plan.generation, vendorJourneyUrl: plan.record.vendorJourneyUrl, detection: plan.record.detection };
  };
  /** Answers a confirmation of an open acquisition plan. Every answer after the plan is taken is its last. */
  /** A plan is judged at the moment its confirmation arrived, not after it waited behind another change. */
  const apply = async (planId: string, open: AcquisitionPlan, confirmation: OwnerConfirmationV1, at: Date, arrivedAt: Date, arrivedMs: number): Promise<AgentResultV1> => {
    if (!(open.expiresAtMs > arrivedAt.getTime()) || !(open.deadlineMs > arrivedMs)) { const expired = rejectedResult(planId, "plan_expired"); plans.close(planId, expired); return expired; }
    // A confirmation that does not match leaves the plan open, so the window that made it can still confirm it.
    const confirmedAtMs = Date.parse(confirmation.confirmedAt);
    const matches = (plan: HeldAgentPlan): boolean => plan.planDigest === confirmation.planDigest && (open.acquiring === "vendor" || (Number.isFinite(confirmedAtMs) && confirmedAtMs <= open.expiresAtMs + confirmationSkewMs));
    return await plans.take(planId, matches, async () => {
      if (confirmation.decision === "deny") return rejectedResult(planId, "owner_denied");
      return open.acquiring === "vendor" ? vendorPending(planId, open, at) : await acquisition.apply(planId, open.held, arrivedAt.getTime());
    }) ?? rejectedResult(planId, "invalid_confirmation");
  };

  return { prepare, apply };
};
