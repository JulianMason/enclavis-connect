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

/**
 * Secret-free proof that one active attachment can be handed to the internal
 * Herdr host.  The cwd is supplied by the host for each folder request; it is
 * never a durable attachment fact.
 */
export interface AgentAttachmentLeafV1 {
  readonly attachmentGeneration: number;
  readonly installationVersion: string;
  readonly herdrKind: string;
  readonly executablePath: string;
  readonly argv: readonly string[];
  readonly cwd: string;
}

export interface AgentAccess {
  /**
   * Answers the one durable fact a launch grant needs, without rendering the
   * agent list or starting advisory executable discovery.
   */
  isAttached(agentId: string): Promise<boolean>;
  /** Returns a current, verified native-launch proof or undefined. */
  attachmentLeaf?(agentId: string, cwd?: string): Promise<AgentAttachmentLeafV1 | undefined>;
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
