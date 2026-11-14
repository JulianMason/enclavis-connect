/** Workbench reports only the certified Connect × Herdr compatibility boundary. */
export interface HerdrProvenanceV1 {
  readonly source: "herdr";
  /** Certified source revision for the vendor release selected by the live manifest. */
  readonly expectedRevision: "065ef9d6a531c49fb8bee7e818ef837065b21ee9";
  readonly update: "vendor_managed" | "direct_handoff" | "unavailable";
}
export interface WorkbenchUnavailableSnapshotV1 {
  readonly schema: "WorkbenchSnapshotV1";
  readonly status: "unavailable";
  readonly reason: "herdr_not_installed" | "herdr_incompatible" | "herdr_protocol_unsupported" | "herdr_update_available" | "herdr_integration_unavailable";
  readonly observedVersion?: string;
  readonly targetVersion?: string;
  readonly updateAvailable?: true;
  readonly provenance: HerdrProvenanceV1;
  readonly desktopOnly: true;
}
export interface WorkbenchUncheckedSnapshotV1 {
  readonly schema: "WorkbenchSnapshotV1";
  readonly status: "unchecked";
  readonly reason: "open_to_check";
  readonly provenance: HerdrProvenanceV1;
  readonly desktopOnly: true;
}
export interface WorkbenchReadySnapshotV1 {
  readonly schema: "WorkbenchSnapshotV1";
  readonly status: "ready";
  readonly desktopOnly: true;
  readonly compatibleAgentIds: readonly string[];
  /** Each attachable harness that cannot open in the pane, and why. */
  readonly refusedAgents: readonly WorkbenchPaneRefusalV1[];
  readonly observedVersion?: string;
  readonly targetVersion?: string;
  readonly updateAvailable?: true;
  readonly provenance: HerdrProvenanceV1;
}
export interface WorkbenchPaneRefusalV1 {
  readonly agentId: string;
  readonly reason: string;
  readonly cause: string;
  readonly fix: string;
}
export type WorkbenchSnapshotV1 = WorkbenchUnavailableSnapshotV1 | WorkbenchUncheckedSnapshotV1 | WorkbenchReadySnapshotV1;
export type WorkbenchUpdatePlanV1 = {
  readonly schema: "WorkbenchUpdatePlanV1";
  readonly status: "ready";
  readonly operation: "install" | "update" | "repair";
  readonly planId: string;
  readonly planDigest: string;
  readonly expiresAt: string;
  readonly targetPath: string;
  readonly observedPath?: string;
  readonly observedVersion?: string;
  readonly observedDigest?: string;
  readonly targetVersion: string;
  readonly targetDigest: string;
  readonly targetUrl: string;
  readonly strategy: "direct_install" | "direct_handoff" | "homebrew" | "integration_repair";
  readonly provenance: HerdrProvenanceV1;
  readonly integration?: { readonly agentId: string; readonly attachmentGeneration: number; readonly configPathDigest: string };
  readonly command?: readonly string[];
} | { readonly schema: "WorkbenchUpdatePlanV1"; readonly status: "unavailable"; readonly reason: string };
export type WorkbenchUpdateResultV1 =
  | { readonly schema: "WorkbenchUpdateResultV1"; readonly status: "settled"; readonly version: string; readonly digest: string }
  | { readonly schema: "WorkbenchUpdateResultV1"; readonly status: "pending" | "failed"; readonly reason: string };
