import { createHash } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { PackageDesiredStateV1, PackageManifestV1, PackageSummaryV1 } from "../../contracts/types.js";
import { projectionChanged } from "./projection-changes.js";
import type { CanonicalProjectionTargetV1, PackageProjectionReceiptV1, ProjectionRollbackArtifactV1 } from "../agents/package-projection.js";
import { decodePackageTrustGrant as decodePublicPackageTrustGrant, encodePackageTrustGrant, type PackageTrustGrantV1 as PublicPackageTrustGrantV1 } from "@enclavis/connect-sdk/contracts";

export type PackageInstallationStateV1 = PackageSummaryV1["lifecycleState"];

export interface PackageRevisionRowV1 {
  readonly packageId: string;
  readonly revision: number;
  readonly manifest: PackageManifestV1;
  readonly rootSha256: string;
  readonly sourceLocator: string;
  readonly license: string;
  /** C1 and transitional C2 revisions may be unbound; executable trust may not. */
  readonly rootArtifactId?: string;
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

/** Shared identity binding for a Package trust declaration. */
interface PackageTrustGrantIdentityV1 {
  readonly schema: "PackageTrustGrantV1";
  readonly packageId: string;
  readonly packageRevision: number;
  readonly rootArtifactId: string;
  readonly contentSha256: string;
  readonly dependencyLockSha256: string;
  readonly sbomSha256: string;
  readonly grantDigest: string;
  readonly entryPoint: string;
  readonly runtimeIdentity: string;
  readonly allowedHosts: readonly string[];
  readonly filesystemNeeds: { readonly readPaths: readonly string[]; readonly writePaths: readonly string[] };
  readonly storageNeeds: { readonly readPaths: readonly string[]; readonly writePaths: readonly string[] };
  readonly credentialFields: readonly string[];
  readonly oauthCallback?: { readonly path: string; readonly scopes: readonly string[] };
  readonly rawSecretFields: readonly string[];
  readonly mode: "trusted_local";
  readonly approvedAt: string;
}

/** Decoded persistence representation. SDK wire fields are mapped once at the storage boundary. */
export interface DecodedPackageTrustGrantV1 extends PackageTrustGrantIdentityV1 {}
/** Compatibility alias for existing owner-local callers; use the decoded name at boundaries. */
export type PackageTrustGrantV1 = DecodedPackageTrustGrantV1;

/** Exact SDK-derived executable authority, retaining the same immutable grant bindings. */
export interface PackageExecutableTrustGrantV1 extends PackageTrustGrantIdentityV1 {
  readonly integrationId: string;
  readonly manifestSha256: string;
  readonly admittedTreeSha256: string;
  readonly bundleSha256: string;
  readonly contractSha256: string;
  readonly compatibilitySha256: string;
  readonly oauthCallback?: { readonly path: string; readonly scopes: readonly string[] };
  readonly operations: readonly string[];
}
export type PackageTrustGrantRecordV1 = PackageTrustGrantV1 | PackageExecutableTrustGrantV1;

/**
 * The bounded executable-trust declaration owned by one installation. It is
 * deliberately not a second Package lifecycle or a historical audit ledger.
 */
export interface PackageInstallationTrustV1 {
  readonly grant: PackageTrustGrantRecordV1;
  readonly documentJson: string;
  readonly digest: string;
  readonly createdAt: string;
}
/** Trust captured for one in-flight update generation. */
export interface PackageInstallationPredecessorTrustV1 extends PackageInstallationTrustV1 {
  readonly updateGeneration: number;
}
export interface CanonicalPackageTrustDocumentV1 {
  readonly grant: PackageTrustGrantRecordV1;
  readonly documentJson: string;
  readonly digest: string;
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

interface RawRevision { package_id: string; revision: number; manifest_json: string; root_sha256: string; source_locator: string; license: string; root_artifact_id: string | null }
interface RawInstallationTrust { package_id: string; trust_package_revision: number; trust_root_artifact_id: string; trust_content_sha256: string; trust_document_json: string; trust_digest: string; trust_created_at: string }
interface RawPredecessorTrust extends RawInstallationTrust { installation_id: string; update_generation: number }
interface RawInstallation { installation_id: string; package_id: string; revision: number; generation: number; desired_state: PackageDesiredStateV1; lifecycle_state: PackageInstallationStateV1; current_revision: number | null }
interface RawReceipt { installation_id: string; package_id: string; package_revision: number; installation_generation: number; target_id: string; contribution_id: string; attachment_generation: number; status: PackageProjectionReceiptV1["status"]; before_digest: string; after_digest: string; rollback_digest: string; receipt_digest: string; canonical_target_id: string }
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
const revisionRow = (row: Record<string, SQLOutputValue>): RawRevision => ({ package_id: requiredText(row.package_id), revision: requiredPositiveInteger(row.revision), manifest_json: requiredText(row.manifest_json), root_sha256: requiredText(row.root_sha256), source_locator: requiredText(row.source_locator), license: requiredText(row.license), root_artifact_id: row.root_artifact_id === null ? null : requiredText(row.root_artifact_id) });
const installationRow = (row: Record<string, SQLOutputValue>): RawInstallation => ({ installation_id: requiredText(row.installation_id), package_id: requiredText(row.package_id), revision: requiredPositiveInteger(row.revision), generation: requiredPositiveInteger(row.generation), desired_state: desiredState(row.desired_state), lifecycle_state: lifecycleState(row.lifecycle_state), current_revision: row.current_revision === null ? null : requiredPositiveInteger(row.current_revision) });
const receiptRow = (row: Record<string, SQLOutputValue>): RawReceipt => ({ installation_id: requiredText(row.installation_id), package_id: requiredText(row.package_id), package_revision: requiredPositiveInteger(row.package_revision), installation_generation: requiredPositiveInteger(row.installation_generation), target_id: requiredText(row.target_id), contribution_id: requiredText(row.contribution_id), attachment_generation: requiredPositiveInteger(row.attachment_generation), status: receiptStatus(row.status), before_digest: requiredText(row.before_digest), after_digest: requiredText(row.after_digest), rollback_digest: requiredText(row.rollback_digest), receipt_digest: requiredText(row.receipt_digest), canonical_target_id: requiredText(row.canonical_target_id) });

const revisionFrom = (raw: RawRevision): PackageRevisionRowV1 => {
  let manifest: PackageManifestV1;
  try {
    // SAFETY: this row is selected from the STRICT package_revisions table;
    // inserts accept only the PackageManifestV1 produced by the normalizer.
    manifest = JSON.parse(raw.manifest_json) as PackageManifestV1;
  } catch { throw new Error("Stored Package manifest is not valid JSON"); }
  const revision: PackageRevisionRowV1 = { packageId: raw.package_id, revision: raw.revision, manifest, rootSha256: raw.root_sha256, sourceLocator: raw.source_locator, license: raw.license };
  if (raw.root_artifact_id === null) return revision;
  return { ...revision, rootArtifactId: raw.root_artifact_id };
};
const installationFrom = (raw: RawInstallation): PackageInstallationRowV1 => ({ installationId: raw.installation_id, packageId: raw.package_id, revision: raw.revision, generation: raw.generation, desiredState: raw.desired_state, lifecycleState: raw.lifecycle_state, currentRevision: raw.current_revision ?? undefined });
const receiptFrom = (raw: RawReceipt): PackageProjectionReceiptV1 => ({ packageId: raw.package_id, packageRevision: raw.package_revision, installationGeneration: raw.installation_generation, installationId: raw.installation_id, attachmentId: raw.target_id, attachmentGeneration: raw.attachment_generation, contributionId: raw.contribution_id, beforeDigest: raw.before_digest, afterDigest: raw.after_digest, rollbackDigest: raw.rollback_digest, status: raw.status, receiptDigest: raw.receipt_digest, canonicalTargetId: raw.canonical_target_id });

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
  db.prepare("INSERT INTO package_revisions (package_id, revision, manifest_json, root_sha256, source_locator, license, created_at, root_artifact_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(row.packageId, row.revision, JSON.stringify(row.manifest), row.rootSha256, row.sourceLocator, row.license, at, row.rootArtifactId ?? null);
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
  const raw = db.prepare("SELECT package_id, revision, manifest_json, root_sha256, source_locator, license, root_artifact_id FROM package_revisions WHERE package_id = ? AND revision = ?").get(packageId, revision) as Record<string, SQLOutputValue> | undefined;
  const domain = raw === undefined ? undefined : revisionRow(raw);
  return domain === undefined ? undefined : revisionFrom(domain);
};

const packageTrustDigest = (documentJson: string): string => createHash("sha256").update(documentJson).digest("hex");
const zeroDigest = "0".repeat(64);
const textArray = (value: readonly string[]): readonly string[] => [...value];
const sameTextArray = (left: readonly string[], right: readonly string[]): boolean => left.length === right.length && left.every((entry, index) => entry === right[index]);
const samePaths = (left: PackageTrustGrantIdentityV1["filesystemNeeds"], right: PackageTrustGrantIdentityV1["filesystemNeeds"]): boolean => sameTextArray(left.readPaths, right.readPaths) && sameTextArray(left.writePaths, right.writePaths);
const sameOAuthCallback = (left: PackageTrustGrantRecordV1["oauthCallback"], right: PackageTrustGrantRecordV1["oauthCallback"]): boolean => left === undefined ? right === undefined : right !== undefined && left.path === right.path && sameTextArray(left.scopes, right.scopes);
const runtimeFromIdentity = (identity: string): PublicPackageTrustGrantV1["runtime"] | undefined => {
  const split = identity.indexOf("@");
  if (split <= 0 || split === identity.length - 1) return undefined;
  const kind = identity.slice(0, split);
  return kind === "node" || kind === "binary" ? { kind, version: identity.slice(split + 1) } : undefined;
};
const publicGrantFromRecord = (grant: PackageTrustGrantRecordV1): PublicPackageTrustGrantV1 | undefined => {
  const runtime = runtimeFromIdentity(grant.runtimeIdentity);
  if (runtime === undefined) return undefined;
  const base = {
    schema: "PackageTrustGrantV1" as const, grant_digest: zeroDigest, package_id: grant.packageId, package_revision: String(grant.packageRevision),
    package_revision_digest: grant.contentSha256, dependency_lock_digest: grant.dependencyLockSha256, sbom_digest: grant.sbomSha256,
    entry_point: grant.entryPoint, runtime, allowed_hosts: textArray(grant.allowedHosts),
    filesystem: { read_paths: textArray(grant.filesystemNeeds.readPaths), write_paths: textArray(grant.filesystemNeeds.writePaths) },
    storage: { read_paths: textArray(grant.storageNeeds.readPaths), write_paths: textArray(grant.storageNeeds.writePaths) },
    credential_fields: textArray(grant.credentialFields), raw_secret_fields: textArray(grant.rawSecretFields), mode: "trusted_local" as const, approved_at: grant.approvedAt,
  } satisfies PublicPackageTrustGrantV1;
  const withCallback = grant.oauthCallback === undefined ? base : {
    ...base,
    oauth_callback: { path: grant.oauthCallback.path, scopes: textArray(grant.oauthCallback.scopes) },
  } satisfies PublicPackageTrustGrantV1;
  const withExecutable = "integrationId" in grant ? {
    ...withCallback,
    executable: { integration_id: grant.integrationId, manifest_digest: grant.manifestSha256, admitted_tree_digest: grant.admittedTreeSha256, bundle_digest: grant.bundleSha256, contract_digest: grant.contractSha256, compatibility_digest: grant.compatibilitySha256, operations: textArray(grant.operations) },
  } satisfies PublicPackageTrustGrantV1 : withCallback;
  const digest = packageTrustDigest(encodePackageTrustGrant({ ...withExecutable, grant_digest: zeroDigest }));
  return { ...withExecutable, grant_digest: digest };
};
/** Builds the one canonical public wire document persisted for an installation. */
export const canonicalPackageTrustDocument = (grant: PackageTrustGrantRecordV1): CanonicalPackageTrustDocumentV1 => {
  const publicGrant = publicGrantFromRecord(grant);
  if (publicGrant === undefined) throw new Error("Package trust grant has an invalid runtime identity");
  const documentJson = encodePackageTrustGrant(publicGrant);
  return { grant: internalFromPublicGrant(publicGrant, grant.rootArtifactId)!, documentJson, digest: packageTrustDigest(documentJson) };
};
const internalFromPublicGrant = (grant: PublicPackageTrustGrantV1, rootArtifactId: string): PackageTrustGrantRecordV1 | undefined => {
  const runtimeIdentity = `${grant.runtime.kind}@${grant.runtime.version}`;
  const base = {
    schema: "PackageTrustGrantV1" as const, packageId: grant.package_id, packageRevision: Number(grant.package_revision), rootArtifactId,
    contentSha256: grant.package_revision_digest, dependencyLockSha256: grant.dependency_lock_digest, sbomSha256: grant.sbom_digest, grantDigest: grant.grant_digest,
    entryPoint: grant.entry_point, runtimeIdentity, allowedHosts: textArray(grant.allowed_hosts),
    filesystemNeeds: { readPaths: textArray(grant.filesystem.read_paths), writePaths: textArray(grant.filesystem.write_paths) },
    storageNeeds: { readPaths: textArray(grant.storage.read_paths), writePaths: textArray(grant.storage.write_paths) }, credentialFields: textArray(grant.credential_fields),
    rawSecretFields: textArray(grant.raw_secret_fields), mode: "trusted_local" as const, approvedAt: grant.approved_at,
  } satisfies PackageTrustGrantIdentityV1;
  if (!Number.isSafeInteger(base.packageRevision) || base.packageRevision <= 0) return undefined;
  const withCallback = grant.oauth_callback === undefined ? base : {
    ...base,
    oauthCallback: { path: grant.oauth_callback.path, scopes: textArray(grant.oauth_callback.scopes) },
  } satisfies PackageTrustGrantIdentityV1;
  return grant.executable === undefined ? withCallback : {
    ...withCallback,
    integrationId: grant.executable.integration_id, manifestSha256: grant.executable.manifest_digest, admittedTreeSha256: grant.executable.admitted_tree_digest, bundleSha256: grant.executable.bundle_digest, contractSha256: grant.executable.contract_digest, compatibilitySha256: grant.executable.compatibility_digest, operations: textArray(grant.executable.operations),
  };
};
const decodePackageTrustDocument = (documentJson: string, rootArtifactId: string): PackageTrustGrantRecordV1 | undefined => {
  try {
    const grant = decodePublicPackageTrustGrant(documentJson);
    if (encodePackageTrustGrant(grant) !== documentJson || grant.grant_digest !== packageTrustDigest(encodePackageTrustGrant({ ...grant, grant_digest: zeroDigest }))) return undefined;
    return internalFromPublicGrant(grant, rootArtifactId);
  } catch { return undefined; }
};
const samePackageTrustGrant = (left: PackageTrustGrantRecordV1, right: PackageTrustGrantRecordV1): boolean => left.schema === right.schema && left.packageId === right.packageId && left.packageRevision === right.packageRevision && left.rootArtifactId === right.rootArtifactId && left.contentSha256 === right.contentSha256 && left.dependencyLockSha256 === right.dependencyLockSha256 && left.sbomSha256 === right.sbomSha256 && left.grantDigest === right.grantDigest && left.entryPoint === right.entryPoint && left.runtimeIdentity === right.runtimeIdentity && left.mode === right.mode && left.approvedAt === right.approvedAt && sameTextArray(left.allowedHosts, right.allowedHosts) && samePaths(left.filesystemNeeds, right.filesystemNeeds) && samePaths(left.storageNeeds, right.storageNeeds) && sameTextArray(left.credentialFields, right.credentialFields) && sameOAuthCallback(left.oauthCallback, right.oauthCallback) && sameTextArray(left.rawSecretFields, right.rawSecretFields) && ("integrationId" in left ? "integrationId" in right && left.integrationId === right.integrationId && left.manifestSha256 === right.manifestSha256 && left.admittedTreeSha256 === right.admittedTreeSha256 && left.bundleSha256 === right.bundleSha256 && left.contractSha256 === right.contractSha256 && left.compatibilitySha256 === right.compatibilitySha256 && sameTextArray(left.operations, right.operations) : !("integrationId" in right));
const installationTrustFrom = (raw: RawInstallationTrust): PackageInstallationTrustV1 | undefined => {
  const grant = decodePackageTrustDocument(raw.trust_document_json, raw.trust_root_artifact_id);
  if (grant === undefined || grant.packageId !== raw.package_id || grant.packageRevision !== raw.trust_package_revision || grant.rootArtifactId !== raw.trust_root_artifact_id || grant.contentSha256 !== raw.trust_content_sha256 || packageTrustDigest(raw.trust_document_json) !== raw.trust_digest) return undefined;
  return { grant, documentJson: raw.trust_document_json, digest: raw.trust_digest, createdAt: raw.trust_created_at };
};
const predecessorTrustFrom = (raw: RawPredecessorTrust): PackageInstallationPredecessorTrustV1 | undefined => {
  const updateGeneration = requiredPositiveInteger(raw.update_generation);
  const trust = installationTrustFrom(raw);
  return trust === undefined ? undefined : { ...trust, updateGeneration };
};

/**
 * Writes exactly one installation-owned trust declaration. The caller owns a
 * surrounding transaction when this participates in a larger Package change.
 * The single conditional update binds the declaration to the selected install,
 * immutable revision, root artifact and both content hashes at write time.
 */
export const bindPackageInstallationTrust = (db: DatabaseSync, installationId: string, trust: PackageInstallationTrustV1, at: string): boolean => {
  let expectedDocument: PublicPackageTrustGrantV1 | undefined;
  let documented: PackageTrustGrantRecordV1 | undefined;
  try {
    expectedDocument = publicGrantFromRecord(trust.grant);
    documented = expectedDocument === undefined ? undefined : decodePackageTrustDocument(trust.documentJson, trust.grant.rootArtifactId);
  } catch {
    // Legacy callers can supply an untyped fixture. Trust binding is a
    // predicate operation, so malformed authority is rejected as false before
    // persistence or uninstall can observe it.
    return false;
  }
  if (expectedDocument === undefined || documented === undefined || !samePackageTrustGrant(trust.grant, documented) || encodePackageTrustGrant(expectedDocument) !== trust.documentJson || packageTrustDigest(trust.documentJson) !== trust.digest) return false;
  return db.prepare(`UPDATE package_installations
    SET trust_document_json = ?, trust_digest = ?, trust_package_revision = ?, trust_root_artifact_id = ?, trust_content_sha256 = ?, trust_created_at = ?, updated_at = ?
    WHERE installation_id = ? AND package_id = ? AND revision = ?
      AND trust_digest IS NULL
      AND EXISTS (
        SELECT 1 FROM package_revisions AS revision
        JOIN artifacts AS artifact ON artifact.artifact_id = revision.root_artifact_id
        WHERE revision.package_id = package_installations.package_id
          AND revision.revision = package_installations.revision
          AND revision.revision = ?
          AND revision.root_artifact_id = ?
          AND revision.root_sha256 = ?
          AND artifact.sha256 = ?
          AND artifact.lifecycle_state = 'available'
      )`).run(
    trust.documentJson, trust.digest, trust.grant.packageRevision, trust.grant.rootArtifactId, trust.grant.contentSha256, trust.createdAt, at,
    installationId, trust.grant.packageId, trust.grant.packageRevision, trust.grant.packageRevision, trust.grant.rootArtifactId, trust.grant.contentSha256, trust.grant.contentSha256,
    ).changes === 1;
};

/** Returns trust only while its installation/revision/artifact identity still agrees. */
export const findPackageInstallationTrust = (db: DatabaseSync, installationId: string): PackageInstallationTrustV1 | undefined => {
  // SAFETY: this fixed SELECT names only non-null columns after the JOIN and
  // WHERE conditions prove an installation's complete trust identity.
  const row = db.prepare(`SELECT installation.package_id, installation.trust_package_revision, installation.trust_root_artifact_id, installation.trust_content_sha256, installation.trust_document_json, installation.trust_digest, installation.trust_created_at
    FROM package_installations AS installation
    JOIN package_revisions AS revision ON revision.package_id = installation.package_id AND revision.revision = installation.revision
    JOIN artifacts AS artifact ON artifact.artifact_id = revision.root_artifact_id
    WHERE installation.installation_id = ?
      AND installation.trust_package_revision = installation.revision
      AND installation.trust_root_artifact_id = revision.root_artifact_id
      AND installation.trust_content_sha256 = revision.root_sha256
      AND artifact.sha256 = revision.root_sha256
      AND artifact.lifecycle_state = 'available'`).get(installationId) as Record<string, SQLOutputValue> | undefined;
  if (row === undefined) return undefined;
  const trust = installationTrustFrom({
    package_id: requiredText(row.package_id), trust_package_revision: requiredPositiveInteger(row.trust_package_revision), trust_root_artifact_id: requiredText(row.trust_root_artifact_id), trust_content_sha256: requiredText(row.trust_content_sha256), trust_document_json: requiredText(row.trust_document_json), trust_digest: requiredText(row.trust_digest), trust_created_at: requiredText(row.trust_created_at),
  });
  return trust;
};

/**
 * Read only a predecessor that still belongs to the installation's current
 * update generation.  The joins make a stale row or substituted artifact
 * ineligible before it can reach a host or recovery operation.
 */
export const findPackageInstallationPredecessorTrust = (db: DatabaseSync, installationId: string, updateGeneration?: number): PackageInstallationPredecessorTrustV1 | undefined => {
  // SAFETY: this fixed SELECT names only the predecessor columns returned by
  // the STRICT table and its joins below prove the generation and artifact.
  const row = db.prepare(`SELECT predecessor.installation_id, predecessor.update_generation, predecessor.package_id, predecessor.package_revision, predecessor.trust_root_artifact_id, predecessor.trust_content_sha256, predecessor.trust_document_json, predecessor.trust_digest, predecessor.trust_created_at
    FROM package_installation_predecessor_trust AS predecessor
    JOIN package_installations AS installation ON installation.installation_id = predecessor.installation_id
    JOIN package_revisions AS revision ON revision.package_id = predecessor.package_id AND revision.revision = predecessor.package_revision
    JOIN artifacts AS artifact ON artifact.artifact_id = predecessor.trust_root_artifact_id
    WHERE predecessor.installation_id = ?
      AND (? IS NULL OR predecessor.update_generation = ?)
      AND installation.generation = predecessor.update_generation
      AND COALESCE(installation.current_revision, installation.revision) = predecessor.package_revision
      AND installation.package_id = predecessor.package_id
      AND revision.root_artifact_id = predecessor.trust_root_artifact_id
      AND revision.root_sha256 = predecessor.trust_content_sha256
      AND artifact.sha256 = predecessor.trust_content_sha256
      AND artifact.lifecycle_state = 'available'`).get(installationId, updateGeneration ?? null, updateGeneration ?? null) as Record<string, SQLOutputValue> | undefined;
  if (row === undefined) return undefined;
  return predecessorTrustFrom({
    installation_id: requiredText(row.installation_id), update_generation: requiredPositiveInteger(row.update_generation), package_id: requiredText(row.package_id), trust_package_revision: requiredPositiveInteger(row.package_revision), trust_root_artifact_id: requiredText(row.trust_root_artifact_id), trust_content_sha256: requiredText(row.trust_content_sha256), trust_document_json: requiredText(row.trust_document_json), trust_digest: requiredText(row.trust_digest), trust_created_at: requiredText(row.trust_created_at),
  });
};

export const stagePackageInstallation = (db: DatabaseSync, row: Omit<PackageInstallationRowV1, "lifecycleState" | "currentRevision">, at: string): void => {
  db.prepare("INSERT INTO package_installations (installation_id, package_id, revision, generation, desired_state, lifecycle_state, current_revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'staged', NULL, ?, ?)").run(row.installationId, row.packageId, row.revision, row.generation, row.desiredState, at, at);
  projectionChanged(db);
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

/** A rollback names the state it returned to as the desired one too, in the same write; other callers keep the stored desire. */
export const setPackageInstallationState = (db: DatabaseSync, installationId: string, state: PackageInstallationStateV1, currentRevision: number | undefined, at: string, desiredState?: PackageDesiredStateV1): void => {
  projectionChanged(db);
  if (state !== "disabled") {
    db.prepare("UPDATE package_installations SET lifecycle_state = ?, current_revision = ?, desired_state = COALESCE(?, desired_state), updated_at = ? WHERE installation_id = ?").run(state, currentRevision ?? null, desiredState ?? null, at, installationId);
    if (state === "enabled" || state === "uninstalled") db.prepare("DELETE FROM package_installation_predecessor_trust WHERE installation_id = ? AND update_generation = (SELECT generation FROM package_installations WHERE installation_id = ?)").run(installationId, installationId);
    return;
  }
  db.prepare("UPDATE package_installations SET lifecycle_state = 'disabled', current_revision = ?, desired_state = COALESCE(?, desired_state), trust_document_json = NULL, trust_digest = NULL, trust_package_revision = NULL, trust_root_artifact_id = NULL, trust_content_sha256 = NULL, trust_created_at = NULL, updated_at = ? WHERE installation_id = ?").run(currentRevision ?? null, desiredState ?? null, at, installationId);
  db.prepare("DELETE FROM package_installation_predecessor_trust WHERE installation_id = ? AND update_generation = (SELECT generation FROM package_installations WHERE installation_id = ?)").run(installationId, installationId);
};

/**
 * Caller owns the surrounding `BEGIN IMMEDIATE` transaction. An uninstall
 * deletes the installation-owned trust with its installation, then drops the
 * no-longer-referenced revisions/files. Unreferenced artifact rows are removed
 * here; the artifact content owner reconciles their byte paths.
 */
export const deleteDisabledPackage = (db: DatabaseSync, installationId: string, packageId: string): boolean => {
  // SAFETY: root_artifact_id is selected only under IS NOT NULL, yielding the
  // fixed artifact identity shape used by this transaction's cleanup query.
  const roots = db.prepare("SELECT DISTINCT root_artifact_id FROM package_revisions WHERE package_id = ? AND root_artifact_id IS NOT NULL").all(packageId) as Array<{ root_artifact_id: string }>;
  const deleted = db.prepare("DELETE FROM package_installations WHERE installation_id = ? AND lifecycle_state = 'disabled'").run(installationId).changes;
  if (deleted !== 1) return false;
  projectionChanged(db);
  const remaining = db.prepare("SELECT 1 FROM package_installations WHERE package_id = ? LIMIT 1").get(packageId);
  if (remaining !== undefined) return true;
  db.prepare("DELETE FROM package_revisions WHERE package_id = ?").run(packageId);
  const deleteUnreferencedArtifact = db.prepare(`DELETE FROM artifacts
    WHERE artifact_id = ?
      AND NOT EXISTS (SELECT 1 FROM artifacts AS descendant WHERE descendant.prior_artifact_id = artifacts.artifact_id)
      AND NOT EXISTS (SELECT 1 FROM invocations WHERE result_artifact_id = artifacts.artifact_id)
      AND NOT EXISTS (SELECT 1 FROM tool_catalogue WHERE app_artifact_id = artifacts.artifact_id)
      AND NOT EXISTS (SELECT 1 FROM package_revisions WHERE root_artifact_id = artifacts.artifact_id)
      AND NOT EXISTS (SELECT 1 FROM package_installations WHERE trust_root_artifact_id = artifacts.artifact_id)`);
  for (const root of roots) deleteUnreferencedArtifact.run(root.root_artifact_id);
  return true;
};

/** A first install that did not land leaves no row, revision or file behind, unless a copy of it is still in place. False when it stays. */
export const forgetRefusedInstall = (db: DatabaseSync, installationId: string, packageId: string, at: string): boolean => {
  if (listPackageProjectionInPlace(db, installationId).length > 0) return false;
  db.exec("BEGIN IMMEDIATE");
  try {
    setPackageInstallationState(db, installationId, "disabled", undefined, at);
    if (!deleteDisabledPackage(db, installationId, packageId)) throw new Error("Package refused install could not be removed");
    db.exec("COMMIT");
    return true;
  } catch { db.exec("ROLLBACK"); return false; }
};

/** Keep the old revision while native targets switch to a staged new revision. */
export const markPackageInstallationUpdating = (db: DatabaseSync, installationId: string, at: string): void => {
  db.prepare("UPDATE package_installations SET lifecycle_state = 'updating', updated_at = ? WHERE installation_id = ?").run(at, installationId);
  projectionChanged(db);
};

/** Roll an updating installation back to the revision recorded before the switch. */
export const settlePackageInstallationRollback = (db: DatabaseSync, installationId: string, state: "enabled" | "disabled", at: string, updateGeneration: number, desiredState: PackageDesiredStateV1 = state, targetChoice?: { readonly agentIds: readonly string[] | undefined }): void => {
  db.exec("BEGIN IMMEDIATE");
  try {
    // SAFETY: this fixed SELECT names only the installation identity columns;
    // generation and current_revision are checked again before the write.
    const installation = db.prepare("SELECT package_id, revision, generation, current_revision FROM package_installations WHERE installation_id = ? AND generation = ? AND current_revision IS NOT NULL").get(installationId, updateGeneration) as { package_id?: string; revision?: number; generation?: number; current_revision?: number } | undefined;
    if (installation?.package_id === undefined || installation.current_revision === undefined) throw new Error("Package predecessor generation is no longer recoverable");
    const predecessor = findPackageInstallationPredecessorTrust(db, installationId, updateGeneration);
    if (predecessor !== undefined && (predecessor.grant.packageId !== installation.package_id || predecessor.grant.packageRevision !== installation.current_revision)) throw new Error("Package predecessor trust identity is stale");
    const changed = state === "disabled"
      ? db.prepare("UPDATE package_installations SET revision = current_revision, current_revision = NULL, desired_state = ?, lifecycle_state = 'disabled', trust_document_json = NULL, trust_digest = NULL, trust_package_revision = NULL, trust_root_artifact_id = NULL, trust_content_sha256 = NULL, trust_created_at = NULL, updated_at = ? WHERE installation_id = ? AND generation = ? AND current_revision IS NOT NULL").run(desiredState, at, installationId, updateGeneration).changes
      : db.prepare("UPDATE package_installations SET revision = current_revision, current_revision = NULL, desired_state = ?, lifecycle_state = 'enabled', trust_document_json = NULL, trust_digest = NULL, trust_package_revision = NULL, trust_root_artifact_id = NULL, trust_content_sha256 = NULL, trust_created_at = NULL, updated_at = ? WHERE installation_id = ? AND generation = ? AND current_revision IS NOT NULL").run(desiredState, at, installationId, updateGeneration).changes;
    if (changed !== 1) throw new Error("Package predecessor installation changed during rollback");
    if (state === "enabled" && predecessor !== undefined) {
      const rebound = db.prepare("UPDATE package_installations SET trust_document_json = ?, trust_digest = ?, trust_package_revision = ?, trust_root_artifact_id = ?, trust_content_sha256 = ?, trust_created_at = ?, updated_at = ? WHERE installation_id = ? AND generation = ? AND revision = ? AND current_revision IS NULL AND trust_digest IS NULL").run(predecessor.documentJson, predecessor.digest, predecessor.grant.packageRevision, predecessor.grant.rootArtifactId, predecessor.grant.contentSha256, predecessor.createdAt, at, installationId, updateGeneration, predecessor.grant.packageRevision).changes;
      if (rebound !== 1) throw new Error("Package predecessor trust could not be rebound");
    }
    db.prepare("DELETE FROM package_installation_predecessor_trust WHERE installation_id = ? AND update_generation = ?").run(installationId, updateGeneration);
    if (targetChoice !== undefined) restorePackageTargetChoice(db, installationId, targetChoice.agentIds, at);
    db.exec("COMMIT");
    projectionChanged(db);
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
};

/**
 * Restore an executable predecessor after a host replacement failed before
 * any native projection was involved. Trust is cleared before the immutable
 * revision is restored, then rebound through the same identity checks as a
 * first approval. Child/filesystem effects remain outside this transaction.
 */
export const restorePackageInstallationTransition = (db: DatabaseSync, input: {
  readonly installationId: string;
  readonly packageId: string;
  readonly revision: number;
  readonly desiredState: PackageDesiredStateV1;
  readonly lifecycleState: "enabled" | "disabled";
  readonly updateGeneration: number;
}, at: string): void => {
  const installation = findPackageInstallation(db, input.installationId);
  if (installation?.packageId !== input.packageId || installation.currentRevision !== input.revision || installation.generation !== input.updateGeneration) throw new Error("Package predecessor installation was not found");
  if (input.lifecycleState === "enabled" && findPackageInstallationPredecessorTrust(db, input.installationId, input.updateGeneration) === undefined) throw new Error("Package predecessor trust is unavailable");
  settlePackageInstallationRollback(db, input.installationId, input.lifecycleState, at, input.updateGeneration, input.desiredState);
};

/** SQLite reads the row as it was before the update on the right of each assignment, so this keeps the state the staged change found. */
const keepPredecessorState = "predecessor_lifecycle_state = CASE WHEN lifecycle_state IN ('enabled', 'disabled', 'failed') THEN lifecycle_state END, predecessor_desired_state = desired_state,";

/**
 * Put back the state, wish and trust the row had before the change staged at
 * this generation, in one write. A row staged before the state was kept
 * returns undefined, so the caller falls back to reading the copies.
 */
export const restorePackageInstallationPredecessor = (db: DatabaseSync, installationId: string, generation: number, at: string): "enabled" | "disabled" | "failed" | undefined => {
  db.exec("BEGIN IMMEDIATE");
  try {
    // SAFETY: this fixed SELECT names only the revision and the two CHECKed predecessor columns.
    const row = db.prepare("SELECT revision, predecessor_lifecycle_state, predecessor_desired_state FROM package_installations WHERE installation_id = ? AND generation = ?").get(installationId, generation) as { revision?: number; predecessor_lifecycle_state?: string | null; predecessor_desired_state?: string | null } | undefined;
    const state = row?.predecessor_lifecycle_state;
    const desired = row?.predecessor_desired_state;
    if (row?.revision === undefined || (state !== "enabled" && state !== "disabled" && state !== "failed") || (desired !== "enabled" && desired !== "disabled")) {
      db.exec("ROLLBACK");
      return undefined;
    }
    const trust = state === "disabled" ? undefined : findPackageInstallationPredecessorTrust(db, installationId, generation);
    setPackageInstallationState(db, installationId, state, row.revision, at, desired);
    if (trust !== undefined && findPackageInstallationTrust(db, installationId) === undefined && !bindPackageInstallationTrust(db, installationId, trust, at)) throw new Error("Package predecessor trust could not be bound again");
    db.prepare("DELETE FROM package_installation_predecessor_trust WHERE installation_id = ? AND update_generation = ?").run(installationId, generation);
    db.exec("COMMIT");
    return state;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
};

/** The changes a Package row stages on top of an installation it already has. */
export type PackageStagedOperation = "update" | "retarget" | "set_targets" | "enable" | "disable" | "uninstall";
/** The change the row staged last, or undefined for a first install or a row staged before Connect kept it. */
export const findPackageStagedOperation = (db: DatabaseSync, installationId: string): PackageStagedOperation | undefined => {
  // SAFETY: the one selected column is CHECKed to the PackageStagedOperation values or NULL.
  const row = db.prepare("SELECT staged_operation FROM package_installations WHERE installation_id = ?").get(installationId) as { staged_operation?: PackageStagedOperation | null } | undefined;
  return row?.staged_operation ?? undefined;
};

/** Stage a state transition without creating a second visible installation row. */
export const stagePackageInstallationTransition = (db: DatabaseSync, installationId: string, generation: number, operation: PackageStagedOperation, desiredState: PackageDesiredStateV1, at: string, nextRevision?: number, predecessorTrust?: PackageInstallationTrustV1): void => {
  projectionChanged(db);
  if (nextRevision !== undefined) {
    const predecessor = findPackageInstallation(db, installationId);
    if (predecessor === undefined || (predecessor.currentRevision !== undefined && predecessor.currentRevision !== predecessor.revision)) throw new Error("Package update predecessor is not in a stable state");
  }
  const persistedTrust = findPackageInstallationTrust(db, installationId);
  if (predecessorTrust !== undefined) {
    if (persistedTrust === undefined || !samePackageTrustGrant(predecessorTrust.grant, persistedTrust.grant) || predecessorTrust.documentJson !== persistedTrust.documentJson || predecessorTrust.digest !== persistedTrust.digest || predecessorTrust.createdAt !== persistedTrust.createdAt) throw new Error("Package predecessor trust is not the installed trust");
  } else if (persistedTrust !== undefined) {
    throw new Error("Package executable predecessor trust is required");
  }
  // Insert before replacing the installation row: the database trigger can
  // then prove this snapshot is exactly the currently approved trust, not a
  // newly forged document supplied after the row was cleared.
  if (predecessorTrust !== undefined) db.prepare("INSERT INTO package_installation_predecessor_trust (installation_id, update_generation, package_id, package_revision, trust_document_json, trust_digest, trust_root_artifact_id, trust_content_sha256, trust_created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(installationId, generation, predecessorTrust.grant.packageId, predecessorTrust.grant.packageRevision, predecessorTrust.documentJson, predecessorTrust.digest, predecessorTrust.grant.rootArtifactId, predecessorTrust.grant.contentSha256, predecessorTrust.createdAt);
  if (nextRevision === undefined) {
    // A lifecycle retry must prove a fresh canonical trust declaration before
    // it can become eligible again. This clear and the following bind happen
    // in the caller's transaction, so no committed retry can expose a null or
    // substituted trust document.
    db.prepare(`UPDATE package_installations SET ${keepPredecessorState} generation = ?, staged_operation = ?, desired_state = ?, lifecycle_state = 'staged', current_revision = NULL, trust_document_json = NULL, trust_digest = NULL, trust_package_revision = NULL, trust_root_artifact_id = NULL, trust_content_sha256 = NULL, trust_created_at = NULL, updated_at = ? WHERE installation_id = ?`).run(generation, operation, desiredState, at, installationId);
    return;
  }
  // Capture the old current revision before replacing the selected revision;
  // this is the durable old-to-new anchor for an updating generation.
  const changed = db.prepare(`UPDATE package_installations SET ${keepPredecessorState} current_revision = revision, revision = ?, generation = ?, staged_operation = ?, desired_state = ?, lifecycle_state = 'staged', trust_document_json = NULL, trust_digest = NULL, trust_package_revision = NULL, trust_root_artifact_id = NULL, trust_content_sha256 = NULL, trust_created_at = NULL, updated_at = ? WHERE installation_id = ? AND generation < ?`).run(nextRevision, generation, operation, desiredState, at, installationId, generation).changes;
  if (changed !== 1) throw new Error("Package update predecessor changed during staging");
};

/** The folder key of a record whose effect named no folder, as the v71 migration stores it. */
const noFolder = "0".repeat(64);
export const stagePackageProjectionReceipt = (db: DatabaseSync, receipt: Omit<PackageProjectionReceiptV1, "status" | "receiptDigest">, at: string): void => {
  const digest = "0".repeat(64);
  db.prepare("INSERT INTO package_projection_receipts (installation_id, package_id, package_revision, installation_generation, target_id, contribution_id, attachment_generation, status, before_digest, after_digest, rollback_digest, receipt_digest, updated_at, canonical_target_id) VALUES (?, ?, ?, ?, ?, ?, ?, 'staged', ?, ?, ?, ?, ?, ?) ON CONFLICT (installation_id, target_id, contribution_id, canonical_target_id) DO UPDATE SET package_id = excluded.package_id, package_revision = excluded.package_revision, installation_generation = excluded.installation_generation, attachment_generation = excluded.attachment_generation, status = 'staged', before_digest = excluded.before_digest, after_digest = excluded.after_digest, rollback_digest = excluded.rollback_digest, receipt_digest = excluded.receipt_digest, updated_at = excluded.updated_at").run(receipt.installationId, receipt.packageId, receipt.packageRevision, receipt.installationGeneration, receipt.attachmentId, receipt.contributionId, receipt.attachmentGeneration, receipt.beforeDigest, receipt.afterDigest, receipt.rollbackDigest, digest, at, receipt.canonicalTargetId ?? noFolder);
  projectionChanged(db);
};
export const settlePackageProjectionReceipt = (db: DatabaseSync, receipt: Pick<PackageProjectionReceiptV1, "installationId" | "attachmentId" | "contributionId" | "canonicalTargetId" | "status" | "receiptDigest">, at: string, recovery = false): void => {
  if (receipt.status === "staged") throw new Error("a projection receipt must settle to a terminal state");
  const changes = db.prepare(`UPDATE package_projection_receipts SET status = ?, receipt_digest = ?, updated_at = ? WHERE installation_id = ? AND target_id = ? AND contribution_id = ? AND canonical_target_id = ? AND status ${recovery ? "IN ('staged', 'applied', 'removed', 'recovery_required')" : "= 'staged'"}`).run(receipt.status, receipt.receiptDigest, at, receipt.installationId, receipt.attachmentId, receipt.contributionId, receipt.canonicalTargetId ?? noFolder).changes;
  if (changes !== 1) throw new Error("Package projection receipt was not in the staged state");
  projectionChanged(db);
};
export const upsertPackageProjectionIntent = (db: DatabaseSync, intent: PackageProjectionIntentV1, at: string): void => {
  db.prepare("INSERT INTO package_projection_intents (installation_id, package_id, package_revision, installation_generation, target_id, contribution_id, ownership_marker, desired_state, expected_digest, inspection_state, canonical_target_json, effect_identity, preimage_digest, preimage_state, desired_digest, rollback_reference, rollback_artifact_json, consumer_generations_json, updated_at, canonical_target_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (installation_id, target_id, contribution_id, canonical_target_id) DO UPDATE SET package_id = excluded.package_id, package_revision = excluded.package_revision, installation_generation = excluded.installation_generation, ownership_marker = excluded.ownership_marker, desired_state = excluded.desired_state, expected_digest = excluded.expected_digest, inspection_state = excluded.inspection_state, canonical_target_json = excluded.canonical_target_json, effect_identity = excluded.effect_identity, preimage_digest = excluded.preimage_digest, preimage_state = excluded.preimage_state, desired_digest = excluded.desired_digest, rollback_reference = excluded.rollback_reference, rollback_artifact_json = excluded.rollback_artifact_json, consumer_generations_json = excluded.consumer_generations_json, updated_at = excluded.updated_at").run(intent.installationId, intent.packageId, intent.packageRevision, intent.installationGeneration, intent.targetId, intent.contributionId, intent.ownershipMarker, intent.desiredState, intent.expectedDigest, intent.inspectionState, JSON.stringify(intent.canonicalTarget), intent.effectIdentity, intent.preimageDigest, intent.preimageState, intent.desiredDigest, intent.rollbackReference, JSON.stringify(intent.rollbackArtifact), JSON.stringify(intent.consumerAttachmentGenerations), at, intent.canonicalTarget.canonicalTargetId);
  projectionChanged(db);
};
export const updatePackageProjectionIntentInspection = (db: DatabaseSync, key: Pick<PackageProjectionIntentV1, "installationId" | "targetId" | "contributionId"> & { readonly canonicalTargetId?: string }, state: PackageProjectionInspectionStateV1, at: string): void => {
  const where = [key.installationId, key.targetId, key.contributionId, key.canonicalTargetId ?? noFolder] as const;
  const current = db.prepare("SELECT inspection_state FROM package_projection_intents WHERE installation_id = ? AND target_id = ? AND contribution_id = ? AND canonical_target_id = ?").get(...where) as { inspection_state: string } | undefined;
  if (current === undefined) throw new Error("Package projection intent was not found");
  if (current.inspection_state === state) return;
  db.prepare("UPDATE package_projection_intents SET inspection_state = ?, updated_at = ? WHERE installation_id = ? AND target_id = ? AND contribution_id = ? AND canonical_target_id = ?").run(state, at, ...where);
  projectionChanged(db);
};
/** The harnesses an off Package goes back to when it is turned on. None recorded means every harness that can take it. */
export const findPackageTargetChoice = (db: DatabaseSync, installationId: string): readonly string[] | undefined => {
  const row = db.prepare("SELECT agent_ids_json FROM package_target_choices WHERE installation_id = ?").get(installationId) as { agent_ids_json: string } | undefined;
  if (row === undefined) return undefined;
  const agentIds: unknown = JSON.parse(row.agent_ids_json);
  if (!Array.isArray(agentIds) || !agentIds.every((agentId) => typeof agentId === "string")) throw new Error("Stored Package target choice is invalid");
  return agentIds;
};
/** Keeps the harnesses. An empty choice is kept too: every copy was let go, so turning the Package on writes none. */
export const recordPackageTargetChoice = (db: DatabaseSync, installationId: string, agentIds: readonly string[], at: string): void => {
  db.prepare("INSERT INTO package_target_choices (installation_id, agent_ids_json, updated_at) VALUES (?, ?, ?) ON CONFLICT (installation_id) DO UPDATE SET agent_ids_json = excluded.agent_ids_json, updated_at = excluded.updated_at").run(installationId, JSON.stringify([...new Set(agentIds)].sort()), at);
};
/** Puts back the choice a change found, and no choice when it found none. */
export const restorePackageTargetChoice = (db: DatabaseSync, installationId: string, agentIds: readonly string[] | undefined, at: string): void => {
  if (agentIds === undefined) db.prepare("DELETE FROM package_target_choices WHERE installation_id = ?").run(installationId);
  else recordPackageTargetChoice(db, installationId, agentIds, at);
};
/** Connect stops managing one copy: its intent and receipt go, and the folder is the owner's. */
export const deletePackageProjectionTarget = (db: DatabaseSync, key: { readonly installationId: string; readonly targetId: string; readonly contributionId: string; readonly canonicalTargetId: string }): void => {
  db.prepare("DELETE FROM package_projection_intents WHERE installation_id = ? AND target_id = ? AND contribution_id = ? AND canonical_target_id = ?").run(key.installationId, key.targetId, key.contributionId, key.canonicalTargetId);
  db.prepare("DELETE FROM package_projection_receipts WHERE installation_id = ? AND target_id = ? AND contribution_id = ? AND canonical_target_id = ?").run(key.installationId, key.targetId, key.contributionId, key.canonicalTargetId);
  projectionChanged(db);
};
export const listPackageProjectionIntents = (db: DatabaseSync, installationId: string): readonly PackageProjectionIntentV1[] => {
  // SAFETY: SQLite returns only named columns from the STRICT intent table.
  const rows = db.prepare("SELECT installation_id, package_id, package_revision, installation_generation, target_id, contribution_id, ownership_marker, desired_state, expected_digest, inspection_state, canonical_target_json, effect_identity, preimage_digest, preimage_state, desired_digest, rollback_reference, rollback_artifact_json, consumer_generations_json FROM package_projection_intents WHERE installation_id = ? ORDER BY target_id, contribution_id, canonical_target_id").all(installationId) as Array<Record<string, SQLOutputValue>>;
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
  const rows = db.prepare("SELECT installation_id, package_id, package_revision, installation_generation, target_id, contribution_id, attachment_generation, status, before_digest, after_digest, rollback_digest, receipt_digest, canonical_target_id FROM package_projection_receipts WHERE installation_id = ? ORDER BY target_id, contribution_id, canonical_target_id").all(installationId);
  return rows.map((row) => receiptFrom(receiptRow(row)));
};
/**
 * The receipts whose copy is on disk now. A settled rollback put back what was there before its
 * change, so its copy is in place only when one was there before. An intent's desired state alone
 * does not say this: a change that was rolled back leaves the state it asked for.
 */
export const listPackageProjectionInPlace = (db: DatabaseSync, installationId: string): readonly PackageProjectionReceiptV1[] => {
  const intents = listPackageProjectionIntents(db, installationId);
  return listPackageProjectionReceipts(db, installationId).filter((receipt) => receipt.status === "applied" || (receipt.status === "rolled_back" && intents.find((intent) => intent.targetId === receipt.attachmentId && intent.contributionId === receipt.contributionId && intent.canonicalTarget.canonicalTargetId === receipt.canonicalTargetId)?.preimageState === "present"));
};
