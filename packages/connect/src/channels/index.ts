import type { ChannelDeliverySnapshotV1 } from "../contracts/types.js";

/** Private C3 owner: transport adapters call it; Product Control observes it. */
export interface ChannelDelivery {
  snapshot(): Promise<ChannelDeliverySnapshotV1>;
}
