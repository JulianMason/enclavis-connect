import type { DatabaseSync } from "node:sqlite";

export type AgentInstallationReceipt = {
  readonly installationId: string;
  readonly agentId: string;
  readonly generation: number;
  readonly sourceManifest: string;
  readonly publisher: string;
  readonly version: string;
  readonly artifactSha256: string;
  readonly ownershipMarker: string;
  readonly receipt: unknown;
};

/** Durable acquisition receipt; the installer remains owned by AgentAccess. */
export const stageAgentInstallation = (database: DatabaseSync, receipt: AgentInstallationReceipt, at: string): void => {
  database.prepare("INSERT INTO agent_installations (installation_id, agent_id, generation, lifecycle_state, source_manifest, publisher, version, artifact_sha256, ownership_marker, receipt_json, recovery_state, removal_state, created_at, updated_at) VALUES (?, ?, ?, 'staged', ?, ?, ?, ?, ?, ?, 'required', 'not_requested', ?, ?)").run(receipt.installationId, receipt.agentId, receipt.generation, receipt.sourceManifest, receipt.publisher, receipt.version, receipt.artifactSha256, receipt.ownershipMarker, JSON.stringify(receipt.receipt), at, at);
};

export const settleAgentInstallation = (database: DatabaseSync, installationId: string, state: "installed" | "failed", error: string | undefined, at: string): void => {
  const changed = database.prepare("UPDATE agent_installations SET lifecycle_state = ?, recovery_state = ?, last_error = ?, updated_at = ? WHERE installation_id = ? AND lifecycle_state = 'staged'").run(state, state === "installed" ? "complete" : "required", error ?? null, at, installationId).changes;
  if (changed !== 1) throw new Error("agent installation receipt is not staged");
};
