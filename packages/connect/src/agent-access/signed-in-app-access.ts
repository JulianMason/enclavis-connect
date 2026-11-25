import type { DatabaseSync } from "node:sqlite";
import type { AgentCommandV1, AgentResultV1, PlanRejectReasonV1 } from "../contracts/types.js";
import { defaultToolkitId } from "../contracts/types.js";
import { signedInAppClientId } from "../internal/agents/external-mcp-client.js";
import { findLiveAttachment, insertStagedAttachment, nextAttachmentGeneration, releaseLiveAttachment, settleStagedAttachment, type AttachmentRow } from "../internal/persistence/attachment-store.js";
import { findOAuthClient, forgetSignedInApp } from "../internal/persistence/oauth-client-store.js";
import { digest, rejectedResult, sourceDigest, type PendingPlan, type PreparedPlan } from "./agent-access-primitives.js";

const marker = "mcp-app:oauth";
const version = "MCP sign in";

/**
 * An MCP app that signed in by itself is its own harness. It has no file to
 * write: attach records that the person allowed it in the window, on the
 * Toolkit a new harness gets, and detach ends its sign in and every token it holds.
 */
export const planSignedInApp = (database: DatabaseSync, command: AgentCommandV1): PreparedPlan | { readonly reason: PlanRejectReasonV1 } => {
  const client = findOAuthClient(database, signedInAppClientId(command.agentId));
  if (client === undefined || (command.kind !== "attach" && command.kind !== "detach")) return { reason: "invalid_command" };
  const live = findLiveAttachment(database, command.agentId);
  if ((command.kind === "attach") === (live !== undefined)) return { reason: "conflict" };
  return {
    command,
    toolkitId: live?.toolkitId ?? defaultToolkitId,
    installation: { agentId: command.agentId, displayName: client.name, binaryPath: marker, binaryVersion: version, configPath: marker, supported: true },
    binaryIdentity: marker,
    expectedGeneration: live?.generation ?? 0,
    nextGeneration: live?.generation ?? nextAttachmentGeneration(database, command.agentId),
    expectedSourceDigest: sourceDigest(undefined),
    bytes: undefined,
    restoreBytes: undefined,
    changes: [live === undefined ? `Let ${client.name} use the tools you allow.` : `End the sign in of ${client.name} and take away its tools.`],
    surface: undefined,
  };
};

export const applySignedInApp = (database: DatabaseSync, plan: PendingPlan, planId: string, at: Date, attachmentId: string): AgentResultV1 => {
  const agentId = plan.command.agentId;
  const live = findLiveAttachment(database, agentId);
  if ((live?.generation ?? 0) !== plan.expectedGeneration) return rejectedResult(planId, "generation_conflict");
  if (live !== undefined) {
    releaseLiveAttachment(database, live.attachmentId, { model: live.modelCanary, tool: live.toolCanary }, at.toISOString());
    forgetSignedInApp(database, signedInAppClientId(agentId)!);
    return { schema: "AgentResultV1", status: "detached", planId, planDigest: plan.planDigest, releasedGeneration: live.generation, restoredStateDigest: sourceDigest(undefined) };
  }
  const row: AttachmentRow = {
    attachmentId,
    toolkitId: plan.toolkitId,
    agentId,
    generation: plan.nextGeneration,
    lifecycleState: "staging",
    binaryPath: marker,
    binaryVersion: version,
    configPath: marker,
    sourceDigest: sourceDigest(undefined),
    managedDigest: digest(JSON.stringify({ kind: "signed_in_app", agentId, generation: plan.nextGeneration })),
    restoreDigest: sourceDigest(undefined),
    restoreBytes: undefined,
    modelCanary: "skipped",
    toolCanary: "pending",
    planId,
    planDigest: plan.planDigest,
  };
  // The person's Allow in the window stands where the Other MCP app's first tools/list stands: there is no file or pass to test first.
  insertStagedAttachment(database, row, at.toISOString());
  settleStagedAttachment(database, attachmentId, "skipped", "pass", { restoreDigest: row.restoreDigest, restoreBytes: undefined }, at.toISOString());
  return { schema: "AgentResultV1", status: "applied", planId, planDigest: plan.planDigest, currentGeneration: row.generation, verification: { modelCanary: "not_configured", mcpToolCanary: "pass", attachmentMode: "mcp_only" } };
};
