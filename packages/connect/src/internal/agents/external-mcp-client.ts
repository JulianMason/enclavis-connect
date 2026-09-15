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
export const externalMcpDisplayName = "External MCP client";
export const externalMcpMarker = "external-mcp-client:streamable-http";
export const externalMcpDeliveryMode = "one_time_bearer";

export const isExternalMcpAttachment = (row: Pick<AttachmentRow, "agentId" | "binaryPath" | "deliveryMode">): boolean =>
  row.agentId === externalMcpAgentId
  && row.binaryPath === externalMcpMarker
  && row.deliveryMode === externalMcpDeliveryMode;

export const externalMcpScopedPath = (toolkitId: string): string => `/mcp/toolkits/${encodeURIComponent(toolkitId)}`;

