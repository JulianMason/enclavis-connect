import type {
  OwnerConfirmationV1,
  PackageCommandV1,
  PackagePlanV1,
  PackageResultV1,
  PackageConnectionRecipeContributionV1,
  PackageRecipeRefV1,
  PackageRecipeIdentityV1,
  PackageSnapshotV1,
  PublishedIntegrationRequestV1,
} from "../contracts/types.js";

export interface PackageSourceSearchV1 { readonly source: "executor" | "integrations"; readonly query: string; readonly limit: number; readonly offset: number }
export type PackageSourceSearchResultV1 = Readonly<{ readonly schema: "PackageSourceSearchResultV1"; readonly source: PackageSourceSearchV1["source"]; readonly results: readonly Readonly<Record<string, unknown>>[]; readonly total: number; readonly sourceRevision: string }>;

/** The one public owner for immutable Package revisions and installation state. */
export interface Packages {
  snapshot(): Promise<PackageSnapshotV1>;
  searchSources(query: PackageSourceSearchV1): Promise<PackageSourceSearchResultV1>;
  prepare(command: PackageCommandV1): Promise<PackagePlanV1>;
  apply(planId: string, confirmation: OwnerConfirmationV1): Promise<PackageResultV1>;
  /** HostComposition-only lookup; UI receives only the reference projection. */
  resolveRecipe?(reference: PackageRecipeIdentityV1): PackageConnectionRecipeContributionV1 | undefined;
  /** Reconcile durable projection intents against the target after a restart. */
  reconcile?(): Promise<void>;
}
