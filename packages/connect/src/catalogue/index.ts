import type {
  InvocationRequestV1,
  InvocationOutcomeV1,
  ResourceAddressV1,
  ResourceDescriptionV1,
  ResumeRequestV1,
  SearchQueryV1,
} from "../contracts/types.js";

export interface SearchPageV1 {
  readonly schema: "SearchPageV1";
  readonly status: "empty" | "ready" | "degraded";
  readonly items: readonly import("../contracts/types.js").ResourceSummaryV1[];
  readonly nextCursor: string | null;
  readonly authorityRevision: number;
}

export interface Catalogue {
  search(query: SearchQueryV1): Promise<SearchPageV1>;
  describe(address: ResourceAddressV1, revision: number): Promise<ResourceDescriptionV1>;
  invoke(request: InvocationRequestV1): Promise<InvocationOutcomeV1>;
  resume(request: ResumeRequestV1): Promise<InvocationOutcomeV1>;
}
