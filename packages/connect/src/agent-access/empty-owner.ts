import { C0BoundaryError } from "../contracts/errors.js";
import { EMPTY_AGENTS } from "../contracts/empty.js";
import type { AgentAccess } from "./index.js";
import type {
  AgentCommandV1,
  AgentPlanV1,
  AgentQueryV1,
  AgentResultV1,
  AgentSnapshotV1,
  OwnerConfirmationV1,
} from "../contracts/types.js";

export interface AgentAccessOwner extends AgentAccess {
  snapshotSync(): AgentSnapshotV1;
}

export const createEmptyAgentAccess = (): AgentAccessOwner => ({
  snapshotSync: () => EMPTY_AGENTS,
  snapshot: async (_query: AgentQueryV1): Promise<AgentSnapshotV1> => EMPTY_AGENTS,
  prepare: async (_command: AgentCommandV1): Promise<AgentPlanV1> => {
    throw new C0BoundaryError("AgentAccess.prepare");
  },
  apply: async (_planId: string, _confirmation: OwnerConfirmationV1): Promise<AgentResultV1> => {
    throw new C0BoundaryError("AgentAccess.apply");
  },
});
