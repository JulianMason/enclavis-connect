import type { JsonV1 } from "./types.js";

/** Portable C2 data contracts. These types deliberately grant no runtime authority. */
export interface PackageFileV1 {
  readonly path: string;
  readonly sourcePath?: string;
  readonly sha256: string;
  readonly size: number;
  readonly executable: boolean;
}

export interface PackageSkillContributionV1 {
  readonly kind: "skill";
  readonly contributionId: string;
  readonly name: string;
  readonly description: string;
  readonly files: readonly PackageFileV1[];
}

export interface PackageConnectionRecipeContributionV1 {
  readonly kind: "connection_recipe";
  readonly contributionId: string;
  readonly label: string;
  readonly protocol: "mcp" | "openapi" | "graphql" | "google_discovery" | "website" | "custom_manifest";
  readonly source: string;
  readonly scopeHints?: readonly string[];
}

export interface PackageEngineExtensionContributionV1 {
  readonly kind: "engine_extension";
  readonly contributionId: string;
  readonly agentId: string;
  readonly agentVersion: string;
  readonly files: readonly PackageFileV1[];
}

export interface PackageExecutableIntegrationContributionV1 {
  readonly kind: "executable_integration";
  readonly contributionId: string;
  readonly integrationId: string;
  readonly manifestPath: string;
  readonly bundleDigest: string;
  readonly bundleTarballDigest: string;
}

export type PackageContributionV1 =
  | PackageSkillContributionV1
  | PackageConnectionRecipeContributionV1
  | PackageEngineExtensionContributionV1
  | PackageExecutableIntegrationContributionV1;

export interface PackageExecutableAuthorityV1 {
  readonly contributionId: string;
  readonly entryPoint: string;
  readonly runtime: "node" | "binary";
}

export interface PackageManifestV1 {
  readonly schema: "PackageManifestV1";
  readonly packageId: string;
  readonly revision: string;
  readonly source: { readonly uri: string; readonly digest: string };
  readonly digest: string;
  readonly license: string;
  readonly contributions: readonly PackageContributionV1[];
  readonly executableAuthority: readonly PackageExecutableAuthorityV1[];
}

export interface CanonicalProjectionTargetV1 {
  readonly schema: "CanonicalProjectionTargetV1";
  readonly canonicalParentIdentity: string;
  readonly normalizedRelativePath: string;
  readonly filesystemCaseMode: "sensitive" | "insensitive";
  readonly materializationMode: "atomic_directory" | "atomic_file";
  readonly managedObjectKind: "native_skill_directory" | "native_claude_plugin_directory";
  readonly canonicalTargetId: string;
}

export interface ProjectionRollbackFileV1 {
  readonly path: string;
  readonly artifactReference: string;
  readonly sha256: string;
  readonly size: number;
  readonly executable?: boolean;
}

export interface ProjectionRollbackArtifactV1 {
  readonly schema: "ProjectionRollbackArtifactV1";
  readonly reference: string;
  readonly state: "absent" | "present";
  readonly files: readonly ProjectionRollbackFileV1[];
}

export interface ProjectionLogicalConsumerV1 {
  readonly attachmentId: string;
  readonly generation: number;
}

export interface ProjectionIntentV1 {
  readonly schema: "ProjectionIntentV1";
  readonly effectIdentity: string;
  readonly packageId: string;
  readonly packageRevision: string;
  readonly installationId: string;
  readonly installationGeneration: number;
  readonly contributionId: string;
  readonly canonicalTarget: CanonicalProjectionTargetV1;
  readonly preimageDigest: string;
  readonly preimageState: "absent" | "present";
  readonly desiredDigest: string;
  readonly rollbackReference: string;
  readonly rollbackArtifact: ProjectionRollbackArtifactV1;
  readonly stagedGeneration: number;
  readonly logicalConsumers: readonly ProjectionLogicalConsumerV1[];
}

export interface ProjectionOwnershipMarkerV1 {
  readonly schema: "ProjectionOwnershipMarkerV1";
  readonly effectIdentity: string;
  readonly packageId: string;
  readonly packageRevision: string;
  readonly installationId: string;
  readonly installationGeneration: number;
  readonly contributionId: string;
  readonly canonicalTarget: CanonicalProjectionTargetV1;
  readonly desiredDigest: string;
  readonly stagedGeneration: number;
  readonly logicalConsumers: readonly ProjectionLogicalConsumerV1[];
}

export type PackageFragmentInspectionV1 =
  | { readonly schema: "PackageFragmentInspectionV1"; readonly status: "not_applied" }
  | {
      readonly schema: "PackageFragmentInspectionV1";
      readonly status: "settled_exact";
      readonly effectIdentity: string;
      readonly packageId: string;
      readonly packageRevision: string;
      readonly installationId: string;
      readonly installationGeneration: number;
      readonly contributionId: string;
      readonly desiredDigest: string;
    }
  | {
      readonly schema: "PackageFragmentInspectionV1";
      readonly status: "conflict";
      readonly observedIdentity?: string;
      readonly observedDigest?: string;
    };

export interface PackageRetargetTransitionV1 {
  readonly kind: "retarget";
  readonly packageId: string;
  readonly packageRevision: string;
  readonly installationId: string;
  readonly installationGeneration: number;
  readonly contributionId: string;
  readonly targetAttachmentId: string;
  readonly targetAttachmentGeneration: number;
  readonly canonicalTarget: CanonicalProjectionTargetV1;
  readonly stagedGeneration: number;
  readonly logicalConsumers: readonly ProjectionLogicalConsumerV1[];
}

export interface PackageRecoveryTransitionV1 {
  readonly kind: "recover";
  readonly packageId: string;
  readonly packageRevision: string;
  readonly installationId: string;
  readonly installationGeneration: number;
  readonly contributionId: string;
  readonly choice: "complete_original_generation" | "rollback_original_generation" | "release_ownership";
}

export type PackageProjectionTransitionV1 = PackageRetargetTransitionV1 | PackageRecoveryTransitionV1;

export interface SharedAgentManifestV1 {
  readonly schema: "SharedAgentManifestV1";
  readonly agentId: string;
  readonly agentVersion: string;
  readonly attachmentId: string;
  readonly attachmentGeneration: number;
  readonly supportedContributionKinds: readonly PackageContributionV1["kind"][];
}

export interface OwnerConfirmationV1 {
  readonly schema: "OwnerConfirmationV1";
  readonly planId: string;
  readonly confirmationDigest: string;
}

export interface ConnectionQueryV1 {
  readonly schema: "ConnectionQueryV1";
  readonly connectionIds?: readonly string[];
}

export interface ConnectionSummaryV1 {
  readonly connectionId: string;
  readonly generation: number;
  readonly kind: "model" | "tool";
  readonly status: "ready" | "needs_authorization" | "disabled" | "error";
}

export interface ConnectionSnapshotV1 {
  readonly schema: "ConnectionSnapshotV1";
  readonly connections: readonly ConnectionSummaryV1[];
}

export type ConnectionCommandV1 =
  | { readonly kind: "add_model"; readonly requestId: string; readonly provider: string }
  | { readonly kind: "add_tool_source"; readonly requestId: string; readonly source: string }
  | { readonly kind: "configure_model_route"; readonly requestId: string; readonly routeId: string; readonly expectedGeneration: number }
  | { readonly kind: "reauthorize" | "enable" | "disable" | "disconnect"; readonly requestId: string; readonly connectionId: string; readonly expectedGeneration: number };

export interface ConnectionPlanV1 {
  readonly schema: "ConnectionPlanV1";
  readonly planId: string;
  readonly expiresAt: string;
  readonly previewDigest: string;
}

export interface ConnectionResultV1 {
  readonly schema: "ConnectionResultV1";
  readonly planId: string;
  readonly connectionId: string;
  readonly generation: number;
  readonly status: ConnectionSummaryV1["status"];
}

export interface ConnectionsOwnerV1 {
  readonly snapshot: (query: ConnectionQueryV1) => Promise<ConnectionSnapshotV1>;
  readonly prepare: (command: ConnectionCommandV1) => Promise<ConnectionPlanV1>;
  readonly apply: (planId: string, confirmation: OwnerConfirmationV1) => Promise<ConnectionResultV1>;
}

export interface PackageQueryV1 {
  readonly schema: "PackageQueryV1";
  readonly packageIds?: readonly string[];
}

export interface PackageSummaryV1 {
  readonly packageId: string;
  readonly revision: string;
  readonly installationId: string;
  readonly generation: number;
  readonly state: "installed" | "enabled" | "disabled" | "recovery_required" | "uninstalled";
}

export interface PackageSnapshotV1 {
  readonly schema: "PackageSnapshotV1";
  readonly packages: readonly PackageSummaryV1[];
}

export type PackageCommandV1 =
  | { readonly kind: "install"; readonly requestId: string; readonly manifest: PackageManifestV1 }
  | { readonly kind: "enable" | "disable" | "update" | "uninstall"; readonly requestId: string; readonly installationId: string; readonly expectedGeneration: number }
  | { readonly kind: "retarget"; readonly requestId: string; readonly transition: PackageRetargetTransitionV1 }
  | { readonly kind: "recover"; readonly requestId: string; readonly transition: PackageRecoveryTransitionV1 };

export interface PackagePlanV1 {
  readonly schema: "PackagePlanV1";
  readonly planId: string;
  readonly installationId: string;
  readonly stagedGeneration: number;
  readonly previewDigest: string;
}

export interface PackageResultV1 {
  readonly schema: "PackageResultV1";
  readonly planId: string;
  readonly installationId: string;
  readonly generation: number;
  readonly state: PackageSummaryV1["state"];
}

export interface PackagesOwnerV1 {
  readonly snapshot: (query: PackageQueryV1) => Promise<PackageSnapshotV1>;
  readonly prepare: (command: PackageCommandV1) => Promise<PackagePlanV1>;
  readonly apply: (planId: string, confirmation: OwnerConfirmationV1) => Promise<PackageResultV1>;
}

export interface AgentQueryV1 {
  readonly schema: "AgentQueryV1";
  readonly agentIds?: readonly string[];
}

export interface AgentAttachmentV1 {
  readonly agentId: string;
  readonly attachmentId: string;
  readonly generation: number;
  readonly status: "attached" | "detached" | "needs_repair";
}

export interface AgentSnapshotV1 {
  readonly schema: "AgentSnapshotV1";
  readonly attachments: readonly AgentAttachmentV1[];
}

export type HostAgentCommandV1 =
  | { readonly kind: "install_agent" | "update_agent"; readonly requestId: string; readonly agentId: string; readonly version?: string }
  | { readonly kind: "attach" | "repair_attachment" | "detach" | "repair_agent_installation" | "uninstall_agent"; readonly requestId: string; readonly agentId: string; readonly attachmentId?: string; readonly expectedGeneration?: number };

export interface AgentPlanV1 {
  readonly schema: "AgentPlanV1";
  readonly planId: string;
  readonly agentId: string;
  readonly previewDigest: string;
}

export interface AgentResultV1 {
  readonly schema: "AgentResultV1";
  readonly planId: string;
  readonly agentId: string;
  readonly attachment?: AgentAttachmentV1;
}

export interface AgentAccessOwnerV1 {
  readonly snapshot: (query: AgentQueryV1) => Promise<AgentSnapshotV1>;
  readonly prepare: (command: HostAgentCommandV1) => Promise<AgentPlanV1>;
  readonly apply: (planId: string, confirmation: OwnerConfirmationV1) => Promise<AgentResultV1>;
}

export type CatalogueAddressV1 =
  | { readonly kind: "model_route"; readonly authorityId: string; readonly routeId: string; readonly generation: number; readonly modelId: string }
  | { readonly kind: "tool_resource"; readonly authorityId: string; readonly connectionId: string; readonly generation: number; readonly operationKey: string }
  | { readonly kind: "artifact"; readonly authorityId: string; readonly lineageId: string; readonly version: "current" | number; readonly digest?: string };

export interface CatalogueSearchQueryV1 {
  readonly schema: "CatalogueSearchQueryV1";
  readonly text: string;
  readonly resourceKinds: readonly CatalogueAddressV1["kind"][];
  readonly cursor?: string;
}

export interface CatalogueSearchPageV1 {
  readonly schema: "CatalogueSearchPageV1";
  readonly items: readonly CatalogueAddressV1[];
  readonly nextCursor?: string;
}

export interface CatalogueDescriptionV1 {
  readonly schema: "CatalogueDescriptionV1";
  readonly address: CatalogueAddressV1;
  readonly revision: string;
  readonly displayName: string;
  readonly inputSchema: JsonV1;
}

export interface CatalogueInvocationRequestV1 {
  readonly schema: "CatalogueInvocationRequestV1";
  readonly invocationId: string;
  readonly address: CatalogueAddressV1;
  readonly revision: string;
  readonly input: JsonV1;
}

export type CatalogueInvocationResultV1 =
  | { readonly schema: "CatalogueInvocationResultV1"; readonly status: "completed"; readonly invocationId: string; readonly output: JsonV1 }
  | { readonly schema: "CatalogueInvocationResultV1"; readonly status: "failed"; readonly invocationId: string; readonly code: string }
  | { readonly schema: "CatalogueContinuationV1"; readonly status: "awaiting_approval"; readonly invocationId: string; readonly continuationId: string };

export interface CatalogueResumeRequestV1 {
  readonly schema: "CatalogueResumeRequestV1";
  readonly invocationId: string;
  readonly continuationId: string;
  readonly confirmation: OwnerConfirmationV1;
}

export interface CatalogueOwnerV1 {
  readonly search: (query: CatalogueSearchQueryV1) => Promise<CatalogueSearchPageV1>;
  readonly describe: (address: CatalogueAddressV1, revision: string) => Promise<CatalogueDescriptionV1>;
  readonly invoke: (request: CatalogueInvocationRequestV1) => Promise<CatalogueInvocationResultV1>;
  readonly resume: (request: CatalogueResumeRequestV1) => Promise<CatalogueInvocationResultV1>;
}
