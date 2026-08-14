import type {
  AgentCommandV1,
  AgentPlanV1,
  AgentQueryV1,
  AgentResultV1,
  AgentSnapshotV1,
  OwnerConfirmationV1,
} from "../contracts/types.js";

export interface AgentAccess {
  snapshot(query: AgentQueryV1): Promise<AgentSnapshotV1>;
  prepare(command: AgentCommandV1): Promise<AgentPlanV1>;
  apply(planId: string, confirmation: OwnerConfirmationV1): Promise<AgentResultV1>;
}
