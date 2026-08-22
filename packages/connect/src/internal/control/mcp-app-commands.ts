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
