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
import type { ModelAttemptSettlement, ModelInvocationAdmissionInput, ModelAdmissionResult } from "../internal/persistence/invocation-store.js";
import type { PolicyExplanationQueryV1, PolicyExplanationV1 } from "./policy-explanation.js";

export interface Catalogue {
  search(query: SearchQueryV1): Promise<SearchPageV1>;
  describe(address: ResourceAddressV1, revision: number, attachmentId?: string): Promise<ResourceDescriptionV1>;
  /** Read-only human explanation of one attached agent's current policy decision. */
  explainPolicy(query: PolicyExplanationQueryV1): Promise<PolicyExplanationV1>;
  /** `budgetMs` is what is left of the caller's pass, when the caller holds one. */
  invoke(request: InvocationRequestV1, budgetMs?: number): Promise<InvocationOutcomeV1>;
  /** Runs bounded code through the same durable invocation ledger as tool calls. */
  execute(request: ConductorRunRequestV1, budgetMs?: number): Promise<InvocationOutcomeV1>;
  resume(request: ResumeRequestV1): Promise<InvocationOutcomeV1>;
  inspect(request: InvocationInspectRequestV1): Promise<InvocationInspectionV1>;
  cancel(request: InvocationInspectRequestV1): Promise<InvocationContinuationUnsupportedV1>;
  retry(request: InvocationInspectRequestV1): Promise<InvocationOutcomeV1 | InvocationContinuationUnsupportedV1>;
  result(invocationId: string, continuationId: string, attachmentId: string): Promise<InvocationOutcomeV1>;
  admitModelInvocation(input: ModelInvocationAdmissionInput): ModelAdmissionResult;
  settleModelInvocation(invocationId: string, settlement: ModelAttemptSettlement): InvocationOutcomeV1;
}

export type { SearchPageV1 } from "../contracts/types.js";
export type { CatalogueSearchQueryV1 } from "./search-query.js";
export type { PolicyExplanationQueryV1, PolicyExplanationMatchedRuleV1, PolicyExplanationAvailableV1, PolicyExplanationFailureReasonV1, PolicyExplanationFailedV1, PolicyExplanationV1 } from "./policy-explanation.js";
