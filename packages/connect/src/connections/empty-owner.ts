import { C0BoundaryError } from "../contracts/errors.js";
import { EMPTY_CONNECTIONS } from "../contracts/empty.js";
import type { Connections } from "./index.js";
import type {
  ConnectionCommandV1,
  ConnectionPlanV1,
  ConnectionQueryV1,
  ConnectionResultV1,
  ConnectionSnapshotV1,
  OwnerConfirmationV1,
} from "../contracts/types.js";

export interface ConnectionsOwner extends Connections {
  snapshotSync(): ConnectionSnapshotV1;
}

export const createEmptyConnections = (): ConnectionsOwner => ({
  snapshotSync: () => EMPTY_CONNECTIONS,
  snapshot: async (_query: ConnectionQueryV1): Promise<ConnectionSnapshotV1> => EMPTY_CONNECTIONS,
  prepare: async (_command: ConnectionCommandV1): Promise<ConnectionPlanV1> => {
    throw new C0BoundaryError("Connections.prepare");
  },
  apply: async (_planId: string, _confirmation: OwnerConfirmationV1): Promise<ConnectionResultV1> => {
    throw new C0BoundaryError("Connections.apply");
  },
});
