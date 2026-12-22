import type { ContractJsonObjectV1, ToolProtocolV1 } from "../../contracts/types.js";
import { parseHostedProviderEffect, type HostedProviderReconciliationAvailabilityV1, type HostedProviderReconciliationRequestV1, type HostedProviderReconciliationResultV1, type ProtocolAdapterInvocationResultV1, type ProtocolInvocationResultV1 } from "../../connections/hosted-provider-effect.js";
import { callCloudSource, type CloudRun } from "../upstream/cloud-source-call.js";
import { createHttpToolCallChannel, createHttpToolSourceProbe, type ToolCallChannel, type ToolSourceDiscovery, type ToolSourceProbe } from "../upstream/mcp-client.js";
import { parseWireValue } from "../agents/wire-value.js";
import { redactValues } from "../upstream/credential-egress.js";
import { createAgentCardProtocolAdapter, isAgentCardSource } from "./agentcard.js";
import { createDeadboltAdapter } from "../logins/deadbolt-adapter.js";
import { isManagedLogins } from "../logins/deadbolt-run.js";

/**
 * The narrow seam every protocol adapter crosses.
 *
 * An adapter may fetch and normalize source bytes into a complete operation
 * set. It has no database, credential-store, OAuth, retry or invocation
 * authority. Connections owns those lifecycles and publishes only a complete
 * answer from this seam.
 */
export interface ProtocolRegistry {
  supports(protocol: ToolProtocolV1): boolean;
  discover(protocol: ToolProtocolV1, source: string, secret: string | undefined): Promise<ToolSourceDiscovery | undefined>;
  invoke(protocol: ToolProtocolV1, source: string, secret: string | undefined, operationKey: string, deliveryRecipe: string | undefined, input: ContractJsonObjectV1, budgetMs?: number, credentialAudience?: string, context?: ToolInvocationContextV1): Promise<ProtocolInvocationResultV1>;
  reconcile(protocol: ToolProtocolV1, source: string, secret: string | undefined, request: HostedProviderReconciliationRequestV1, budgetMs?: number, credentialAudience?: string): Promise<HostedProviderReconciliationAvailabilityV1>;
}

/**
 * Invocation identity supplied by Catalogue at the one dispatch boundary.
 * Adapters must not invent a second invocation identity for a source call.
 */
export interface ToolInvocationContextV1 {
  /** Recheck after a protocol handshake, before releasing the actual operation. */
  readonly withdrawn?: () => boolean;
  readonly invocationId: string;
  readonly connectionId: string;
  readonly connectionGeneration: number;
  readonly deadlineAtMs?: number;
  /** The server the owner chose for an OpenAPI source; an operation whose description does not name it keeps its first. */
  readonly server?: string;
  /** Reads an artifact the caller may already read, so a file is named rather than carried; absent when the caller may read none. */
  readonly readArtifact?: (artifactId: string) => { readonly bytes: Buffer; readonly mediaType: string } | undefined;
  /** Present only for a source an Enclavis team cloud handed over: the run this call belongs to. */
  readonly run?: CloudRun;
}

export interface ProtocolAdapter {
  discoverTools(source: string, secret: string | undefined): Promise<ToolSourceDiscovery | undefined>;
  /** Only an explicitly admitted hosted adapter may return a provider receipt. */
  readonly trustedHostedProvider?: true;
  callTool?(source: string, secret: string | undefined, operationKey: string, deliveryRecipe: string | undefined, input: ContractJsonObjectV1, budgetMs?: number, credentialAudience?: string, context?: ToolInvocationContextV1): Promise<ProtocolAdapterInvocationResultV1>;
  reconcileHostedEffect?(source: string, secret: string | undefined, request: HostedProviderReconciliationRequestV1, budgetMs?: number, credentialAudience?: string): Promise<HostedProviderReconciliationResultV1>;
}

export type ProtocolAdapters = Partial<Record<ToolProtocolV1, ProtocolAdapter>>;

export const createMcpProtocolAdapter = (probe: ToolSourceProbe = createHttpToolSourceProbe(), calls: ToolCallChannel = createHttpToolCallChannel()): ProtocolAdapter => {
  const ordinary: ProtocolAdapter = {
    discoverTools: (source, secret) => probe.discoverTools(source, secret),
    callTool: (source, secret, operationKey, _deliveryRecipe, input, budgetMs, _audience, context) => context?.run === undefined
      ? calls.callTool(source, secret, operationKey, input, budgetMs, context?.withdrawn)
      : callCloudSource(calls, source, secret, operationKey, input, budgetMs, { ...context, run: context.run }),
  };
  const agentCard = createAgentCardProtocolAdapter(probe, calls);
  const logins = createDeadboltAdapter(probe, calls);
  const adapterFor = (source: string): ProtocolAdapter => isAgentCardSource(source) ? agentCard : isManagedLogins(source) ? logins : ordinary;
  return {
    discoverTools: (source, secret) => adapterFor(source).discoverTools(source, secret),
    callTool: (source, secret, operationKey, deliveryRecipe, input, budgetMs, credentialAudience, context) => adapterFor(source).callTool!(source, secret, operationKey, deliveryRecipe, input, budgetMs, credentialAudience, context),
  };
};

export const createProtocolRegistry = (adapters: ProtocolAdapters): ProtocolRegistry => ({
  supports: (protocol) => adapters[protocol] !== undefined,
  discover: async (protocol, source, secret) => adapters[protocol]?.discoverTools(source, secret),
  invoke: async (protocol, source, secret, operationKey, deliveryRecipe, input, budgetMs, credentialAudience, context) => {
    const adapter = adapters[protocol];
    if (adapter?.callTool === undefined) return { outcome: "refused", message: `Connect has no delivery adapter for ${protocol}.` };
    // An upstream that echoes the key back must not hand it to the agent, in any common encoding.
    const sealed = (text: string): string => secret === undefined ? text : redactValues(text, [{ value: secret, replacement: "[sealed]" }]);
    let delivered: ProtocolAdapterInvocationResultV1;
    try {
      delivered = JSON.parse(sealed(JSON.stringify(await adapter.callTool(source, secret, operationKey, deliveryRecipe, input, budgetMs, credentialAudience, context)))) as ProtocolAdapterInvocationResultV1;
    } catch (error) {
      throw error instanceof Error ? Object.assign(error, { message: sealed(error.message) }) : error;
    }
    if (delivered.outcome !== "trusted_hosted") return delivered;
    if (adapter.trustedHostedProvider !== true) return { outcome: "refused", message: "this connection has no admitted hosted-provider adapter" };
    const effect = parseHostedProviderEffect(delivered.effect);
    return effect === undefined ? { outcome: "refused", message: "the hosted-provider adapter returned an invalid receipt" } : { outcome: "trusted_hosted", answer: delivered.answer, effect };
  },
  reconcile: async (protocol, source, secret, request, budgetMs, credentialAudience) => {
    const adapter = adapters[protocol];
    if (adapter?.trustedHostedProvider !== true || adapter.reconcileHostedEffect === undefined) return { outcome: "unavailable", reason: "reconciler_unavailable" };
    const outcome = await adapter.reconcileHostedEffect(source, secret, request, budgetMs, credentialAudience);
    const effect = parseHostedProviderEffect(parseWireValue(outcome.effect));
    if (effect === undefined) return { outcome: "unavailable", reason: "invalid_receipt" };
    return { ...outcome, effect };
  },
});
