import type { DatabaseSync } from "node:sqlite";
import type { InvocationOutcomeV1 } from "../../contracts/types.js";
import { createApprovalResume } from "../../contracts/validation.js";
import { frozenPlainAsk, frozenToolkit } from "../../catalogue/frozen-policy.js";
import { isDestructiveToolRecipe } from "../catalogue/tool-policy.js";
import { noteAnsweredVia } from "../persistence/approval-rule-store.js";
import { memberOfAgent } from "../persistence/team-store.js";
import { listCatalogueTools } from "../persistence/tool-connection-store.js";
import { trustOn } from "../trust/trust-settings.js";
import { enclavisChatAgentId } from "./enclavis-chat-caller.js";
import type { Catalogue } from "../../catalogue/index.js";

/** Where an answer that did not come from the Connect window came from: the harness's own MCP client, or the model itself. */
export type AgentAnswerVia = "harness" | "model";

/**
 * Whether the harness behind this call may answer its own approval, read
 * again when the answer arrives. Only a plain change that asks because changes
 * ask qualifies: never a delete, never a Toolkit rule or input rule that asks,
 * never Enclavis chat, a paired device or a key a member made on one, never while the owner wants Touch ID
 * or their own press for a yes, and only for the harness that made the call.
 * The owner turned it on: per harness for its client, per Toolkit for its model.
 */
export const agentMayAnswer = (database: DatabaseSync, invocationId: string, agentId: string | undefined, via: AgentAnswerVia): boolean => {
  if (agentId === undefined || agentId === enclavisChatAgentId || memberOfAgent(database, agentId) !== undefined) return false;
  if (trustOn(database, "touch_id") || trustOn(database, "press_for_yes")) return false;
  const call = database.prepare(`SELECT a.agent_id AS agentId, i.policy_context AS context, json_extract(i.resource_address, '$.connectionId') AS connectionId, json_extract(i.resource_address, '$.operationKey') AS operationKey
    FROM invocations i JOIN attachments a ON a.attachment_id = i.attachment_id
    WHERE i.invocation_id = ? AND i.lifecycle_state = 'approval_pending' AND i.continuation_kind = 'approval' AND i.parent_invocation_id IS NULL`).get(invocationId) as { agentId: string; context: string; connectionId: string | null; operationKey: string | null } | undefined;
  if (call === undefined || call.agentId !== agentId || !frozenPlainAsk(call.context)) return false;
  const tool = listCatalogueTools(database, false).find((row) => row.connectionId === call.connectionId && row.operationKey === call.operationKey);
  if (tool === undefined || isDestructiveToolRecipe(tool.deliveryRecipe)) return false;
  if (via === "harness") return trustOn(database, "approve_in_client", { agentId });
  return database.prepare("SELECT 1 AS hit FROM toolkit_agent_approvals WHERE toolkit_id = ?").get(frozenToolkit(call.context) ?? "") !== undefined;
};

/** The harness behind an attachment, for an answer that comes from inside a code mode program. */
export const agentOfAttachment = (database: DatabaseSync, attachmentId: string): string | undefined =>
  (database.prepare("SELECT agent_id AS agentId FROM attachments WHERE attachment_id = ?").get(attachmentId) as { agentId: string } | undefined)?.agentId;

/** Answers a waiting call for its harness, when it still qualifies, through the same resume the owner's answer takes. */
export const answerAsAgent = async (database: DatabaseSync, catalogue: Catalogue, waiting: InvocationOutcomeV1, agentId: string | undefined, decision: "approve" | "deny", via: AgentAnswerVia): Promise<boolean> => {
  if (waiting.status !== "continuation" || waiting.continuationKind !== "approval" || waiting.authorityId === "enclavis") return false;
  if (!agentMayAnswer(database, waiting.invocationId, agentId, via)) return false;
  noteAnsweredVia(database, waiting.invocationId, new Date().toISOString(), via);
  await catalogue.resume({ schema: "ResumeRequestV1", invocationId: waiting.invocationId, continuationId: waiting.continuationId, completion: createApprovalResume({ invocationId: waiting.invocationId, continuationId: waiting.continuationId, decision }) });
  return true;
};
