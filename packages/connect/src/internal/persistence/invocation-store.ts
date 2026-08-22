import type { DatabaseSync } from "node:sqlite";
import type { InvocationFailedV1, InvocationOutcomeV1, InvocationResultV1 } from "../../contracts/types.js";

type LifecycleState = "accepted" | "dispatching" | "succeeded" | "failed" | "effect_unknown";

interface InvocationRow {
  readonly invocation_id: string;
  readonly attachment_id: string;
  readonly client_request_id: string;
  readonly resource_address: string;
  readonly catalogue_revision: number;
  readonly input_digest: string;
  readonly parent_invocation_id: string | null;
  readonly child_ordinal: number | null;
  readonly lifecycle_state: LifecycleState;
  readonly result_inline: string | null;
  readonly result_artifact_id: string | null;
  readonly result_sha256: string | null;
  readonly result_media_type: string | null;
  readonly result_size: number | null;
  readonly failure_reason: InvocationFailedV1["reason"] | null;
  readonly failure_message: string | null;
  readonly reconciliation_id: string | null;
  readonly effect_reason: "provider_timeout" | "connection_lost" | "process_crash" | null;
}

export interface InvocationIdentity {
  readonly invocationId: string;
  readonly request: { readonly attachmentId: string; readonly clientRequestId: string; readonly catalogueRevision: number };
  readonly resourceAddress: string;
  readonly inputDigest: string;
  /** Present only for a child call reached from one bounded program. */
  readonly parentInvocationId?: string;
  /** Stable position of that child in its parent program's callback sequence. */
  readonly childOrdinal?: number;
}

export type BeginInvocation =
  | { readonly status: "accepted"; readonly invocationId: string }
  | { readonly status: "replay"; readonly outcome: InvocationOutcomeV1 }
  | { readonly status: "conflict"; readonly invocationId: string };

const row = (db: DatabaseSync, invocationId: string): InvocationRow | undefined => db.prepare(
  "SELECT invocation_id, attachment_id, client_request_id, resource_address, catalogue_revision, input_digest, parent_invocation_id, child_ordinal, lifecycle_state, result_inline, result_artifact_id, result_sha256, result_media_type, result_size, failure_reason, failure_message, reconciliation_id, effect_reason FROM invocations WHERE invocation_id = ?",
).get(invocationId) as InvocationRow | undefined;

const same = (value: InvocationRow, identity: InvocationIdentity): boolean =>
  value.attachment_id === identity.request.attachmentId
  && value.client_request_id === identity.request.clientRequestId
  && value.resource_address === identity.resourceAddress
  && value.catalogue_revision === identity.request.catalogueRevision
  && value.input_digest === identity.inputDigest
  && value.parent_invocation_id === (identity.parentInvocationId ?? null)
  && value.child_ordinal === (identity.childOrdinal ?? null);

const replay = (value: InvocationRow): InvocationOutcomeV1 => {
  if (value.lifecycle_state === "succeeded" && value.result_sha256 !== null && value.result_media_type !== null && value.result_size !== null) {
    const output = value.result_inline !== null ? { kind: "inline_json" as const, canonicalJson: value.result_inline, sha256: value.result_sha256, mediaType: "application/json" as const, size: value.result_size } : value.result_artifact_id !== null ? { kind: "artifact" as const, artifactId: value.result_artifact_id, sha256: value.result_sha256, mediaType: value.result_media_type, size: value.result_size } : undefined;
    if (output !== undefined) return { schema: "InvocationResultV1", status: "completed", invocationId: value.invocation_id, output };
  }
  if (value.lifecycle_state === "failed" && value.failure_reason !== null && value.failure_message !== null) return { schema: "InvocationResultV1", status: "failed", invocationId: value.invocation_id, reason: value.failure_reason, message: value.failure_message };
  // If a process died after it recorded dispatching, this is the only honest
  // replay: upstream may have run and no second attempt is allowed.
  return { schema: "InvocationResultV1", status: "effect_unknown", invocationId: value.invocation_id, reconciliationId: value.reconciliation_id ?? value.invocation_id, reason: value.effect_reason ?? "process_crash" };
};

/** Inserts the recoverable `accepted` state or returns one durable prior result. */
export const beginInvocation = (db: DatabaseSync, identity: InvocationIdentity, at: string): BeginInvocation => {
  const sameRequest = db.prepare("SELECT invocation_id FROM invocations WHERE attachment_id = ? AND client_request_id = ?").get(identity.request.attachmentId, identity.request.clientRequestId) as { invocation_id?: string } | undefined;
  if (sameRequest?.invocation_id !== undefined && sameRequest.invocation_id !== identity.invocationId) return { status: "conflict", invocationId: identity.invocationId };
  const existing = row(db, identity.invocationId);
  if (existing !== undefined) return same(existing, identity) ? (existing.lifecycle_state === "accepted" ? { status: "accepted", invocationId: identity.invocationId } : { status: "replay", outcome: replay(existing) }) : { status: "conflict", invocationId: identity.invocationId };
  db.prepare(
    "INSERT INTO invocations (invocation_id, attachment_id, client_request_id, resource_address, catalogue_revision, input_digest, parent_invocation_id, child_ordinal, lifecycle_state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'accepted', ?, ?)",
  ).run(identity.invocationId, identity.request.attachmentId, identity.request.clientRequestId, identity.resourceAddress, identity.request.catalogueRevision, identity.inputDigest, identity.parentInvocationId ?? null, identity.childOrdinal ?? null, at, at);
  return { status: "accepted", invocationId: identity.invocationId };
};

/** Claims the single dispatch lease. A prior crash leaves `dispatching` behind. */
export const claimInvocation = (db: DatabaseSync, invocationId: string, at: string): boolean =>
  db.prepare("UPDATE invocations SET lifecycle_state = 'dispatching', updated_at = ? WHERE invocation_id = ? AND lifecycle_state = 'accepted'").run(at, invocationId).changes === 1;

export const replayInvocation = (db: DatabaseSync, invocationId: string): InvocationOutcomeV1 | undefined => {
  const existing = row(db, invocationId);
  return existing === undefined ? undefined : replay(existing);
};

const settle = (db: DatabaseSync, outcome: InvocationResultV1, at: string): void => {
  if (outcome.status === "completed") {
    db.prepare("UPDATE invocations SET lifecycle_state = 'succeeded', result_inline = ?, result_artifact_id = ?, result_sha256 = ?, result_media_type = ?, result_size = ?, updated_at = ? WHERE invocation_id = ? AND lifecycle_state = 'dispatching'")
      .run(outcome.output.kind === "inline_json" ? outcome.output.canonicalJson : null, outcome.output.kind === "artifact" ? outcome.output.artifactId : null, outcome.output.sha256, outcome.output.mediaType, outcome.output.size, at, outcome.invocationId);
    return;
  }
  if (outcome.status === "failed") {
    db.prepare("UPDATE invocations SET lifecycle_state = 'failed', failure_reason = ?, failure_message = ?, updated_at = ? WHERE invocation_id = ? AND lifecycle_state = 'dispatching'")
      .run(outcome.reason, outcome.message, at, outcome.invocationId);
    return;
  }
  db.prepare("UPDATE invocations SET lifecycle_state = 'effect_unknown', reconciliation_id = ?, effect_reason = ?, updated_at = ? WHERE invocation_id = ? AND lifecycle_state = 'dispatching'")
    .run(outcome.reconciliationId, outcome.reason, at, outcome.invocationId);
};

export const settleInvocation = (db: DatabaseSync, outcome: InvocationResultV1, at: string): InvocationOutcomeV1 => {
  settle(db, outcome, at);
  return replayInvocation(db, outcome.invocationId) ?? { schema: "InvocationResultV1", status: "effect_unknown", invocationId: outcome.invocationId, reconciliationId: outcome.invocationId, reason: "process_crash" };
};
