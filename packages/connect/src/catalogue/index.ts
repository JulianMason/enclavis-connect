import type {
  InvocationRequestV1,
  InvocationOutcomeV1,
  ResourceAddressV1,
  ResourceDescriptionV1,
  ResumeRequestV1,
  SearchQueryV1,
  SearchPageV1,
} from "../contracts/types.js";

export interface Catalogue {
  search(query: SearchQueryV1): Promise<SearchPageV1>;
  describe(address: ResourceAddressV1, revision: number): Promise<ResourceDescriptionV1>;
  invoke(request: InvocationRequestV1): Promise<InvocationOutcomeV1>;
  resume(request: ResumeRequestV1): Promise<InvocationOutcomeV1>;
}

export type { SearchPageV1 } from "../contracts/types.js";
