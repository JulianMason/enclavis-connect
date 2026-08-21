import type { ToolProtocolV1 } from "../../contracts/types.js";
import type { ToolSourceDiscovery, ToolSourceProbe } from "../upstream/mcp-client.js";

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
}

export type ProtocolAdapters = Partial<Record<ToolProtocolV1, ToolSourceProbe>>;

export const createProtocolRegistry = (adapters: ProtocolAdapters): ProtocolRegistry => ({
  supports: (protocol) => adapters[protocol] !== undefined,
  discover: async (protocol, source, secret) => adapters[protocol]?.discoverTools(source, secret),
});
