import type {
  OwnerConfirmationV1,
  PackageCommandV1,
  PackagePlanV1,
  PackageResultV1,
  PackageConnectionRecipeContributionV1,
  PackageRecipeIdentityV1,
  PackageSnapshotV1,
  PackageSourceInputV1,
  SkillCopiesInspectionV1,
} from "../contracts/types.js";

export interface PackageSourceSearchV1 { readonly source: "executor" | "integrations"; readonly query: string; readonly limit: number; readonly offset: number }
export interface PackageSourceSearchItemV1 {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly status: "ready" | "setup_required" | "unsupported";
  readonly reason?: string;
  /** Exact owner-approved installation input. The UI never reconstructs this
   * from display metadata or a locator. */
  readonly install?: {
    readonly source: PackageSourceInputV1;
    readonly label: string;
    readonly license: string;
  };
  readonly attribution?: Readonly<Record<string, string>>;
}
/** `unavailable` is set when an outside list, such as Integrations.sh, could not be reached; the call still answers, with no results. */
export type PackageSourceSearchResultV1 = Readonly<{ readonly schema: "PackageSourceSearchResultV1"; readonly source: PackageSourceSearchV1["source"]; readonly results: readonly PackageSourceSearchItemV1[]; readonly total: number; readonly sourceRevision: string; readonly unavailable?: true }>;

/** The one public owner for immutable Package revisions and installation state. */
export interface Packages {
  snapshot(): Promise<PackageSnapshotV1>;
  searchSources(query: PackageSourceSearchV1): Promise<PackageSourceSearchResultV1>;
  /** `session` names the owner session asking. Its newer plan for the same subject withdraws its older open one. */
  prepare(command: PackageCommandV1, session: string | undefined): Promise<PackagePlanV1>;
  apply(planId: string, confirmation: OwnerConfirmationV1): Promise<PackageResultV1>;
  /** HostComposition-only lookup; UI receives only the reference projection. */
  resolveRecipe?(reference: PackageRecipeIdentityV1): PackageConnectionRecipeContributionV1 | undefined;
  /**
   * Reconcile durable projection intents against the target after a restart.
   * A change with no copy written goes back before this returns; written copies are looked at once `after` settles, and `prepare`, `apply` and `inspectCopies` wait for that.
   */
  reconcile?(after?: Promise<unknown>): Promise<void>;
  /** Look again at every Skill copy Connect holds, so an owner edit shows without a restart. */
  inspectCopies?(): Promise<SkillCopiesInspectionV1>;
}
