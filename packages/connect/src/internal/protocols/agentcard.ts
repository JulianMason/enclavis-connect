import type { ProtocolAdapter } from "./registry.js";
import { createHttpToolCallChannel, createHttpToolSourceProbe, type ToolCallChannel, type ToolSourceProbe } from "../upstream/mcp-client.js";

/** The user-scoped AgentCard MCP surface. Organization endpoints are not admitted. */
export const AGENTCARD_MCP_ENDPOINT = "https://mcp.agentcard.sh/mcp";

export const isAgentCardSource = (source: string): boolean => source === AGENTCARD_MCP_ENDPOINT;

/**
 * AgentCard speaks the same Streamable MCP wire protocol as ordinary sources.
 *
 * Its documented MCP responses do not provide a typed hosted receipt that
 * Connect can validate, so this adapter intentionally preserves ordinary MCP
 * invocation truth. It never manufactures purchase settlement or card data.
 */
export const createAgentCardProtocolAdapter = (
  probe: ToolSourceProbe = createHttpToolSourceProbe(),
  calls: ToolCallChannel = createHttpToolCallChannel(),
): ProtocolAdapter => ({
  discoverTools: async (source, secret) => {
    if (!isAgentCardSource(source)) return undefined;
    const discovered = await probe.discoverTools(source, secret);
    // The provider-side user surface is the one that exposes purchase; this
    // proves the bearer is user-scoped before Connections settles the row.
    return discovered?.tools.some((tool) => tool.operationKey === "buy") === true ? discovered : undefined;
  },
  callTool: (source, secret, operationKey, _deliveryRecipe, input, budgetMs) =>
    calls.callTool(source, secret, operationKey, input, budgetMs),
});
