import type { CompatibilityManifestV1, ExecutableIntegrationEnvelopeV1, ExecutableIntegrationManifestV1, JsonV1, PackageTrustGrantV1, ProtocolNegotiationResultV1 } from "./types.js";
import type { CanonicalProjectionTargetV1, PackageContributionV1, PackageFragmentInspectionV1, PackageManifestV1, PackageProjectionTransitionV1, PackageRecoveryTransitionV1, PackageRetargetTransitionV1, ProjectionIntentV1, ProjectionOwnershipMarkerV1, SharedAgentManifestV1 } from "./c2.js";

const MAX_BYTES = 256 * 1024;
interface JsonObject { readonly [key: string]: JsonV1 | undefined }
type ContractInput = JsonV1 | JsonObject | ExecutableIntegrationManifestV1 | PackageTrustGrantV1 | ExecutableIntegrationEnvelopeV1 | CompatibilityManifestV1;
type C2Input = CanonicalProjectionTargetV1 | PackageContributionV1 | PackageFragmentInspectionV1 | PackageManifestV1 | PackageProjectionTransitionV1 | ProjectionIntentV1 | ProjectionOwnershipMarkerV1 | SharedAgentManifestV1 | JsonObject;
const isObject = (value: ContractInput | undefined): value is JsonObject => value !== undefined && value !== null && Object.prototype.toString.call(value) === "[object Object]" && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const isC2Object = (value: C2Input): value is JsonObject => Object.prototype.toString.call(value) === "[object Object]" && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const isString = (value: ContractInput | undefined, allowEmpty = false): value is string => Object.prototype.toString.call(value) === "[object String]" && Object(value) !== value && String(value).length <= 4096 && (allowEmpty || String(value).length > 0);
const isDigest = (value: ContractInput | undefined): value is string => isString(value) && /^[0-9a-f]{64}$/i.test(value);
const isInteger = (value: ContractInput | undefined): value is number => Object.prototype.toString.call(value) === "[object Number]" && Object(value) !== value && Number.isSafeInteger(Number(value));
const isDenseJsonArray = (value: readonly ContractInput[]): boolean => {
  for (let index = 0; index < value.length; index += 1) if (!(index in value) || !isJson(value[index])) return false;
  return true;
};
function isJson(value: ContractInput | undefined): boolean {
  return value === null || isString(value, true) || value === true || value === false || (Object.prototype.toString.call(value) === "[object Number]" && Object(value) !== value && Number.isFinite(Number(value))) || (Array.isArray(value) && isDenseJsonArray(value)) || (isObject(value) && Object.values(value).every(isJson));
}
const isStrings = (value: ContractInput | undefined, allowEmpty = false): value is readonly string[] => Array.isArray(value) && value.length <= 1024 && value.every((entry) => isString(entry, allowEmpty));
const isOrderedStrings = (value: ContractInput | undefined, valid: (entry: string) => boolean): value is readonly string[] => isStrings(value) && new Set(value).size === value.length && value.every((entry, index, entries) => valid(entry) && (index === 0 || entries[index - 1] < entry));
const isUniqueSubset = (value: ContractInput | undefined, allowed: readonly string[]): value is readonly string[] => isOrderedStrings(value, isString) && value.every((entry) => allowed.includes(entry));
const hasKeys = (value: JsonObject, required: readonly string[], optional: readonly string[] = []): boolean => { const keys = new Set([...required, ...optional]); return required.every((key) => key in value) && Object.keys(value).every((key) => keys.has(key)); };
const wireBytes = (value: string): number => new TextEncoder().encode(value).byteLength;
const canonicalize = (value: JsonV1): JsonV1 => Array.isArray(value) ? value.map(canonicalize) : isObject(value) ? Object.fromEntries(Object.keys(value).sort().map((key) => {
  // SAFETY: Object.keys(value) yields own keys, and JsonObject values are JSON values or undefined; validated contract objects never contain undefined fields.
  return [key, canonicalize(value[key] as JsonV1)];
})) : value;
const encode = (value: ContractInput | C2Input): string => {
  // SAFETY: Every caller validates the contract union before encoding; its runtime shape is a JsonV1 value.
  const output = JSON.stringify(canonicalize(value as JsonV1));
  if (output === undefined || wireBytes(output) > MAX_BYTES) throw new Error("Connect contract exceeds 256 KiB"); return output;
};
const decode = (input: string): ContractInput => { if (wireBytes(input) > MAX_BYTES) throw new Error("Connect contract exceeds 256 KiB"); try { return JSON.parse(input); } catch { throw new Error("Connect contract is not valid JSON"); } };
const runtime = (value: ContractInput | undefined): boolean => isObject(value) && hasKeys(value, ["kind", "version"]) && (value.kind === "node" || value.kind === "binary") && isString(value.version);
const isCanonicalHost = (value: string): boolean => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(value);
const isCanonicalPath = (value: string): boolean => value.startsWith("/") && (value === "/" || !value.endsWith("/")) && !value.includes("//") && !value.includes("/./") && !value.includes("/../") && !value.endsWith("/.") && !value.endsWith("/..");
const isCanonicalRelativePath = (value: ContractInput | undefined): value is string => isString(value) && value.length > 0 && !value.startsWith("/") && !value.includes("\\") && !value.includes("//") && !value.includes("/./") && !value.includes("/../") && !value.startsWith("../") && value !== "." && value !== "..";
const isCanonicalTimestamp = (value: ContractInput | undefined): value is string => {
  if (!isString(value) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  try { return new Date(value).toISOString() === value; } catch { return false; }
};
const expiresAfterIssue = (issuedAt: ContractInput | undefined, expiresAt: ContractInput | undefined): boolean => isCanonicalTimestamp(issuedAt) && isCanonicalTimestamp(expiresAt) && Date.parse(expiresAt) > Date.parse(issuedAt) && Date.parse(expiresAt) - Date.parse(issuedAt) <= 86_400_000;
const isCanonicalUrl = (value: ContractInput | undefined): value is string => {
  if (!isString(value)) return false;
  try { const url = new URL(value); return url.protocol === "https:" && url.username === "" && url.password === "" && url.hash === "" && url.href === value; } catch { return false; }
};
const filesystem = (value: ContractInput | undefined): boolean => isObject(value) && hasKeys(value, ["read_paths", "write_paths"]) && isOrderedStrings(value.read_paths, isCanonicalPath) && isOrderedStrings(value.write_paths, isCanonicalPath);
const storage = (value: ContractInput | undefined): boolean => isObject(value) && hasKeys(value, ["read_paths", "write_paths"]) && isOrderedStrings(value.read_paths, isCanonicalPath) && isOrderedStrings(value.write_paths, isCanonicalPath);
const oauth = (value: ContractInput | undefined): boolean => isObject(value) && hasKeys(value, ["path", "scopes"]) && isString(value.path) && isCanonicalPath(value.path) && isOrderedStrings(value.scopes, isString);
interface AdmittedFileV1 extends JsonObject { readonly path: string; readonly sha256: string }
const isAdmittedFile = (value: ContractInput | undefined): value is AdmittedFileV1 => isObject(value) && hasKeys(value, ["path", "sha256"]) && isCanonicalRelativePath(value.path) && isDigest(value.sha256);
const isAdmittedFileInventory = (value: ContractInput | undefined, entryPoint: string): boolean => {
  if (!Array.isArray(value) || value.length === 0) return false;
  let previousPath = "";
  let containsEntryPoint = false;
  for (const entry of value) {
    if (!isAdmittedFile(entry) || (previousPath !== "" && previousPath >= entry.path)) return false;
    previousPath = entry.path;
    containsEntryPoint ||= entry.path === entryPoint;
  }
  return containsEntryPoint;
};
/* A field the package declares plain cannot also be one it asks for raw. */
const notRaw = (fields: readonly string[], raw: readonly string[]): readonly string[] => fields.filter((field) => !raw.includes(field));
const manifestKeys = ["schema", "protocol_version", "integration_id", "revision", "package_revision_digest", "dependency_lock_digest", "sbom_digest", "contract_digest", "compatibility_digest", "admitted_files", "entry_point", "runtime", "allowed_hosts", "filesystem", "storage", "credential_fields", "raw_secret_fields", "operations"] as const;
export const isExecutableIntegrationManifest = (value: ExecutableIntegrationManifestV1 | JsonObject): value is ExecutableIntegrationManifestV1 => isObject(value) && hasKeys(value, manifestKeys, ["oauth_callback", "plain_fields"]) && value.schema === "ExecutableIntegrationManifestV1" && value.protocol_version === "1.0" && isString(value.integration_id) && isString(value.revision) && isDigest(value.package_revision_digest) && isDigest(value.dependency_lock_digest) && isDigest(value.sbom_digest) && isDigest(value.contract_digest) && isDigest(value.compatibility_digest) && isCanonicalRelativePath(value.entry_point) && isAdmittedFileInventory(value.admitted_files, value.entry_point) && runtime(value.runtime) && filesystem(value.filesystem) && storage(value.storage) && isOrderedStrings(value.allowed_hosts, isCanonicalHost) && isOrderedStrings(value.credential_fields, isString) && isUniqueSubset(value.raw_secret_fields, value.credential_fields) && (value.plain_fields === undefined || isUniqueSubset(value.plain_fields, notRaw(value.credential_fields, value.raw_secret_fields))) && isOrderedStrings(value.operations, isString) && value.operations.length > 0 && (value.oauth_callback === undefined || oauth(value.oauth_callback)) && isJson(value);
export const encodeExecutableIntegrationManifest = (value: ExecutableIntegrationManifestV1): string => { if (!isExecutableIntegrationManifest(value)) throw new Error("Invalid ExecutableIntegrationManifestV1"); return encode(value); };
export const decodeExecutableIntegrationManifest = (input: string): ExecutableIntegrationManifestV1 => { const value = decode(input); if (!isObject(value) || !isExecutableIntegrationManifest(value)) throw new Error("Invalid ExecutableIntegrationManifestV1"); return value; };
const executableGrant = (value: ContractInput | undefined): boolean => isObject(value) && hasKeys(value, ["integration_id", "manifest_digest", "admitted_tree_digest", "bundle_digest", "contract_digest", "compatibility_digest", "operations"]) && isString(value.integration_id) && isDigest(value.manifest_digest) && isDigest(value.admitted_tree_digest) && isDigest(value.bundle_digest) && isDigest(value.contract_digest) && isDigest(value.compatibility_digest) && isOrderedStrings(value.operations, isString) && value.operations.length > 0;
const grantKeys = ["schema", "grant_digest", "package_id", "package_revision", "package_revision_digest", "dependency_lock_digest", "sbom_digest", "entry_point", "runtime", "allowed_hosts", "filesystem", "storage", "credential_fields", "raw_secret_fields", "mode", "approved_at"] as const;
export const isPackageTrustGrant = (value: PackageTrustGrantV1 | JsonObject): value is PackageTrustGrantV1 => isObject(value) && hasKeys(value, grantKeys, ["oauth_callback", "executable"]) && value.schema === "PackageTrustGrantV1" && isDigest(value.grant_digest) && isString(value.package_id) && isString(value.package_revision) && isDigest(value.package_revision_digest) && isDigest(value.dependency_lock_digest) && isDigest(value.sbom_digest) && isCanonicalRelativePath(value.entry_point) && runtime(value.runtime) && filesystem(value.filesystem) && storage(value.storage) && isOrderedStrings(value.allowed_hosts, isCanonicalHost) && isOrderedStrings(value.credential_fields, isString) && isUniqueSubset(value.raw_secret_fields, value.credential_fields) && value.mode === "trusted_local" && isCanonicalTimestamp(value.approved_at) && (value.oauth_callback === undefined || oauth(value.oauth_callback)) && (value.executable === undefined || executableGrant(value.executable)) && isJson(value);
export const encodePackageTrustGrant = (value: PackageTrustGrantV1): string => { if (!isPackageTrustGrant(value)) throw new Error("Invalid PackageTrustGrantV1"); return encode(value); };
export const decodePackageTrustGrant = (input: string): PackageTrustGrantV1 => { const value = decode(input); if (!isObject(value) || !isPackageTrustGrant(value)) throw new Error("Invalid PackageTrustGrantV1"); return value; };
const contributionKinds = ["connection_recipe", "engine_extension", "executable_integration", "skill"] as const;
const connectionProtocols = ["mcp", "openapi", "graphql", "google_discovery", "website", "custom_manifest"] as const;
const recoveryChoices = ["complete_original_generation", "rollback_original_generation", "release_ownership"] as const;

const isNonNegativeInteger = (value: ContractInput | undefined): value is number => isInteger(value) && value >= 0;
const isBoolean = (value: ContractInput | undefined): value is boolean => value === true || value === false;
const isOneOf = (value: ContractInput | undefined, choices: readonly string[]): boolean => isString(value) && choices.includes(value);
const objectArray = (value: ContractInput | undefined): readonly JsonObject[] | undefined => Array.isArray(value) && value.every(isObject) ? value : undefined;
const isSortedUniqueBy = (value: ContractInput | undefined, select: (entry: JsonObject) => ContractInput | undefined, valid: (entry: JsonObject) => boolean, allowEmpty = false): boolean => {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) return false;
  let previous = "";
  for (const entry of value) {
    if (!isObject(entry) || !valid(entry)) return false;
    const key = select(entry);
    if (!isString(key)) return false;
    if (previous !== "" && previous >= key) return false;
    previous = key;
  }
  return true;
};

const isPackageFile = (value: JsonObject): boolean => hasKeys(value, ["path", "sha256", "size", "executable"], ["sourcePath"])
  && isCanonicalRelativePath(value.path)
  && isDigest(value.sha256)
  && isNonNegativeInteger(value.size)
  && isBoolean(value.executable)
  && (value.sourcePath === undefined || isCanonicalRelativePath(value.sourcePath));

const contributionFiles = (value: ContractInput | undefined): boolean => isSortedUniqueBy(value, (file) => file.path, isPackageFile);

const isSkillContribution = (value: JsonObject): boolean => hasKeys(value, ["kind", "contributionId", "name", "description", "files"])
  && value.kind === "skill"
  && isString(value.contributionId)
  && isString(value.name)
  && isString(value.description)
  && contributionFiles(value.files);

const isConnectionRecipeContribution = (value: JsonObject): boolean => hasKeys(value, ["kind", "contributionId", "label", "protocol", "source"], ["scopeHints"])
  && value.kind === "connection_recipe"
  && isString(value.contributionId)
  && isString(value.label)
  && isOneOf(value.protocol, connectionProtocols)
  && isCanonicalUrl(value.source)
  && (value.scopeHints === undefined || isOrderedStrings(value.scopeHints, isString));

const isEngineExtensionContribution = (value: JsonObject): boolean => hasKeys(value, ["kind", "contributionId", "agentId", "agentVersion", "files"])
  && value.kind === "engine_extension"
  && isString(value.contributionId)
  && isString(value.agentId)
  && isString(value.agentVersion)
  && contributionFiles(value.files);

const isExecutableIntegrationContribution = (value: JsonObject): boolean => hasKeys(value, ["kind", "contributionId", "integrationId", "manifestPath", "bundleDigest", "bundleTarballDigest"])
  && value.kind === "executable_integration"
  && isString(value.contributionId)
  && isString(value.integrationId)
  && isCanonicalRelativePath(value.manifestPath)
  && isDigest(value.bundleDigest)
  && isDigest(value.bundleTarballDigest);

export const isPackageContribution = (value: PackageContributionV1 | JsonObject): value is PackageContributionV1 => {
  if (!isC2Object(value)) return false;
  const contributionValid = isSkillContribution(value)
    || isConnectionRecipeContribution(value)
    || isEngineExtensionContribution(value)
    || isExecutableIntegrationContribution(value);
  return contributionValid && isJson(value);
};

export const encodePackageContribution = (value: PackageContributionV1): string => { if (!isPackageContribution(value)) throw new Error("Invalid PackageContributionV1"); return encode(value); };
export const decodePackageContribution = (input: string): PackageContributionV1 => { const value = decode(input); if (!isObject(value) || !isPackageContribution(value)) throw new Error("Invalid PackageContributionV1"); return value; };

const isContributionList = (value: ContractInput | undefined): boolean => isSortedUniqueBy(value, (contribution) => contribution.contributionId, isPackageContribution);

const isExecutableAuthority = (value: JsonObject): boolean => hasKeys(value, ["contributionId", "entryPoint", "runtime"])
  && isString(value.contributionId)
  && isCanonicalRelativePath(value.entryPoint)
  && (value.runtime === "node" || value.runtime === "binary");

const isExecutableAuthorityList = (value: ContractInput | undefined, contributions: readonly JsonObject[]): boolean => {
  if (!isSortedUniqueBy(value, (authority) => authority.contributionId, isExecutableAuthority, true)) return false;
  const authorities = objectArray(value);
  if (authorities === undefined) return false;
  const executableIds = contributions.flatMap((contribution) => isExecutableIntegrationContribution(contribution) ? [contribution.contributionId] : []);
  const authorityIds = authorities.flatMap((authority) => isString(authority.contributionId) ? [authority.contributionId] : []);
  return executableIds.length === authorityIds.length && executableIds.every((id, index) => id === authorityIds[index]);
};

export const isPackageManifest = (value: PackageManifestV1 | JsonObject): value is PackageManifestV1 => {
  if (!isC2Object(value) || !hasKeys(value, ["schema", "packageId", "revision", "source", "digest", "license", "contributions", "executableAuthority"])) return false;
  if (value.schema !== "PackageManifestV1" || !isString(value.packageId) || !isString(value.revision) || !isDigest(value.digest) || !isString(value.license)) return false;
  if (!isObject(value.source) || !hasKeys(value.source, ["uri", "digest"]) || !isCanonicalUrl(value.source.uri) || !isDigest(value.source.digest)) return false;
  if (!isContributionList(value.contributions)) return false;
  const contributions = objectArray(value.contributions);
  return contributions !== undefined && isExecutableAuthorityList(value.executableAuthority, contributions) && isJson(value);
};

export const encodePackageManifest = (value: PackageManifestV1): string => { if (!isPackageManifest(value)) throw new Error("Invalid PackageManifestV1"); return encode(value); };
export const decodePackageManifest = (input: string): PackageManifestV1 => { const value = decode(input); if (!isObject(value) || !isPackageManifest(value)) throw new Error("Invalid PackageManifestV1"); return value; };

export const isCanonicalProjectionTarget = (value: CanonicalProjectionTargetV1 | JsonObject): value is CanonicalProjectionTargetV1 => {
  if (!isC2Object(value) || !hasKeys(value, ["schema", "canonicalParentIdentity", "normalizedRelativePath", "filesystemCaseMode", "materializationMode", "managedObjectKind", "canonicalTargetId"])) return false;
  const canonical = value.schema === "CanonicalProjectionTargetV1"
    && isString(value.canonicalParentIdentity)
    && isCanonicalRelativePath(value.normalizedRelativePath)
    && (value.filesystemCaseMode === "sensitive" || value.filesystemCaseMode === "insensitive")
    && (value.materializationMode === "atomic_directory" || value.materializationMode === "atomic_file")
    && (value.managedObjectKind === "native_skill_directory" || value.managedObjectKind === "native_claude_plugin_directory")
    && isDigest(value.canonicalTargetId);
  return canonical && isJson(value);
};

export const encodeCanonicalProjectionTarget = (value: CanonicalProjectionTargetV1): string => { if (!isCanonicalProjectionTarget(value)) throw new Error("Invalid CanonicalProjectionTargetV1"); return encode(value); };
export const decodeCanonicalProjectionTarget = (input: string): CanonicalProjectionTargetV1 => { const value = decode(input); if (!isObject(value) || !isCanonicalProjectionTarget(value)) throw new Error("Invalid CanonicalProjectionTargetV1"); return value; };

const isLogicalConsumer = (value: JsonObject): boolean => hasKeys(value, ["attachmentId", "generation"])
  && isString(value.attachmentId)
  && isNonNegativeInteger(value.generation);

const isLogicalConsumers = (value: ContractInput | undefined): boolean => isSortedUniqueBy(value, (consumer) => consumer.attachmentId, isLogicalConsumer);

const isRollbackFile = (value: JsonObject): boolean => hasKeys(value, ["path", "artifactReference", "sha256", "size"], ["executable"])
  && isCanonicalRelativePath(value.path)
  && isDigest(value.artifactReference)
  && isDigest(value.sha256)
  && isNonNegativeInteger(value.size)
  && (value.executable === undefined || isBoolean(value.executable));

const isRollbackArtifact = (value: ContractInput | undefined, reference: ContractInput | undefined, preimageState: ContractInput | undefined): boolean => {
  if (!isObject(value) || !hasKeys(value, ["schema", "reference", "state", "files"])) return false;
  if (value.schema !== "ProjectionRollbackArtifactV1" || !isDigest(value.reference) || value.reference !== reference) return false;
  if ((value.state !== "absent" && value.state !== "present") || value.state !== preimageState) return false;
  if (!Array.isArray(value.files) || !isSortedUniqueBy(value.files, (file) => file.path, isRollbackFile, true)) return false;
  return value.state !== "absent" || value.files.length === 0;
};

const hasProjectionIdentity = (value: JsonObject): boolean => isDigest(value.effectIdentity)
  && isString(value.packageId)
  && isString(value.packageRevision)
  && isString(value.installationId)
  && isNonNegativeInteger(value.installationGeneration)
  && isString(value.contributionId);

export const isProjectionIntent = (value: ProjectionIntentV1 | JsonObject): value is ProjectionIntentV1 => {
  if (!isC2Object(value) || !hasKeys(value, ["schema", "effectIdentity", "packageId", "packageRevision", "installationId", "installationGeneration", "contributionId", "canonicalTarget", "preimageDigest", "preimageState", "desiredDigest", "rollbackReference", "rollbackArtifact", "stagedGeneration", "logicalConsumers"])) return false;
  const prepared = value.schema === "ProjectionIntentV1"
    && hasProjectionIdentity(value)
    && isObject(value.canonicalTarget)
    && isCanonicalProjectionTarget(value.canonicalTarget)
    && isDigest(value.preimageDigest)
    && (value.preimageState === "absent" || value.preimageState === "present")
    && isDigest(value.desiredDigest)
    && isDigest(value.rollbackReference)
    && isRollbackArtifact(value.rollbackArtifact, value.rollbackReference, value.preimageState)
    && isNonNegativeInteger(value.stagedGeneration)
    && isLogicalConsumers(value.logicalConsumers);
  return prepared && isJson(value);
};

export const encodeProjectionIntent = (value: ProjectionIntentV1): string => { if (!isProjectionIntent(value)) throw new Error("Invalid ProjectionIntentV1"); return encode(value); };
export const decodeProjectionIntent = (input: string): ProjectionIntentV1 => { const value = decode(input); if (!isObject(value) || !isProjectionIntent(value)) throw new Error("Invalid ProjectionIntentV1"); return value; };

export const isProjectionOwnershipMarker = (value: ProjectionOwnershipMarkerV1 | JsonObject): value is ProjectionOwnershipMarkerV1 => {
  if (!isC2Object(value) || !hasKeys(value, ["schema", "effectIdentity", "packageId", "packageRevision", "installationId", "installationGeneration", "contributionId", "canonicalTarget", "desiredDigest", "stagedGeneration", "logicalConsumers"])) return false;
  const complete = value.schema === "ProjectionOwnershipMarkerV1"
    && hasProjectionIdentity(value)
    && isObject(value.canonicalTarget)
    && isCanonicalProjectionTarget(value.canonicalTarget)
    && isDigest(value.desiredDigest)
    && isNonNegativeInteger(value.stagedGeneration)
    && isLogicalConsumers(value.logicalConsumers);
  return complete && isJson(value);
};

export const encodeProjectionOwnershipMarker = (value: ProjectionOwnershipMarkerV1): string => { if (!isProjectionOwnershipMarker(value)) throw new Error("Invalid ProjectionOwnershipMarkerV1"); return encode(value); };
export const decodeProjectionOwnershipMarker = (input: string): ProjectionOwnershipMarkerV1 => { const value = decode(input); if (!isObject(value) || !isProjectionOwnershipMarker(value)) throw new Error("Invalid ProjectionOwnershipMarkerV1"); return value; };

const isProjectionTransitionBase = (value: JsonObject): boolean => isString(value.packageId)
  && isString(value.packageRevision)
  && isString(value.installationId)
  && isNonNegativeInteger(value.installationGeneration)
  && isString(value.contributionId);

const isRetargetTransition = (value: JsonObject): boolean => hasKeys(value, ["kind", "packageId", "packageRevision", "installationId", "installationGeneration", "contributionId", "targetAttachmentId", "targetAttachmentGeneration", "canonicalTarget", "stagedGeneration", "logicalConsumers"])
  && value.kind === "retarget"
  && isProjectionTransitionBase(value)
  && isString(value.targetAttachmentId)
  && isNonNegativeInteger(value.targetAttachmentGeneration)
  && isObject(value.canonicalTarget)
  && isCanonicalProjectionTarget(value.canonicalTarget)
  && isNonNegativeInteger(value.stagedGeneration)
  && isLogicalConsumers(value.logicalConsumers);

const isRecoverTransition = (value: JsonObject): boolean => hasKeys(value, ["kind", "packageId", "packageRevision", "installationId", "installationGeneration", "contributionId", "choice"])
  && value.kind === "recover"
  && isProjectionTransitionBase(value)
  && isOneOf(value.choice, recoveryChoices);

export const isPackageProjectionTransition = (value: PackageProjectionTransitionV1 | JsonObject): value is PackageProjectionTransitionV1 => {
  if (!isC2Object(value)) return false;
  return (isRetargetTransition(value) || isRecoverTransition(value)) && isJson(value);
};

export const encodePackageProjectionTransition = (value: PackageProjectionTransitionV1): string => { if (!isPackageProjectionTransition(value)) throw new Error("Invalid PackageProjectionTransitionV1"); return encode(value); };
export const decodePackageProjectionTransition = (input: string): PackageProjectionTransitionV1 => { const value = decode(input); if (!isObject(value) || !isPackageProjectionTransition(value)) throw new Error("Invalid PackageProjectionTransitionV1"); return value; };
export const encodePackageRetargetTransition = (value: PackageRetargetTransitionV1): string => { if (!isPackageProjectionTransition(value)) throw new Error("Invalid PackageRetargetTransitionV1"); return encode(value); };
export const decodePackageRetargetTransition = (input: string): PackageRetargetTransitionV1 => { const value = decodePackageProjectionTransition(input); if (value.kind !== "retarget") throw new Error("Invalid PackageRetargetTransitionV1"); return value; };
export const encodePackageRecoveryTransition = (value: PackageRecoveryTransitionV1): string => { if (!isPackageProjectionTransition(value)) throw new Error("Invalid PackageRecoveryTransitionV1"); return encode(value); };
export const decodePackageRecoveryTransition = (input: string): PackageRecoveryTransitionV1 => { const value = decodePackageProjectionTransition(input); if (value.kind !== "recover") throw new Error("Invalid PackageRecoveryTransitionV1"); return value; };

const isSettledExactInspection = (value: JsonObject): boolean => hasKeys(value, ["schema", "status", "effectIdentity", "packageId", "packageRevision", "installationId", "installationGeneration", "contributionId", "desiredDigest"])
  && value.status === "settled_exact"
  && hasProjectionIdentity(value)
  && isDigest(value.desiredDigest);

const isConflictInspection = (value: JsonObject): boolean => hasKeys(value, ["schema", "status"], ["observedIdentity", "observedDigest"])
  && value.status === "conflict"
  && (value.observedIdentity === undefined || isDigest(value.observedIdentity))
  && (value.observedDigest === undefined || isDigest(value.observedDigest));

export const isPackageFragmentInspection = (value: PackageFragmentInspectionV1 | JsonObject): value is PackageFragmentInspectionV1 => {
  if (!isC2Object(value) || value.schema !== "PackageFragmentInspectionV1") return false;
  const inspection = (value.status === "not_applied" && hasKeys(value, ["schema", "status"]))
    || isSettledExactInspection(value)
    || isConflictInspection(value);
  return inspection && isJson(value);
};

export const encodePackageFragmentInspection = (value: PackageFragmentInspectionV1): string => { if (!isPackageFragmentInspection(value)) throw new Error("Invalid PackageFragmentInspectionV1"); return encode(value); };
export const decodePackageFragmentInspection = (input: string): PackageFragmentInspectionV1 => { const value = decode(input); if (!isObject(value) || !isPackageFragmentInspection(value)) throw new Error("Invalid PackageFragmentInspectionV1"); return value; };

const isSupportedContributionKinds = (value: ContractInput | undefined): boolean => isOrderedStrings(value, (kind) => isOneOf(kind, contributionKinds));

export const isSharedAgentManifest = (value: SharedAgentManifestV1 | JsonObject): value is SharedAgentManifestV1 => {
  if (!isC2Object(value) || !hasKeys(value, ["schema", "agentId", "agentVersion", "attachmentId", "attachmentGeneration", "supportedContributionKinds"])) return false;
  const shared = value.schema === "SharedAgentManifestV1"
    && isString(value.agentId)
    && isString(value.agentVersion)
    && isString(value.attachmentId)
    && isNonNegativeInteger(value.attachmentGeneration)
    && isSupportedContributionKinds(value.supportedContributionKinds);
  return shared && isJson(value);
};
export const encodeSharedAgentManifest = (value: SharedAgentManifestV1): string => { if (!isSharedAgentManifest(value)) throw new Error("Invalid SharedAgentManifestV1"); return encode(value); };
export const decodeSharedAgentManifest = (input: string): SharedAgentManifestV1 => { const value = decode(input); if (!isObject(value) || !isSharedAgentManifest(value)) throw new Error("Invalid SharedAgentManifestV1"); return value; };
const base = ["protocol_version", "host_session_id", "request_id"] as const;
const baseValid = (value: JsonObject): boolean => value.protocol_version === "1.0" && isString(value.host_session_id) && isString(value.request_id);
const isBody = (value: ContractInput | undefined): value is string => Object.prototype.toString.call(value) === "[object String]" && Object(value) !== value;
const isEgressHeaders = (value: ContractInput | undefined): boolean => Array.isArray(value) && value.length <= 256 && value.every((entry) => isObject(entry) && hasKeys(entry, ["name", "value"]) && isString(entry.name) && isString(entry.value, true));
const validEnvelope = (value: JsonObject): boolean => {
  if (!baseValid(value) || !isString(value.kind)) return false;
  switch (value.kind) {
    case "discover": case "health": return hasKeys(value, [...base, "kind"]);
    case "discovery": return hasKeys(value, [...base, "kind", "integration_id", "operations"]) && isString(value.integration_id) && Array.isArray(value.operations) && value.operations.length > 0 && value.operations.every((entry) => isObject(entry) && hasKeys(entry, ["name", "description", "input_schema"]) && isString(entry.name) && isString(entry.description) && isJson(entry.input_schema));
    case "authorization_assistance": return hasKeys(value, [...base, "kind", "connection_id", "connection_generation", "scopes"]) && isString(value.connection_id) && isInteger(value.connection_generation) && value.connection_generation > 0 && isStrings(value.scopes);
    case "authorization_assistance_result": return hasKeys(value, [...base, "kind", "authorization_url", "state_digest"]) && isCanonicalUrl(value.authorization_url) && isDigest(value.state_digest);
    case "credential_lease_request": return hasKeys(value, [...base, "kind", "child_process_identity_digest", "invocation_id", "package_revision_digest", "trust_grant_digest", "connection_id", "connection_generation", "requested_field_names", "purpose", "request_nonce", "requested_ttl_ms"]) && isDigest(value.child_process_identity_digest) && isString(value.invocation_id) && isDigest(value.package_revision_digest) && isDigest(value.trust_grant_digest) && isString(value.connection_id) && isInteger(value.connection_generation) && value.connection_generation > 0 && isOrderedStrings(value.requested_field_names, isString) && value.requested_field_names.length > 0 && isString(value.purpose) && isString(value.request_nonce) && isInteger(value.requested_ttl_ms) && value.requested_ttl_ms > 0 && value.requested_ttl_ms <= 86_400_000;
    case "credential_lease_grant": return hasKeys(value, [...base, "kind", "request_digest", "lease_id", "child_process_identity_digest", "invocation_id", "connection_id", "connection_generation", "fields", "issued_at", "expires_at", "max_reads"]) && isDigest(value.request_digest) && isString(value.lease_id) && isDigest(value.child_process_identity_digest) && isString(value.invocation_id) && isString(value.connection_id) && isInteger(value.connection_generation) && value.connection_generation > 0 && Array.isArray(value.fields) && value.fields.length > 0 && new Set(value.fields.map((entry) => entry.name)).size === value.fields.length && value.fields.every((entry, index, entries) => isObject(entry) && hasKeys(entry, ["name", "value"]) && isString(entry.name) && isString(entry.value, true) && (index === 0 || entries[index - 1].name < entry.name)) && expiresAfterIssue(value.issued_at, value.expires_at) && value.max_reads === 1;
    case "credential_lease_denial": return hasKeys(value, [...base, "kind", "request_digest", "code"]) && isDigest(value.request_digest) && ["stale_generation", "undeclared_field", "grant_mismatch", "child_mismatch", "replayed", "expired", "connection_not_ready", "policy_denied"].includes(String(value.code));
    case "egress_request": return hasKeys(value, [...base, "kind", "invocation_id", "connection_id", "connection_generation", "method", "url", "headers"], ["body"]) && isString(value.invocation_id) && isString(value.connection_id) && isInteger(value.connection_generation) && value.connection_generation > 0 && isString(value.method) && isString(value.url) && isEgressHeaders(value.headers) && (value.body === undefined || isBody(value.body));
    case "egress_result": return hasKeys(value, [...base, "kind", "invocation_id", "status", "headers", "body"]) && isString(value.invocation_id) && isInteger(value.status) && value.status >= 100 && value.status <= 599 && isEgressHeaders(value.headers) && isBody(value.body);
    case "health_result": return hasKeys(value, [...base, "kind", "healthy"], ["detail"]) && (value.healthy === true || value.healthy === false) && (value.detail === undefined || isString(value.detail));
    case "deliver": return hasKeys(value, [...base, "kind", "invocation_id", "operation", "input"]) && isString(value.invocation_id) && isString(value.operation) && isJson(value.input);
    case "result": return hasKeys(value, [...base, "kind", "invocation_id", "output"]) && isString(value.invocation_id) && isJson(value.output);
    case "error": return hasKeys(value, [...base, "kind", "code", "message"], ["invocation_id"]) && (value.invocation_id === undefined || isString(value.invocation_id)) && ["invalid_request", "unauthorized", "not_found", "failed", "over_limit"].includes(String(value.code)) && isString(value.message);
    case "negotiate": return hasKeys(value, [...base, "kind", "supported_versions", "contract_digest"]) && Array.isArray(value.supported_versions) && value.supported_versions.length === 1 && value.supported_versions[0] === "1.0" && isDigest(value.contract_digest);
    case "negotiate_result": return hasKeys(value, [...base, "kind", "protocol_version", "contract_digest", "accepted"]) && value.protocol_version === "1.0" && isDigest(value.contract_digest) && value.accepted === true;
    default: return false;
  }
};
export const isExecutableIntegrationEnvelope = (value: ExecutableIntegrationEnvelopeV1 | JsonObject): value is ExecutableIntegrationEnvelopeV1 => isObject(value) && validEnvelope(value) && isJson(value);
export const encodeExecutableIntegrationEnvelope = (value: ExecutableIntegrationEnvelopeV1): string => { if (!isExecutableIntegrationEnvelope(value)) throw new Error("Invalid ExecutableIntegrationProtocolV1 envelope"); return encode(value); };
export const decodeExecutableIntegrationEnvelope = (input: string): ExecutableIntegrationEnvelopeV1 => { const value = decode(input); if (!isObject(value) || !isExecutableIntegrationEnvelope(value)) throw new Error("Invalid ExecutableIntegrationProtocolV1 envelope"); return value; };
export const isCompatibilityManifest = (value: CompatibilityManifestV1 | JsonObject): value is CompatibilityManifestV1 => isObject(value) && hasKeys(value, ["schema", "protocol_version", "release_id", "contract_digest", "capabilities"]) && value.schema === "ConnectCompatibilityManifestV1" && value.protocol_version === "1.0" && isString(value.release_id) && isDigest(value.contract_digest) && isOrderedStrings(value.capabilities, isString) && isJson(value);
export const encodeCompatibilityManifest = (value: CompatibilityManifestV1): string => { if (!isCompatibilityManifest(value)) throw new Error("Invalid ConnectCompatibilityManifestV1"); return encode(value); };
export const decodeCompatibilityManifest = (input: string): CompatibilityManifestV1 => { const value = decode(input); if (!isObject(value) || !isCompatibilityManifest(value)) throw new Error("Invalid ConnectCompatibilityManifestV1"); return value; };
export const negotiateProtocol = (manifest: CompatibilityManifestV1, supported: readonly string[]): ProtocolNegotiationResultV1 => { if (!isCompatibilityManifest(manifest) || supported.length !== 1 || supported[0] !== manifest.protocol_version) throw new Error("Incompatible Connect contract"); return { schema: "ProtocolNegotiationResultV1", protocol_version: manifest.protocol_version, contract_digest: manifest.contract_digest, accepted: true }; };
