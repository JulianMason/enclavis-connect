import type { DatabaseSync } from "node:sqlite";
import type { AgentResultV1 } from "../contracts/types.js";
import { findAttachmentByPlan, type AttachmentRow } from "../internal/persistence/attachment-store.js";
import { findAttachmentRepair } from "../internal/persistence/attachment-repair-store.js";
import { externalMcpAgentId, externalMcpDisplayName, externalMcpPassNotKept, externalMcpScopedPath, isExternalMcpAttachment } from "../internal/agents/external-mcp-client.js";
import type { AgentAdapter } from "../internal/agents/agent-adapter.js";
import { applyFailureResult, changedThenRestored, changedWhileChecking, keptForRepair, rejectedResult, rollbackReason } from "./agent-access-primitives.js";

interface AttachmentResultsOptions {
  readonly database: DatabaseSync;
  readonly modelOrigin: () => string;
  readonly byId: ReadonlyMap<string, AgentAdapter>;
}

/** What the durable attachment record answers for the plan that made it. */
export const createAttachmentResults = ({ database, modelOrigin, byId }: AttachmentResultsOptions) => {
  const externalPendingResult = (row: AttachmentRow, credential?: string): AgentResultV1 => ({
    schema: "AgentResultV1",
    status: "external_configuration_pending",
    planId: row.planId,
    planDigest: row.planDigest,
    agentId: externalMcpAgentId,
    currentGeneration: row.generation,
    toolkitId: row.toolkitId,
    endpoint: `${modelOrigin()}${externalMcpScopedPath(row.toolkitId)}`,
    headerName: "Authorization",
    authorizationScheme: "Bearer",
    ...(credential === undefined ? {} : { credential }),
    credentialDelivered: credential !== undefined,
    activation: "initialize_and_tools_list",
  });

  /** The settled outcome of a plan that is already in the database. */
  const settledResult = (planId: string, planDigest: string): AgentResultV1 | undefined => {
    // A repair made at the attachment's own generation keeps the row's plan,
    // so its own record answers for it, once it has ended.
    const repair = findAttachmentRepair(database, planId);
    if (repair !== undefined) return repair.planDigest !== planDigest ? rejectedResult(planId, "invalid_confirmation") : repair.result;
    const row = findAttachmentByPlan(database, planId);
    if (row === undefined) return undefined;
    // The durable record answers only for the change the owner confirmed.
    if (row.planDigest !== planDigest) return rejectedResult(planId, "invalid_confirmation");
    if (row.lifecycleState === "staging") {
      if (isExternalMcpAttachment(row)) return externalPendingResult(row);
      // A change still in progress has no outcome to give. One whose canaries
      // are already recorded, or that recovery after a restart left open, is
      // a rollback that could not put the file back:
      // the record is deliberately still open, and saying it was rolled back
      // would claim the owner's file is something it is not.
      if (row.leftChangedAt === undefined && (row.modelCanary === "pending" || row.modelCanary === "skipped") && row.toolCanary === "pending") return undefined;
      const adapter = byId.get(row.agentId);
      return adapter?.restoreLeansOnClearedLogin?.(row.restoreBytes) === true ? keptForRepair(planId, adapter.displayName) : changedWhileChecking(planId, row.configPath, adapter?.displayName ?? "the agent", row.keptCopies ?? []);
    }
    if (row.lifecycleState === "attached") {
      return { schema: "AgentResultV1", status: "applied", planId, planDigest: row.planDigest, currentGeneration: row.generation, verification: { modelCanary: row.modelCanary === "skipped" ? "not_configured" : "pass", mcpToolCanary: row.toolCanary === "skipped" ? "not_configured" : "pass", attachmentMode: row.modelCanary === "skipped" ? "mcp_only" : row.toolCanary === "skipped" ? "model_only" : "model_and_tools" } };
    }
    // A record left open because the file changed underneath Connect was
    // released once that file no longer held this attempt's lines. The answer
    // keeps its status and says that, rather than asking for a detach.
    if (row.leftChangedAt !== undefined) return changedThenRestored(planId, row.configPath, byId.get(row.agentId)?.displayName ?? "the agent", row.keptCopies ?? [], row.applyFailure, byId.get(row.agentId)?.restoreLeansOnClearedLogin?.(row.restoreBytes) === true);
    // An attempt that ended before any test ran answers with why it ended, as
    // its live answer did, whatever its canary columns say.
    if (row.applyFailure !== undefined) return applyFailureResult(planId, isExternalMcpAttachment(row) ? externalMcpDisplayName : byId.get(row.agentId)?.displayName ?? "the agent", row.applyFailure);
    // A released row whose canaries both passed was a real attachment that has
    // since been detached or repaired. It was never rolled back, so the plan
    // that made it is answered for what it is now: a generation that is gone.
    if ((row.modelCanary === "pass" || row.modelCanary === "skipped") && (row.toolCanary === "pass" || row.toolCanary === "skipped")) return rejectedResult(planId, "generation_conflict");
    // An external client is never test called and has no file to put back. Its
    // released failure is a pass that could not be stored, not a rollback.
    if (isExternalMcpAttachment(row)) return rejectedResult(planId, "apply_failed", externalMcpPassNotKept);
    return { schema: "AgentResultV1", status: "rolled_back", planId, planDigest: row.planDigest, reason: rollbackReason(row.modelCanary, row.toolCanary), restoredStateDigest: row.restoreDigest, ...(row.canaryDetail === undefined ? {} : { canaryDetail: row.canaryDetail }), ...(row.canaryStop === undefined ? {} : { canaryStop: row.canaryStop }) };
  };

  return { externalPendingResult, settledResult };
};
