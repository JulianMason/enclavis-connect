/*
 * What waits for the owner on this Mac, in one shape a phone shows and answers: the local Connect
 * approvals and a harness's own asks held while the phone remote is on. An answer is never a new
 * path: it becomes the same invocations.resume the Connect window sends, with its checks and ledger.
 */
import type { DatabaseSync } from "node:sqlite";
import type { WaitingDecisionV1, WaitingItemV1 } from "../../contracts/types.js";
import { approvalLifetimeMs, listPendingInvocationApprovals } from "../persistence/invocation-store.js";
import { HARNESS_HOLD_MS } from "../agents/approval-wait.js";
import { HARNESS_TOOL_SCHEMA } from "../agents/harness-tool-gate.js";
import { withApprovalCards } from "./approval-cards.js";

/** The control envelope that answers one waiting item, as the window and the phone door send it. */
export interface WaitingReplyV1 {
  readonly schema: "connect.control.v1";
  readonly actionId: "invocations.resume";
  readonly operation: "resume";
  readonly input: { readonly invocationId: string; readonly continuationId: string; readonly decision: "approve" | "deny"; readonly remember?: true };
}

const later = (at: string, ms: number): string => new Date(Date.parse(at) + ms).toISOString();

/** Every local item waiting for the owner, oldest first. Enclavis approvals stay on the Enclavis page. */
export const listWaitingItems = (db: DatabaseSync): readonly WaitingItemV1[] => {
  const approvals = withApprovalCards(db, listPendingInvocationApprovals(db, true));
  if (approvals.length === 0) return [];
  const lifetime = approvalLifetimeMs(db);
  const rows = new Map((db.prepare("SELECT invocation_id, updated_at, json_extract(resource_address, '$.schema') AS address FROM invocations WHERE lifecycle_state = 'approval_pending'").all() as Array<{ invocation_id: string; updated_at: string; address: string | null }>).map((row) => [row.invocation_id, row]));
  return approvals.flatMap((approval) => {
    const row = rows.get(approval.invocationId);
    if (row === undefined) return [];
    const ask = row.address === HARNESS_TOOL_SCHEMA;
    // A held ask waits as long as the hook holds it; an approval as long as the owner's approval lifetime.
    const lasts = ask ? Math.min(lifetime ?? HARNESS_HOLD_MS, HARNESS_HOLD_MS) : lifetime;
    const decisions: readonly WaitingDecisionV1[] = approval.card?.remember === true ? ["once", "always", "deny"] : ["once", "deny"];
    return [{ schema: "WaitingItemV1", id: approval.invocationId, continuationId: approval.continuationId, kind: ask ? "harness_ask" : "approval", harness: approval.card?.harness ?? "A harness", tool: approval.card?.tool ?? "A tool", summary: approval.prompt, createdAt: row.updated_at, ...(lasts === undefined ? {} : { expiresAt: later(row.updated_at, lasts) }), decisions, ...(approval.card?.remember === true && approval.card.rememberLabel !== undefined ? { always: approval.card.rememberLabel } : {}) }];
  });
};

/** Turns an answer to one waiting item into its invocations.resume envelope, or says why it cannot. */
export const waitingReply = (items: readonly WaitingItemV1[], id: string, decision: WaitingDecisionV1): WaitingReplyV1 | { readonly refused: "not_waiting" | "decision_not_offered" } => {
  const item = items.find((candidate) => candidate.id === id);
  if (item === undefined) return { refused: "not_waiting" };
  if (!item.decisions.includes(decision)) return { refused: "decision_not_offered" };
  return { schema: "connect.control.v1", actionId: "invocations.resume", operation: "resume", input: { invocationId: item.id, continuationId: item.continuationId, decision: decision === "deny" ? "deny" : "approve", ...(decision === "always" ? { remember: true as const } : {}) } };
};

/** The daemon side of a reply: the item as it waits now, answered with one decision. */
export const replyToWaiting = (db: DatabaseSync, id: string, decision: WaitingDecisionV1): ReturnType<typeof waitingReply> => waitingReply(listWaitingItems(db), id, decision);
