import type {
  AgentCommandV1,
  AgentPlanV1,
  AgentQueryV1,
  AgentResultV1,
  AgentSnapshotV1,
  OwnerConfirmationV1,
} from "../contracts/types.js";
import type {
  SealedPackageAuthorizationV1,
  SealedPackageProjectionCommandV1,
  SealedPackageProjectionPlanV1,
  PackageProjectionReceiptV1,
} from "../internal/agents/package-projection.js";

export interface AgentAccess {
  snapshot(query: AgentQueryV1): Promise<AgentSnapshotV1>;
  prepare(command: AgentCommandV1): Promise<AgentPlanV1>;
  /** Internal in-process overload. The branded variant cannot cross a decoder or serializer. */
  prepare(command: SealedPackageProjectionCommandV1): Promise<SealedPackageProjectionPlanV1>;
  apply(planId: string, confirmation: OwnerConfirmationV1): Promise<AgentResultV1>;
  /** Internal in-process overload. AgentAccess owns the adapter effect and rollback. */
  apply(planId: string, confirmation: SealedPackageAuthorizationV1): Promise<PackageProjectionReceiptV1>;
}
