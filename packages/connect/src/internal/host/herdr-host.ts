import type { WorkbenchSnapshotV1 } from "../../contracts/types.js";

/**
 * The typed seam between Connect and Herdr.  C3H does not guess at a Herdr
 * command line or session layout: until the certified C1 attachment leaf is
 * present, every operation is explicitly unavailable.
 */
export type HerdrOpenReason =
  | "herdr_not_installed"
  | "herdr_incompatible"
  | "herdr_protocol_unsupported"
  | "unsupported_host";

export type HerdrOpenOutcome =
  | { readonly status: "focused" | "fresh_start" | "resumed"; readonly paneId: string }
  | { readonly status: "unavailable" | "unsupported" | "unknown"; readonly reason: HerdrOpenReason };

export type HerdrOpenObservation = HerdrOpenOutcome;
export interface WorkbenchFolderHandleV1 { readonly handle: string; }
export type WorkbenchProbeResult = { readonly status: "unavailable"; readonly reason: "executable_identity_unavailable" };

export interface HerdrHost {
  snapshot(): Promise<WorkbenchSnapshotV1>;
  openAgentPane(agentId: string, folder: WorkbenchFolderHandleV1): Promise<HerdrOpenObservation>;
  settleWorkbench(operationId: string, identity: WorkbenchProbeResult): Promise<HerdrOpenOutcome>;
}

const unavailable = (): HerdrOpenOutcome => ({ status: "unavailable", reason: "herdr_protocol_unsupported" });

/** A fail-closed host is the honest state until C1 supplies the certified leaf. */
export const createHerdrHost = (): HerdrHost => ({
  snapshot: async () => ({ schema: "WorkbenchSnapshotV1", status: "unavailable", reason: "herdr_protocol_unsupported", desktopOnly: true }),
  openAgentPane: async (_agentId, _folder) => unavailable(),
  settleWorkbench: async (_operationId, _identity) => unavailable(),
});

/** Folder handles are issued by the future native host, never from a path string. */
export const issueWorkbenchFolder = async (_host: HerdrHost, _path: string): Promise<WorkbenchFolderHandleV1 | undefined> => undefined;
