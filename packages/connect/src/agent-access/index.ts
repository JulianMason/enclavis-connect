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
  attachmentLeaf?(agentId: string, cwd?: string, supplied?: readonly string[]): Promise<AgentAttachmentLeafV1 | undefined>;
  isAttached(agentId: string): Promise<boolean>;
  /** The pass Connect's check of this agent runs on now, while it is attaching it, if one runs. */
  checkingPass?(agentId: string): string | undefined;
  /** Where an attachment to Enclavis models stands before its model check passes, so a refused launch can say why. */
  enclavisModels?(agentId: string): "waiting" | "failed" | undefined;
  snapshot(query: AgentQueryV1): Promise<AgentSnapshotV1>;
  /** `session` names the owner session asking. Its newer plan for the same action on the same
   *  harness withdraws its older open one, so a replaced or closed sheet cannot be confirmed later. */
  prepare(command: AgentCommandV1, session: string | undefined): Promise<AgentPlanV1>;
  /** Internal in-process overload. The branded variant cannot cross a decoder or serializer. */
  prepare(command: SealedPackageProjectionCommandV1): Promise<SealedPackageProjectionPlanV1>;
  /** Whether an owner plan can still be confirmed: not applied, denied, expired or withdrawn by a newer one. */
  planOpen?(planId: string): boolean;
  /** Ends an open owner plan nobody took as expired, for a sheet that can no longer confirm it as it showed it. */
  closePlan?(planId: string): void;
  /** What an open owner plan was made to do, read from the plan the owner holds. */
  planCommand?(planId: string): AgentCommandV1 | undefined;
  apply(planId: string, confirmation: OwnerConfirmationV1): Promise<AgentResultV1>;
  /** Internal in-process overload. AgentAccess owns the adapter effect and rollback. */
  apply(planId: string, confirmation: SealedPackageAuthorizationV1): Promise<PackageProjectionReceiptV1>;
  /**
   * The attached native Skills targets eligible for one Package contribution.
   * Packages uses this only to fan one immutable revision out through the
   * same sealed prepare/apply seam; adapter selection remains AgentAccess's
   * responsibility.
   */
  packageProjectionTargets?(manifest: import("../contracts/types.js").PackageManifestV1, contributionId: string): Promise<readonly { readonly attachmentId: string; readonly attachmentGeneration: number; readonly consumerAttachmentGenerations: readonly { readonly attachmentId: string; readonly generation: number }[]; readonly inPlace?: true }[]>;
  /** Why a harness the owner chose gets no copy of a Package, in the owner's words and naming the harness. */
  packageTargetRefusal?(agentId: string): Promise<string>;
  /** The name the owner knows a harness by, for words that name it. */
  agentDisplayName?(agentId: string): string | undefined;
  /** Certified portable Channel start seam. Implementations must refuse unproved agent launch forms. */
  /** The detected native binary room wake launches under the owner's own login, never an attachment leaf. */
  roomWakeInstallation?(agentId: string): { readonly displayName: string; readonly binaryPath: string; readonly binaryVersion: string } | undefined;
  /** The harness's live, checked attachment to Connect, which a wake below full access passes itself because it skips the owner's config. */
  roomWakeConnect?(agentId: string): Promise<import("./channel-wake.js").RoomWakeConnectV1 | undefined>;
  /** Runs the checks an attachment to an Enclavis model waits for, once, now that Enclavis acknowledged it. */
  checkAllowedModel?(attachmentId: string): Promise<void>;
  channelWake?(request: { readonly agentId: string; readonly attachmentGeneration: number; readonly toolkitId: string; readonly message: string; readonly idempotencyKey: string; /** Where it starts. Without one it starts in the home folder. */ readonly cwd?: string; readonly turn?: import("../internal/agents/scheduled-turn.js").ScheduledTurn }): Promise<{ readonly status: "completed"; readonly text: string } | { readonly status: "unsupported" | "failed"; readonly reason: string }>;
}

export interface AgentAttachmentLeafV1 {
  readonly attachmentGeneration: number;
  readonly installationVersion: string;
  readonly executablePath: string;
  readonly configPath: string;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly environment?: Readonly<Record<string, string>>;
  readonly grantTokenEnvironmentVariable?: string;
  /** Only an agent whose config reads the pass by variable name gets it in its environment. */
  readonly connectTokenEnvironment?: true;
  /** The agent fetches its pass through `connectd credential-helper` and gets it by no variable. */
  readonly credentialHelper?: true;
}
