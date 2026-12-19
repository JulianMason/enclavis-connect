import type { PackageCopyTargetV1, PackageSkillReaderV1, PlanChangeSummaryV1, PlanExpiredReasonV1, PlanRejectReasonV1, ResultRejectReasonV1 } from "./types.js";

/**
 * AgentAccess contracts: the agents Connect can see, the plans that attach,
 * repair, detach, install or update one, and what each change answered.
 * Connections, Catalogue and Packages keep their own contracts.
 */
export interface AgentQueryV1 { readonly includeUnsupported?: boolean }
export type AgentCommandV1 =
  | { readonly kind: "attach"; readonly agentId: string; readonly toolkitId?: string }
  /** Prepare a user-approved acquisition from Connect's pinned official registry. */
  | { readonly kind: "acquire"; readonly agentId: string }
  /** Prepare an explicit, user-approved update using the agent's owner route. */
  | { readonly kind: "update"; readonly agentId: string }
  /** Configure and prove only the connected model surface. */
  | { readonly kind: "attach_model"; readonly agentId: string }
  /** A repair with newPass gives the harness a new pass even when its pass still opens; the old one stops working. */
  | { readonly kind: "repair"; readonly agentId: string; readonly toolkitId?: string; readonly newPass?: true }
  | { readonly kind: "detach"; readonly agentId: string };

export interface AgentSummaryV1 {
  readonly agentId: string;
  readonly displayName: string;
  /** Stable identity used by invocation-ledger usage rows while attached. */
  readonly attachmentId?: string;
  /** Certified native agents, the configurable MCP clients and Enclavis chat are a closed union. */
  readonly attachmentKind?: "certified_agent" | "external_mcp_client" | "enclavis_chat";
  /** Version and adapter certification observed by the daemon's public discovery owner. */
  readonly binaryVersion?: string;
  readonly supported?: boolean;
  readonly certified?: boolean;
  /** Connect is still checking whether this agent is installed on this machine. */
  readonly detecting?: boolean;
  readonly installed: boolean;
  /** This machine can acquire a pinned official build with an explicit approval. */
  readonly acquisitionAvailable?: true;
  /** A newer pinned release is available. Connect applies it by itself while Harness updates is on in Settings. */
  readonly updateAvailable?: true;
  readonly update?: { readonly management: "connect_managed" | "vendor_managed"; readonly targetVersion?: string; readonly journeyUrl?: string };
  /** The certified acquisition outcome for this platform leaf. */
  readonly acquisition?: {
    readonly kind: "connect_managed_install" | "vendor_managed_acquisition";
    readonly officialUrl: string;
    /** Vendor-owned journey and re-detection contract; never an uninstall grant. */
    readonly journeyUrl?: string;
    readonly journey?: string;
    readonly detection?: string;
  };
  readonly attached: boolean;
  /** Certified surfaces this adapter can project into the native agent. */
  readonly modelCapable?: boolean;
  readonly toolsCapable?: boolean;
  /** The one-time external credential was issued and activation awaits initialize + tools/list. */
  readonly configurationPending?: true;
  /** An app that signs in by itself: it signs in again rather than taking a new pass. `at` is when it last signed in, absent while it holds no sign in. */
  readonly signsIn?: { readonly at?: string };
  /** The durable row exists, but its current configuration no longer reaches Connect. */
  readonly needsRepair?: boolean;
  /** An attempt Connect could not put back is still open and its lines may still be in the file; only Detach ends it. */
  readonly needsDetach?: true;
  /** What Connect found that needs Repair and what Repair does, when it can say. */
  readonly repair?: AgentRepairNeedV1;
  /** Present for an attached agent; false means an explicit model-only attachment can be upgraded with tools. */
  readonly toolsAttached?: boolean;
  /** The active Toolkit selected for the current attachment. */
  readonly toolkitId?: string;
  /** False means this is an MCP-only attachment and no model route was claimed. */
  readonly modelAttached?: boolean;
  readonly attachmentMode?: "model_and_tools" | "model_only" | "mcp_only";
  /** Whether Connect sees this harness's own shell, file and web tools through its hook: watched, taken out, or waiting for the person to trust it in the harness. */
  readonly ownTools?: "watched" | "removed" | "needs_trust";
  /** Present while an attachment to Enclavis models is not tested yet: waiting for the owner's Allow, or its test after Allow failed. */
  readonly enclavisModels?: "waiting" | "failed";
  /** AgentAccess-owned native Skill projections. Package bytes and manifest
   *  truth remain with Packages; these rows contain only target receipts. */
  readonly skillProjections?: readonly AgentSkillProjectionV1[];
  /** Skill copies the owner edited that a detach left in place. Connect still manages each one for this harness, though the harness is not attached at the generation it was written for. A release_copy for this harness lets go of them. */
  readonly keptSkillCopies?: readonly AgentKeptSkillCopyV1[];
  /** The folder Connect writes this harness's Skills in, with the home part shown as "~". Present for a supported harness Connect can write Skills for. */
  readonly skillRoot?: string;
  /** True when Connect can write Skills for the installed version of this harness. Absent while Connect does not know the version yet. */
  readonly readsSkills?: boolean;
  readonly generation: number;
  /** Last allocated generation, retained after a rollback or detach. */
  readonly lastGeneration: number;
}
export interface AgentRepairNeedV1 { readonly reason: "stale_tool_login" | "version_check_failed" | "harness_failing"; readonly cause: string; readonly fix: string }
export interface AgentKeptSkillCopyV1 { readonly packageId: string; readonly packageRevision: number; readonly contributionId: string; /** Shown with ~ for the home folder. */ readonly folder: string; readonly reason: "edited" }
export type AgentSkillProjectionStateV1 = "pending" | "present" | "withdrawn" | "edited" | "failed" | "recovery_required";
export interface AgentSkillProjectionV1 {
  readonly packageId: string;
  readonly packageRevision: number;
  readonly contributionId: string;
  readonly targetId: string;
  readonly attachmentGeneration: number;
  /** Presence here proves the target came from AgentAccess certification. */
  readonly targetEligibility: "certified";
  readonly managedCopyState: AgentSkillProjectionStateV1;
  readonly desiredState: "present" | "absent";
  readonly outcome?: "applied" | "removed" | "rolled_back" | "recovery_required";
  readonly reason?: "projection_conflict" | "projection_write_failed" | "recovery_required";
  /** Other installed harnesses that read this copy's folder too, so they see the Skill without a copy of their own. Present only while the copy is there. */
  readonly alsoSeenBy?: readonly PackageSkillReaderV1[];
  /** Workbench project-local discovery is a separate host capability and is
   *  deliberately typed unavailable until a folder-open observation exists. */
  readonly projectScope: {
    readonly status: "unavailable";
    readonly reason: "project_scope_not_projected";
    readonly provenance: "herdr";
  };
}
export interface EmptyAgentSnapshotV1 {
  readonly schema: "AgentSnapshotV1";
  readonly status: "empty";
  readonly agents: readonly [];
}
export interface AvailableAgentSnapshotV1 {
  readonly schema: "AgentSnapshotV1";
  readonly status: "ready";
  readonly agents: readonly AgentSummaryV1[];
}
export interface DegradedAgentSnapshotV1 {
  readonly schema: "AgentSnapshotV1";
  readonly status: "degraded";
  readonly agents: readonly AgentSummaryV1[];
  readonly degradation: "agent_unavailable" | "stale_projection";
}
export type AgentSnapshotV1 = EmptyAgentSnapshotV1 | AvailableAgentSnapshotV1 | DegradedAgentSnapshotV1;

/** Redacted description of a pinned official agent acquisition. */
interface AgentAcquisitionPlanBaseV1 {
  readonly agentId: string;
  readonly displayName: string;
  readonly officialUrl: string;
  readonly normalAttachmentRequired: true;
}
export type AgentAcquisitionPlanV1 = AgentAcquisitionPlanBaseV1 & ({
  readonly distribution: "npm";
  readonly targetDirectory: string;
  readonly executablePath: string;
  readonly registryUrl: string;
  readonly packageIdentity: string;
  readonly packageVersion: string;
  readonly packageIntegrity: `sha512-${string}`;
  readonly platformPackageIdentity: string;
  readonly platformPackageVersion: string;
  readonly platformPackageIntegrity: `sha512-${string}`;
} | {
  readonly distribution: "archive";
  readonly targetDirectory: string;
  readonly executablePath: string;
  readonly archiveUrl: string;
  readonly archiveVersion: string;
  readonly archiveSha256: string;
  readonly publisher: string;
  readonly signingIdentity: string;
  readonly notarizationIdentity: string;
  readonly executableRelativePath: string;
} | {
  readonly distribution: "vendor";
  readonly vendorJourneyUrl: string;
  readonly journey: string;
  readonly detection: string;
});
export type ConnectManagedAgentAcquisitionPlanV1 = Exclude<AgentAcquisitionPlanV1, { readonly distribution: "vendor" }>;

export interface ReadyAgentPlanV1 {
  readonly schema: "AgentPlanV1";
  readonly planId: string;
  readonly status: "ready";
  readonly command: AgentCommandV1;
  readonly planDigest: string;
  readonly expiresAt: string;
  readonly expectedGeneration: number;
  /** The one generation this approved transition will allocate if it applies. */
  readonly nextGeneration: number;
  readonly expectedSourceDigest: string;
  readonly changeSummary: PlanChangeSummaryV1;
  readonly attachmentMode?: "model_and_tools" | "model_only" | "mcp_only";
  /** Present only for an approved official acquisition; attaching remains a separate approval. */
  readonly acquisition?: AgentAcquisitionPlanV1;
  /** Enabled Packages with a Skill that Connect writes to this harness once the attach applies, as part of the same approval. */
  readonly skillsToAdd?: readonly AgentPlanSkillV1[];
  /** Enabled Packages whose copy Connect takes out of this harness once the detach applies, as part of the same approval. */
  readonly skillsToRemove?: readonly AgentPlanSkillV1[];
}
/** An enabled Package an attach plan adds to the harness, or a detach plan takes out of it. */
export interface AgentPlanSkillV1 {
  readonly packageId: string; readonly revision: number; readonly label: string;
  /** On a detach: the attached harnesses that see this Skill only through the detached harness's folder. Connect writes each its own copy before that folder goes, so they keep the Skill. */
  readonly keptBy?: readonly PackageSkillReaderV1[];
}
/** What happened to a Package the attach plan named: added with the copies written, or not added and why. */
export type AgentAddedSkillV1 = AgentPlanSkillV1 & ({ readonly status: "added"; readonly written: readonly PackageCopyTargetV1[] } | { readonly status: "not_added"; readonly detail: string });
/** What happened to a Package the detach plan named: its copy taken out, or left in place and why. */
export type AgentRemovedSkillV1 = AgentPlanSkillV1 & ({ readonly status: "removed"; readonly removed: readonly PackageCopyTargetV1[] } | { readonly status: "not_removed"; readonly detail: string });
export interface RejectedAgentPlanV1 { readonly schema: "AgentPlanV1"; readonly planId: string; readonly status: "rejected"; readonly reason: PlanRejectReasonV1; /** What was found, in words the owner can act on. */ readonly detail?: string }
export interface ExpiredAgentPlanV1 { readonly schema: "AgentPlanV1"; readonly planId: string; readonly status: "expired"; readonly reason: PlanExpiredReasonV1; readonly expiredAt: string }
export type AgentPlanV1 = ReadyAgentPlanV1 | RejectedAgentPlanV1 | ExpiredAgentPlanV1;

/** What this generation actually proved.  A model-first attachment does not
 * pretend a tool canary ran: its tool surface is explicitly not configured. */
export interface AgentVerificationV1 { readonly modelCanary: "pass" | "not_configured"; readonly mcpToolCanary: "pass" | "not_configured"; readonly attachmentMode?: "model_and_tools" | "model_only" | "mcp_only" }
export interface AppliedAgentResultV1 { readonly schema: "AgentResultV1"; readonly status: "applied"; readonly planId: string; readonly planDigest: string; readonly currentGeneration: number; readonly verification: AgentVerificationV1; /** One entry for each Package the plan's skillsToAdd named. */ readonly skillsAdded?: readonly AgentAddedSkillV1[]; readonly runningHarness?: RunningHarnessV1; /** Connect stopped the harness's own shared background server, so the next window it opens reads the new pass. */ readonly backgroundServerStopped?: true }
/**
 * What a copy of the harness that is already running needs after an applied change to an attachment it held.
 * `kept_working`: the pass did not change, so it keeps working. `restart_required`: the pass changed, and a copy
 * started before the change still holds the old one; show "Restart Codex to finish". Absent on a first attach.
 */
export type RunningHarnessV1 = "kept_working" | "restart_required";
/** What stopped a check before the harness could call Connect, so the model or tool was never called. */
export type CanaryStopV1 = "runtime_missing" | "setup_failed" | "harness_wont_start";
export interface RolledBackAgentResultV1 { readonly schema: "AgentResultV1"; readonly status: "rolled_back"; readonly planId: string; readonly planDigest: string; readonly reason: "model_canary_failed" | "mcp_canary_failed" | "both_canaries_failed"; readonly restoredStateDigest: string; readonly canaryDetail?: Readonly<{ readonly model?: string; readonly tool?: string }>; readonly canaryStop?: Readonly<{ readonly model?: CanaryStopV1; readonly tool?: CanaryStopV1 }> }
export interface RejectedAgentResultV1 { readonly schema: "AgentResultV1"; readonly status: "rejected"; readonly planId: string; readonly reason: ResultRejectReasonV1; /** What was found, in words the owner can act on. */ readonly detail?: string; /** Set when the keychain stopped the change: the state Connect found it in. */ readonly keychain?: "missing" | "locked" | "unchecked" }
export interface AcquiredAgentResultV1 {
  readonly schema: "AgentResultV1";
  readonly status: "acquired";
  readonly planId: string;
  readonly planDigest: string;
  readonly agentId: string;
  readonly version: string;
  readonly executablePath: string;
  /** Acquisition never changes an agent's configuration or attachment state. */
  readonly normalAttachmentRequired: true;
}
/** A verified Connect-owned installation was atomically advanced to a new release. */
export interface UpdatedAgentResultV1 {
  readonly schema: "AgentResultV1";
  readonly status: "updated";
  readonly planId: string;
  readonly planDigest: string;
  readonly agentId: string;
  readonly version: string;
  readonly executablePath: string;
  readonly previousInstallationId: string;
  readonly normalAttachmentRequired: true;
}
/** The vendor owns the binary; Connect persists only this attachment continuation. */
export interface VendorAcquisitionPendingAgentResultV1 {
  readonly schema: "AgentResultV1";
  readonly status: "vendor_acquisition_pending";
  readonly planId: string;
  readonly planDigest: string;
  readonly agentId: string;
  readonly attachmentGeneration: number;
  readonly vendorJourneyUrl: string;
  readonly detection: string;
}
/**
 * Returned exactly once after an owner approves the external MCP attachment.
 * The credential is never persisted in SQLite or returned by a later snapshot
 * or replay. Losing it requires an owner-approved repair and a new generation.
 */
export interface ExternalMcpConfigurationPendingAgentResultV1 {
  readonly schema: "AgentResultV1";
  readonly status: "external_configuration_pending";
  readonly planId: string;
  readonly planDigest: string;
  readonly agentId: "external-mcp-client";
  readonly currentGeneration: number;
  readonly toolkitId: string;
  readonly endpoint: string;
  readonly headerName: "Authorization";
  readonly authorizationScheme: "Bearer";
  readonly credential?: string;
  readonly credentialDelivered: boolean;
  readonly activation: "initialize_and_tools_list";
}
/** A detach carries no canaries: nothing was verified, the agent's file was put back. */
/**
 * `settingsLeftBehind` is set where Connect could not take its lines out,
 * because the marks that say which lines are its own were gone from the file,
 * and settings shaped like Connect's, pointed at an address on this machine,
 * are still in it. It does not claim the agent is routed there, nor that the
 * address is this Connect: a detach has no live address to compare against.
 * The record is closed either way, and the owner is told which of the two it
 * was, so they know whether to open the file themselves.
 */
export interface DetachedAgentResultV1 { readonly schema: "AgentResultV1"; readonly status: "detached"; readonly planId: string; readonly planDigest: string; readonly releasedGeneration: number; readonly restoredStateDigest: string; readonly settingsLeftBehind?: true; readonly skillsRemoved?: readonly AgentRemovedSkillV1[] }
export type AgentResultV1 = AppliedAgentResultV1 | RolledBackAgentResultV1 | DetachedAgentResultV1 | RejectedAgentResultV1 | AcquiredAgentResultV1 | UpdatedAgentResultV1 | VendorAcquisitionPendingAgentResultV1 | ExternalMcpConfigurationPendingAgentResultV1;

/** One line of a repair's change to a file. Every value that may be a secret reads as "[hidden]". */
export interface RepairDiffLineV1 { readonly kind: "add" | "del" | "same"; readonly line: number; readonly text: string }
export interface RepairFileV1 {
  readonly path: string;
  /** The file was not there before the repair. */
  readonly fresh: boolean;
  readonly added: number;
  readonly removed: number;
  /** Only the changed lines and three around each. */
  readonly lines: readonly RepairDiffLineV1[];
  /** Part of a file, such as one entry, so its line numbers are not the file's own. */
  readonly excerpt?: true;
}
export type RepairStepV1 = "copy" | "write" | "start" | "model" | "tool" | "check" | "restore";
/** Skipped is a step this harness has nothing to prove for, such as a model check for a harness with no model. */
export type RepairStepStateV1 = "started" | "done" | "failed" | "skipped";
export interface RepairStepEventV1 {
  readonly step: RepairStepV1;
  readonly state: RepairStepStateV1;
  /** Milliseconds since the repair began. */
  readonly atMs: number;
  readonly say?: string;
  readonly files?: readonly RepairFileV1[];
  /** A cause Connect knows. The say names it and the next action, so the window adds no hint and no model is asked. */
  readonly cause?: RepairCauseV1;
}
/** The owner's settings changed while Connect tested them. */
export type RepairCauseV1 = "settings_changed";
/** The steps of one repair so far, read with agents.progress. */
export interface RepairProgressV1 {
  readonly schema: "RepairProgressV1";
  readonly planId: string;
  readonly events: readonly RepairStepEventV1[];
  readonly ended: boolean;
  /** Milliseconds since the repair began, as this answer left. */
  readonly nowMs: number;
  /** After a repair whose own steps failed: what the owner's own model proposes. */
  readonly doctor?: RepairDoctorV1;
}
/** The fixes the doctor may propose. Each one is a change Connect already makes, and only after the owner confirms it. */
export type RepairFixV1 = "repair" | "new_pass";
/** The doctor's answer for one repair: still asking, a fix to confirm, no fix it can propose, or no model to ask. */
export type RepairDoctorV1 =
  | { readonly state: "thinking" }
  | { readonly state: "proposed"; readonly fix: RepairFixV1; readonly why: string }
  | { readonly state: "no_fix"; readonly why: string }
  | { readonly state: "unavailable"; readonly why: string };
