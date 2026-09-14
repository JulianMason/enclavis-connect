import type {
  AgentResultV1,
  ConnectionModelSummaryV1,
  InvocationContinuationV1,
  InvocationRequestV1,
  ProductProjectionV1,
  ResourceDescriptionV1,
} from "enclavis-connect";

const model: ConnectionModelSummaryV1 = {
  connectionId: "model-1",
  authorityId: "local",
  provider: "openai",
  label: "Model",
  enabled: true,
  generation: 1,
  reauthorizable: false,
};
const description: ResourceDescriptionV1 = {
  schema: "ResourceDescriptionV1",
  status: "available",
  address: { schema: "ResourceAddressV1", authorityId: "local", connectionId: "model-1", connectionGeneration: 1, resourceKind: "model", operationKey: "invoke" },
  label: "Model",
  description: "A model",
  inputSchema: {},
  outputSchema: {},
};
const request: InvocationRequestV1 = {
  schema: "InvocationRequestV1",
  clientRequestId: "request-1",
  address: description.address,
  attachmentId: "attachment-1",
  catalogueRevision: 1,
  input: {},
};
const continuation: InvocationContinuationV1 = {
  schema: "InvocationContinuationV1",
  status: "continuation",
  invocationId: "invocation-1",
  continuationId: "continuation-1",
  continuationKind: "approval",
  decisionDigest: "a".repeat(64),
  prompt: "Approve",
};
const agent: AgentResultV1 = { schema: "AgentResultV1", status: "applied", planId: "plan-1", planDigest: "b".repeat(64), currentGeneration: 1, verification: { modelCanary: "pass", mcpToolCanary: "pass" } };
const projection = null as unknown as ProductProjectionV1;
void model; void request; void continuation; void agent; void projection;

// @ts-expect-error authorityId is content identity and cannot be omitted.
const missingAuthority: ConnectionModelSummaryV1 = { connectionId: "bad", provider: "x", label: "x", enabled: true, generation: 1 };
void missingAuthority;
