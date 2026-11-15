import type { DatabaseSync } from "node:sqlite";
import type { AgentCommandV1, AgentPlanV1, AgentResultV1, OwnerConfirmationV1 } from "../contracts/types.js";
import { defaultToolkitId } from "../contracts/types.js";
import { findLiveAttachment, insertStagedAttachment, nextAttachmentGeneration, type AttachmentRow } from "../internal/persistence/attachment-store.js";
import type { AgentAcquisitionManager } from "./acquisition-installer.js";
import { findAgentAcquisition, type VendorManagedAgentAcquisition } from "./acquisition-registry.js";
import { confirmationSkewMs, digest, planTimeToLiveMs, rejectedPlan, rejectedResult, sourceDigest } from "./agent-access-primitives.js";

type AcquisitionCommand = Extract<AgentCommandV1, { readonly kind: "acquire" | "update" }>;

interface AcquisitionPlansOptions {
  readonly database: DatabaseSync;
  readonly acquisition: AgentAcquisitionManager;
  readonly newId: () => string;
  readonly refuse: (planId: string, answer: AgentResultV1) => void;
}

/**
 * Plans that get an agent onto the Mac or bring it up to date. A Connect
 * managed agent is installed by Connect from its official source; a vendor
 * managed one only opens the vendor's own page, and Connect then waits to
 * find it. Neither writes an agent's settings: a normal attachment follows.
 */
export const createAcquisitionPlans = ({ database, acquisition, newId, refuse }: AcquisitionPlansOptions) => {
  const vendor = new Map<string, { readonly record: VendorManagedAgentAcquisition; readonly planDigest: string; readonly expiresAtMs: number; readonly generation: number; readonly kind: "acquire" | "update" }>();

  const has = (planId: string): boolean => vendor.has(planId) || acquisition.pending(planId) !== undefined;
  const withdraw = (planId: string): void => { vendor.delete(planId); acquisition.cancel(planId); };
  /** Takes every plan that has run out of time out of memory and names it. */
  const expire = (wallMs: number): readonly string[] => {
    const gone: string[] = [];
    for (const [planId, plan] of vendor) if (plan.expiresAtMs <= wallMs) { vendor.delete(planId); gone.push(planId); }
    return [...gone, ...acquisition.expire(wallMs)];
  };

  const prepare = async (command: AcquisitionCommand, planId: string, at: Date): Promise<AgentPlanV1> => {
    const expiresAt = new Date(at.getTime() + planTimeToLiveMs).toISOString();
    const vendorRecord = findAgentAcquisition(command.agentId);
    if (vendorRecord !== undefined && "acquisition" in vendorRecord) {
      const existing = findLiveAttachment(database, command.agentId);
      if (command.kind === "acquire" && existing !== undefined && !existing.binaryPath.startsWith("vendor-acquisition:")) return rejectedPlan(planId, "conflict");
      const generation = existing?.generation ?? nextAttachmentGeneration(database, command.agentId);
      const shown = { agentId: vendorRecord.agentId, displayName: vendorRecord.displayName, officialUrl: vendorRecord.officialUrl, distribution: "vendor" as const, vendorJourneyUrl: vendorRecord.vendorJourneyUrl, journey: vendorRecord.journey, detection: vendorRecord.detection, normalAttachmentRequired: true as const };
      const planDigest = digest(JSON.stringify({ planId, command, expiresAt, generation, acquisition: shown }));
      vendor.set(planId, { record: vendorRecord, planDigest, expiresAtMs: Date.parse(expiresAt), generation, kind: command.kind });
      return {
        schema: "AgentPlanV1", planId, status: "ready", command, planDigest, expiresAt,
        expectedGeneration: existing?.generation ?? 0, nextGeneration: generation,
        expectedSourceDigest: sourceDigest(undefined),
        changeSummary: { redactedChanges: [command.kind === "update" ? `Opens ${vendorRecord.displayName}'s own update page. Connect does not install, update or remove ${vendorRecord.displayName} itself.` : `Opens ${vendorRecord.displayName}'s own install page. Connect does not install, update or remove ${vendorRecord.displayName} itself.`, vendorRecord.detection] },
        acquisition: shown,
      };
    }
    const acquisitionPlan = await acquisition.prepare(command.agentId, planId, expiresAt, command.kind);
    if ("reason" in acquisitionPlan) return rejectedPlan(planId, acquisitionPlan.reason, acquisitionPlan.detail);
    const planDigest = acquisition.pending(planId)?.planDigest;
    if (planDigest === undefined) return rejectedPlan(planId, "conflict");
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

  /** An expired plan leaves an answer behind, so a retry of the same confirmation is told it expired. */
  const closeExpired = (planId: string): AgentResultV1 => { const answer = rejectedResult(planId, "plan_expired"); refuse(planId, answer); return answer; };
  /** A vendor plan that conflicts ends there, so the same confirmation is told so again rather than going ahead later. */
  const conflict = (planId: string): AgentResultV1 => { vendor.delete(planId); const answer = rejectedResult(planId, "generation_conflict"); refuse(planId, answer); return answer; };
  /** Answers a confirmed acquisition plan, or undefined when the plan is not one. */
  const apply = async (planId: string, confirmation: OwnerConfirmationV1, at: Date): Promise<AgentResultV1 | undefined> => {
    const acquired = acquisition.settled(planId, confirmation.planDigest);
    if (acquired !== undefined) return acquired;
    const vendorAcquisition = vendor.get(planId);
    if (vendorAcquisition !== undefined) {
      if (!Number.isFinite(vendorAcquisition.expiresAtMs) || vendorAcquisition.expiresAtMs <= at.getTime()) { vendor.delete(planId); return closeExpired(planId); }
      if (confirmation.planDigest !== vendorAcquisition.planDigest) return rejectedResult(planId, "invalid_confirmation");
      if (confirmation.decision === "deny") { vendor.delete(planId); const denied = rejectedResult(planId, "owner_denied"); refuse(planId, denied); return denied; }
      const current = findLiveAttachment(database, vendorAcquisition.record.agentId);
      if (vendorAcquisition.kind === "acquire" && current === undefined) {
        const marker = `vendor-acquisition:${vendorAcquisition.record.agentId}:${planId}`;
        const staged: AttachmentRow = {
          attachmentId: newId(), toolkitId: defaultToolkitId, agentId: vendorAcquisition.record.agentId,
          generation: vendorAcquisition.generation, lifecycleState: "staging", binaryPath: marker,
          binaryVersion: "vendor-pending", configPath: marker, sourceDigest: sourceDigest(undefined),
          managedDigest: sourceDigest(undefined), restoreDigest: sourceDigest(undefined), restoreBytes: undefined,
          modelCanary: "pending", toolCanary: "pending", planId, planDigest: vendorAcquisition.planDigest,
        };
        try { insertStagedAttachment(database, staged, at.toISOString()); }
        catch { return conflict(planId); }
      } else if (vendorAcquisition.kind === "acquire" && (current === undefined || !current.binaryPath.startsWith("vendor-acquisition:") || current.generation !== vendorAcquisition.generation)) return conflict(planId);
      // An update is for the attachment it was planned against; one gone or replaced since has nothing to update.
      else if (vendorAcquisition.kind === "update" && (current?.lifecycleState !== "attached" || current.binaryPath.startsWith("vendor-acquisition:") || current.generation !== vendorAcquisition.generation)) return conflict(planId);
      vendor.delete(planId);
      return { schema: "AgentResultV1", status: "vendor_acquisition_pending", planId, planDigest: confirmation.planDigest, agentId: vendorAcquisition.record.agentId, attachmentGeneration: vendorAcquisition.generation, vendorJourneyUrl: vendorAcquisition.record.vendorJourneyUrl, detection: vendorAcquisition.record.detection };
    }
    const acquisitionPending = acquisition.pending(planId);
    if (acquisitionPending === undefined) return undefined;
    if (!Number.isFinite(acquisitionPending.expiresAtMs) || acquisitionPending.expiresAtMs <= at.getTime()) { acquisition.cancel(planId); return closeExpired(planId); }
    // A confirmation that does not match leaves the plan open, so the window that made it can still confirm it.
    if (confirmation.planDigest !== acquisitionPending.planDigest) return rejectedResult(planId, "invalid_confirmation");
    const confirmedAtMs = Date.parse(confirmation.confirmedAt);
    if (!Number.isFinite(confirmedAtMs) || confirmedAtMs > acquisitionPending.expiresAtMs + confirmationSkewMs) return rejectedResult(planId, "invalid_confirmation");
    if (confirmation.decision === "deny") { acquisition.cancel(planId); const denied = rejectedResult(planId, "owner_denied"); refuse(planId, denied); return denied; }
    const result = await acquisition.apply(planId, confirmation.planDigest);
    // A failure before the installation row exists leaves nothing durable to answer from, so the answer is kept for the same confirmation.
    if (result.status === "rejected" && acquisition.settled(planId, confirmation.planDigest) === undefined) refuse(planId, result);
    return result;
  };

  return { has, withdraw, expire, prepare, apply };
};
