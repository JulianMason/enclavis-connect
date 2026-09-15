import type { CommandResponse } from "./connection-commands.js";
import { isWireText, parseWireObject, type WireInput, type WireObject } from "../agents/wire-value.js";

const artifactIdPattern = /^[0-9a-f-]{36}$/;
const bridgeTokenPattern = /^[A-Za-z0-9_-]{43}$/;
const digestPattern = /^[a-f0-9]{64}$/;
type ResponseValue = Parameters<typeof JSON.stringify>[0];
export type McpAppReferenceV1 = { readonly artifactId: string; readonly authorityId?: "local" | "enclavis"; readonly sha256?: string; readonly mediaType?: string; readonly size?: number; readonly mcpApp?: boolean; readonly declaredArtifactIds?: readonly string[] };

/** The command seam needs app capabilities, not browser-server ownership. */
export interface McpAppBridge {
  openMcpApp(reference: McpAppReferenceV1): Promise<{
    readonly schema: "McpAppOpenV1";
    readonly artifactId: string;
    readonly sha256: string;
    readonly declaredArtifactIds: readonly string[];
    readonly bridgeToken: string;
    readonly url: string;
  } | undefined>;
  readMcpAppArtifact(bridgeToken: string, artifactId: string): Promise<{
    readonly schema: "McpAppArtifactReadV1";
    readonly artifactId: string;
    readonly sha256: string;
    readonly mediaType: string;
    readonly contentBase64: string;
  } | undefined>;
}

const response = (status: number, value: ResponseValue): CommandResponse => ({ status, body: JSON.stringify(value) });
const invalid = (error: string): CommandResponse => response(400, { error });
const parseRequest = (raw: string): WireObject | undefined => {
  try {
    // SAFETY: the JSON result is immediately reduced to the closed wire-object grammar.
    return parseWireObject(JSON.parse(raw) as WireInput);
  } catch {
    return undefined;
  }
};
const artifactIdFrom = (request: WireObject | undefined): string | undefined => {
  const artifactId = request?.artifactId;
  return isWireText(artifactId) && artifactIdPattern.test(artifactId) ? artifactId : undefined;
};

/** Opens exactly one immutable app artifact through the Desktop-only capability. */
export const handleMcpAppOpen = async (browser: Pick<McpAppBridge, "openMcpApp">, raw: string): Promise<CommandResponse> => {
  const request = parseRequest(raw);
  const artifactId = artifactIdFrom(request);
  if (artifactId === undefined) return invalid("invalid_mcp_app_request");
  const authorityId = request?.authorityId;
  const remote = authorityId === "enclavis";
  if (authorityId !== undefined && authorityId !== "local" && !remote) return invalid("invalid_mcp_app_request");
  if (remote && (!isWireText(request?.sha256) || !digestPattern.test(request.sha256) || !isWireText(request.mediaType) || !Number.isSafeInteger(request.size) || Number(request.size) < 1 || Number(request.size) > 512 * 1024 || request.mcpApp !== true || !Array.isArray(request.declaredArtifactIds) || !request.declaredArtifactIds.every((value) => isWireText(value) && artifactIdPattern.test(value)))) return invalid("invalid_mcp_app_request");
  const app = await browser.openMcpApp(remote ? { artifactId, authorityId: "enclavis", sha256: request!.sha256 as string, mediaType: request!.mediaType as string, size: Number(request!.size), mcpApp: true, declaredArtifactIds: request!.declaredArtifactIds as string[] } : { artifactId, authorityId: "local" });
  return app === undefined ? response(404, { error: "mcp_app_unavailable" }) : response(200, app);
};

/** Reads one declared bundle member; the Desktop keeps the bridge capability. */
export const handleMcpAppRead = async (browser: Pick<McpAppBridge, "readMcpAppArtifact">, raw: string): Promise<CommandResponse> => {
  const request = parseRequest(raw);
  const bridgeToken = request?.bridgeToken;
  const artifactId = artifactIdFrom(request);
  if (!isWireText(bridgeToken) || !bridgeTokenPattern.test(bridgeToken) || artifactId === undefined) return invalid("invalid_mcp_app_bridge_request");
  const artifact = await browser.readMcpAppArtifact(bridgeToken, artifactId);
  return artifact === undefined ? response(404, { error: "mcp_app_bridge_unavailable" }) : response(200, artifact);
};
