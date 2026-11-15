import type { DatabaseSync } from "node:sqlite";
import type { ConnectManagedAgentAcquisitionPlanV1 } from "../../contracts/types.js";
import { isSafeArchiveExecutablePath } from "../../agent-access/acquisition-registry.js";
import { projectionChanged } from "./projection-changes.js";

export type AgentAcquisitionReceiptV1 = ConnectManagedAgentAcquisitionPlanV1 & {
  readonly installationId: string;
  readonly planId: string;
  readonly generation: number;
  readonly artifactSha256: string;
  readonly ownershipMarker: string;
  readonly installedAt: string;
  /** Present only while a receipt-owned installation is replacing this exact prior receipt. */
  readonly previousInstallationId?: string;
  /** The owner-visible update plan digest, retained for lost-response settlement. */
  readonly updatePlanDigest?: string;
};

export type AgentInstallationReceipt = {
  readonly installationId: string;
  readonly agentId: string;
  readonly generation: number;
  readonly sourceManifest: string;
  readonly publisher: string;
  readonly version: string;
  readonly artifactSha256: string;
  readonly ownershipMarker: string;
  readonly receipt: AgentAcquisitionReceiptV1;
};

export interface AgentInstallationRecord {
  readonly installationId: string;
  readonly agentId: string;
  readonly generation: number;
  readonly lifecycleState: string;
  readonly artifactSha256: string;
  readonly receipt: AgentAcquisitionReceiptV1 | undefined;
}

interface RawAgentInstallationRecord {
  readonly installation_id: string;
  readonly agent_id: string;
  readonly generation: number;
  readonly lifecycle_state: string;
  readonly artifact_sha256: string;
  readonly receipt_json: string | null;
}

const receipt = (value: string | null): AgentAcquisitionReceiptV1 | undefined => {
  if (value === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed === null || Object.prototype.toString.call(parsed) !== "[object Object]") return undefined;
    // SAFETY: the object-shape check above is the only assertion at this JSON
    // boundary; each field is converted or checked before entering the typed
    // receipt returned below.
    const candidate = Object.fromEntries(Object.entries(parsed instanceof Object ? parsed : {}));
    const stringField = (key: string): string | undefined => Object.prototype.toString.call(candidate[key]) === "[object String]" ? String(candidate[key]) : undefined;
    const planId = stringField("planId");
    const installationId = stringField("installationId");
    const agentId = stringField("agentId");
    const displayName = stringField("displayName");
    const officialUrl = stringField("officialUrl");
    const distribution = stringField("distribution");
    const registryUrl = stringField("registryUrl");
    const packageIdentity = stringField("packageIdentity");
    const packageVersion = stringField("packageVersion");
    const packageIntegrity = stringField("packageIntegrity");
    const platformPackageIdentity = stringField("platformPackageIdentity");
    const platformPackageVersion = stringField("platformPackageVersion");
    const platformPackageIntegrity = stringField("platformPackageIntegrity");
    const targetDirectory = stringField("targetDirectory");
    const executablePath = stringField("executablePath");
    const artifactSha256 = stringField("artifactSha256");
    const ownershipMarker = stringField("ownershipMarker");
    const installedAt = stringField("installedAt");
    const previousInstallationId = candidate.previousInstallationId === undefined ? undefined : stringField("previousInstallationId");
    const updatePlanDigest = candidate.updatePlanDigest === undefined ? undefined : stringField("updatePlanDigest");
    const archiveUrl = stringField("archiveUrl"); const archiveVersion = stringField("archiveVersion"); const archiveSha256 = stringField("archiveSha256");
    const publisher = stringField("publisher"); const signingIdentity = stringField("signingIdentity"); const notarizationIdentity = stringField("notarizationIdentity"); const executableRelativePath = stringField("executableRelativePath");
    const common = [installationId, planId, agentId, displayName, officialUrl, targetDirectory, executablePath, artifactSha256, ownershipMarker, installedAt].every((field) => field !== undefined);
    const npm = distribution === "npm" && [registryUrl, packageIdentity, packageVersion, packageIntegrity, platformPackageIdentity, platformPackageVersion, platformPackageIntegrity].every((field) => field !== undefined) && packageIntegrity!.startsWith("sha512-") && platformPackageIntegrity!.startsWith("sha512-");
    const archive = distribution === "archive" && [archiveUrl, archiveVersion, archiveSha256, publisher, signingIdentity, notarizationIdentity, executableRelativePath].every((field) => field !== undefined);
    if (!common || candidate.normalAttachmentRequired !== true || (!npm && !archive) || (archive && !isSafeArchiveExecutablePath(executableRelativePath!))) return undefined;
    const generation = Number(candidate.generation);
    if (!Number.isSafeInteger(generation) || generation < 1) return undefined;
    const required = (field: string | undefined): string => field ?? "";
    if ((candidate.previousInstallationId !== undefined && previousInstallationId === undefined) || (candidate.updatePlanDigest !== undefined && (updatePlanDigest === undefined || !/^[a-f0-9]{64}$/.test(updatePlanDigest)))) return undefined;
    const base = { installationId: required(installationId), planId: required(planId), agentId: required(agentId), displayName: required(displayName), officialUrl: required(officialUrl), targetDirectory: required(targetDirectory), executablePath: required(executablePath), normalAttachmentRequired: true as const, generation, artifactSha256: required(artifactSha256), ownershipMarker: required(ownershipMarker), installedAt: required(installedAt), ...(previousInstallationId === undefined ? {} : { previousInstallationId }), ...(updatePlanDigest === undefined ? {} : { updatePlanDigest }), distribution };
    if (npm) return { ...base, distribution: "npm" as const, registryUrl: required(registryUrl), packageIdentity: required(packageIdentity), packageVersion: required(packageVersion), packageIntegrity: packageIntegrity as `sha512-${string}`, platformPackageIdentity: required(platformPackageIdentity), platformPackageVersion: required(platformPackageVersion), platformPackageIntegrity: platformPackageIntegrity as `sha512-${string}` };
    return { ...base, distribution: "archive" as const, archiveUrl: required(archiveUrl), archiveVersion: required(archiveVersion), archiveSha256: required(archiveSha256), publisher: required(publisher), signingIdentity: required(signingIdentity), notarizationIdentity: required(notarizationIdentity), executableRelativePath: required(executableRelativePath) };
  } catch { return undefined; }
};

const toRecord = (raw: RawAgentInstallationRecord): AgentInstallationRecord => ({
  installationId: raw.installation_id,
  agentId: raw.agent_id,
  generation: Number(raw.generation),
  lifecycleState: raw.lifecycle_state,
  artifactSha256: raw.artifact_sha256,
  receipt: receipt(raw.receipt_json),
});

const records = (database: DatabaseSync, where = "1 = 1", ...args: string[]): readonly AgentInstallationRecord[] => {
  const rows = database.prepare(`SELECT installation_id, agent_id, generation, lifecycle_state, artifact_sha256, receipt_json FROM agent_installations WHERE ${where} ORDER BY generation, installation_id`).all(...args);
  return rows.map((row) => toRecord({ installation_id: String(row.installation_id), agent_id: String(row.agent_id), generation: Number(row.generation), lifecycle_state: String(row.lifecycle_state), artifact_sha256: String(row.artifact_sha256), receipt_json: row.receipt_json === null ? null : String(row.receipt_json) }));
};

export const stagedAgentInstallations = (database: DatabaseSync): readonly AgentInstallationRecord[] => records(database, "lifecycle_state = 'staged'");
export const currentAgentInstallation = (database: DatabaseSync, agentId: string): AgentInstallationRecord | undefined => records(database, "agent_id = ? AND lifecycle_state NOT IN ('removed', 'failed', 'update_pending')", agentId)[0];
export const findAgentInstallationByPlan = (database: DatabaseSync, planId: string): AgentInstallationRecord | undefined => records(database).find((row) => row.receipt?.planId === planId);
export const lastAgentInstallationGeneration = (database: DatabaseSync, agentId: string): number => {
  // SAFETY: SQLite returns the single named aggregate column below.
  const row = database.prepare("SELECT COALESCE(MAX(generation), 0) AS generation FROM agent_installations WHERE agent_id = ?").get(agentId) as { generation?: number } | undefined;
  return Number(row?.generation ?? 0);
};

/** Durable acquisition receipt; the installer remains owned by AgentAccess. */
export const stageAgentInstallation = (database: DatabaseSync, receipt: AgentInstallationReceipt, at: string): void => {
  database.prepare("INSERT INTO agent_installations (installation_id, agent_id, generation, lifecycle_state, source_manifest, publisher, version, artifact_sha256, ownership_marker, receipt_json, recovery_state, removal_state, created_at, updated_at) VALUES (?, ?, ?, 'staged', ?, ?, ?, ?, ?, ?, 'required', 'not_requested', ?, ?)").run(receipt.installationId, receipt.agentId, receipt.generation, receipt.sourceManifest, receipt.publisher, receipt.version, receipt.artifactSha256, receipt.ownershipMarker, JSON.stringify(receipt.receipt), at, at);
  // A harness Connect is fetching or has fetched shows on the Agents page.
  projectionChanged(database);
};

export const settleAgentInstallation = (database: DatabaseSync, installationId: string, state: "installed" | "failed", error: string | undefined, at: string): void => {
  const changed = database.prepare("UPDATE agent_installations SET lifecycle_state = ?, recovery_state = ?, last_error = ?, updated_at = ? WHERE installation_id = ? AND lifecycle_state = 'staged'").run(state, state === "installed" ? "complete" : "required", error ?? null, at, installationId).changes;
  if (changed !== 1) throw new Error("harness installation receipt is not staged");
  projectionChanged(database);
};

/** Stages a replacement while retaining the current receipt as the recovery owner. */
export const stageAgentUpdate = (database: DatabaseSync, previousInstallationId: string, receipt: AgentInstallationReceipt, at: string): void => {
  database.exec("BEGIN IMMEDIATE");
  try {
    const held = database.prepare("UPDATE agent_installations SET lifecycle_state = 'update_pending', updated_at = ? WHERE installation_id = ? AND agent_id = ? AND lifecycle_state = 'installed'").run(at, previousInstallationId, receipt.agentId).changes;
    if (held !== 1) throw new Error("current harness installation changed before update staging");
    stageAgentInstallation(database, receipt, at);
    database.exec("COMMIT");
  } catch (error) { database.exec("ROLLBACK"); throw error; }
};

/** Settles or restores the exact predecessor without deleting either owned directory. */
export const settleAgentUpdate = (database: DatabaseSync, installationId: string, previousInstallationId: string, state: "installed" | "failed", error: string | undefined, at: string): void => {
  database.exec("BEGIN IMMEDIATE");
  try {
    const replacement = database.prepare("UPDATE agent_installations SET lifecycle_state = ?, recovery_state = ?, last_error = ?, updated_at = ? WHERE installation_id = ? AND lifecycle_state = 'staged'").run(state, state === "installed" ? "complete" : "required", error ?? null, at, installationId).changes;
    if (replacement !== 1) throw new Error("harness update receipt is not staged");
    const predecessor = database.prepare("UPDATE agent_installations SET lifecycle_state = ?, recovery_state = ?, last_error = ?, updated_at = ? WHERE installation_id = ? AND lifecycle_state = 'update_pending'").run(state === "installed" ? "removed" : "installed", state === "installed" ? "complete" : "required", error ?? null, at, previousInstallationId).changes;
    if (predecessor !== 1) throw new Error("harness update predecessor is not pending");
    database.exec("COMMIT");
    projectionChanged(database);
  } catch (error) { database.exec("ROLLBACK"); throw error; }
};
