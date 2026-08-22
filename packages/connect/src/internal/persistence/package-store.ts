import type { DatabaseSync } from "node:sqlite";
import type { PackageDesiredStateV1, PackageManifestV1, PackageSummaryV1 } from "../../contracts/types.js";
import type { PackageProjectionReceiptV1 } from "../agents/package-projection.js";

export type PackageInstallationStateV1 = PackageSummaryV1["lifecycleState"];

export interface PackageRevisionRowV1 {
  readonly packageId: string;
  readonly revision: number;
  readonly manifest: PackageManifestV1;
  readonly rootSha256: string;
  readonly sourceLocator: string;
  readonly license: string;
}
export interface PackageInstallationRowV1 {
  readonly installationId: string;
  readonly packageId: string;
  readonly revision: number;
  readonly generation: number;
  readonly desiredState: PackageDesiredStateV1;
  readonly lifecycleState: PackageInstallationStateV1;
  readonly currentRevision: number | undefined;
}

interface RawRevision { package_id: string; revision: number; manifest_json: string; root_sha256: string; source_locator: string; license: string }
interface RawInstallation { installation_id: string; package_id: string; revision: number; generation: number; desired_state: string; lifecycle_state: string; current_revision: number | null }

const revisionFrom = (raw: RawRevision): PackageRevisionRowV1 => ({ packageId: raw.package_id, revision: Number(raw.revision), manifest: JSON.parse(raw.manifest_json) as PackageManifestV1, rootSha256: raw.root_sha256, sourceLocator: raw.source_locator, license: raw.license });
const installationFrom = (raw: RawInstallation): PackageInstallationRowV1 => ({ installationId: raw.installation_id, packageId: raw.package_id, revision: Number(raw.revision), generation: Number(raw.generation), desiredState: raw.desired_state as PackageDesiredStateV1, lifecycleState: raw.lifecycle_state as PackageInstallationStateV1, currentRevision: raw.current_revision == null ? undefined : Number(raw.current_revision) });

export const nextPackageRevision = (db: DatabaseSync, packageId: string): number => {
  const raw = db.prepare("SELECT MAX(revision) AS highest FROM package_revisions WHERE package_id = ?").get(packageId) as { highest?: number | null } | undefined;
  return Number(raw?.highest ?? 0) + 1;
};
export const nextPackageInstallationGeneration = (db: DatabaseSync, packageId: string): number => {
  const raw = db.prepare("SELECT MAX(generation) AS highest FROM package_installations WHERE package_id = ?").get(packageId) as { highest?: number | null } | undefined;
  return Number(raw?.highest ?? 0) + 1;
};

export const insertPackageRevision = (db: DatabaseSync, row: PackageRevisionRowV1, at: string): void => {
  db.prepare("INSERT INTO package_revisions (package_id, revision, manifest_json, root_sha256, source_locator, license, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(row.packageId, row.revision, JSON.stringify(row.manifest), row.rootSha256, row.sourceLocator, row.license, at);
};
export const findPackageRevision = (db: DatabaseSync, packageId: string, revision: number): PackageRevisionRowV1 | undefined => {
  const raw = db.prepare("SELECT package_id, revision, manifest_json, root_sha256, source_locator, license FROM package_revisions WHERE package_id = ? AND revision = ?").get(packageId, revision) as RawRevision | undefined;
  return raw === undefined ? undefined : revisionFrom(raw);
};

export const stagePackageInstallation = (db: DatabaseSync, row: Omit<PackageInstallationRowV1, "lifecycleState" | "currentRevision">, at: string): void => {
  db.prepare("INSERT INTO package_installations (installation_id, package_id, revision, generation, desired_state, lifecycle_state, current_revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'staged', NULL, ?, ?)").run(row.installationId, row.packageId, row.revision, row.generation, row.desiredState, at, at);
};
export const findPackageInstallation = (db: DatabaseSync, installationId: string): PackageInstallationRowV1 | undefined => {
  const raw = db.prepare("SELECT installation_id, package_id, revision, generation, desired_state, lifecycle_state, current_revision FROM package_installations WHERE installation_id = ?").get(installationId) as RawInstallation | undefined;
  return raw === undefined ? undefined : installationFrom(raw);
};
export const listPackageInstallations = (db: DatabaseSync): readonly PackageInstallationRowV1[] => (db.prepare("SELECT installation_id, package_id, revision, generation, desired_state, lifecycle_state, current_revision FROM package_installations ORDER BY created_at, installation_id").all() as unknown as RawInstallation[]).map(installationFrom);

export const setPackageInstallationState = (db: DatabaseSync, installationId: string, state: PackageInstallationStateV1, currentRevision: number | undefined, at: string): void => {
  db.prepare("UPDATE package_installations SET lifecycle_state = ?, current_revision = ?, updated_at = ? WHERE installation_id = ?").run(state, currentRevision ?? null, at, installationId);
};

/** Stage a state transition without creating a second visible installation row. */
export const stagePackageInstallationTransition = (db: DatabaseSync, installationId: string, generation: number, desiredState: PackageDesiredStateV1, at: string): void => {
  db.prepare("UPDATE package_installations SET generation = ?, desired_state = ?, lifecycle_state = 'staged', current_revision = NULL, updated_at = ? WHERE installation_id = ?").run(generation, desiredState, at, installationId);
};

export const stagePackageProjectionReceipt = (db: DatabaseSync, receipt: Omit<PackageProjectionReceiptV1, "status" | "receiptDigest">, at: string): void => {
  const digest = "0".repeat(64);
  db.prepare("INSERT INTO package_projection_receipts (installation_id, package_id, package_revision, installation_generation, target_id, contribution_id, attachment_generation, status, before_digest, after_digest, rollback_digest, receipt_digest, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'staged', ?, ?, ?, ?, ?) ON CONFLICT (installation_id, target_id, contribution_id) DO UPDATE SET package_id = excluded.package_id, package_revision = excluded.package_revision, installation_generation = excluded.installation_generation, attachment_generation = excluded.attachment_generation, status = 'staged', before_digest = excluded.before_digest, after_digest = excluded.after_digest, rollback_digest = excluded.rollback_digest, receipt_digest = excluded.receipt_digest, updated_at = excluded.updated_at").run(receipt.installationId, receipt.packageId, receipt.packageRevision, receipt.installationGeneration, receipt.attachmentId, receipt.contributionId, receipt.attachmentGeneration, receipt.beforeDigest, receipt.afterDigest, receipt.rollbackDigest, digest, at);
};
export const settlePackageProjectionReceipt = (db: DatabaseSync, receipt: Pick<PackageProjectionReceiptV1, "installationId" | "attachmentId" | "contributionId" | "status" | "receiptDigest">, at: string): void => {
  if (receipt.status === "staged") throw new Error("a projection receipt must settle to a terminal state");
  const changes = db.prepare("UPDATE package_projection_receipts SET status = ?, receipt_digest = ?, updated_at = ? WHERE installation_id = ? AND target_id = ? AND contribution_id = ? AND status = 'staged'").run(receipt.status, receipt.receiptDigest, at, receipt.installationId, receipt.attachmentId, receipt.contributionId).changes;
  if (changes !== 1) throw new Error("Package projection receipt was not in the staged state");
};
export const listPackageProjectionReceipts = (db: DatabaseSync, installationId: string): readonly PackageProjectionReceiptV1[] => {
  const rows = db.prepare("SELECT installation_id, package_id, package_revision, installation_generation, target_id, contribution_id, attachment_generation, status, before_digest, after_digest, rollback_digest, receipt_digest FROM package_projection_receipts WHERE installation_id = ? ORDER BY target_id, contribution_id").all(installationId) as Array<Record<string, unknown>>;
  return rows.map((row) => ({ packageId: String(row.package_id), packageRevision: Number(row.package_revision), installationGeneration: Number(row.installation_generation), installationId: String(row.installation_id), attachmentId: String(row.target_id), attachmentGeneration: Number(row.attachment_generation), contributionId: String(row.contribution_id), beforeDigest: String(row.before_digest), afterDigest: String(row.after_digest), rollbackDigest: String(row.rollback_digest), status: String(row.status) as PackageProjectionReceiptV1["status"], receiptDigest: String(row.receipt_digest) }));
};
