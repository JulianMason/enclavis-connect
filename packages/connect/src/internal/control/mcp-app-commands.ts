import type { BrowserServer } from "./browser-server.js";
import type { CommandResponse } from "./connection-commands.js";

const artifactIdPattern = /^[0-9a-f-]{36}$/;

/** Opens exactly one immutable app artifact through the Desktop-only capability. */
export const handleMcpAppOpen = (browser: Pick<BrowserServer, "openMcpApp">, raw: string): CommandResponse => {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return { status: 400, body: JSON.stringify({ error: "invalid_mcp_app_request" }) }; }
  const artifactId = typeof value === "object" && value !== null && !Array.isArray(value) ? (value as { artifactId?: unknown }).artifactId : undefined;
  if (typeof artifactId !== "string" || !artifactIdPattern.test(artifactId)) return { status: 400, body: JSON.stringify({ error: "invalid_mcp_app_request" }) };
  const app = browser.openMcpApp(artifactId);
  return app === undefined ? { status: 404, body: JSON.stringify({ error: "mcp_app_unavailable" }) } : { status: 200, body: JSON.stringify(app) };
};

/** Reads one declared bundle member; the Desktop keeps the bridge capability. */
export const handleMcpAppRead = (browser: Pick<BrowserServer, "readMcpAppArtifact">, raw: string): CommandResponse => {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return { status: 400, body: JSON.stringify({ error: "invalid_mcp_app_bridge_request" }) }; }
  const record = typeof value === "object" && value !== null && !Array.isArray(value) ? value as { bridgeToken?: unknown; artifactId?: unknown } : undefined;
  if (typeof record?.bridgeToken !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(record.bridgeToken) || typeof record.artifactId !== "string" || !artifactIdPattern.test(record.artifactId)) return { status: 400, body: JSON.stringify({ error: "invalid_mcp_app_bridge_request" }) };
  const artifact = browser.readMcpAppArtifact(record.bridgeToken, record.artifactId);
  return artifact === undefined ? { status: 404, body: JSON.stringify({ error: "mcp_app_bridge_unavailable" }) } : { status: 200, body: JSON.stringify(artifact) };
};
