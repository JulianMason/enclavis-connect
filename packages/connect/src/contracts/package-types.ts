import type { ToolProtocolV1 } from "./types.js";

/**
 * Package state is deliberately separate from agent state.  A Package owns
 * one immutable, content-addressed revision; AgentAccess owns the disposable
 * native projection of that revision into an attached agent.
 */
export type PackageDesiredStateV1 = "enabled" | "disabled";
export type PackageContributionKindV1 = "skill" | "connection_recipe" | "engine_extension" | "executable_integration";
export interface PackageFileV1 {
  readonly path: string;
  /** Source-relative path when the source root differs from the projected path. */
  readonly sourcePath?: string;
  readonly sha256: string;
  readonly size: number;
  /** Source mode metadata; Connect preserves it but never executes the file. */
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
  readonly protocol: ToolProtocolV1;
  readonly source: string;
}
export interface PackageRecipeRefV1 { readonly packageId: string; readonly revision: number; readonly contributionId: string; readonly label: string; readonly protocol: ToolProtocolV1 }
export type PackageRecipeIdentityV1 = Pick<PackageRecipeRefV1, "packageId" | "revision" | "contributionId">;
export interface PackageEngineExtensionContributionV1 {
  readonly kind: "engine_extension";
  readonly contributionId: string;
  readonly agentId: string;
  /** Exact certified native agent version this extension targets. */
  readonly agentVersion: string;
  readonly files: readonly PackageFileV1[];
}
/** Verified executable integration metadata; source bytes are admitted separately and never executed at normalization time. */
export interface PackageExecutableIntegrationContributionV1 {
  readonly kind: "executable_integration";
  readonly contributionId: string;
  readonly integrationId: string;
  readonly manifestDigest: string;
  readonly admittedTreeDigest: string;
  readonly bundleDigest: string;
  readonly dependencyLockDigest: string;
  readonly sbomDigest: string;
  readonly contractDigest: string;
  readonly compatibilityDigest: string;
  readonly admittedFiles: readonly { readonly path: string; readonly sha256: string; readonly size: number; readonly executable: boolean }[];
  readonly entryPoint: string;
  readonly runtime: { readonly kind: "node" | "binary"; readonly version: string };
  readonly allowedHosts: readonly string[];
  readonly filesystem: { readonly readPaths: readonly string[]; readonly writePaths: readonly string[] };
  readonly storage: { readonly readPaths: readonly string[]; readonly writePaths: readonly string[] };
  readonly credentialFields: readonly string[];
  readonly rawSecretFields: readonly string[];
  readonly oauthCallback?: { readonly path: string; readonly scopes: readonly string[] };
  readonly operations: readonly string[];
}
export type PackageContributionV1 = PackageSkillContributionV1 | PackageConnectionRecipeContributionV1 | PackageEngineExtensionContributionV1 | PackageExecutableIntegrationContributionV1;
export interface LocalPackageSourceV1 {
  readonly kind: "local_directory";
  readonly rootPath: string;
  readonly locator: string;
}
export interface ClaudePluginDirectorySourceV1 {
  readonly kind: "claude_plugin_directory";
  readonly rootPath: string;
  readonly locator: string;
}
export interface CodexPluginDirectorySourceV1 { readonly kind: "codex_plugin_directory"; readonly rootPath: string; readonly locator: string }
export interface GeneratedPackageDescriptorRequestV1 {
  readonly kind: "generated_descriptor";
  readonly capabilityId: string;
}
export interface ExternalPackageDescriptorRequestV1 {
  readonly kind: "external_descriptor";
  readonly descriptorPath: string;
}
export interface ExternalPackageDescriptorSourceV1 {
  readonly kind: "external_descriptor";
  readonly descriptorPath: string;
  readonly rootPath: string;
  readonly locator: string;
}
export interface GeneratedPackageDescriptorSourceV1 {
  readonly kind: "generated_descriptor";
  readonly capabilityId: string;
  readonly rootPath: string;
  readonly locator: string;
  readonly descriptorDigest: string;
  readonly descriptor: PackageSourceCandidateDescriptorV1;
}
export interface PublishedIntegrationRequestV1 { readonly kind: "integrations_surface"; readonly domain: string; readonly surfaceSlug: string; readonly expectedDigest: string }
export interface PublishedIntegrationSourceV1 extends PublishedIntegrationRequestV1 { readonly locator: string; readonly descriptor: { readonly kind: "mcp" | "openapi" | "graphql"; readonly name: string; readonly description: string; readonly source: string; readonly authStatus: "none" | "setup_required" | "unknown" } }
export type PackageSourceInputV1 = LocalPackageSourceV1 | ClaudePluginDirectorySourceV1 | CodexPluginDirectorySourceV1 | GeneratedPackageDescriptorRequestV1 | PublishedIntegrationRequestV1 | ExternalPackageDescriptorRequestV1;
/** A skill library revision: an own skill, or one fetched from GitHub (pin = commit) or a web address (pin = content digest). */
export interface SkillLibrarySourceV1 { readonly kind: "skill_library"; readonly locator: string; readonly origin: "own" | "github" | "address"; readonly pin?: string }
export type PackageSourceV1 = LocalPackageSourceV1 | GeneratedPackageDescriptorSourceV1 | PublishedIntegrationSourceV1 | ExternalPackageDescriptorSourceV1 | SkillLibrarySourceV1;
export interface PackageSourceCandidateRecordV1 {
  readonly capability_id: string;
  readonly category: string;
  readonly preset_id: string;
  readonly protocol: string;
  readonly name: string;
  readonly summary: string;
  readonly source?: string;
  readonly oauth_audience?: string;
  readonly icon?: string;
  readonly status: "ready" | "setup_required" | "unsupported";
  readonly reason?: string;
  readonly source_locator: string;
  readonly source_digest: string;
  readonly attribution: { readonly repository: string; readonly commit: string; readonly license_path: string; readonly evidence_ref: string };
}
export interface PackageSourceCandidateDescriptorV1 { readonly schema: "PackageSourceCandidateDescriptorV1"; readonly source_repository: string; readonly source_commit: string; readonly source_license_digest: string; readonly license: string; readonly record: PackageSourceCandidateRecordV1 }
export interface PackageManifestV1 {
  readonly schema: "PackageManifestV1";
  readonly packageId: string;
  readonly revision: number;
  readonly label: string;
  readonly source: PackageSourceV1;
  readonly license: string;
  readonly rootSha256: string;
  readonly contributions: readonly PackageContributionV1[];
  readonly unsupported?: readonly PackageUnsupportedDeclarationV1[];
  readonly sourceDigest?: string;
}
export interface PackageUnsupportedDeclarationV1 {
  readonly kind: "hook" | "daemon" | "ui" | "extension" | "unknown_file" | "install_script";
  readonly id: string;
}
/** Public, redacted package source identity. The owner may retain absolute
 * source roots internally, but the ProductControl projection carries only the
 * locator and attribution a user needs to inspect a revision. */
export interface PackageSourceSummaryV1 {
  readonly kind: PackageSourceV1["kind"];
  readonly locator: string;
  readonly publisher?: string;
  readonly scope?: "local" | "published" | "generated" | "external";
}
export interface PackageContributionSummaryV1 {
  readonly kind: PackageContributionKindV1;
  readonly contributionId: string;
  readonly label: string;
  readonly description?: string;
  readonly files: readonly PackageFileV1[];
  readonly agentId?: string;
  readonly agentVersion?: string;
  readonly protocol?: ToolProtocolV1;
  readonly source?: string;
}
export interface PackageRequirementSummaryV1 {
  readonly label: string;
  readonly protocol: ToolProtocolV1;
  readonly source: string;
  /** Package-owned state never contains credentials or an account mirror. */
  readonly selectedConnectionId?: string;
  readonly selectionState: "selected" | "waiting";
}
export interface PackageLifecycleSummaryV1 {
  readonly generation: number;
  readonly currentRevision?: number;
  readonly recovery: "none" | "required";
  readonly update: "none" | "available" | "in_progress";
}
export interface PackageSummaryV1 {
  readonly packageId: string;
  readonly revision: number;
  readonly label: string;
  readonly rootSha256: string;
  readonly desiredState: PackageDesiredStateV1;
  readonly lifecycleState: "staged" | "applying" | "enabled" | "disabled" | "updating" | "recovery_required" | "failed" | "uninstalled";
  readonly recipeRefs?: readonly PackageRecipeRefV1[];
  readonly source?: PackageSourceSummaryV1;
  readonly publisher?: string;
  readonly license?: string;
  readonly sourceDigest?: string;
  readonly unsupported?: readonly PackageUnsupportedDeclarationV1[];
  readonly contributions?: readonly PackageContributionSummaryV1[];
  readonly requiredConnections?: readonly PackageRequirementSummaryV1[];
  readonly lifecycle?: PackageLifecycleSummaryV1;
  /** The reason code the signed catalogue feed gave when it withdrew this package's source. */
  readonly withdrawn?: string;
}
/** One fresh look at the Skill copies Connect holds. `changed` counts copies whose recorded state moved, which also advances product.changes. */
export interface SkillCopiesInspectionV1 { readonly schema: "SkillCopiesInspectionV1"; readonly looked: number; readonly changed: number; readonly lookedAt: string }
export interface PackageSnapshotV1 {
  readonly schema: "PackageSnapshotV1";
  readonly packages: readonly PackageSummaryV1[];
}
/** An installed harness that reads a Skill folder Connect writes for another harness. */
export interface PackageSkillReaderV1 { readonly agentId: string; readonly displayName: string }
export interface PackageProjectionTargetV1 {
  readonly contributionId: string;
  readonly attachmentId: string;
  readonly attachmentGeneration: number;
  readonly consumerAttachmentGenerations: readonly { readonly attachmentId: string; readonly generation: number }[];
  /** The folder Connect writes the copy to, shown with ~ for the home folder. */
  readonly folder?: string;
  /** Other installed harnesses that read this folder too, so they will also see the Skill. */
  readonly alsoSeenBy?: readonly PackageSkillReaderV1[];
}
export type PackageCommandV1 =
  | { readonly kind: "install"; readonly source: PackageSourceInputV1; readonly label: string; readonly license: string; readonly desiredState: PackageDesiredStateV1 }
  | { readonly kind: "update"; readonly packageId: string; readonly revision: number; readonly source: PackageSourceInputV1; readonly label: string; readonly license: string }
  | { readonly kind: "retarget"; readonly packageId: string; readonly revision: number; readonly targetAttachmentId: string; readonly targetAttachmentGeneration: number }
  /** The harnesses that keep an enabled Package: it is written to each and taken out of every other. The harnesses it has now also moves copies out of old folders. */
  | { readonly kind: "set_targets"; readonly packageId: string; readonly revision: number; readonly agentIds: readonly string[] }
  | { readonly kind: "enable"; readonly packageId: string; readonly revision: number }
  | { readonly kind: "disable"; readonly packageId: string; readonly revision: number }
  | { readonly kind: "uninstall"; readonly packageId: string; readonly revision: number }
  | { readonly kind: "recover"; readonly packageId: string; readonly revision: number }
  /** Connect stops managing the copy this harness reads and leaves it as it is, an edit included. To put Connect's copy back over an edit instead, send set_targets with the harnesses that have it now. */
  | { readonly kind: "release_copy"; readonly packageId: string; readonly revision: number; readonly agentId: string };
export type PackageRecoveryChoiceV1 = "complete_original_generation" | "rollback_original_generation";
export interface ReadyPackagePlanV1 {
  readonly schema: "PackagePlanV1";
  readonly planId: string;
  readonly status: "ready";
  readonly command: PackageCommandV1;
  readonly manifest: PackageManifestV1;
  readonly planDigest: string;
  readonly expiresAt: string;
  readonly recoveryChoices?: readonly PackageRecoveryChoiceV1[];
  /** Eligible native consumers frozen by Packages before an enabled projection is approved. */
  readonly projectionTargets?: readonly PackageProjectionTargetV1[];
  /** Plain words the owner should read before approving, such as which other harnesses will also see a Skill. */
  readonly notes?: readonly string[];
  /** Copies this change takes out of one folder and writes to another for the same harness. */
  readonly moves?: readonly PackageCopyMoveV1[];
  /** Copies this change takes out and writes nowhere else: every copy for an uninstall, every copy but an edited one for a disable, and the harnesses a retarget or set_targets leaves out. */
  readonly removedTargets?: readonly PackageCopyTargetV1[];
  /** Copies this change leaves in place and stops managing: each one a release_copy names, and each copy the owner edited that a disable finds. */
  readonly releasedTargets?: readonly PackageCopyTargetV1[];
  /** Copies the owner edited that a set_targets with the same harnesses writes Connect's copy over. */
  readonly overwrittenTargets?: readonly PackageCopyTargetV1[];
}
/** A copy of a Skill in one folder: the harness Connect keeps it for, the folder shown with ~, and the harnesses Connect wrote it for. A harness that only shares the folder is named in alsoSeenBy and the plan notes. */
export interface PackageCopyTargetV1 {
  readonly contributionId: string; readonly attachmentId: string; readonly folder: string; readonly readers: readonly string[];
  /** On a copy a retarget or set_targets takes out: the harnesses that only read its folder and see the Skill nowhere else, so they lose it too. */
  readonly alsoSeenBy?: readonly PackageSkillReaderV1[];
}
export interface PackageCopyMoveV1 { readonly contributionId: string; readonly attachmentId: string; readonly from: string; readonly to: string }
export interface RejectedPackagePlanV1 { readonly schema: "PackagePlanV1"; readonly planId: string; readonly status: "rejected"; readonly reason: "invalid_command" | "source_changed" | "conflict"; /** What was found and how to fix it, in words the owner can act on. */ readonly detail?: string }
export type PackagePlanV1 = ReadyPackagePlanV1 | RejectedPackagePlanV1;
export interface AppliedPackageResultV1 { readonly schema: "PackageResultV1"; readonly status: "applied"; readonly planId: string; readonly packageId: string; readonly revision: number; readonly installationId: string; readonly lifecycleState: PackageSummaryV1["lifecycleState"]; /** The plan's notes, told as done. */ readonly notes?: readonly string[]; /** The copies this change wrote, as Connect recorded them. Absent when the change wrote no Skill copy. */ readonly written?: readonly PackageCopyTargetV1[]; /** The copies this change took out, as Connect recorded them. */ readonly removed?: readonly PackageCopyTargetV1[]; /** The copies this change left in place and stopped managing: a release_copy's, or the edited copies a disable found. */ readonly released?: readonly PackageCopyTargetV1[] }
export interface RejectedPackageResultV1 { readonly schema: "PackageResultV1"; readonly status: "rejected"; readonly planId: string; readonly reason: "invalid_confirmation" | "owner_denied" | "plan_expired" | "source_changed" | "generation_conflict" | "apply_failed"; /** What stopped it and what to do, in words the owner can act on. */ readonly detail?: string }
/** A release_copy, or a disable letting go of edited copies first, that let go of some copies and then stopped. Connect no longer manages the released copies; it still manages the others, and a new plan lets go of them. A disable that let go of every edited copy and then could not finish the rest answers this too, with notReleased empty and the detail saying what stopped it. */
export interface PartialPackageResultV1 { readonly schema: "PackageResultV1"; readonly status: "partially_applied"; readonly planId: string; readonly packageId: string; readonly revision: number; readonly installationId: string; readonly lifecycleState: PackageSummaryV1["lifecycleState"]; readonly released: readonly PackageCopyTargetV1[]; readonly notReleased: readonly PackageCopyTargetV1[]; /** What stopped it and what to do, in words the owner can act on. */ readonly detail: string }
export type PackageResultV1 = AppliedPackageResultV1 | RejectedPackageResultV1 | PartialPackageResultV1;
/** What a person reads in the skill library: the whole library, one skill (and one of its versions), or what a source holds now. */
export interface SkillReadQueryV1 { readonly skillId?: string; readonly revision?: number; readonly sourceId?: string }
/** One change to the skill library. Only the person makes these. */
export type SkillChangeV1 =
  | { readonly op: "add_source"; readonly kind: "github" | "address"; readonly locator: string; readonly path?: string; readonly ref?: string; readonly connectionId?: string }
  | { readonly op: "install"; readonly sourceId: string; readonly names: readonly string[] }
  | { readonly op: "check"; readonly sourceId: string }
  | { readonly op: "remove_source"; readonly sourceId: string; readonly removeLiveSkills: boolean }
  | { readonly op: "make_live"; readonly skillId: string; readonly digest: string }
  | { readonly op: "decline"; readonly skillId: string }
  | { readonly op: "delete"; readonly skillId: string }
  | { readonly op: "create"; readonly name: string; readonly text: string }
  | { readonly op: "edit"; readonly skillId: string; readonly text: string }
  | { readonly op: "rollback"; readonly skillId: string; readonly revision: number; readonly digest: string };
