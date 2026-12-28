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
  readonly reason: "herdr_not_installed" | "herdr_incompatible" | "herdr_protocol_unsupported" | "herdr_update_available" | "herdr_platform_asset_unavailable";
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
  /** Set when Connect can start this harness in its own Terminal window through agents.start_in_terminal. */
  readonly startsInTerminal?: true;
}
/** What agents.start_in_terminal did. `terminalPid` is the Terminal showing the harness, so the window can bring it forward. */
export type AgentTerminalStartV1 =
  | { readonly schema: "AgentTerminalStartV1"; readonly status: "opened"; readonly terminalPid?: number }
  | { readonly schema: "AgentTerminalStartV1"; readonly status: "refused"; readonly reason: string; readonly cause: string; readonly fix: string };
/** What agents.claude_sign_in did. Claude Code runs its own sign in in the browser; Connect never holds it. `code` says the page shows a code to paste back. */
export type ClaudeSignInV1 =
  | { readonly schema: "ClaudeSignInV1"; readonly status: "signed_in" | "not_installed" }
  | { readonly schema: "ClaudeSignInV1"; readonly status: "link"; readonly url: string; readonly code: boolean }
  | { readonly schema: "ClaudeSignInV1"; readonly status: "refused"; readonly cause: string };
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
  /** Each file the plan changes, said for the owner before it runs. */
  readonly changeSummary?: { readonly redactedChanges: readonly string[] };
  readonly command?: readonly string[];
} | { readonly schema: "WorkbenchUpdatePlanV1"; readonly status: "unavailable"; readonly reason: string };
export type WorkbenchUpdateResultV1 =
  | { readonly schema: "WorkbenchUpdateResultV1"; readonly status: "settled"; readonly version: string; readonly digest: string }
  /** `detail` says what changed before it stopped and what to do next. */
  | { readonly schema: "WorkbenchUpdateResultV1"; readonly status: "pending" | "failed"; readonly reason: string; readonly detail?: string };
/** One harness in a saved workspace and how many panes it runs in. */
export interface WorkspaceHarnessV1 { readonly agentId: string; readonly count: number }
/** A folder and the harnesses that open in it side by side, kept so the owner can resume it. */
export interface WorkspaceV1 {
  readonly workspaceId: string;
  readonly name: string;
  /** The folder with the home part shown as "~". */
  readonly folder: string;
  readonly folderState: "present" | "missing";
  readonly harnesses: readonly WorkspaceHarnessV1[];
  readonly lastOpenedAt: string;
}
export interface WorkspaceListV1 {
  readonly schema: "WorkspaceListV1";
  /** Newest first, at most 30. */
  readonly workspaces: readonly WorkspaceV1[];
  /** The folder the owner chose last, for the folder chooser to start in. */
  readonly lastFolderPath?: string;
}
/** What happened to one pane of a workspace open. */
export interface WorkspacePaneOutcomeV1 {
  readonly ordinal: number;
  readonly agentId: string;
  /** "waiting": the harness is asking the owner something in its pane before it starts. */
  readonly status: "started" | "running" | "waiting" | "failed" | "skipped";
  readonly cause?: string;
  readonly fix?: string;
  /** What the owner can do next for this pane. */
  readonly next?: "attach" | "retry";
}
export type WorkspaceOpenResultV1 =
  /** `terminalPid` is the app showing the pane window when it was already open, so the window can bring it forward. */
  | { readonly schema: "WorkspaceOpenResultV1"; readonly status: "opened"; readonly workspace: WorkspaceV1; readonly panes: readonly WorkspacePaneOutcomeV1[]; readonly terminalPid?: number }
  /** `reason` with `cause` and `fix` names a refusal the owner can act on; "pane_window_failed": the window that shows the panes did not open, so no harness started. */
  | { readonly schema: "WorkspaceOpenResultV1"; readonly status: "refused"; readonly message: string; readonly panes: readonly WorkspacePaneOutcomeV1[]; readonly reason?: "pane_window_failed"; readonly cause?: string; readonly fix?: string };
