import { C0BoundaryError } from "../contracts/errors.js";
import type { Catalogue } from "./index.js";
import type {
  CodeExecutionRequestV1,
  InvocationRequestV1,
  InvocationOutcomeV1,
  ResourceAddressV1,
  ResourceDescriptionV1,
  ResumeRequestV1,
  SearchQueryV1,
  SearchPageV1,
} from "../contracts/types.js";

export const createEmptyCatalogue = (): Catalogue => ({
  search: async (_query: SearchQueryV1): Promise<SearchPageV1> => ({
    schema: "SearchPageV1",
    status: "empty",
    items: [],
    nextCursor: null,
    total: 0,
    authorityRevision: 0,
  }),
  describe: async (_address: ResourceAddressV1, _revision: number): Promise<ResourceDescriptionV1> => {
    throw new C0BoundaryError("Catalogue.describe");
  },
  invoke: async (_request: InvocationRequestV1): Promise<InvocationOutcomeV1> => {
    throw new C0BoundaryError("Catalogue.invoke");
  },
  execute: async (_request: CodeExecutionRequestV1): Promise<InvocationOutcomeV1> => {
    throw new C0BoundaryError("Catalogue.execute");
  },
  resume: async (_request: ResumeRequestV1): Promise<InvocationOutcomeV1> => {
    throw new C0BoundaryError("Catalogue.resume");
  },
  result: async (_invocationId: string, _continuationId: string, _attachmentId: string): Promise<InvocationOutcomeV1> => {
    throw new C0BoundaryError("Catalogue.result");
  },
});
