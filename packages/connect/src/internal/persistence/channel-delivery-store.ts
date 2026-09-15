import type { DatabaseSync } from "node:sqlite";
import type { ChannelDeliverySummaryV1 } from "../../contracts/types.js";
import type { ChannelProviderV1 } from "../../channels/index.js";

type ChannelDeliveryRow = Readonly<{
  delivery_id: string;
  provider: ChannelDeliverySummaryV1["provider"];
  connection_id: string;
  connection_generation: number;
  account_id: string;
  conversation_id: string;
  sender_id: string;
  agent_id: string;
  attachment_generation: number;
  toolkit_id: string;
  status: ChannelDeliverySummaryV1["status"];
  recovery_state: ChannelDeliverySummaryV1["recoveryState"];
  all_fanout_limit: number;
  quiet_hours_json: string;
}>;

/** The ChannelDelivery owner alone reads this table; adapters write it in their later owner package. */
export const listChannelDeliveries = (database: DatabaseSync): readonly ChannelDeliverySummaryV1[] =>
  // SAFETY: this owner-controlled SELECT names every column in ChannelDeliveryRow.
  (database.prepare("SELECT delivery_id, provider, connection_id, connection_generation, account_id, conversation_id, sender_id, agent_id, attachment_generation, toolkit_id, status, recovery_state, all_fanout_limit, quiet_hours_json FROM channel_deliveries WHERE lifecycle_state = 'active' ORDER BY delivery_id").all() as ChannelDeliveryRow[])
    .map((row) => ({
      deliveryId: row.delivery_id,
      provider: row.provider,
      connectionId: row.connection_id,
      connectionGeneration: row.connection_generation,
      accountId: row.account_id,
      conversationId: row.conversation_id,
      senderId: row.sender_id,
      agentId: row.agent_id,
      attachmentGeneration: row.attachment_generation,
      toolkitId: row.toolkit_id,
      status: row.status,
      recoveryState: row.recovery_state,
      routing: { senderConversationPairing: "supported", allFanout: { status: "supported", limit: row.all_fanout_limit }, quietHours: quietHours(row.quiet_hours_json), rateLimit: "20_per_minute" },
    }));

export interface ChannelDeliveryBindingRow {
  readonly deliveryId: string;
  readonly provider: ChannelProviderV1;
  readonly connectionId: string;
  readonly connectionGeneration: number;
  readonly accountId: string;
  readonly conversationId: string;
  readonly senderId: string;
  readonly agentId: string;
  readonly attachmentGeneration: number;
  readonly toolkitId: string;
  readonly ingressCursor?: string;
  readonly recentEventIds: readonly string[];
  readonly status: "ready" | "degraded";
  readonly recoveryState: ChannelDeliverySummaryV1["recoveryState"];
  readonly allFanoutLimit: number;
  readonly quietHours: ChannelDeliverySummaryV1["routing"]["quietHours"];
  /** Temporary reply recovery input. It is cleared after a provider acceptance. */
  readonly pendingOutbound?: Readonly<{ readonly accountId: string; readonly conversationId: string; readonly eventId: string; readonly message: string }>;
}

type RawBinding = Omit<ChannelDeliveryBindingRow, "deliveryId" | "connectionId" | "connectionGeneration" | "accountId" | "conversationId" | "senderId" | "agentId" | "attachmentGeneration" | "toolkitId" | "ingressCursor" | "recentEventIds" | "pendingOutbound" | "allFanoutLimit" | "quietHours"> & {
  readonly delivery_id: string; readonly connection_id: string; readonly connection_generation: number; readonly account_id: string; readonly conversation_id: string; readonly sender_id: string; readonly agent_id: string; readonly attachment_generation: number; readonly toolkit_id: string; readonly ingress_cursor: string | null; readonly recent_event_ids_json: string; readonly recovery_state: ChannelDeliverySummaryV1["recoveryState"]; readonly pending_outbound_json: string | null; readonly all_fanout_limit: number; readonly quiet_hours_json: string;
};
const quietHours = (value: string): ChannelDeliverySummaryV1["routing"]["quietHours"] => {
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { status: "disabled" };
    const item = parsed as Record<string, unknown>;
    return item.status === "enabled" && typeof item.start === "string" && typeof item.end === "string" && typeof item.timeZone === "string" ? { status: "enabled", start: item.start, end: item.end, timeZone: item.timeZone } : { status: "disabled" };
  } catch { return { status: "disabled" }; }
};
const boundedIds = (value: string): readonly string[] => {
  try { const parsed: unknown = JSON.parse(value); return Array.isArray(parsed) && parsed.every((entry) => typeof entry === "string" && entry.length > 0 && entry.length <= 512) ? parsed.slice(-128) : []; }
  catch { return []; }
};
const pendingOutbound = (value: string | null): ChannelDeliveryBindingRow["pendingOutbound"] => {
  if (value === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    const entry = parsed as Record<string, unknown>;
    return typeof entry.accountId === "string" && typeof entry.conversationId === "string" && typeof entry.eventId === "string" && typeof entry.message === "string" && entry.message.length > 0 && entry.message.length <= 12_000 ? { accountId: entry.accountId, conversationId: entry.conversationId, eventId: entry.eventId, message: entry.message } : undefined;
  } catch { return undefined; }
};
const binding = (row: RawBinding): ChannelDeliveryBindingRow => ({ deliveryId: row.delivery_id, provider: row.provider, connectionId: row.connection_id, connectionGeneration: row.connection_generation, accountId: row.account_id, conversationId: row.conversation_id, senderId: row.sender_id, agentId: row.agent_id, attachmentGeneration: row.attachment_generation, toolkitId: row.toolkit_id, allFanoutLimit: row.all_fanout_limit, quietHours: quietHours(row.quiet_hours_json), ...(row.ingress_cursor === null ? {} : { ingressCursor: row.ingress_cursor }), recentEventIds: boundedIds(row.recent_event_ids_json), status: row.status, recoveryState: row.recovery_state, ...(pendingOutbound(row.pending_outbound_json) === undefined ? {} : { pendingOutbound: pendingOutbound(row.pending_outbound_json) }) });
export const findChannelDelivery = (database: DatabaseSync, deliveryId: string): ChannelDeliveryBindingRow | undefined => {
  const row = database.prepare("SELECT delivery_id, provider, connection_id, connection_generation, account_id, conversation_id, sender_id, agent_id, attachment_generation, toolkit_id, ingress_cursor, recent_event_ids_json, status, recovery_state, pending_outbound_json, all_fanout_limit, quiet_hours_json FROM channel_deliveries WHERE delivery_id = ? AND lifecycle_state = 'active'").get(deliveryId) as RawBinding | undefined;
  return row === undefined ? undefined : binding(row);
};
export const insertChannelDelivery = (database: DatabaseSync, row: Omit<ChannelDeliveryBindingRow, "ingressCursor" | "recentEventIds" | "status" | "recoveryState" | "pendingOutbound">, at: string, initial: Pick<ChannelDeliverySummaryV1, "status" | "recoveryState"> = { status: "ready", recoveryState: "idle" }): void => {
  database.prepare("INSERT INTO channel_deliveries (delivery_id, provider, connection_id, connection_generation, account_id, conversation_id, sender_id, agent_id, attachment_generation, toolkit_id, recent_event_ids_json, status, recovery_state, all_fanout_limit, quiet_hours_json, lifecycle_state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, 'active', ?, ?)").run(row.deliveryId, row.provider, row.connectionId, row.connectionGeneration, row.accountId, row.conversationId, row.senderId, row.agentId, row.attachmentGeneration, row.toolkitId, initial.status, initial.recoveryState, row.allFanoutLimit, JSON.stringify(row.quietHours), at, at);
};
export const revokeChannelDelivery = (database: DatabaseSync, deliveryId: string, at: string): boolean => Number(database.prepare("UPDATE channel_deliveries SET lifecycle_state = 'revoked', updated_at = ? WHERE delivery_id = ? AND lifecycle_state = 'active'").run(at, deliveryId).changes) === 1;
export const checkpointChannelDelivery = (database: DatabaseSync, deliveryId: string, eventId: string, cursor: string | undefined, receipt: string | undefined, status: "ready" | "degraded", recoveryState: ChannelDeliverySummaryV1["recoveryState"], at: string, pendingOutboundJson?: string): boolean => {
  const current = findChannelDelivery(database, deliveryId);
  if (current === undefined) return false;
  const ids = [...current.recentEventIds.filter((item) => item !== eventId), eventId].slice(-128);
  return Number(database.prepare("UPDATE channel_deliveries SET ingress_cursor = ?, recent_event_ids_json = ?, receipt_json = ?, status = ?, recovery_state = ?, pending_outbound_json = ?, updated_at = ? WHERE delivery_id = ? AND lifecycle_state = 'active'").run(cursor ?? null, JSON.stringify(ids), receipt ?? null, status, recoveryState, pendingOutboundJson ?? null, at, deliveryId).changes) === 1;
};
