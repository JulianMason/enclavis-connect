import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, dirname, relative, sep } from "node:path";
import type { AgentCommandV1, OwnerConfirmationV1, PackageDesiredStateV1 } from "../../contracts/types.js";
import type { PackageManifestV1, PackageSkillContributionV1 } from "../../contracts/types.js";
import { canonicalJson } from "../canonical-json.js";
import { createCodexNativeSkillsLeaf, type NativeSkillsLeafV1 } from "./native-skills.js";
import type { AgentInstallationV1 } from "./agent-adapter.js";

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
  readonly canonicalProjectionTarget?: Readonly<Record<string, string>>;
  readonly consumerAttachmentGenerations?: readonly Readonly<{ readonly attachmentId: string; readonly generation: number }>[];
  readonly projectionIntentId?: string;
  readonly nativePath?: string;
  readonly bytes?: string;
  readonly expectedNativeSourceDigest?: string;
  readonly intentDigest?: string;
  readonly receipt?: PackageProjectionReceiptV1;
  readonly desiredState: PackageDesiredStateV1;
}

export interface ReadySealedPackageProjectionPlanV1 {
  readonly [projectionPlanBrand]: true;
  readonly schema: "AgentPackageProjectionPlanV1";
  readonly planId: string;
  readonly status: "ready";
  readonly planDigest: string;
  readonly receipt?: Omit<PackageProjectionReceiptV1, "status" | "receiptDigest">;
  readonly inspection?: PackageProjectionInspectionV1;
}
export interface RejectedSealedPackageProjectionPlanV1 {
  readonly [projectionPlanBrand]: true;
  readonly schema: "AgentPackageProjectionPlanV1";
  readonly planId: string;
  readonly status: "rejected";
  readonly planDigest: string;
  readonly reason: "invalid_command" | "conflict" | "generation_conflict" | "apply_failed";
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
  readonly beforeDigest: string;
  readonly afterDigest: string;
  readonly rollbackDigest: string;
  readonly status: "staged" | "applied" | "removed" | "rolled_back" | "recovery_required";
  readonly receiptDigest: string;
}

const digest = (value: Uint8Array | string): string => createHash("sha256").update(value).digest("hex");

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
  readonly operation?: "install" | "remove";
  readonly receipt: Omit<PackageProjectionReceiptV1, "status" | "receiptDigest">;
  readonly files: readonly { readonly path: string; readonly bytes: Buffer }[];
  readonly beforeFiles: readonly { readonly path: string; readonly bytes: Buffer }[];
  readonly targetRoot: string;
}

export interface PackageProjectionSnapshotFileV1 {
  readonly path: string;
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly size: number;
}
export type PackageProjectionInspectionStateV1 = "not_applied" | "settled_exact" | "conflict";
export interface PackageProjectionInspectionV1 {
  readonly state: PackageProjectionInspectionStateV1;
  readonly observedDigest: string;
}

export interface PackageProjectionEffectV1 {
  prepare(manifest: PackageManifestV1, installationId: string, installationGeneration: number, snapshotFiles?: readonly PackageProjectionSnapshotFileV1[]): Promise<PreparedPackageProjectionV1>;
  prepareRemoval?(manifest: PackageManifestV1, installationId: string, installationGeneration: number, snapshotFiles?: readonly PackageProjectionSnapshotFileV1[]): Promise<PreparedPackageProjectionV1>;
  inspect?(manifest: PackageManifestV1, receipt: PackageProjectionReceiptV1): Promise<PackageProjectionInspectionV1>;
  apply(prepared: PreparedPackageProjectionV1): Promise<PackageProjectionReceiptV1>;
  rollback(prepared: PreparedPackageProjectionV1): Promise<"rolled_back" | "recovery_required">;
}

const digestFiles = (files: readonly { readonly path: string; readonly bytes: Uint8Array }[]): string =>
  digest(canonicalJson(files.map((file) => ({ path: file.path, sha256: digest(file.bytes) }))) ?? "");
const skillContribution = (manifest: PackageManifestV1): PackageSkillContributionV1 => {
  const contribution = manifest.contributions.find((entry): entry is PackageSkillContributionV1 => entry.kind === "skill");
  if (contribution === undefined) throw new Error("Package has no portable Skill contribution");
  return contribution;
};
const safePath = (value: string): string => {
  if (value.length === 0 || value.startsWith("/") || value.includes("\0") || value.split("/").some((part) => part === "" || part === "." || part === "..")) throw new Error("Package projection path escapes its managed root");
  return value;
};
const readTree = (root: string): readonly { readonly path: string; readonly bytes: Buffer }[] => {
  if (!existsSync(root)) return [];
  const files: { path: string; bytes: Buffer }[] = [];
  const visit = (current: string): void => {
    const stat = statSync(current);
    if (!stat.isDirectory()) { files.push({ path: relative(root, current).split(sep).join("/"), bytes: readFileSync(current) }); return; }
    for (const child of readdirSync(current)) visit(join(current, child));
  };
  visit(root);
  return files.sort((a, b) => a.path.localeCompare(b.path));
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
  readonly leaf: NativeSkillsLeafV1;
}): PackageProjectionEffectV1 => {
  const leaf = options.leaf;
  return {
    prepare: async (manifest, installationId, installationGeneration, snapshotFiles) => {
      const contribution = skillContribution(manifest);
      const files = snapshotFiles === undefined ? contribution.files.map((file) => {
        safePath(file.path);
        const bytes = readFileSync(join(manifest.source.rootPath, file.path));
        if (digest(bytes) !== file.sha256 || bytes.byteLength !== file.size) throw new Error(`Package source changed: ${file.path}`);
        return { path: file.path, bytes };
      }) : snapshotFiles.map((file) => {
        safePath(file.path);
        if (digest(file.bytes) !== file.sha256 || file.bytes.byteLength !== file.size) throw new Error(`Stored Package snapshot is corrupt: ${file.path}`);
        return { path: file.path, bytes: file.bytes };
      });
      const targetRoot = dirname(leaf.projectionPath(manifest.packageId, contribution.contributionId));
      const before = readTree(targetRoot);
      const beforeDigest = digestFiles(before);
      const afterDigest = digestFiles(files);
      const receipt = { packageId: manifest.packageId, packageRevision: manifest.revision, installationGeneration, installationId, attachmentId: options.installation.agentId, attachmentGeneration: options.attachmentGeneration, contributionId: contribution.contributionId, beforeDigest, afterDigest, rollbackDigest: beforeDigest };
      return { receipt, files, beforeFiles: before, targetRoot };
    },
    prepareRemoval: async (manifest, installationId, installationGeneration, snapshotFiles) => {
      const contribution = skillContribution(manifest);
      const targetRoot = dirname(leaf.projectionPath(manifest.packageId, contribution.contributionId));
      const beforeFiles = readTree(targetRoot);
      const beforeDigest = digestFiles(beforeFiles);
      const expectedFiles = snapshotFiles === undefined ? contribution.files.map((file) => {
        safePath(file.path);
        const bytes = readFileSync(join(manifest.source.rootPath, file.path));
        if (digest(bytes) !== file.sha256 || bytes.byteLength !== file.size) throw new Error(`Package source changed: ${file.path}`);
        return { path: file.path, bytes };
      }) : snapshotFiles.map((file) => {
        safePath(file.path);
        if (digest(file.bytes) !== file.sha256 || file.bytes.byteLength !== file.size) throw new Error(`Stored Package snapshot is corrupt: ${file.path}`);
        return { path: file.path, bytes: file.bytes };
      });
      // Fail closed. Never delete or rewrite a directory that no longer is
      // exactly the contribution Connect projected for this revision.
      if (beforeDigest !== digestFiles(expectedFiles)) throw new Error("Codex native Skill projection is not the managed Package contribution");
      const receipt = { packageId: manifest.packageId, packageRevision: manifest.revision, installationGeneration, installationId, attachmentId: options.installation.agentId, attachmentGeneration: options.attachmentGeneration, contributionId: contribution.contributionId, beforeDigest, afterDigest: digestFiles([]), rollbackDigest: beforeDigest };
      return { operation: "remove", receipt, files: [], beforeFiles, targetRoot };
    },
    apply: async (prepared) => {
      if (prepared.operation === "remove") {
        if (digestFiles(readTree(prepared.targetRoot)) !== prepared.receipt.beforeDigest) throw new Error("Codex native Skill changed during removal");
        const backup = `${prepared.targetRoot}.remove-${process.pid}-${Date.now()}`;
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
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      const temporary = mkdtempSync(join(parent, ".enclavis-skill-"));
      const backup = `${prepared.targetRoot}.rollback-${process.pid}-${Date.now()}`;
      try {
        for (const file of prepared.files) {
          const destination = join(temporary, safePath(file.path));
          mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
          writeFileSync(destination, file.bytes, { mode: 0o600 });
        }
        if (existsSync(prepared.targetRoot)) renameSync(prepared.targetRoot, backup);
        renameSync(temporary, prepared.targetRoot);
        const observed = readTree(prepared.targetRoot);
        if (digestFiles(observed) !== prepared.receipt.afterDigest) throw new Error("Codex native Skill projection verification failed");
        rmSync(backup, { recursive: true, force: true });
      return { ...prepared.receipt, status: "applied", receiptDigest: packageReceiptDigest({ ...prepared.receipt, status: "applied" }) };
      } catch (error) {
        rmSync(temporary, { recursive: true, force: true });
        if (existsSync(prepared.targetRoot)) rmSync(prepared.targetRoot, { recursive: true, force: true });
        if (existsSync(backup)) renameSync(backup, prepared.targetRoot);
        throw error;
      }
    },
    inspect: async (manifest, receipt) => {
      const contribution = skillContribution(manifest);
      const targetRoot = dirname(leaf.projectionPath(manifest.packageId, contribution.contributionId));
      const observedDigest = digestFiles(readTree(targetRoot));
      return { observedDigest, state: observedDigest === receipt.afterDigest ? "settled_exact" : observedDigest === receipt.beforeDigest ? "not_applied" : "conflict" };
    },
    rollback: async (prepared) => {
      try {
        if (existsSync(prepared.targetRoot)) rmSync(prepared.targetRoot, { recursive: true, force: true });
        if (prepared.beforeFiles.length !== 0) {
          mkdirSync(prepared.targetRoot, { recursive: true, mode: 0o700 });
          for (const file of prepared.beforeFiles) {
            const destination = join(prepared.targetRoot, safePath(file.path));
            mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
            writeFileSync(destination, file.bytes, { mode: 0o600 });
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
