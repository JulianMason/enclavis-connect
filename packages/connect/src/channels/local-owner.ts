import type { DatabaseSync } from "node:sqlite";
import type { ChannelDeliverySnapshotV1 } from "../contracts/types.js";
import type { ChannelDelivery } from "./index.js";
import { listChannelDeliveries } from "../internal/persistence/channel-delivery-store.js";

export const createLocalChannelDelivery = ({ database }: { readonly database: DatabaseSync }): ChannelDelivery => ({
  snapshot: async (): Promise<ChannelDeliverySnapshotV1> => {
    const deliveries = listChannelDeliveries(database);
    if (deliveries.length === 0) return { schema: "ChannelDeliverySnapshotV1", status: "empty", deliveries: [] };
    return { schema: "ChannelDeliverySnapshotV1", status: deliveries.some((delivery) => delivery.status === "degraded") ? "degraded" : "ready", deliveries };
  },
});
