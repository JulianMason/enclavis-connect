import type { CommandResponse } from "./connection-commands.js";
import { isWireText, parseWireObject, type WireInput, type WireObject } from "../agents/wire-value.js";

const artifactIdPattern = /^[0-9a-f-]{36}$/;
const bridgeTokenPattern = /^[A-Za-z0-9_-]{43}$/;
type ResponseValue = Parameters<typeof JSON.stringify>[0];

/** The command seam needs app capabilities, not browser-server ownership. */
export interface McpAppBridge {
  openMcpApp(artifactId: string): {
    readonly schema: "McpAppOpenV1";
    readonly artifactId: string;
    readonly sha256: string;
    readonly declaredArtifactIds: readonly string[];
    readonly bridgeToken: string;
    readonly url: string;
  } | undefined;
  readMcpAppArtifact(bridgeToken: string, artifactId: string): {
    readonly schema: "McpAppArtifactReadV1";
    readonly artifactId: string;
    readonly sha256: string;
    readonly mediaType: string;
    readonly contentBase64: string;
  } | undefined;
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
export const handleMcpAppOpen = (browser: Pick<McpAppBridge, "openMcpApp">, raw: string): CommandResponse => {
  const artifactId = artifactIdFrom(parseRequest(raw));
  if (artifactId === undefined) return invalid("invalid_mcp_app_request");
  const app = browser.openMcpApp(artifactId);
  return app === undefined ? response(404, { error: "mcp_app_unavailable" }) : response(200, app);
};

/** Reads one declared bundle member; the Desktop keeps the bridge capability. */
export const handleMcpAppRead = (browser: Pick<McpAppBridge, "readMcpAppArtifact">, raw: string): CommandResponse => {
  const request = parseRequest(raw);
  const bridgeToken = request?.bridgeToken;
  const artifactId = artifactIdFrom(request);
  if (!isWireText(bridgeToken) || !bridgeTokenPattern.test(bridgeToken) || artifactId === undefined) return invalid("invalid_mcp_app_bridge_request");
  const artifact = browser.readMcpAppArtifact(bridgeToken, artifactId);
  return artifact === undefined ? response(404, { error: "mcp_app_bridge_unavailable" }) : response(200, artifact);
};
