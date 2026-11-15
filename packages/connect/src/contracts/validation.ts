import { createHash } from "node:crypto";
import type { ApprovalResumeV1, BrowserOpenReceiptV1, OwnerConfirmationV1, OwnerDecisionV1, PackageRecoveryChoiceV1, ProductProjectionV1 } from "./types.js";

const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
/**
 * Every field of the decision, so no field can be changed without invalidating
 * it. This binds an approval to the exact plan the owner was shown; it is not an
 * authentication token. Who may speak at all is decided by the 0600 control
 * socket and the browser session, and both of those are the owner.
 */
const canonicalDecision = (planId: string, planDigest: string, decision: OwnerDecisionV1, confirmationContext: string, confirmedAt: string, recoveryChoice?: PackageRecoveryChoiceV1): string =>
  JSON.stringify({ planId, planDigest, decision, confirmationContext, confirmedAt, recoveryChoice });

/** The sole constructor for content-bound owner confirmation. */
export const createOwnerConfirmation = (input: {
  readonly planId: string;
  readonly planDigest: string;
  readonly decision: OwnerDecisionV1;
  readonly confirmationContext: string;
  readonly confirmedAt: string;
  readonly recoveryChoice?: PackageRecoveryChoiceV1;
}): OwnerConfirmationV1 => ({
  schema: "OwnerConfirmationV1",
  ...input,
  decisionDigest: digest(canonicalDecision(input.planId, input.planDigest, input.decision, input.confirmationContext, input.confirmedAt, input.recoveryChoice)),
});

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const counter = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const validAccountFact = (value: unknown, arrayValue = false): boolean => {
  if (!record(value) || !["available", "unavailable"].includes(String(value.status)) || !["canonical_account_grant", "canonical_account_response"].includes(String(value.provenance))) return false;
  if (value.status === "available") return arrayValue ? Array.isArray(value.value) && value.value.every((item) => typeof item === "string") : typeof value.value === "string";
  return ["not_stored", "not_verified", "malformed"].includes(String(value.reason));
};
const validEnclavisAccountSnapshot = (value: unknown): boolean => {
  if (!record(value) || value.schema !== "EnclavisAccountSnapshotV1" || !["signed_out", "authorizing", "ready", "reauth_required", "unavailable"].includes(String(value.state)) || !counter(value.sessionGeneration) || !counter(value.accessTokenRefreshes)) return false;
  if (value.profile !== undefined && (!record(value.profile) || !validAccountFact(value.profile.displayName) || !validAccountFact(value.profile.email) || !validAccountFact(value.profile.avatarUrl) || !validAccountFact(value.profile.workspaceIds, true))) return false;
  if (value.hostedImpact !== undefined) {
    const impact = value.hostedImpact;
    if (!record(impact) || !Array.isArray(impact.connectionIds) || !impact.connectionIds.every((item) => typeof item === "string" && item.length > 0) || !Array.isArray(impact.connections) || !impact.connections.every((item) => record(item) && typeof item.connectionId === "string" && item.connectionId.length > 0 && typeof item.label === "string" && item.label.length > 0) || !Array.isArray(impact.models) || !impact.models.every((item) => record(item) && typeof item.connectionId === "string" && item.connectionId.length > 0 && typeof item.label === "string" && item.label.length > 0 && (item.modelKey === undefined || typeof item.modelKey === "string") && typeof item.enabled === "boolean" && Number.isSafeInteger(item.generation) && Number(item.generation) >= 0) || !Array.isArray(impact.toolSources) || !impact.toolSources.every((item) => record(item) && typeof item.connectionId === "string" && item.connectionId.length > 0 && typeof item.label === "string" && item.label.length > 0 && ["mcp", "openapi", "graphql", "discovery", "website", "custom"].includes(String(item.protocol)) && typeof item.enabled === "boolean" && Number.isSafeInteger(item.generation) && Number(item.generation) >= 0)) return false;
  }
  if (value.channel === undefined) return true;
  const channel = value.channel;
  if (!record(channel) || typeof channel.poolId !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(channel.poolId) || typeof channel.state !== "string" || !counter(channel.socketGeneration) || !counter(channel.registrations) || !counter(channel.reconnects) || !counter(channel.registrationReplayCycles) || !counter(channel.acknowledgedRegistrations) || channel.refusal !== undefined && (!record(channel.refusal) || typeof channel.refusal.code !== "string" || !counter(channel.refusal.registrations) || !Array.isArray(channel.refusal.attachmentIds) || !channel.refusal.attachmentIds.every((item) => typeof item === "string")) || !record(channel.queue) || !record(channel.stream) || channel.roundTripMs !== undefined && !counter(channel.roundTripMs)) return false;
  const queue = channel.queue;
  if (!counter(queue.ordinaryDepth) || queue.ordinaryDepth > 256 || !counter(queue.priorityDepth) || queue.priorityDepth > 32 || !counter(queue.inflight) || !counter(queue.ordinaryHighWaterMark) || !counter(queue.priorityHighWaterMark) || !counter(queue.inflightHighWaterMark) || !counter(queue.completedRequests)) return false;
  const stream = channel.stream;
  return counter(stream.replayCycles) && counter(stream.replayedFrames) && counter(stream.deliveredSequenceTotal) && counter(stream.deliveredEvents) && counter(stream.deliveredTerminals) && counter(stream.contiguousFrames) && counter(stream.observedSequenceGaps) && typeof stream.digestChain === "string" && /^[a-f0-9]{64}$/.test(stream.digestChain);
};
const validHerdrProvenance = (value: unknown): boolean => record(value)
  && value.source === "herdr"
  && value.expectedRevision === "065ef9d6a531c49fb8bee7e818ef837065b21ee9"
  && ["vendor_managed", "direct_handoff", "unavailable"].includes(String(value.update));
const validProductDaemon = (value: unknown): boolean => {
  if (!record(value) || !["healthy", "degraded"].includes(String(value.status)) || !record(value.diagnostics)) return false;
  const diagnostics = value.diagnostics;
  if (typeof diagnostics.startedAt !== "string" || !counter(diagnostics.processId) || typeof diagnostics.version !== "string" || !record(diagnostics.runtimeIdentity) || !record(diagnostics.database) || diagnostics.database.status !== "ready" || !counter(diagnostics.database.schemaVersion) || typeof diagnostics.database.path !== "string" || !record(diagnostics.credentialStore) || diagnostics.credentialStore.mode !== "os-credential-store" || !["ready", "unavailable"].includes(String(diagnostics.credentialStore.status)) || (diagnostics.credentialStore.reason !== undefined && (diagnostics.credentialStore.status !== "unavailable" || !["keychain_missing", "keychain_locked", "keychain_unchecked", "store_refused"].includes(String(diagnostics.credentialStore.reason)))) || !record(diagnostics.inventory) || !counter(diagnostics.inventory.attachedAgents) || !counter(diagnostics.inventory.models) || !counter(diagnostics.inventory.connections) || !counter(diagnostics.inventory.healthyConnections) || diagnostics.inventory.healthyConnections > diagnostics.inventory.connections || !record(diagnostics.lastMeaningfulError) || diagnostics.lastMeaningfulError.status !== "unavailable" || diagnostics.lastMeaningfulError.reason !== "not_recorded" || typeof diagnostics.supportId !== "string" || diagnostics.supportId.length === 0 || !record(diagnostics.applicationUpdate) || diagnostics.applicationUpdate.status !== "unavailable" || diagnostics.applicationUpdate.reason !== "packaged_updater_not_available" || !record(diagnostics.lifecycle) || diagnostics.lifecycle.stop !== "available" || diagnostics.lifecycle.remove !== "available" || diagnostics.lifecycle.start !== "unavailable" || diagnostics.lifecycle.restart !== "unavailable" || !record(diagnostics.diagnosticsExport) || diagnostics.diagnosticsExport.status !== "available" || diagnostics.diagnosticsExport.format !== "application/json" || diagnostics.diagnosticsExport.redacted !== true) return false;
  if (value.status === "healthy" && !["empty", "active"].includes(String(value.mode))) return false;
  return value.status === "degraded" ? value.mode === "degraded" && ["owner_unavailable", "stale_projection", "recovery"].includes(String(value.reason)) : true;
};

export const validateOwnerConfirmation = (input: unknown): input is OwnerConfirmationV1 => {
  if (!record(input) || input.schema !== "OwnerConfirmationV1" || typeof input.planId !== "string" || typeof input.planDigest !== "string" || !/^[0-9a-f]{64}$/.test(input.planDigest) || !["approve", "deny"].includes(String(input.decision)) || typeof input.confirmationContext !== "string" || typeof input.confirmedAt !== "string" || typeof input.decisionDigest !== "string") return false;
  if (input.recoveryChoice !== undefined && input.recoveryChoice !== "complete_original_generation" && input.recoveryChoice !== "rollback_original_generation") return false;
  return input.decisionDigest === digest(canonicalDecision(input.planId, input.planDigest, input.decision as OwnerDecisionV1, input.confirmationContext, input.confirmedAt, input.recoveryChoice as PackageRecoveryChoiceV1 | undefined));
};

/**
 * An invocation continuation id is already a digest of the exact frozen
 * request. This binds the owner choice to that continuation without exposing
 * a reusable approval capability to an attached agent.
 */
const canonicalApprovalResume = (invocationId: string, continuationId: string, decision: OwnerDecisionV1): string => JSON.stringify({ invocationId, continuationId, decision });
export const createApprovalResume = (input: { readonly invocationId: string; readonly continuationId: string; readonly decision: OwnerDecisionV1 }): ApprovalResumeV1 => ({ continuationKind: "approval", decision: input.decision, decisionDigest: digest(canonicalApprovalResume(input.invocationId, input.continuationId, input.decision)) });
export const validateApprovalResume = (input: unknown, invocationId: string, continuationId: string): input is ApprovalResumeV1 => record(input) && input.continuationKind === "approval" && (input.decision === "approve" || input.decision === "deny") && typeof input.decisionDigest === "string" && input.decisionDigest === digest(canonicalApprovalResume(invocationId, continuationId, input.decision as OwnerDecisionV1));

/** Runtime boundary validation for JSON/control responses. */
export const validateProductProjection = (input: unknown): input is ProductProjectionV1 => {
  if (!record(input) || input.schema !== "ProductProjectionV1" || !validProductDaemon(input.daemon) || !record(input.connections) || !record(input.enclavisConnections) || !record(input.enclavisAccount) || !record(input.catalogue) || !record(input.agentAccess) || !record(input.packages) || !record(input.workbench) || !record(input.toolkits) || !record(input.channels) || !record(input.usage)) return false;
  const channels = input.channels;
  if (channels.schema !== "ChannelDeliverySnapshotV1" || !["empty", "ready", "degraded"].includes(String(channels.status)) || !Array.isArray(channels.deliveries)) return false;
  if ((channels.status === "empty") !== (channels.deliveries.length === 0)) return false;
  if (!channels.deliveries.every((delivery) => record(delivery)
    && typeof delivery.deliveryId === "string" && delivery.deliveryId.length > 0
    && ["imessage", "telegram", "whatsapp_business"].includes(String(delivery.provider))
    && typeof delivery.connectionId === "string" && delivery.connectionId.length > 0 && typeof delivery.connectionGeneration === "number" && Number.isSafeInteger(delivery.connectionGeneration) && delivery.connectionGeneration > 0
    && typeof delivery.accountId === "string" && delivery.accountId.length > 0 && typeof delivery.conversationId === "string" && delivery.conversationId.length > 0 && typeof delivery.senderId === "string" && delivery.senderId.length > 0
    && typeof delivery.agentId === "string" && delivery.agentId.length > 0 && typeof delivery.attachmentGeneration === "number" && Number.isSafeInteger(delivery.attachmentGeneration) && delivery.attachmentGeneration > 0 && typeof delivery.toolkitId === "string" && delivery.toolkitId.length > 0
    && ["ready", "degraded"].includes(String(delivery.status)) && (delivery.recoveryState === undefined || ["idle", "provider_unavailable", "inbound_invocation_uncertain", "inbound_invocation_failed", "outbound_delivery_uncertain", "outbound_delivery_failed"].includes(String(delivery.recoveryState)))
    && record(delivery.routing) && delivery.routing.senderConversationPairing === "supported"
    && record(delivery.routing.allFanout) && delivery.routing.allFanout.status === "supported" && Number.isSafeInteger(delivery.routing.allFanout.limit) && Number(delivery.routing.allFanout.limit) >= 1 && Number(delivery.routing.allFanout.limit) <= 10
    && record(delivery.routing.quietHours) && (delivery.routing.quietHours.status === "disabled" || delivery.routing.quietHours.status === "enabled" && typeof delivery.routing.quietHours.start === "string" && typeof delivery.routing.quietHours.end === "string" && typeof delivery.routing.quietHours.timeZone === "string")
    && delivery.routing.rateLimit === "20_per_minute")) return false;
  const projection = input as unknown as ProductProjectionV1;
  if (!Array.isArray(projection.connections.models) || !Array.isArray(projection.connections.toolSources) || !Array.isArray(projection.enclavisConnections.models) || !Array.isArray(projection.enclavisConnections.toolSources) || projection.enclavisConnections.authorityId !== "enclavis" || !validEnclavisAccountSnapshot(projection.enclavisAccount) || !Array.isArray(projection.catalogue.models) || !Array.isArray(projection.catalogue.tools) || !Number.isSafeInteger(projection.catalogue.modelCount) || !Number.isSafeInteger(projection.catalogue.toolCount) || projection.catalogue.modelCount < projection.catalogue.models.length || projection.catalogue.toolCount < projection.catalogue.tools.length || !Array.isArray(projection.agentAccess.agents) || !projection.agentAccess.agents.every((agent) => record(agent) && (agent.toolkitId === undefined || Object.prototype.toString.call(agent.toolkitId) === "[object String]" && String(agent.toolkitId).length > 0)) || projection.packages.schema !== "PackageSnapshotV1" || !Array.isArray(projection.packages.packages) || projection.workbench.schema !== "WorkbenchSnapshotV1" || projection.workbench.desktopOnly !== true || projection.toolkits.schema !== "ToolkitSnapshotV1" || !Array.isArray(projection.toolkits.toolkits)) return false;
  if (!projection.toolkits.toolkits.every((toolkit) => typeof toolkit.toolkitId === "string" && toolkit.toolkitId.length > 0 && typeof toolkit.slug === "string" && toolkit.slug.length > 0 && typeof toolkit.label === "string" && toolkit.label.length > 0 && Number.isSafeInteger(toolkit.generation) && toolkit.generation > 0 && ["active", "tombstoned"].includes(toolkit.lifecycleState) && ["allow", "require_approval", "block"].includes(toolkit.defaultAction) && Array.isArray(toolkit.capabilities) && toolkit.capabilities.every((capability: unknown) => capability === "financial") && new Set(toolkit.capabilities).size === toolkit.capabilities.length && Array.isArray(toolkit.rules) && !(toolkit.toolkitId === "default" && toolkit.capabilities.length !== 0))) return false;
  if (!validHerdrProvenance(projection.workbench.provenance)) return false;
  if (projection.workbench.status === "ready" && (!Array.isArray(projection.workbench.compatibleAgentIds) || !projection.workbench.compatibleAgentIds.every((agentId) => typeof agentId === "string" && agentId.length > 0) || !Array.isArray(projection.workbench.refusedAgents) || !projection.workbench.refusedAgents.every((refusal) => record(refusal) && [refusal.agentId, refusal.reason, refusal.cause, refusal.fix].every((value) => typeof value === "string" && value.length > 0)))) return false;
  if (projection.workbench.status === "unchecked" && projection.workbench.reason !== "open_to_check") return false;
  if (projection.workbench.status === "unavailable" && !["herdr_not_installed", "herdr_incompatible", "herdr_protocol_unsupported", "herdr_update_available", "herdr_integration_unavailable"].includes(projection.workbench.reason)) return false;
  if (projection.workbench.status !== "ready" && projection.workbench.status !== "unchecked" && projection.workbench.status !== "unavailable") return false;
  const connectionsEmpty = projection.connections.status === "empty";
  const catalogueEmpty = projection.catalogue.status === "empty";
  const agentsEmpty = projection.agentAccess.status === "empty";
  // Connect finding Codex on this machine is not the owner setting anything up.
  // An empty product is one they have not used yet, so what counts here is an
  // agent they attached, not an agent they happen to have.
  const anyAttached = projection.agentAccess.agents.some((agent) => record(agent) && agent.attached === true);
  // Keep the empty-mode account condition identical to ProductProjection: an
  // in-flight or live hosted account is product activity even before it has
  // projected any catalogue entries or connections.
  const empty = connectionsEmpty && projection.enclavisAccount.state === "signed_out" && catalogueEmpty && projection.packages.packages.length === 0 && !anyAttached && channels.status === "empty";
  const connectionItems = projection.connections.models.length + projection.connections.toolSources.length;
  const catalogueItems = projection.catalogue.models.length + projection.catalogue.tools.length;
  const staleEmptyCatalogue = projection.catalogue.status === "degraded"
    && projection.catalogue.degradation === "stale_projection"
    && catalogueItems === 0
    && projection.catalogue.modelCount === 0
    && projection.catalogue.toolCount === 0;
  if (connectionsEmpty && (projection.connections.generation !== 0 || connectionItems !== 0)) return false;
  if (!connectionsEmpty && (!Number.isInteger(projection.connections.generation) || projection.connections.generation < 1 || connectionItems === 0)) return false;
  if (catalogueEmpty && (projection.catalogue.authorityRevision !== 0 || catalogueItems !== 0 || projection.catalogue.modelCount !== 0 || projection.catalogue.toolCount !== 0)) return false;
  if (!catalogueEmpty && (!Number.isInteger(projection.catalogue.authorityRevision) || projection.catalogue.authorityRevision < 1 || catalogueItems === 0 && !staleEmptyCatalogue)) return false;
  if (agentsEmpty && projection.agentAccess.agents.length !== 0) return false;
  if (!agentsEmpty && projection.agentAccess.agents.length === 0) return false;
  if (!["empty", "ready", "degraded"].includes(projection.connections.status) || !["empty", "ready", "degraded"].includes(projection.catalogue.status) || !["empty", "ready", "degraded"].includes(projection.agentAccess.status)) return false;
  const degraded = projection.connections.status === "degraded" || projection.catalogue.status === "degraded" || projection.agentAccess.status === "degraded" || channels.status === "degraded";
  if (projection.daemon.status === "healthy" && (degraded || projection.daemon.mode !== (empty ? "empty" : "active"))) return false;
  if (projection.daemon.status === "degraded" && (!degraded || projection.daemon.mode !== "degraded")) return false;
  return true;
};

export const validateBrowserOpenReceipt = (input: unknown): input is BrowserOpenReceiptV1 => {
  if (!record(input) || input.schema !== "BrowserOpenReceiptV1" || input.status !== "pass" || input.mechanism !== "macos-open-command" || input.open_exit_status !== 0 || input.target_fragment !== "#ticket=<redacted>" || typeof input.target_origin !== "string" || !/^http:\/\/127\.0\.0\.1:\d+$/.test(input.target_origin) || typeof input.ticket_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(input.ticket_sha256) || typeof input.issued_at !== "string" || typeof input.open_returned_at !== "string" || typeof input.redeemed_at !== "string" || input.session_issued !== true || input.raw_capability_persisted !== false) return false;
  const issued = Date.parse(input.issued_at);
  const opened = Date.parse(input.open_returned_at);
  const redeemed = Date.parse(input.redeemed_at);
  return Number.isFinite(issued) && Number.isFinite(opened) && Number.isFinite(redeemed) && issued <= opened && opened <= redeemed;
};

export const parseBrowserOpenReceiptOutput = (output: string): BrowserOpenReceiptV1 => {
  let receipt: unknown;
  try { receipt = JSON.parse(output.trim()); } catch { throw new Error("Connect browser open failed: invalid BrowserOpenReceiptV1"); }
  if (!validateBrowserOpenReceipt(receipt)) throw new Error("Connect browser open failed: invalid BrowserOpenReceiptV1");
  const value = receipt as BrowserOpenReceiptV1;
  return {
    schema: value.schema,
    status: value.status,
    mechanism: value.mechanism,
    open_exit_status: value.open_exit_status,
    target_origin: value.target_origin,
    target_fragment: value.target_fragment,
    ticket_sha256: value.ticket_sha256,
    issued_at: value.issued_at,
    open_returned_at: value.open_returned_at,
    redeemed_at: value.redeemed_at,
    session_issued: value.session_issued,
    raw_capability_persisted: value.raw_capability_persisted,
  };
};
