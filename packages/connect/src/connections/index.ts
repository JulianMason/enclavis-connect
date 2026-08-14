import type {
  ConnectionCommandV1,
  ConnectionPlanV1,
  ConnectionQueryV1,
  ConnectionResultV1,
  ConnectionSnapshotV1,
  OwnerConfirmationV1,
} from "../contracts/types.js";

export interface Connections {
  snapshot(query: ConnectionQueryV1): Promise<ConnectionSnapshotV1>;
  prepare(command: ConnectionCommandV1): Promise<ConnectionPlanV1>;
  apply(planId: string, confirmation: OwnerConfirmationV1): Promise<ConnectionResultV1>;
}
