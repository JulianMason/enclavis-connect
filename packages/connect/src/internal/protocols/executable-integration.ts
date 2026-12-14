import { randomUUID } from "node:crypto";
import {
  decodeExecutableIntegrationEnvelope,
  encodeExecutableIntegrationEnvelope,
  type ExecutableIntegrationEnvelopeV1,
  type JsonV1,
} from "@enclavis/connect-sdk/contracts";
import type { ContractJsonObjectV1 } from "../../contracts/types.js";
import type { ExecutableIntegrationRegistration, ExecutableIntegrationRegistrationMap } from "../executable-integrations/registration.js";
import type { ProtocolAdapter, ToolInvocationContextV1 } from "./registry.js";

/**
 * The Connections-side seam for an approved executable integration.
 *
 * PackageExecutionHost owns the child process. This adapter only translates
 * the frozen SDK JSON-lines protocol into the normal Connections protocol
 * adapter shape; it has no process, credential, policy, or durable state.
 */
const asObject = (value: JsonV1): ContractJsonObjectV1 | undefined => {
  if (value === null || Array.isArray(value) || Object.prototype.toString.call(value) !== "[object Object]") return undefined;
  // SAFETY: SDK JSON decoding admits only JSON object maps at this boundary.
  return value as ContractJsonObjectV1;
};

const correlated = (request: ExecutableIntegrationEnvelopeV1, response: ExecutableIntegrationEnvelopeV1): boolean =>
  response.protocol_version === request.protocol_version &&
  response.host_session_id === request.host_session_id &&
  response.request_id === request.request_id;

const base = (hostSessionId: string, requestId: string) => ({
  protocol_version: "1.0" as const,
  host_session_id: hostSessionId,
  request_id: requestId,
});

const exchange = async (
  registration: ExecutableIntegrationRegistration,
  request: ExecutableIntegrationEnvelopeV1,
): Promise<ExecutableIntegrationEnvelopeV1> => {
  const response = decodeExecutableIntegrationEnvelope(await registration.transport.exchange(encodeExecutableIntegrationEnvelope(request)));
  if (!correlated(request, response)) throw new Error("executable integration returned an uncorrelated response");
  return response;
};

const bridgeContext = (registration: ExecutableIntegrationRegistration, context: ToolInvocationContextV1) => {
  if (registration.packageId === undefined || registration.packageRevision === undefined
    || registration.packageRevisionDigest === undefined || registration.trustGrantDigest === undefined
    || registration.childProcessIdentityDigest === undefined) return undefined;
  return {
    manifest: registration.manifest,
    hostSessionId: registration.hostSessionId,
    childProcessIdentityDigest: registration.childProcessIdentityDigest,
    packageId: registration.packageId,
    packageRevision: registration.packageRevision,
    packageRevisionDigest: registration.packageRevisionDigest,
    trustGrantDigest: registration.trustGrantDigest,
    activeInvocationId: context.invocationId,
    invocationDeadlineAtMs: context.deadlineAtMs,
  };
};

/** Creates the sole executable-integration adapter admitted by Connections. */
export const createExecutableIntegrationProtocolAdapter = (
  registrations: ExecutableIntegrationRegistrationMap,
): ProtocolAdapter => ({
  discoverTools: async (source) => {
    const registration = registrations.get(source);
    if (registration === undefined) return undefined;
    const manifest = registration.manifest;
    const hostSessionId = registration.hostSessionId;
    const request = { ...base(hostSessionId, randomUUID()), kind: "discover" as const };
    const response = await exchange(registration, request);
    if (response.kind !== "discovery" || response.integration_id !== manifest.integration_id) return undefined;
    const declared = new Set(manifest.operations);
    if (response.operations.length !== declared.size || response.operations.some((operation) => !declared.has(operation.name))) return undefined;
    return {
      serverLabel: manifest.integration_id,
      protocolVersion: manifest.protocol_version,
      tools: response.operations.map((operation) => ({
        operationKey: operation.name,
        label: operation.name,
        description: operation.description,
        inputSchema: JSON.stringify(operation.input_schema),
        deliveryRecipe: JSON.stringify({ schema: "ExecutableIntegrationDeliveryRecipeV1", operationKey: operation.name }),
      })),
    };
  },
  callTool: async (source, _secret, operationKey, _deliveryRecipe, input, _budgetMs, _credentialAudience, context?: ToolInvocationContextV1) => {
    const registration = registrations.get(source);
    if (registration === undefined) return { outcome: "refused", message: "Executable integration is unavailable." };
    // A direct adapter call has no durable Catalogue invocation to bind a
    // child lease to. Refuse it instead of fabricating an invocation identity.
    if (context === undefined || context.connectionId.length === 0 || context.connectionGeneration < 1 || !Number.isSafeInteger(context.connectionGeneration) || context.invocationId.length === 0) return { outcome: "refused", message: "Executable integration requires a Catalogue invocation." };
    const manifest = registration.manifest;
    if (!manifest.operations.includes(operationKey)) return { outcome: "refused", message: "Executable integration operation is not declared." };
    const bridge = registration.credentialBridge;
    const authorizationContext = bridge === undefined ? undefined : bridgeContext(registration, context);
    if (bridge === undefined || authorizationContext === undefined || !await bridge.validateDelivery({ connectionId: context.connectionId, connectionGeneration: context.connectionGeneration, invocationId: context.invocationId, deadlineAtMs: context.deadlineAtMs }, authorizationContext)) return { outcome: "refused", message: "Executable integration Connection binding is no longer current." };
    if (context.withdrawn?.()) return { outcome: "refused", message: "The schedule stopped before the integration call." };
    const hostSessionId = registration.hostSessionId;
    // SAFETY: ContractJsonObjectV1 and SDK JsonV1 share the same JSON object grammar; this conversion preserves parsed JSON values.
    const jsonInput = JSON.parse(JSON.stringify(input)) as JsonV1;
    const request = { ...base(hostSessionId, randomUUID()), kind: "deliver" as const, invocation_id: context.invocationId, operation: operationKey, input: jsonInput };
    registration.setInvocationDeadline?.(context.invocationId, context.deadlineAtMs);
    const response = await exchange(registration, request);
    if (response.kind === "result") {
      const result = asObject(response.output);
      return result === undefined ? { outcome: "refused", message: "Executable integration returned a non-object result." } : { outcome: "answered", result };
    }
    if (response.kind === "error") return { outcome: "refused", message: response.message };
    return { outcome: "refused", message: "Executable integration returned an invalid delivery response." };
  },
});
