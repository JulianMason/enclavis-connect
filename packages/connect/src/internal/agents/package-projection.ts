import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, dirname, isAbsolute, relative, sep, normalize } from "node:path";
import type { AgentCommandV1, OwnerConfirmationV1, PackageDesiredStateV1 } from "../../contracts/types.js";
import type { PackageEngineExtensionContributionV1, PackageManifestV1, PackageSkillContributionV1 } from "../../contracts/types.js";
import { containedFilePath, portableRelativePath, readBoundedTree, type BoundedTreeFileV1 } from "../bounded-files.js";
import { canonicalJson } from "../canonical-json.js";
import { createCodexNativeSkillsLeaf, type NativeSkillsLeafV1 } from "./native-skills.js";
import type { AgentInstallationV1 } from "./agent-adapter.js";
import { shownPath } from "./adapters/owned-file.js";

/** A change Connect will not make, with what it found and what the owner can do, in their words. */
export class PackageProjectionRefusal extends Error {}

/**
 * Package projection is an internal, non-serializable variant of AgentAccess.
 * The unique symbol prevents a browser/CLI decoder from manufacturing one;
 * only the Packages owner can construct it while applying a staged generation.
 */
const projectionBrand = Symbol("enclavis.package-projection");
const projectionPlanBrand = Symbol("enclavis.package-projection-plan");
export interface SealedPackageProjectionCommandV1 {
  readonly [projectionBrand]: true;
  readonly kind: "install_package_fragment" | "remove_package_fragment" | "inspect_package_fragment";
  readonly packageId: string;
  readonly packageRevision: number;
  readonly installationId: string;
  readonly installationGeneration: number;
  readonly attachmentId: string;
  readonly attachmentGeneration: number;
  readonly contributionId: string;
  /** The immutable Package revision is inspected by AgentAccess, never by an adapter caller. */
  readonly manifest: PackageManifestV1;
  readonly snapshotFiles: readonly PackageProjectionSnapshotFileV1[];
  /** Content-bound target facts are carried when known; never decoded from a host request. */
  readonly canonicalProjectionTarget?: CanonicalProjectionTargetV1;
  readonly consumerAttachmentGenerations?: readonly Readonly<{ readonly attachmentId: string; readonly generation: number }>[];
  readonly projectionIntentId?: string;
  readonly nativePath?: string;
  readonly bytes?: string;
  readonly expectedNativeSourceDigest?: string;
  /** Durable preimage supplied only for same-generation rollback recovery. */
  readonly rollbackArtifact?: ProjectionRollbackArtifactV1;
  readonly receipt?: PackageProjectionReceiptV1;
  readonly desiredState: PackageDesiredStateV1;
}

/**
 * The physical target identity used by Package projection.  A path string is
 * not sufficient: a symlink or a replaced parent can make the same spelling
 * name a different native object between prepare and apply.
 */
export interface CanonicalProjectionTargetV1 {
  readonly schema: "CanonicalProjectionTargetV1";
  readonly canonicalParentIdentity: string;
  readonly normalizedRelativePath: string;
  readonly filesystemCaseMode: "sensitive" | "insensitive";
  readonly materializationMode: "atomic_directory" | "atomic_file";
  readonly managedObjectKind: "native_skill_directory" | "native_claude_plugin_directory";
  readonly canonicalTargetId: string;
}

export interface ProjectionIntentV1 {
  readonly schema: "ProjectionIntentV1";
  readonly effectIdentity: string;
  readonly canonicalTarget: CanonicalProjectionTargetV1;
  readonly preimageDigest: string;
  readonly preimageState: "absent" | "present";
  readonly desiredDigest: string;
  readonly rollbackReference: string;
  readonly rollbackArtifact: ProjectionRollbackArtifactV1;
  readonly consumerAttachmentGenerations: readonly { readonly attachmentId: string; readonly generation: number }[];
}

/** Immutable bytes captured before a native projection is changed. */
export interface ProjectionRollbackArtifactV1 {
  readonly schema: "ProjectionRollbackArtifactV1";
  readonly reference: string;
  readonly state: "absent" | "present";
  readonly files: readonly { readonly path: string; readonly bytesBase64: string; readonly sha256: string; readonly size: number; readonly executable?: boolean }[];
}

export interface ReadySealedPackageProjectionPlanV1 {
  readonly [projectionPlanBrand]: true;
  readonly schema: "AgentPackageProjectionPlanV1";
  readonly planId: string;
  readonly status: "ready";
  readonly planDigest: string;
  readonly receipt?: Omit<PackageProjectionReceiptV1, "status" | "receiptDigest">;
  readonly intent?: ProjectionIntentV1;
  readonly inspection?: PackageProjectionInspectionV1;
}
export interface RejectedSealedPackageProjectionPlanV1 {
  readonly [projectionPlanBrand]: true;
  readonly schema: "AgentPackageProjectionPlanV1";
  readonly planId: string;
  readonly status: "rejected";
  readonly planDigest: string;
  readonly reason: "invalid_command" | "conflict" | "generation_conflict" | "apply_failed";
  /** What stopped it and what to do, in the owner's words. */
  readonly detail?: string;
}
export type SealedPackageProjectionPlanV1 = ReadySealedPackageProjectionPlanV1 | RejectedSealedPackageProjectionPlanV1;

const authorizationBrand = Symbol("enclavis.package-authorization");
export interface SealedPackageAuthorizationV1 {
  readonly [authorizationBrand]: true;
  readonly planDigest: string;
  readonly packageId: string;
  readonly packageRevision: number;
  readonly installationGeneration: number;
  readonly installationId?: string;
  readonly targetId?: string;
  readonly contributionId?: string;
  readonly projectionIntentId?: string;
}

export interface PackageProjectionReceiptV1 {
  readonly packageId: string;
  readonly packageRevision: number;
  readonly installationGeneration: number;
  readonly installationId: string;
  readonly attachmentId: string;
  readonly attachmentGeneration: number;
  readonly contributionId: string;
  /** The folder this record names, taken from its intent. One agent can hold a record for its old folder and one for its new folder at once. */
  readonly canonicalTargetId?: string;
  readonly beforeDigest: string;
  readonly afterDigest: string;
  readonly rollbackDigest: string;
  readonly status: "staged" | "applied" | "removed" | "rolled_back" | "recovery_required";
  readonly receiptDigest: string;
  /** Why a change did not settle, in the owner's words. Never stored. */
  readonly detail?: string;
}

const digest = (value: Uint8Array | string): string => createHash("sha256").update(value).digest("hex");

const existingAncestor = (path: string): string => {
  let current = path;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) throw new Error("Package projection target has no existing filesystem ancestor");
    current = parent;
  }
  return current;
};

/** Bind a target to a real filesystem object rather than a path spelling. */
export const canonicalProjectionTarget = (targetPath: string, kind: CanonicalProjectionTargetV1["managedObjectKind"] = "native_skill_directory"): CanonicalProjectionTargetV1 => {
  if (!isAbsolute(targetPath) || targetPath.includes("\0")) throw new Error("Package projection target must be an absolute path");
  const target = normalize(targetPath);
  const parent = dirname(target);
  const anchor = existingAncestor(parent);
  const realAnchor = realpathSync(anchor);
  // `realAnchor` may be `/private/tmp` while the caller used `/tmp`; derive
  // the suffix from the lexical anchor so a harmless platform symlink is not
  // mistaken for an escape.
  const relativeParent = relative(anchor, parent);
  const normalizedRelativePath = join(relativeParent, target.split(sep).at(-1) ?? "").split(sep).join("/");
  if (normalizedRelativePath.startsWith("../") || normalizedRelativePath === ".." || normalizedRelativePath.includes("\0")) throw new Error("Package projection target escapes its parent");
  const anchorStat = statSync(realAnchor);
  const canonicalParentIdentity = `${anchorStat.dev}:${anchorStat.ino}:${realAnchor}`;
  const filesystemCaseMode: CanonicalProjectionTargetV1["filesystemCaseMode"] = process.platform === "darwin" || process.platform === "win32" ? "insensitive" : "sensitive";
  const identity = { canonicalParentIdentity, normalizedRelativePath, filesystemCaseMode, materializationMode: "atomic_directory" as const, managedObjectKind: kind };
  return Object.freeze({ schema: "CanonicalProjectionTargetV1" as const, ...identity, canonicalTargetId: digest(canonicalJson(identity) ?? "") });
};

/** The real folder a stored target was anchored to when it was first written. */
const canonicalAnchorPath = (target: CanonicalProjectionTargetV1): string => target.canonicalParentIdentity.split(":").slice(2).join(":");

/** The folder a stored target names. */
export const canonicalTargetPath = (target: CanonicalProjectionTargetV1): string => join(canonicalAnchorPath(target), ...target.normalizedRelativePath.split("/"));

/** One look at the target itself, never through a link: a link, live or dangling, or an item that is not a folder is refused before any mark is read or anything changes. */
export const unfitTargetReason = (targetPath: string): string | undefined => {
  let entry: ReturnType<typeof lstatSync>;
  // A path under something that is not a folder holds nothing, and the read that follows reports it.
  try { entry = lstatSync(targetPath, { throwIfNoEntry: false }); } catch { return undefined; }
  if (entry?.isSymbolicLink() === true) return `${shownPath(targetPath)} is a link, so Connect left it alone. Remove the link, then try again.`;
  if (entry !== undefined && !entry.isDirectory()) return `${shownPath(targetPath)} is not a folder, so Connect left it alone. Move or remove it, then try again.`;
  return undefined;
};
const refuseUnfitTarget = (targetPath: string): void => {
  const reason = unfitTargetReason(targetPath);
  if (reason !== undefined) throw new PackageProjectionRefusal(reason);
};

/**
 * Repeat all identity checks at the mutation boundary. When the stored anchor
 * is gone, nothing below it exists, so only its exact stored path passes, and
 * only as an absent folder: a write there must not make the anchor again.
 */

export const verifyCanonicalProjectionTarget = (targetPath: string, target: CanonicalProjectionTargetV1): void => {
  const anchorPath = canonicalAnchorPath(target);
  if (anchorPath.length === 0) throw new Error("Package projection target parent disappeared");
  const expectedPath = join(anchorPath, target.normalizedRelativePath.split("/").join(sep));
  if (!existsSync(anchorPath)) {
    if (normalize(targetPath) !== expectedPath) throw new Error("Package projection target parent disappeared");
    return;
  }
  const anchorStat = statSync(realpathSync(anchorPath));
  if (`${anchorStat.dev}:${anchorStat.ino}:${realpathSync(anchorPath)}` !== target.canonicalParentIdentity) throw new Error("Package projection target parent was replaced");
  refuseUnfitTarget(targetPath);
  if (existsSync(targetPath) && existsSync(expectedPath) && realpathSync(targetPath) !== realpathSync(expectedPath)) throw new Error("Package projection target identity changed");
  let cursor = dirname(normalize(targetPath));
  const anchorReal = realpathSync(anchorPath);
  while (existsSync(cursor)) {
    const entry = lstatSync(cursor);
    if (entry.isSymbolicLink()) throw new Error("Package projection target parent contains a symlink");
    if (realpathSync(cursor) === anchorReal) break;
    const parent = dirname(cursor);
    if (parent === cursor || !existsSync(parent)) break;
    cursor = parent;
  }
  if (target.filesystemCaseMode === "insensitive") {
    const parent = dirname(targetPath);
    const wanted = targetPath.split(sep).at(-1) ?? "";
    if (existsSync(parent)) {
      const actual = readdirSync(parent).find((entry) => entry.toLocaleLowerCase() === wanted.toLocaleLowerCase());
      if (actual !== undefined && actual !== wanted) throw new Error("Package projection target case spelling changed");
    }
  }
};

const ownershipMarkerName = ".enclavis-connect-ownership.json";
const ownershipMarkerPath = (root: string): string => join(root, ownershipMarkerName);
/** The marker names the rollback by reference only; the bytes live in the store. */
const markerBytes = (intent: ProjectionIntentV1): Buffer => Buffer.from(`${JSON.stringify({ ...intent, rollbackArtifact: undefined })}\n`, "utf8");
interface ProjectionIntentMarkerCandidate {
  readonly schema?: string;
  readonly effectIdentity?: string;
  readonly canonicalTarget?: CanonicalProjectionTargetMarkerCandidate;
  readonly preimageDigest?: string;
  readonly preimageState?: string;
  readonly desiredDigest?: string;
  readonly rollbackReference?: string;
  readonly consumerAttachmentGenerations?: readonly ProjectionConsumerMarkerCandidate[];
}
interface CanonicalProjectionTargetMarkerCandidate {
  readonly schema?: string;
  readonly canonicalParentIdentity?: string;
  readonly normalizedRelativePath?: string;
  readonly filesystemCaseMode?: string;
  readonly materializationMode?: string;
  readonly managedObjectKind?: string;
  readonly canonicalTargetId?: string;
}
interface ProjectionConsumerMarkerCandidate { readonly attachmentId?: string; readonly generation?: number }

const markerText = (value: string | undefined): string | undefined => {
  const text = String(value);
  return Object.prototype.toString.call(value) === "[object String]" && text.length > 0 ? text : undefined;
};
const markerGeneration = (value: number | undefined): number | undefined => {
  const generation = Number(value);
  return Object.prototype.toString.call(value) === "[object Number]" && Number.isSafeInteger(generation) && generation >= 0 ? generation : undefined;
};
const markerCanonicalTarget = (candidate: CanonicalProjectionTargetMarkerCandidate | undefined): CanonicalProjectionTargetV1 | undefined => {
  const schema = markerText(candidate?.schema);
  const canonicalParentIdentity = markerText(candidate?.canonicalParentIdentity);
  const normalizedRelativePath = markerText(candidate?.normalizedRelativePath);
  const filesystemCaseMode = markerText(candidate?.filesystemCaseMode);
  const materializationMode = markerText(candidate?.materializationMode);
  const managedObjectKind = markerText(candidate?.managedObjectKind);
  const canonicalTargetId = markerText(candidate?.canonicalTargetId);
  if (schema !== "CanonicalProjectionTargetV1" || canonicalParentIdentity === undefined || normalizedRelativePath === undefined || (filesystemCaseMode !== "sensitive" && filesystemCaseMode !== "insensitive") || (materializationMode !== "atomic_directory" && materializationMode !== "atomic_file") || (managedObjectKind !== "native_skill_directory" && managedObjectKind !== "native_claude_plugin_directory") || canonicalTargetId === undefined) return undefined;
  return { schema, canonicalParentIdentity, normalizedRelativePath, filesystemCaseMode, materializationMode, managedObjectKind, canonicalTargetId };
};
const markerConsumers = (candidate: readonly ProjectionConsumerMarkerCandidate[] | undefined): readonly { readonly attachmentId: string; readonly generation: number }[] | undefined => {
  if (!Array.isArray(candidate)) return undefined;
  const consumers = candidate.map((entry) => {
    const attachmentId = markerText(entry?.attachmentId);
    const generation = markerGeneration(entry?.generation);
    return attachmentId === undefined || generation === undefined ? undefined : { attachmentId, generation };
  });
  if (consumers.some((entry) => entry === undefined)) return undefined;
  return consumers.filter((entry): entry is { readonly attachmentId: string; readonly generation: number } => entry !== undefined);
};
const markerIntent = (root: string): ProjectionIntentV1 | undefined => {
  try {
    // SAFETY: marker JSON is decoded field-by-field before it becomes a ProjectionIntentV1.
    const parsed = JSON.parse(readFileSync(ownershipMarkerPath(root), "utf8")) as ProjectionIntentMarkerCandidate;
    const effectIdentity = markerText(parsed?.effectIdentity);
    const canonicalTarget = markerCanonicalTarget(parsed?.canonicalTarget);
    const preimageDigest = markerText(parsed?.preimageDigest);
    const preimageState = markerText(parsed?.preimageState);
    const desiredDigest = markerText(parsed?.desiredDigest);
    const rollbackReference = markerText(parsed?.rollbackReference);
    const consumerAttachmentGenerations = markerConsumers(parsed?.consumerAttachmentGenerations);
    if (parsed?.schema !== "ProjectionIntentV1" || effectIdentity === undefined || canonicalTarget === undefined || preimageDigest === undefined || (preimageState !== "absent" && preimageState !== "present") || desiredDigest === undefined || rollbackReference === undefined || consumerAttachmentGenerations === undefined) return undefined;
    return { schema: parsed.schema, effectIdentity, canonicalTarget, preimageDigest, preimageState, desiredDigest, rollbackReference, rollbackArtifact: { schema: "ProjectionRollbackArtifactV1", reference: rollbackReference, state: preimageState, files: [] }, consumerAttachmentGenerations };
  } catch { return undefined; }
};
/** The folder a mark names when it is not this folder: a copy the owner made of a folder Connect wrote. */
const markedElsewhere = (root: string, marker: ProjectionIntentV1 | undefined): string | undefined => {
  if (marker === undefined) return undefined;
  const named = canonicalTargetPath(marker.canonicalTarget);
  return existsSync(named) && realpathSync(named) === realpathSync(root) ? undefined : named;
};

/** Connect stops managing a copy: its mark comes out and every other file stays as the owner left it. A folder that is gone, or holds no mark of this copy, is not touched. Answers how to undo it. */
export const releaseManagedCopy = (target: CanonicalProjectionTargetV1): (() => void) => {
  const root = canonicalTargetPath(target);
  if (!existsSync(root)) return () => undefined;
  verifyCanonicalProjectionTarget(root, target);
  if (markerIntent(root)?.canonicalTarget.canonicalTargetId !== target.canonicalTargetId) return () => undefined;
  const marker = ownershipMarkerPath(root);
  const bytes = readFileSync(marker);
  const mode = statSync(marker).mode & 0o777;
  rmSync(marker);
  // Puts the exact mark back, for a caller that could not record the release. A mark written since is left alone.
  return () => { if (!existsSync(marker)) writeFileSync(marker, bytes, { mode, flag: "wx" }); };
};

/** Internal constructor used by Packages only; it never crosses a public decoder. */
export const sealPackageProjectionCommand = (input: Omit<SealedPackageProjectionCommandV1, typeof projectionBrand>): SealedPackageProjectionCommandV1 =>
  // SAFETY: this constructor is the only writer of the private brand; callers
  // cannot manufacture the symbol and the input omits it by type.
  Object.freeze({ ...input, [projectionBrand]: true } as SealedPackageProjectionCommandV1);

export const sealPackageAuthorization = (input: Omit<SealedPackageAuthorizationV1, typeof authorizationBrand>): SealedPackageAuthorizationV1 =>
  // SAFETY: this constructor is the only writer of the private brand; callers
  // cannot manufacture the symbol and the input omits it by type.
  Object.freeze({ ...input, [authorizationBrand]: true } as SealedPackageAuthorizationV1);

export const isSealedPackageProjectionCommand = (value: AgentCommandV1 | SealedPackageProjectionCommandV1 | null): value is SealedPackageProjectionCommandV1 =>
  value !== null && Object.getOwnPropertySymbols(value).some((symbol) => symbol === projectionBrand);

export const isSealedPackageAuthorization = (value: OwnerConfirmationV1 | SealedPackageAuthorizationV1 | null): value is SealedPackageAuthorizationV1 =>
  value !== null && Object.getOwnPropertySymbols(value).some((symbol) => symbol === authorizationBrand);

export const sealPackageProjectionPlan = (input: Omit<ReadySealedPackageProjectionPlanV1, typeof projectionPlanBrand> | Omit<RejectedSealedPackageProjectionPlanV1, typeof projectionPlanBrand>): SealedPackageProjectionPlanV1 =>
  // SAFETY: only this module can write the private plan brand; callers receive
  // an immutable plan and cannot serialize it back into an accepted command.
  Object.freeze({ ...input, [projectionPlanBrand]: true } as SealedPackageProjectionPlanV1);

export const packageReceiptDigest = (receipt: Omit<PackageProjectionReceiptV1, "receiptDigest">): string =>
  digest(JSON.stringify(receipt));

export interface PreparedPackageProjectionV1 {
  /** Legacy effects omit this and therefore mean an install. */
  readonly operation?: "install" | "remove" | "restore";
  readonly receipt: Omit<PackageProjectionReceiptV1, "status" | "receiptDigest">;
  readonly files: readonly { readonly path: string; readonly bytes: Buffer; readonly executable: boolean }[];
  readonly beforeFiles: readonly { readonly path: string; readonly bytes: Buffer; readonly executable: boolean }[];
  readonly targetRoot: string;
  readonly canonicalTarget?: CanonicalProjectionTargetV1;
  readonly intent?: ProjectionIntentV1;
}

export interface PackageProjectionSnapshotFileV1 {
  readonly contributionId: string;
  readonly path: string;
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly size: number;
  readonly executable: boolean;
}
export type PackageProjectionInspectionStateV1 = "not_applied" | "settled_exact" | "conflict";
export interface PackageProjectionInspectionV1 {
  readonly state: PackageProjectionInspectionStateV1;
  readonly observedDigest: string;
  /** Stage or backup folders Connect could not prove are its own; the owner decides. */
  readonly leftoverPaths?: readonly string[];
}

export interface PackageProjectionEffectV1 {
  prepare(manifest: PackageManifestV1, installationId: string, installationGeneration: number, snapshotFiles?: readonly PackageProjectionSnapshotFileV1[], rollbackArtifact?: ProjectionRollbackArtifactV1, storedCanonicalTarget?: CanonicalProjectionTargetV1): Promise<PreparedPackageProjectionV1>;
  /** `recordedIntentId` names the copy Connect recorded, so a copy the owner already removed can still be settled as that copy. */
  prepareRemoval?(manifest: PackageManifestV1, installationId: string, installationGeneration: number, snapshotFiles?: readonly PackageProjectionSnapshotFileV1[], rollbackArtifact?: ProjectionRollbackArtifactV1, storedCanonicalTarget?: CanonicalProjectionTargetV1, recordedIntentId?: string): Promise<PreparedPackageProjectionV1>;
  inspect?(manifest: PackageManifestV1, receipt: PackageProjectionReceiptV1, canonicalTarget?: CanonicalProjectionTargetV1): Promise<PackageProjectionInspectionV1>;
  apply(prepared: PreparedPackageProjectionV1): Promise<PackageProjectionReceiptV1>;
  rollback(prepared: PreparedPackageProjectionV1): Promise<"rolled_back" | "recovery_required">;
}

const comparePaths = (left: { readonly path: string }, right: { readonly path: string }): number => left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
const digestFiles = (files: readonly { readonly path: string; readonly bytes: Uint8Array; readonly executable: boolean }[]): string =>
  digest(canonicalJson([...files]
    .sort(comparePaths)
    .map((file) => ({ path: file.path, sha256: digest(file.bytes), executable: file.executable }))) ?? "");
const contributionForLeaf = (manifest: PackageManifestV1, leaf: NativeSkillsLeafV1, requestedContributionId?: string): PackageSkillContributionV1 | PackageEngineExtensionContributionV1 => {
  const matching = manifest.contributions.filter((entry): entry is PackageSkillContributionV1 | PackageEngineExtensionContributionV1 => entry.kind === leaf.contributionKind && (requestedContributionId === undefined || entry.contributionId === requestedContributionId));
  if (matching.length !== 1) throw new Error(requestedContributionId === undefined ? "Package native projection requires one unambiguous contribution" : "Package contribution identity does not match native projection leaf");
  return matching[0];
};
const rollbackArtifactFromFiles = (files: readonly { readonly path: string; readonly bytes: Buffer; readonly executable: boolean }[], state: "absent" | "present"): ProjectionRollbackArtifactV1 => {
  const encoded = files.map((file) => ({ path: file.path, bytesBase64: file.bytes.toString("base64"), sha256: digest(file.bytes), size: file.bytes.byteLength, executable: file.executable }));
  const reference = digest(canonicalJson({ state, files: encoded }) ?? "");
  return Object.freeze({ schema: "ProjectionRollbackArtifactV1" as const, reference, state, files: encoded });
};
const filesFromRollbackArtifact = (artifact: ProjectionRollbackArtifactV1): readonly { readonly path: string; readonly bytes: Buffer; readonly executable: boolean }[] => {
  if (artifact.schema !== "ProjectionRollbackArtifactV1") throw new Error("Package rollback artifact schema is invalid");
  const files = artifact.files.map((file) => {
    const bytes = Buffer.from(file.bytesBase64, "base64");
    if (file.path.length === 0 || digest(bytes) !== file.sha256 || bytes.byteLength !== file.size) throw new Error("Package rollback artifact bytes are invalid");
    safePath(file.path);
    return { path: file.path, bytes, executable: file.executable === true };
  });
  if (artifact.state === "absent" && files.length !== 0) throw new Error("Absent Package rollback artifact contains bytes");
  if (new Set(files.map((file) => file.path)).size !== files.length) throw new Error("Package rollback artifact contains duplicate paths");
  const hasExecutable = artifact.files.some((file) => file.executable !== undefined);
  if (hasExecutable && artifact.files.some((file) => file.executable === undefined)) throw new Error("Package rollback artifact executable metadata is incomplete");
  const canonicalFiles = hasExecutable ? artifact.files : artifact.files.map(({ path, bytesBase64, sha256, size }) => ({ path, bytesBase64, sha256, size }));
  if (artifact.reference !== digest(canonicalJson({ state: artifact.state, files: canonicalFiles }) ?? "")) throw new Error("Package rollback artifact reference changed");
  return files;
};
const safePath = portableRelativePath;
const readTree = (root: string): readonly BoundedTreeFileV1[] => readBoundedTree(root, ownershipMarkerName);
/** Whether Connect wrote this folder and still keeps it: its own mark there names this very folder. */
export const keptByConnect = (root: string): boolean => {
  try { const marker = markerIntent(root); return marker !== undefined && markedElsewhere(root, marker) === undefined; } catch { return false; }
};

/** The digest of a folder's files, paths and executable bits, or nothing when Connect cannot read the folder. */
export const treeDigest = (root: string): string | undefined => { try { return digestFiles(readTree(root)); } catch { return undefined; } };
/**
 * Whether a folder Connect did not write holds exactly these files already. The harness reads that Skill
 * as its own there, so Connect writes no copy over it. Other content in the folder keeps the refusal.
 */
export const holdsInPlace = (root: string, files: readonly { readonly path: string; readonly sha256: string; readonly executable: boolean }[]): boolean => {
  try {
    const found = readTree(root);
    return found.length === files.length && found.every((file) => file.path !== ownershipMarkerName && files.some((expected) => expected.path === file.path && expected.sha256 === digest(file.bytes) && expected.executable === file.executable));
  } catch { return false; }
};
/**
 * Stage and backup folders named from the durable receipt and target. The
 * receipt is stored before the first rename, so after a crash reconciliation
 * can find both without a new record.
 */
const projectionScratchPaths = (targetRoot: string, receipt: Pick<PackageProjectionReceiptV1, "packageId" | "packageRevision" | "installationId" | "installationGeneration" | "contributionId">, canonicalTargetId: string) => {
  const id = digest(canonicalJson({ packageId: receipt.packageId, packageRevision: receipt.packageRevision, installationId: receipt.installationId, installationGeneration: receipt.installationGeneration, contributionId: receipt.contributionId, canonicalTargetId }) ?? "").slice(0, 24);
  return { stage: join(dirname(targetRoot), `.enclavis-stage-${id}`), backup: join(dirname(targetRoot), `.enclavis-backup-${id}`) };
};
/** True only when the folder reads and holds exactly the expected tree. */
const treeMatches = (root: string, expectedDigest: string): boolean => {
  try {
    return digestFiles(readTree(root)) === expectedDigest;
  } catch {
    return false;
  }
};
/** True when every file in a stage folder is a file this change writes: a manifest file with its digest, or this change's marker. */
const stageHoldsOnlyPreparedFiles = (stage: string, contribution: PackageSkillContributionV1 | PackageEngineExtensionContributionV1, effectIdentity: string): boolean => {
  try {
    const prepared = new Map(contribution.files.map((file) => [file.path, file.sha256]));
    return readTree(stage).every((file) => file.path === ownershipMarkerName ? markerIntent(stage)?.effectIdentity === effectIdentity : prepared.get(file.path) === digest(file.bytes));
  } catch {
    return false;
  }
};
const legacyBackupSuffix = /^\.(rollback|remove)-\d+-\d+$/;
/**
 * Finish a change the process stopped inside, and return what is left for the
 * owner. A stage folder goes only when it holds nothing but this change's own
 * files. A backup, under the current or an older name, goes back when the
 * target is missing and it holds the exact before tree, and goes away when the
 * target holds the exact after tree. Anything else stays and is reported.
 */
const settleInterruptedChange = (targetRoot: string, receipt: PackageProjectionReceiptV1, canonicalTarget: CanonicalProjectionTargetV1, contribution: PackageSkillContributionV1 | PackageEngineExtensionContributionV1, effectIdentity: string): readonly string[] => {
  const scratch = projectionScratchPaths(targetRoot, receipt, canonicalTarget.canonicalTargetId);
  const leftovers: string[] = [];
  if (existsSync(scratch.stage)) {
    if (stageHoldsOnlyPreparedFiles(scratch.stage, contribution, effectIdentity)) rmSync(scratch.stage, { recursive: true, force: true });
    else leftovers.push(scratch.stage);
  }
  const parent = dirname(targetRoot);
  const name = basename(targetRoot);
  const legacyBackups = existsSync(parent) ? readdirSync(parent).filter((entry) => entry.startsWith(name) && legacyBackupSuffix.test(entry.slice(name.length))).sort().map((entry) => join(parent, entry)) : [];
  for (const backup of [scratch.backup, ...legacyBackups].filter((path) => existsSync(path))) {
    if (treeMatches(backup, receipt.beforeDigest)) {
      if (!existsSync(targetRoot)) {
        verifyCanonicalProjectionTarget(targetRoot, canonicalTarget);
        renameSync(backup, targetRoot);
        continue;
      }
      if (treeMatches(targetRoot, receipt.afterDigest)) {
        rmSync(backup, { recursive: true, force: true });
        continue;
      }
    }
    leftovers.push(backup);
  }
  return leftovers;
};

/**
 * Native projection effect shared by each independently grounded Skills leaf.
 * It verifies exact bytes at that agent's documented discovery path and leaves
 * reload/invocation to the agent. No MCP or prompt fallback is involved.
 */
export const createNativeSkillsPackageProjectionEffect = (options: {
  readonly installation: AgentInstallationV1;
  readonly home: string;
  readonly attachmentGeneration: number;
  /** Exact contribution identity selected by AgentAccess for this effect. */
  readonly contributionId?: string;
  /** Compatible native consumers can share this one physical projection. */
  readonly consumerAttachmentGenerations?: readonly { readonly attachmentId: string; readonly generation: number }[];
  readonly leaf: NativeSkillsLeafV1;
}): PackageProjectionEffectV1 => {
  const leaf = options.leaf;
  const sourceRoot = (manifest: PackageManifestV1): string => { if (!("rootPath" in manifest.source)) throw new Error("Native Package contribution has no local source root"); return manifest.source.rootPath; };
  const ensureDiscoveryRoot = (): void => { mkdirSync(leaf.discoveryRoot, { recursive: true, mode: 0o700 }); };
  /**
   * A new copy is written only to the folder this build writes. A stored
   * folder in a root this harness reads now or an earlier build wrote for it
   * is only inspected, taken out, or put back as it was by a rollback, so an
   * update never writes into an old or shared root. The stored folder stays
   * the target when the owner deleted its whole root: each root is resolved
   * through its nearest existing folder, the way the stored anchor was.
   */
  const targetRootFor = (manifest: PackageManifestV1, contribution: PackageSkillContributionV1 | PackageEngineExtensionContributionV1, stored?: CanonicalProjectionTargetV1): string => {
    const current = leaf.targetRoot?.(manifest.packageId, contribution.contributionId) ?? dirname(leaf.projectionPath(manifest.packageId, contribution.contributionId));
    if (stored === undefined) return current;
    const storedRoot = canonicalTargetPath(stored);
    const resolved = (path: string): string => { const anchor = existingAncestor(path); return join(realpathSync(anchor), relative(anchor, path)); };
    const allowed = [leaf.discoveryRoot, ...leaf.legacyDiscoveryRoots ?? []].map(resolved);
    return allowed.includes(resolved(dirname(storedRoot))) ? storedRoot : current;
  };
  /** The immutable stored snapshot when present; otherwise the contained source files. */
  const contributionFiles = (manifest: PackageManifestV1, contribution: PackageSkillContributionV1 | PackageEngineExtensionContributionV1, snapshotFiles?: readonly PackageProjectionSnapshotFileV1[]): BoundedTreeFileV1[] => snapshotFiles === undefined ? contribution.files.map((file) => {
    const path = containedFilePath(sourceRoot(manifest), safePath(file.path));
    if (lstatSync(path).size !== file.size) throw new Error(`Package source changed: ${file.path}`);
    const bytes = readFileSync(path);
    if (digest(bytes) !== file.sha256 || bytes.byteLength !== file.size) throw new Error(`Package source changed: ${file.path}`);
    return { path: file.path, bytes, executable: file.executable === true };
  }) : snapshotFiles.filter((file) => file.contributionId === contribution.contributionId).map((file) => {
    safePath(file.path);
    if (digest(file.bytes) !== file.sha256 || file.bytes.byteLength !== file.size) throw new Error(`Stored Package snapshot is corrupt: ${file.path}`);
    return { path: file.path, bytes: file.bytes, executable: file.executable === true };
  });
  return {
    prepare: async (manifest, installationId, installationGeneration, snapshotFiles, rollbackArtifact, storedCanonicalTarget) => {
      const contribution = contributionForLeaf(manifest, leaf, options.contributionId);
      const files = rollbackArtifact !== undefined ? filesFromRollbackArtifact(rollbackArtifact) : contributionFiles(manifest, contribution, snapshotFiles);
      // The stable native discovery parent is not Package content. Establish it
      // before identity capture so first use and later recovery name one target.
      ensureDiscoveryRoot();
      const targetRoot = targetRootFor(manifest, contribution, rollbackArtifact === undefined ? undefined : storedCanonicalTarget);
      refuseUnfitTarget(targetRoot);
      const canonicalTarget = markerIntent(targetRoot)?.canonicalTarget ?? canonicalProjectionTarget(targetRoot, leaf.contributionKind === "engine_extension" ? "native_claude_plugin_directory" : "native_skill_directory");
      const before = readTree(targetRoot);
      const beforeDigest = digestFiles(before);
      const afterDigest = digestFiles(files);
      const effectIdentity = digest(canonicalJson({ packageId: manifest.packageId, packageRevision: manifest.revision, installationGeneration, installationId, contributionId: contribution.contributionId, canonicalTargetId: canonicalTarget.canonicalTargetId }) ?? "");
      const existingMarker = markerIntent(targetRoot);
      if (before.length !== 0 && existingMarker === undefined) throw new PackageProjectionRefusal(`${options.installation.displayName} already has a Skill folder at ${shownPath(targetRoot)} that Connect did not write, so Connect left it alone. Rename or move that folder, then try again.`);
      if (existingMarker !== undefined && existingMarker.canonicalTarget.canonicalTargetId !== canonicalTarget.canonicalTargetId) throw new Error("Codex native Skill projection target conflicts");
      const copiedFrom = markedElsewhere(targetRoot, existingMarker);
      if (copiedFrom !== undefined) throw new PackageProjectionRefusal(`The Skill folder at ${shownPath(targetRoot)} is a copy of the one Connect wrote at ${shownPath(copiedFrom)}, so Connect left it alone. Remove the folder at ${shownPath(targetRoot)}, then try again.`);
      const preimageState = before.length === 0 ? "absent" : "present" as const;
      const rollback = rollbackArtifact ?? rollbackArtifactFromFiles(before, preimageState);
      const consumers = options.consumerAttachmentGenerations?.length === 0 || options.consumerAttachmentGenerations === undefined
        ? [{ attachmentId: options.installation.agentId, generation: options.attachmentGeneration }]
        : options.consumerAttachmentGenerations;
      const intent: ProjectionIntentV1 = { schema: "ProjectionIntentV1", effectIdentity, canonicalTarget, preimageDigest: beforeDigest, preimageState, desiredDigest: afterDigest, rollbackReference: rollback.reference, rollbackArtifact: rollback, consumerAttachmentGenerations: consumers };
      const projectedFiles = rollbackArtifact !== undefined ? [...files].sort(comparePaths) : [...files, { path: ownershipMarkerName, bytes: markerBytes(intent), executable: false }].sort(comparePaths);
      const receipt = { packageId: manifest.packageId, packageRevision: manifest.revision, installationGeneration, installationId, attachmentId: options.installation.agentId, attachmentGeneration: options.attachmentGeneration, contributionId: contribution.contributionId, beforeDigest, afterDigest: digestFiles(projectedFiles), rollbackDigest: rollback.reference };
      return { operation: rollbackArtifact === undefined ? "install" : "restore", receipt: { ...receipt, afterDigest: rollbackArtifact === undefined ? receipt.afterDigest : digestFiles(projectedFiles) }, files: projectedFiles, beforeFiles: before, targetRoot, canonicalTarget, intent };
    },
    prepareRemoval: async (manifest, installationId, installationGeneration, snapshotFiles, _rollbackArtifact, storedCanonicalTarget, recordedIntentId) => {
      const contribution = contributionForLeaf(manifest, leaf, options.contributionId);
      const targetRoot = targetRootFor(manifest, contribution, storedCanonicalTarget);
      refuseUnfitTarget(targetRoot);
      const canonicalTarget = markerIntent(targetRoot)?.canonicalTarget ?? canonicalProjectionTarget(targetRoot, leaf.contributionKind === "engine_extension" ? "native_claude_plugin_directory" : "native_skill_directory");
      const beforeFiles = readTree(targetRoot);
      const beforeDigest = digestFiles(beforeFiles);
      const expectedFiles = contributionFiles(manifest, contribution, snapshotFiles);
      // A byte-identical directory without Connect's marker is foreign. The
      // marker is the ownership proof that makes removal safe.
      const marker = markerIntent(targetRoot);
      const nativeFiles = beforeFiles.filter((file) => file.path !== ownershipMarkerName);
      if (beforeFiles.length === 0) {
        // The owner took the copy out already, so the removal asks for what is there. It is recorded as removed and nothing on disk changes.
        const recordedTarget = storedCanonicalTarget ?? canonicalTarget;
        const absent = rollbackArtifactFromFiles([], "absent");
        const consumers = options.consumerAttachmentGenerations === undefined || options.consumerAttachmentGenerations.length === 0 ? [{ attachmentId: options.installation.agentId, generation: options.attachmentGeneration }] : options.consumerAttachmentGenerations;
        const effectIdentity = recordedIntentId ?? digest(canonicalJson({ packageId: manifest.packageId, packageRevision: manifest.revision, installationGeneration, installationId, contributionId: contribution.contributionId, canonicalTargetId: recordedTarget.canonicalTargetId }) ?? "");
        const receipt = { packageId: manifest.packageId, packageRevision: manifest.revision, installationGeneration, installationId, attachmentId: options.installation.agentId, attachmentGeneration: options.attachmentGeneration, contributionId: contribution.contributionId, beforeDigest, afterDigest: beforeDigest, rollbackDigest: beforeDigest };
        return { operation: "remove", receipt, files: [], beforeFiles, targetRoot, canonicalTarget: recordedTarget, intent: { schema: "ProjectionIntentV1", effectIdentity, canonicalTarget: recordedTarget, preimageDigest: beforeDigest, preimageState: "absent", desiredDigest: digestFiles(expectedFiles), rollbackReference: absent.reference, rollbackArtifact: absent, consumerAttachmentGenerations: consumers } };
      }
      if (marker === undefined) throw new PackageProjectionRefusal(`The Skill folder at ${shownPath(targetRoot)} has no mark from Connect, so Connect left it alone. Remove it yourself if you do not want it.`);
      const copiedFrom = markedElsewhere(targetRoot, marker);
      if (copiedFrom !== undefined) throw new PackageProjectionRefusal(`The Skill folder at ${shownPath(targetRoot)} is a copy of the one Connect wrote at ${shownPath(copiedFrom)}, so Connect left it alone. Remove it yourself if you do not want it.`);
      if (marker.canonicalTarget.canonicalTargetId !== canonicalTarget.canonicalTargetId || marker.desiredDigest !== digestFiles(expectedFiles) || digestFiles(nativeFiles) !== digestFiles(expectedFiles)) throw new PackageProjectionRefusal(`The copy for ${options.installation.displayName} at ${shownPath(targetRoot)} was changed after Connect wrote it, so Connect left it alone. Undo that change, or remove the folder yourself, then try again.`);
      const receipt = { packageId: manifest.packageId, packageRevision: manifest.revision, installationGeneration, installationId, attachmentId: options.installation.agentId, attachmentGeneration: options.attachmentGeneration, contributionId: contribution.contributionId, beforeDigest, afterDigest: digestFiles([]), rollbackDigest: beforeDigest };
      // The removal records what it takes away, marker included, so undoing it
      // puts back these exact bytes rather than replaying the install's undo.
      const rollback = rollbackArtifactFromFiles(beforeFiles, "present");
      return { operation: "remove", receipt, files: [], beforeFiles, targetRoot, canonicalTarget, intent: { ...marker, preimageDigest: beforeDigest, preimageState: "present", rollbackReference: rollback.reference, rollbackArtifact: rollback } };
    },
    apply: async (prepared) => {
      if (prepared.canonicalTarget !== undefined) verifyCanonicalProjectionTarget(prepared.targetRoot, prepared.canonicalTarget);
      const scratch = projectionScratchPaths(prepared.targetRoot, prepared.receipt, prepared.canonicalTarget?.canonicalTargetId ?? "");
      if (existsSync(scratch.backup)) throw new PackageProjectionRefusal(`An earlier change to ${shownPath(prepared.targetRoot)} did not finish. Restart Connect so it can settle that change, then try again.`);
      if (prepared.operation === "remove") {
        if (digestFiles(readTree(prepared.targetRoot)) !== prepared.receipt.beforeDigest) throw new PackageProjectionRefusal(`${shownPath(prepared.targetRoot)} changed while Connect was taking it out, so Connect left it as it is now. Try again.`);
        const backup = scratch.backup;
        try {
          if (existsSync(prepared.targetRoot)) renameSync(prepared.targetRoot, backup);
          if (existsSync(prepared.targetRoot)) throw new Error("Codex native Skill removal did not complete");
          return { ...prepared.receipt, status: "removed", receiptDigest: packageReceiptDigest({ ...prepared.receipt, status: "removed" }) };
        } catch (error) {
          if (existsSync(backup) && !existsSync(prepared.targetRoot)) renameSync(backup, prepared.targetRoot);
          throw error;
        } finally {
          rmSync(backup, { recursive: true, force: true });
        }
      }
      const parent = dirname(prepared.targetRoot);
      if (prepared.canonicalTarget !== undefined && !existsSync(canonicalAnchorPath(prepared.canonicalTarget))) throw new Error("Package projection target parent disappeared");
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      if (prepared.canonicalTarget !== undefined) verifyCanonicalProjectionTarget(prepared.targetRoot, prepared.canonicalTarget);
      if (digestFiles(readTree(prepared.targetRoot)) !== prepared.receipt.beforeDigest) throw new PackageProjectionRefusal(`${shownPath(prepared.targetRoot)} changed while Connect was writing it, so Connect left it as it is now. Try again.`);
      const temporary = scratch.stage;
      const backup = scratch.backup;
      rmSync(temporary, { recursive: true, force: true });
      mkdirSync(temporary, { mode: 0o700 });
      let swapped = false;
      try {
        for (const file of prepared.files) {
          const destination = join(temporary, safePath(file.path));
          mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
          writeFileSync(destination, file.bytes, { mode: file.executable ? 0o700 : 0o600 });
        }
        if (existsSync(prepared.targetRoot)) renameSync(prepared.targetRoot, backup);
        renameSync(temporary, prepared.targetRoot);
        swapped = true;
        const observed = readTree(prepared.targetRoot);
        if (digestFiles(observed) !== prepared.receipt.afterDigest) throw new Error("Codex native Skill projection verification failed");
        rmSync(backup, { recursive: true, force: true });
      return { ...prepared.receipt, status: "applied", receiptDigest: packageReceiptDigest({ ...prepared.receipt, status: "applied" }) };
      } catch (error) {
        rmSync(temporary, { recursive: true, force: true });
        if (swapped && treeMatches(prepared.targetRoot, prepared.receipt.afterDigest)) rmSync(prepared.targetRoot, { recursive: true, force: true });
        if (existsSync(backup) && !existsSync(prepared.targetRoot)) renameSync(backup, prepared.targetRoot);
        throw error;
      }
    },
    inspect: async (manifest, receipt, persistedCanonicalTarget) => {
      const contribution = contributionForLeaf(manifest, leaf, options.contributionId);
      const targetRoot = targetRootFor(manifest, contribution, persistedCanonicalTarget);
      const canonicalTarget = persistedCanonicalTarget ?? canonicalProjectionTarget(targetRoot, leaf.contributionKind === "engine_extension" ? "native_claude_plugin_directory" : "native_skill_directory");
      const expectedEffectIdentity = digest(canonicalJson({ packageId: manifest.packageId, packageRevision: manifest.revision, installationGeneration: receipt.installationGeneration, installationId: receipt.installationId, contributionId: contribution.contributionId, canonicalTargetId: canonicalTarget.canonicalTargetId }) ?? "");
      // Settle first so this pass judges the folder the owner will see.
      const leftoverPaths = settleInterruptedChange(targetRoot, receipt, canonicalTarget, contribution, expectedEffectIdentity);
      const observed = readTree(targetRoot);
      const observedDigest = digestFiles(observed);
      const marker = markerIntent(targetRoot);
      const nativeFiles = observed.filter((file) => file.path !== ownershipMarkerName);
      // A removal that went through is settled by its empty folder, even when the database could not record it.
      const settledExactly = observed.length === 0
        ? observedDigest === receipt.afterDigest
        : marker !== undefined
        && marker.effectIdentity === expectedEffectIdentity
        && marker.canonicalTarget.canonicalTargetId === canonicalTarget.canonicalTargetId
        && marker.preimageDigest === receipt.beforeDigest
        && marker.desiredDigest === digestFiles(nativeFiles)
        && marker.rollbackReference === receipt.rollbackDigest
        && observedDigest === receipt.afterDigest;
      if (leftoverPaths.length !== 0) return { observedDigest, state: "conflict", leftoverPaths };
      return { observedDigest, state: settledExactly ? "settled_exact" : observedDigest === receipt.beforeDigest ? "not_applied" : "conflict" };
    },
    rollback: async (prepared) => {
      try {
        if (prepared.canonicalTarget !== undefined) verifyCanonicalProjectionTarget(prepared.targetRoot, prepared.canonicalTarget);
        const observed = digestFiles(readTree(prepared.targetRoot));
        if (observed === prepared.receipt.beforeDigest) return "rolled_back";
        if (observed !== prepared.receipt.afterDigest) return "recovery_required";
        if (prepared.canonicalTarget !== undefined && !existsSync(canonicalAnchorPath(prepared.canonicalTarget))) return "recovery_required";
        rmSync(prepared.targetRoot, { recursive: true, force: true });
        if (prepared.beforeFiles.length !== 0) {
          mkdirSync(prepared.targetRoot, { recursive: true, mode: 0o700 });
          for (const file of prepared.beforeFiles) {
            const destination = join(prepared.targetRoot, safePath(file.path));
            mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
            writeFileSync(destination, file.bytes, { mode: file.executable ? 0o700 : 0o600 });
          }
          if (digestFiles(readTree(prepared.targetRoot)) !== prepared.receipt.beforeDigest) return "recovery_required";
        }
        return "rolled_back";
      } catch {
        return "recovery_required";
      }
    },
  };
};

/** Backward-compatible named constructor for the first proved native leaf. */
export const createCodexPackageProjectionEffect = (options: {
  readonly installation: AgentInstallationV1;
  readonly home: string;
  readonly attachmentGeneration: number;
}): PackageProjectionEffectV1 => {
  const leaf = createCodexNativeSkillsLeaf(options.installation, options.home);
  if (leaf === undefined) throw new Error("Codex native Skills projection is unsupported for this exact installation");
  return createNativeSkillsPackageProjectionEffect({ ...options, leaf });
};
