import type { ToolProtocolV1 } from "../../contracts/types.js";
import { createHttpToolCallChannel, createHttpToolSourceProbe, type ToolCallChannel, type ToolCallResult, type ToolSourceDiscovery, type ToolSourceProbe } from "../upstream/mcp-client.js";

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
  invoke(protocol: ToolProtocolV1, source: string, secret: string | undefined, operationKey: string, deliveryRecipe: string | undefined, input: Readonly<Record<string, unknown>>, budgetMs?: number, credentialAudience?: string): Promise<ToolCallResult>;
}

export interface ProtocolAdapter {
  discoverTools(source: string, secret: string | undefined): Promise<ToolSourceDiscovery | undefined>;
  callTool?(source: string, secret: string | undefined, operationKey: string, deliveryRecipe: string | undefined, input: Readonly<Record<string, unknown>>, budgetMs?: number, credentialAudience?: string): Promise<ToolCallResult>;
}

export type ProtocolAdapters = Partial<Record<ToolProtocolV1, ProtocolAdapter>>;

export const createMcpProtocolAdapter = (probe: ToolSourceProbe = createHttpToolSourceProbe(), calls: ToolCallChannel = createHttpToolCallChannel()): ProtocolAdapter => ({
  discoverTools: (source, secret) => probe.discoverTools(source, secret),
  callTool: (source, secret, operationKey, _deliveryRecipe, input, budgetMs) => calls.callTool(source, secret, operationKey, input, budgetMs),
});

export const createProtocolRegistry = (adapters: ProtocolAdapters): ProtocolRegistry => ({
  supports: (protocol) => adapters[protocol] !== undefined,
  discover: async (protocol, source, secret) => adapters[protocol]?.discoverTools(source, secret),
  invoke: async (protocol, source, secret, operationKey, deliveryRecipe, input, budgetMs, credentialAudience) => {
    const adapter = adapters[protocol];
    if (adapter?.callTool === undefined) return { outcome: "refused", message: `Connect has no delivery adapter for ${protocol}.` };
    return adapter.callTool(source, secret, operationKey, deliveryRecipe, input, budgetMs, credentialAudience);
  },
});
