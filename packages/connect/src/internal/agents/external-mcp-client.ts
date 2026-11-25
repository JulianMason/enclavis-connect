import type { AttachmentRow } from "../persistence/attachment-store.js";

/**
 * The one configurable MCP client slot owned by AgentAccess.
 *
 * It is deliberately a fixed attachment identity, not a client registry. The
 * attachment row already owns generation, Toolkit selection and credential
 * revocation, so another table or bearer namespace would only duplicate that
 * authority.
 */
export const externalMcpAgentId = "external-mcp-client";
export const externalMcpDisplayName = "Other MCP app";
export const externalMcpMarker = "external-mcp-client:streamable-http";
export const externalMcpDeliveryMode = "one_time_bearer";
/** What the owner hears when the new pass could not be kept. */
export const externalMcpPassNotKept = `Connect could not keep a new pass for ${externalMcpDisplayName} in your keychain, so it kept no new pass and gave none out. Attach ${externalMcpDisplayName} again.`;

export const isExternalMcpAttachment = (row: Pick<AttachmentRow, "agentId" | "binaryPath" | "deliveryMode">): boolean =>
  row.agentId === externalMcpAgentId
  && row.binaryPath === externalMcpMarker
  && row.deliveryMode === externalMcpDeliveryMode;

export const externalMcpScopedPath = (toolkitId: string): string => `/mcp/toolkits/${encodeURIComponent(toolkitId)}`;


/** An MCP app that signed in by itself is its own harness, known by the client id it registered. */
export const signedInAppAgentId = (clientId: string): string => `mcp-app-${clientId}`;
export const signedInAppClientId = (agentId: string): string | undefined => /^mcp-app-([0-9a-f-]{36})$/.exec(agentId)?.[1];
