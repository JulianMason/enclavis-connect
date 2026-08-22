import { createHash } from "node:crypto";
import type { PackageDesiredStateV1 } from "../../contracts/types.js";

/**
 * Package projection is an internal, non-serializable variant of AgentAccess.
 * The unique symbol prevents a browser/CLI decoder from manufacturing one;
 * only the Packages owner can construct it while applying a staged generation.
 */
const projectionBrand = Symbol("enclavis.package-projection");
export interface SealedPackageProjectionCommandV1 {
  readonly [projectionBrand]: true;
  readonly kind: "install_package_fragment" | "remove_package_fragment" | "inspect_package_fragment";
  readonly packageId: string;
  readonly packageRevision: number;
  readonly installationGeneration: number;
  readonly attachmentId: string;
  readonly attachmentGeneration: number;
  readonly contributionId: string;
  readonly nativePath: string;
  readonly bytes: string;
  readonly expectedNativeSourceDigest: string;
  readonly desiredState: PackageDesiredStateV1;
}

const authorizationBrand = Symbol("enclavis.package-authorization");
export interface SealedPackageAuthorizationV1 {
  readonly [authorizationBrand]: true;
  readonly planDigest: string;
  readonly packageId: string;
  readonly packageRevision: number;
  readonly installationGeneration: number;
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

const digest = (value: string): string => createHash("sha256").update(value).digest("hex");

/** Internal constructor used by Packages only; it never crosses a public decoder. */
export const sealPackageProjectionCommand = (input: Omit<SealedPackageProjectionCommandV1, typeof projectionBrand>): SealedPackageProjectionCommandV1 =>
  Object.freeze({ ...input, [projectionBrand]: true } as SealedPackageProjectionCommandV1);

export const sealPackageAuthorization = (input: Omit<SealedPackageAuthorizationV1, typeof authorizationBrand>): SealedPackageAuthorizationV1 =>
  Object.freeze({ ...input, [authorizationBrand]: true } as SealedPackageAuthorizationV1);

export const packageReceiptDigest = (receipt: Omit<PackageProjectionReceiptV1, "receiptDigest">): string =>
  digest(JSON.stringify(receipt));
