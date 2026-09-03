import type { DatabaseSync } from "node:sqlite";
import type { ChannelDeliverySummaryV1 } from "../../contracts/types.js";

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
}>;

/** The ChannelDelivery owner alone reads this table; adapters write it in their later owner package. */
export const listChannelDeliveries = (database: DatabaseSync): readonly ChannelDeliverySummaryV1[] =>
  // SAFETY: this owner-controlled SELECT names every column in ChannelDeliveryRow.
  (database.prepare("SELECT delivery_id, provider, connection_id, connection_generation, account_id, conversation_id, sender_id, agent_id, attachment_generation, toolkit_id, status FROM channel_deliveries WHERE lifecycle_state = 'active' ORDER BY delivery_id").all() as ChannelDeliveryRow[])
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
    }));
