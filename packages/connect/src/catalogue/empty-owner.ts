import { C0BoundaryError } from "../contracts/errors.js";
import { EMPTY_CATALOGUE } from "../contracts/empty.js";
import type { Catalogue, SearchPageV1 } from "./index.js";
import type {
  InvocationRequestV1,
  InvocationResultV1,
  ResourceAddressV1,
  ResourceDescriptionV1,
  ResumeRequestV1,
  SearchQueryV1,
} from "../contracts/types.js";

export interface CatalogueOwner extends Catalogue {
  snapshot(): typeof EMPTY_CATALOGUE;
}

export const createEmptyCatalogue = (): CatalogueOwner => ({
  snapshot: () => EMPTY_CATALOGUE,
  search: async (_query: SearchQueryV1): Promise<SearchPageV1> => ({
    schema: "SearchPageV1",
    status: "empty",
    items: [],
    nextCursor: null,
  }),
  describe: async (_address: ResourceAddressV1, _revision: number): Promise<ResourceDescriptionV1> => {
    throw new C0BoundaryError("Catalogue.describe");
  },
  invoke: async (_request: InvocationRequestV1): Promise<InvocationResultV1> => {
    throw new C0BoundaryError("Catalogue.invoke");
  },
  resume: async (_request: ResumeRequestV1): Promise<InvocationResultV1> => {
    throw new C0BoundaryError("Catalogue.resume");
  },
});
