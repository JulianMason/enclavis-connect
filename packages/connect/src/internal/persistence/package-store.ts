import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { PackageDesiredStateV1, PackageManifestV1, PackageSummaryV1 } from "../../contracts/types.js";
import type { CanonicalProjectionTargetV1, PackageProjectionReceiptV1, ProjectionRollbackArtifactV1 } from "../agents/package-projection.js";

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
export interface PackageRevisionFileV1 {
  readonly contributionId: string;
  readonly path: string;
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly size: number;
  readonly executable: boolean;
}
export type PackageProjectionInspectionStateV1 = "not_applied" | "settled_exact" | "conflict";
export interface PackageProjectionIntentV1 {
  readonly installationId: string;
  readonly packageId: string;
  readonly packageRevision: number;
  readonly installationGeneration: number;
  readonly targetId: string;
  readonly contributionId: string;
  readonly ownershipMarker: string;
  readonly desiredState: "present" | "absent";
  readonly expectedDigest: string;
  readonly inspectionState: PackageProjectionInspectionStateV1;
  readonly canonicalTarget: CanonicalProjectionTargetV1;
  readonly effectIdentity: string;
  readonly preimageDigest: string;
  readonly preimageState: "absent" | "present";
  readonly desiredDigest: string;
  readonly rollbackReference: string;
  readonly rollbackArtifact: ProjectionRollbackArtifactV1;
  readonly consumerAttachmentGenerations: readonly { readonly attachmentId: string; readonly generation: number }[];
}

interface RawRevision { package_id: string; revision: number; manifest_json: string; root_sha256: string; source_locator: string; license: string }
interface RawInstallation { installation_id: string; package_id: string; revision: number; generation: number; desired_state: PackageDesiredStateV1; lifecycle_state: PackageInstallationStateV1; current_revision: number | null }
interface RawReceipt { installation_id: string; package_id: string; package_revision: number; installation_generation: number; target_id: string; contribution_id: string; attachment_generation: number; status: PackageProjectionReceiptV1["status"]; before_digest: string; after_digest: string; rollback_digest: string; receipt_digest: string }
type StoredJsonValue = string | number | boolean | null | readonly StoredJsonValue[] | StoredJsonRecord;
interface StoredJsonRecord { readonly [key: string]: StoredJsonValue | undefined }

const storedText = (value: StoredJsonValue | undefined): string | undefined => {
  const text = String(value);
  return Object.prototype.toString.call(value) === "[object String]" && text.length > 0 ? text : undefined;
};
const storedInteger = (value: StoredJsonValue | undefined): number | undefined => {
  const number = Number(value);
  return Object.prototype.toString.call(value) === "[object Number]" && Number.isSafeInteger(number) && number >= 0 ? number : undefined;
};
const storedBoolean = (value: SQLOutputValue): boolean => {
  const number = Number(value);
  if (number !== 0 && number !== 1) throw new Error("Stored Package executable flag is invalid");
  return number === 1;
};
const storedRecord = (value: StoredJsonValue | undefined): value is StoredJsonRecord => Object.prototype.toString.call(value) === "[object Object]";
const storedJsonValue = (value: StoredJsonValue | undefined): value is StoredJsonValue => {
  if (value === undefined || value === null || storedText(value) !== undefined || Object.prototype.toString.call(value) === "[object Number]" || Object.prototype.toString.call(value) === "[object Boolean]") return true;
  if (Array.isArray(value)) return value.every(storedJsonValue);
  const record = storedRecord(value) ? value : undefined;
  return record !== undefined && Object.values(record).every(storedJsonValue);
};
const parseStoredJson = (value: string): StoredJsonValue | undefined => {
  try {
    // SAFETY: JSON.parse output is immediately checked against the closed StoredJsonValue grammar.
    const parsed = JSON.parse(value) as StoredJsonValue;
    return storedJsonValue(parsed) ? parsed : undefined;
  } catch { return undefined; }
};
const canonicalTargetFromStoredJson = (value: string): CanonicalProjectionTargetV1 | undefined => {
  const raw = parseStoredJson(value);
  const record = storedRecord(raw) ? raw : undefined;
  const schema = storedText(record?.schema);
  const canonicalParentIdentity = storedText(record?.canonicalParentIdentity);
  const normalizedRelativePath = storedText(record?.normalizedRelativePath);
  const filesystemCaseMode = storedText(record?.filesystemCaseMode);
  const materializationMode = storedText(record?.materializationMode);
  const managedObjectKind = storedText(record?.managedObjectKind);
  const canonicalTargetId = storedText(record?.canonicalTargetId);
  if (schema !== "CanonicalProjectionTargetV1" || canonicalParentIdentity === undefined || normalizedRelativePath === undefined || (filesystemCaseMode !== "sensitive" && filesystemCaseMode !== "insensitive") || (materializationMode !== "atomic_directory" && materializationMode !== "atomic_file") || (managedObjectKind !== "native_skill_directory" && managedObjectKind !== "native_claude_plugin_directory") || canonicalTargetId === undefined) return undefined;
  return { schema, canonicalParentIdentity, normalizedRelativePath, filesystemCaseMode, materializationMode, managedObjectKind, canonicalTargetId };
};
const consumersFromStoredJson = (value: string): readonly { readonly attachmentId: string; readonly generation: number }[] | undefined => {
  const raw = parseStoredJson(value);
  if (!Array.isArray(raw)) return undefined;
  const consumers = raw.map((entry) => {
    const record = storedRecord(entry) ? entry : undefined;
    const attachmentId = storedText(record?.attachmentId);
    const generation = storedInteger(record?.generation);
    return attachmentId === undefined || generation === undefined ? undefined : { attachmentId, generation };
  });
  if (consumers.some((entry) => entry === undefined)) return undefined;
  return consumers.filter((entry): entry is { readonly attachmentId: string; readonly generation: number } => entry !== undefined);
};
const rollbackArtifactFromStoredJson = (value: string): ProjectionRollbackArtifactV1 | undefined => {
  const raw = parseStoredJson(value);
  const record = storedRecord(raw) ? raw : undefined;
  const schema = storedText(record?.schema);
  const reference = storedText(record?.reference);
  const state = storedText(record?.state);
  const filesRaw = Array.isArray(record?.files) ? record.files : undefined;
  if (schema !== "ProjectionRollbackArtifactV1" || reference === undefined || (state !== "absent" && state !== "present") || filesRaw === undefined) return undefined;
  const files = filesRaw.map((entry) => {
    const file = storedRecord(entry) ? entry : undefined;
    const path = storedText(file?.path); const bytesBase64 = storedText(file?.bytesBase64); const sha256 = storedText(file?.sha256); const size = storedInteger(file?.size); const rawExecutable = file?.executable; const executable: boolean | undefined | null = rawExecutable === undefined ? undefined : Object.prototype.toString.call(rawExecutable) === "[object Boolean]" ? rawExecutable === true : null;
    if (path === undefined || bytesBase64 === undefined || sha256 === undefined || size === undefined || executable === null) return undefined;
    const parsed = { path, bytesBase64, sha256, size };
    return executable === undefined ? parsed : { ...parsed, executable };
  });
  if (files.some((file) => file === undefined)) return undefined;
  return { schema, reference, state, files: files.filter((file): file is NonNullable<typeof file> => file !== undefined) };
};

const requiredText = (value: SQLOutputValue): string => String(value);
const requiredPositiveInteger = (value: SQLOutputValue): number => {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error("Stored Package integer is invalid");
  return number;
};
const desiredState = (value: SQLOutputValue): PackageDesiredStateV1 => {
  const state = String(value);
  if (state !== "enabled" && state !== "disabled") throw new Error("Stored Package desired state is invalid");
  return state;
};
const lifecycleState = (value: SQLOutputValue): PackageInstallationStateV1 => {
  const state = String(value);
  if (!["staged", "applying", "enabled", "disabled", "updating", "recovery_required", "failed", "uninstalled"].includes(state)) throw new Error("Stored Package lifecycle state is invalid");
  // SAFETY: the closed membership check immediately above proves the domain union.
  return state as PackageInstallationStateV1;
};
const receiptStatus = (value: SQLOutputValue): PackageProjectionReceiptV1["status"] => {
  const status = String(value);
  if (!["staged", "applied", "removed", "rolled_back", "recovery_required"].includes(status)) throw new Error("Stored Package receipt status is invalid");
  // SAFETY: the closed membership check immediately above proves the receipt union.
  return status as PackageProjectionReceiptV1["status"];
};
// SAFETY: these decoders consume only named columns selected from STRICT
// tables; each field is converted and constrained before it enters a domain row.
const revisionRow = (row: Record<string, SQLOutputValue>): RawRevision => ({ package_id: requiredText(row.package_id), revision: requiredPositiveInteger(row.revision), manifest_json: requiredText(row.manifest_json), root_sha256: requiredText(row.root_sha256), source_locator: requiredText(row.source_locator), license: requiredText(row.license) });
const installationRow = (row: Record<string, SQLOutputValue>): RawInstallation => ({ installation_id: requiredText(row.installation_id), package_id: requiredText(row.package_id), revision: requiredPositiveInteger(row.revision), generation: requiredPositiveInteger(row.generation), desired_state: desiredState(row.desired_state), lifecycle_state: lifecycleState(row.lifecycle_state), current_revision: row.current_revision === null ? null : requiredPositiveInteger(row.current_revision) });
const receiptRow = (row: Record<string, SQLOutputValue>): RawReceipt => ({ installation_id: requiredText(row.installation_id), package_id: requiredText(row.package_id), package_revision: requiredPositiveInteger(row.package_revision), installation_generation: requiredPositiveInteger(row.installation_generation), target_id: requiredText(row.target_id), contribution_id: requiredText(row.contribution_id), attachment_generation: requiredPositiveInteger(row.attachment_generation), status: receiptStatus(row.status), before_digest: requiredText(row.before_digest), after_digest: requiredText(row.after_digest), rollback_digest: requiredText(row.rollback_digest), receipt_digest: requiredText(row.receipt_digest) });

const revisionFrom = (raw: RawRevision): PackageRevisionRowV1 => {
  let manifest: PackageManifestV1;
  try {
    // SAFETY: this row is selected from the STRICT package_revisions table;
    // inserts accept only the PackageManifestV1 produced by the normalizer.
    manifest = JSON.parse(raw.manifest_json) as PackageManifestV1;
  } catch { throw new Error("Stored Package manifest is not valid JSON"); }
  return { packageId: raw.package_id, revision: raw.revision, manifest, rootSha256: raw.root_sha256, sourceLocator: raw.source_locator, license: raw.license };
};
const installationFrom = (raw: RawInstallation): PackageInstallationRowV1 => ({ installationId: raw.installation_id, packageId: raw.package_id, revision: raw.revision, generation: raw.generation, desiredState: raw.desired_state, lifecycleState: raw.lifecycle_state, currentRevision: raw.current_revision ?? undefined });
const receiptFrom = (raw: RawReceipt): PackageProjectionReceiptV1 => ({ packageId: raw.package_id, packageRevision: raw.package_revision, installationGeneration: raw.installation_generation, installationId: raw.installation_id, attachmentId: raw.target_id, attachmentGeneration: raw.attachment_generation, contributionId: raw.contribution_id, beforeDigest: raw.before_digest, afterDigest: raw.after_digest, rollbackDigest: raw.rollback_digest, status: raw.status, receiptDigest: raw.receipt_digest });

export const nextPackageRevision = (db: DatabaseSync, packageId: string): number => {
  // SAFETY: the aggregate query has one nullable integer column by SQLite contract.
  const raw: { highest?: number | null } | undefined = db.prepare("SELECT MAX(revision) AS highest FROM package_revisions WHERE package_id = ?").get(packageId);
  return Number(raw?.highest ?? 0) + 1;
};
export const nextPackageInstallationGeneration = (db: DatabaseSync, packageId: string): number => {
  // SAFETY: the aggregate query has one nullable integer column by SQLite contract.
  const raw: { highest?: number | null } | undefined = db.prepare("SELECT MAX(generation) AS highest FROM package_installations WHERE package_id = ?").get(packageId);
  return Number(raw?.highest ?? 0) + 1;
};

export const insertPackageRevision = (db: DatabaseSync, row: PackageRevisionRowV1, at: string): void => {
  db.prepare("INSERT INTO package_revisions (package_id, revision, manifest_json, root_sha256, source_locator, license, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(row.packageId, row.revision, JSON.stringify(row.manifest), row.rootSha256, row.sourceLocator, row.license, at);
};
export const insertPackageRevisionFiles = (db: DatabaseSync, packageId: string, revision: number, files: readonly PackageRevisionFileV1[], at: string): void => {
  const statement = db.prepare("INSERT INTO package_revision_files (package_id, revision, contribution_id, path, bytes, sha256, size, executable, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  for (const file of files) statement.run(packageId, revision, file.contributionId, file.path, file.bytes, file.sha256, file.size, file.executable ? 1 : 0, at);
};
export const listPackageRevisionFiles = (db: DatabaseSync, packageId: string, revision: number, contributionId?: string): readonly PackageRevisionFileV1[] => {
  // SAFETY: SQLite returns named columns from this STRICT table; the assertion only describes that fixed row shape.
  const rows = (contributionId === undefined
    ? db.prepare("SELECT contribution_id, path, bytes, sha256, size, executable FROM package_revision_files WHERE package_id = ? AND revision = ? ORDER BY contribution_id, path").all(packageId, revision)
    : db.prepare("SELECT contribution_id, path, bytes, sha256, size, executable FROM package_revision_files WHERE package_id = ? AND revision = ? AND contribution_id = ? ORDER BY path").all(packageId, revision, contributionId)) as Array<Record<string, SQLOutputValue>>;
  // SAFETY: the BLOB column is Uint8Array-compatible; hash and size are checked by the projection before use.
  return rows.map((row) => ({ contributionId: requiredText(row.contribution_id), path: requiredText(row.path), bytes: Buffer.from(row.bytes as Uint8Array), sha256: requiredText(row.sha256), size: Number(row.size), executable: storedBoolean(row.executable) }));
};
export const findPackageRevision = (db: DatabaseSync, packageId: string, revision: number): PackageRevisionRowV1 | undefined => {
  // SAFETY: the selected columns are the named RawRevision domain row and the
  // table is STRICT; no arbitrary dictionary is accepted at this boundary.
  const raw = db.prepare("SELECT package_id, revision, manifest_json, root_sha256, source_locator, license FROM package_revisions WHERE package_id = ? AND revision = ?").get(packageId, revision);
  const domain = raw === undefined ? undefined : revisionRow(raw);
  return domain === undefined ? undefined : revisionFrom(domain);
};

export const stagePackageInstallation = (db: DatabaseSync, row: Omit<PackageInstallationRowV1, "lifecycleState" | "currentRevision">, at: string): void => {
  db.prepare("INSERT INTO package_installations (installation_id, package_id, revision, generation, desired_state, lifecycle_state, current_revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'staged', NULL, ?, ?)").run(row.installationId, row.packageId, row.revision, row.generation, row.desiredState, at, at);
};
export const findPackageInstallation = (db: DatabaseSync, installationId: string): PackageInstallationRowV1 | undefined => {
  // SAFETY: the selected columns are the named RawInstallation domain row
  // returned by the STRICT package_installations schema.
  const raw = db.prepare("SELECT installation_id, package_id, revision, generation, desired_state, lifecycle_state, current_revision FROM package_installations WHERE installation_id = ?").get(installationId);
  const domain = raw === undefined ? undefined : installationRow(raw);
  return domain === undefined ? undefined : installationFrom(domain);
};
export const listPackageInstallations = (db: DatabaseSync): readonly PackageInstallationRowV1[] => {
  // SAFETY: the selected columns are the named RawInstallation domain rows
  // returned by the STRICT package_installations schema.
  const rows = db.prepare("SELECT installation_id, package_id, revision, generation, desired_state, lifecycle_state, current_revision FROM package_installations ORDER BY created_at, installation_id").all();
  return rows.map((row) => installationFrom(installationRow(row)));
};

export const setPackageInstallationState = (db: DatabaseSync, installationId: string, state: PackageInstallationStateV1, currentRevision: number | undefined, at: string): void => {
  db.prepare("UPDATE package_installations SET lifecycle_state = ?, current_revision = ?, updated_at = ? WHERE installation_id = ?").run(state, currentRevision ?? null, at, installationId);
};

/** Remove only a fully disabled Package after its managed projections are gone. */
export const deleteDisabledPackage = (db: DatabaseSync, installationId: string, packageId: string): boolean => {
  const deleted = db.prepare("DELETE FROM package_installations WHERE installation_id = ? AND lifecycle_state = 'disabled'").run(installationId).changes;
  if (deleted !== 1) return false;
  const remaining = db.prepare("SELECT 1 FROM package_installations WHERE package_id = ? LIMIT 1").get(packageId);
  if (remaining === undefined) db.prepare("DELETE FROM package_revisions WHERE package_id = ?").run(packageId);
  return true;
};

/** Keep the old revision while native targets switch to a staged new revision. */
export const markPackageInstallationUpdating = (db: DatabaseSync, installationId: string, at: string): void => {
  db.prepare("UPDATE package_installations SET lifecycle_state = 'updating', updated_at = ? WHERE installation_id = ?").run(at, installationId);
};

/** Roll an updating installation back to the revision recorded before the switch. */
export const settlePackageInstallationRollback = (db: DatabaseSync, installationId: string, state: "enabled" | "disabled", at: string): void => {
  db.prepare("UPDATE package_installations SET revision = current_revision, current_revision = NULL, lifecycle_state = ?, updated_at = ? WHERE installation_id = ? AND current_revision IS NOT NULL").run(state, at, installationId);
};

/** Stage a state transition without creating a second visible installation row. */
export const stagePackageInstallationTransition = (db: DatabaseSync, installationId: string, generation: number, desiredState: PackageDesiredStateV1, at: string, nextRevision?: number): void => {
  if (nextRevision === undefined) {
    db.prepare("UPDATE package_installations SET generation = ?, desired_state = ?, lifecycle_state = 'staged', current_revision = NULL, updated_at = ? WHERE installation_id = ?").run(generation, desiredState, at, installationId);
    return;
  }
  // Capture the old current revision before replacing the selected revision;
  // this is the durable old-to-new anchor for an updating generation.
  db.prepare("UPDATE package_installations SET current_revision = revision, revision = ?, generation = ?, desired_state = ?, lifecycle_state = 'staged', updated_at = ? WHERE installation_id = ?").run(nextRevision, generation, desiredState, at, installationId);
};

export const stagePackageProjectionReceipt = (db: DatabaseSync, receipt: Omit<PackageProjectionReceiptV1, "status" | "receiptDigest">, at: string): void => {
  const digest = "0".repeat(64);
  db.prepare("INSERT INTO package_projection_receipts (installation_id, package_id, package_revision, installation_generation, target_id, contribution_id, attachment_generation, status, before_digest, after_digest, rollback_digest, receipt_digest, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'staged', ?, ?, ?, ?, ?) ON CONFLICT (installation_id, target_id, contribution_id) DO UPDATE SET package_id = excluded.package_id, package_revision = excluded.package_revision, installation_generation = excluded.installation_generation, attachment_generation = excluded.attachment_generation, status = 'staged', before_digest = excluded.before_digest, after_digest = excluded.after_digest, rollback_digest = excluded.rollback_digest, receipt_digest = excluded.receipt_digest, updated_at = excluded.updated_at").run(receipt.installationId, receipt.packageId, receipt.packageRevision, receipt.installationGeneration, receipt.attachmentId, receipt.contributionId, receipt.attachmentGeneration, receipt.beforeDigest, receipt.afterDigest, receipt.rollbackDigest, digest, at);
};
export const settlePackageProjectionReceipt = (db: DatabaseSync, receipt: Pick<PackageProjectionReceiptV1, "installationId" | "attachmentId" | "contributionId" | "status" | "receiptDigest">, at: string, recovery = false): void => {
  if (receipt.status === "staged") throw new Error("a projection receipt must settle to a terminal state");
  const changes = db.prepare(`UPDATE package_projection_receipts SET status = ?, receipt_digest = ?, updated_at = ? WHERE installation_id = ? AND target_id = ? AND contribution_id = ? AND status ${recovery ? "IN ('staged', 'applied', 'removed', 'recovery_required')" : "= 'staged'"}`).run(receipt.status, receipt.receiptDigest, at, receipt.installationId, receipt.attachmentId, receipt.contributionId).changes;
  if (changes !== 1) throw new Error("Package projection receipt was not in the staged state");
};
export const upsertPackageProjectionIntent = (db: DatabaseSync, intent: PackageProjectionIntentV1, at: string): void => {
  db.prepare("INSERT INTO package_projection_intents (installation_id, package_id, package_revision, installation_generation, target_id, contribution_id, ownership_marker, desired_state, expected_digest, inspection_state, canonical_target_json, effect_identity, preimage_digest, preimage_state, desired_digest, rollback_reference, rollback_artifact_json, consumer_generations_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (installation_id, target_id, contribution_id) DO UPDATE SET package_id = excluded.package_id, package_revision = excluded.package_revision, installation_generation = excluded.installation_generation, ownership_marker = excluded.ownership_marker, desired_state = excluded.desired_state, expected_digest = excluded.expected_digest, inspection_state = excluded.inspection_state, canonical_target_json = excluded.canonical_target_json, effect_identity = excluded.effect_identity, preimage_digest = excluded.preimage_digest, preimage_state = excluded.preimage_state, desired_digest = excluded.desired_digest, rollback_reference = excluded.rollback_reference, rollback_artifact_json = excluded.rollback_artifact_json, consumer_generations_json = excluded.consumer_generations_json, updated_at = excluded.updated_at").run(intent.installationId, intent.packageId, intent.packageRevision, intent.installationGeneration, intent.targetId, intent.contributionId, intent.ownershipMarker, intent.desiredState, intent.expectedDigest, intent.inspectionState, JSON.stringify(intent.canonicalTarget), intent.effectIdentity, intent.preimageDigest, intent.preimageState, intent.desiredDigest, intent.rollbackReference, JSON.stringify(intent.rollbackArtifact), JSON.stringify(intent.consumerAttachmentGenerations), at);
};
export const updatePackageProjectionIntentInspection = (db: DatabaseSync, key: Pick<PackageProjectionIntentV1, "installationId" | "targetId" | "contributionId">, state: PackageProjectionInspectionStateV1, at: string): void => {
  const changes = db.prepare("UPDATE package_projection_intents SET inspection_state = ?, updated_at = ? WHERE installation_id = ? AND target_id = ? AND contribution_id = ?").run(state, at, key.installationId, key.targetId, key.contributionId).changes;
  if (changes !== 1) throw new Error("Package projection intent was not found");
};
export const listPackageProjectionIntents = (db: DatabaseSync, installationId: string): readonly PackageProjectionIntentV1[] => {
  // SAFETY: SQLite returns only named columns from the STRICT intent table.
  const rows = db.prepare("SELECT installation_id, package_id, package_revision, installation_generation, target_id, contribution_id, ownership_marker, desired_state, expected_digest, inspection_state, canonical_target_json, effect_identity, preimage_digest, preimage_state, desired_digest, rollback_reference, rollback_artifact_json, consumer_generations_json FROM package_projection_intents WHERE installation_id = ? ORDER BY target_id, contribution_id").all(installationId) as Array<Record<string, SQLOutputValue>>;
  return rows.map((row) => {
    const state = String(row.inspection_state);
    const desired = String(row.desired_state);
    if (desired !== "present" && desired !== "absent") throw new Error("Stored Package desired projection state is invalid");
    if (state !== "not_applied" && state !== "settled_exact" && state !== "conflict") throw new Error("Stored Package inspection state is invalid");
    const canonicalTarget = canonicalTargetFromStoredJson(requiredText(row.canonical_target_json));
    if (canonicalTarget === undefined) throw new Error("Stored Package canonical projection target is invalid");
    const preimageState = String(row.preimage_state);
    if (preimageState !== "absent" && preimageState !== "present") throw new Error("Stored Package preimage state is invalid");
    const consumers = consumersFromStoredJson(requiredText(row.consumer_generations_json));
    if (consumers === undefined) throw new Error("Stored Package projection consumers are invalid");
    const rollbackArtifact = rollbackArtifactFromStoredJson(requiredText(row.rollback_artifact_json));
    if (rollbackArtifact === undefined) throw new Error("Stored Package rollback artifact is invalid");
    const desiredState: "present" | "absent" = desired === "present" ? "present" : "absent";
    const inspectionState: PackageProjectionInspectionStateV1 = state === "not_applied" ? "not_applied" : state === "settled_exact" ? "settled_exact" : "conflict";
    const decodedPreimageState: "absent" | "present" = preimageState === "absent" ? "absent" : "present";
    return { installationId: requiredText(row.installation_id), packageId: requiredText(row.package_id), packageRevision: requiredPositiveInteger(row.package_revision), installationGeneration: requiredPositiveInteger(row.installation_generation), targetId: requiredText(row.target_id), contributionId: requiredText(row.contribution_id), ownershipMarker: requiredText(row.ownership_marker), desiredState, expectedDigest: requiredText(row.expected_digest), inspectionState, canonicalTarget, effectIdentity: requiredText(row.effect_identity), preimageDigest: requiredText(row.preimage_digest), preimageState: decodedPreimageState, desiredDigest: requiredText(row.desired_digest), rollbackReference: requiredText(row.rollback_reference), rollbackArtifact, consumerAttachmentGenerations: consumers };
  });
};
export const listPackageProjectionReceipts = (db: DatabaseSync, installationId: string): readonly PackageProjectionReceiptV1[] => {
  // SAFETY: the selected columns are the named RawReceipt domain rows from
  // the STRICT package_projection_receipts schema.
  const rows = db.prepare("SELECT installation_id, package_id, package_revision, installation_generation, target_id, contribution_id, attachment_generation, status, before_digest, after_digest, rollback_digest, receipt_digest FROM package_projection_receipts WHERE installation_id = ? ORDER BY target_id, contribution_id").all(installationId);
  return rows.map((row) => receiptFrom(receiptRow(row)));
};
