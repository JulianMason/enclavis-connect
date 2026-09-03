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
  attachmentLeaf?(agentId: string, cwd?: string): Promise<AgentAttachmentLeafV1 | undefined>;
  isAttached(agentId: string): Promise<boolean>;
  /** Current route authority for native attachment credential release. */
  isAttachmentCredentialCurrent(agentId: string, generation: number): Promise<boolean>;
  snapshot(query: AgentQueryV1): Promise<AgentSnapshotV1>;
  prepare(command: AgentCommandV1): Promise<AgentPlanV1>;
  /** Internal in-process overload. The branded variant cannot cross a decoder or serializer. */
  prepare(command: SealedPackageProjectionCommandV1): Promise<SealedPackageProjectionPlanV1>;
  apply(planId: string, confirmation: OwnerConfirmationV1): Promise<AgentResultV1>;
  /** Internal in-process overload. AgentAccess owns the adapter effect and rollback. */
  apply(planId: string, confirmation: SealedPackageAuthorizationV1): Promise<PackageProjectionReceiptV1>;
  /**
   * The attached native Skills targets eligible for one Package contribution.
   * Packages uses this only to fan one immutable revision out through the
   * same sealed prepare/apply seam; adapter selection remains AgentAccess's
   * responsibility.
   */
  packageProjectionTargets?(manifest: import("../contracts/types.js").PackageManifestV1, contributionId: string): Promise<readonly { readonly attachmentId: string; readonly attachmentGeneration: number; readonly consumerAttachmentGenerations: readonly { readonly attachmentId: string; readonly generation: number }[] }[]>;
}

export interface AgentAttachmentLeafV1 {
  readonly attachmentGeneration: number;
  readonly installationVersion: string;
  readonly herdrKind: string;
  readonly executablePath: string;
  readonly argv: readonly string[];
  readonly cwd: string;
}
