import { C0BoundaryError } from "../contracts/errors.js";
import type { Catalogue } from "./index.js";
import type { ModelAttemptSettlement, ModelInvocationAdmissionInput } from "../internal/persistence/invocation-store.js";
import type {
  ConductorRunRequestV1,
  InvocationRequestV1,
  InvocationOutcomeV1,
  InvocationContinuationUnsupportedV1,
  InvocationInspectRequestV1,
  InvocationInspectionV1,
  ResourceAddressV1,
  ResourceDescriptionV1,
  ResumeRequestV1,
  SearchQueryV1,
  SearchPageV1,
} from "../contracts/types.js";
import type { PolicyExplanationQueryV1 } from "./policy-explanation.js";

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
  explainPolicy: async (_query: PolicyExplanationQueryV1) => {
    throw new C0BoundaryError("Catalogue.explainPolicy");
  },
  invoke: async (_request: InvocationRequestV1): Promise<InvocationOutcomeV1> => {
    throw new C0BoundaryError("Catalogue.invoke");
  },
  execute: async (_request: ConductorRunRequestV1): Promise<InvocationOutcomeV1> => {
    throw new C0BoundaryError("Catalogue.execute");
  },
  resume: async (_request: ResumeRequestV1): Promise<InvocationOutcomeV1> => {
    throw new C0BoundaryError("Catalogue.resume");
  },
  inspect: async (_request: InvocationInspectRequestV1): Promise<InvocationInspectionV1> => ({ schema: "InvocationInspectionV1", status: "ready", continuations: [] }),
  cancel: async (_request: InvocationInspectRequestV1): Promise<InvocationContinuationUnsupportedV1> => ({ schema: "InvocationContinuationResultV1", status: "unsupported", operation: "cancel", reason: "owner_not_supported" }),
  retry: async (_request: InvocationInspectRequestV1): Promise<InvocationContinuationUnsupportedV1> => ({ schema: "InvocationContinuationResultV1", status: "unsupported", operation: "retry", reason: "owner_not_supported" }),
  result: async (_invocationId: string, _continuationId: string, _attachmentId: string): Promise<InvocationOutcomeV1> => {
    throw new C0BoundaryError("Catalogue.result");
  },
  admitModelInvocation: (_input: ModelInvocationAdmissionInput) => { throw new C0BoundaryError("Catalogue.admitModelInvocation"); },
  settleModelInvocation: (_invocationId: string, _settlement: ModelAttemptSettlement) => { throw new C0BoundaryError("Catalogue.settleModelInvocation"); },
});
