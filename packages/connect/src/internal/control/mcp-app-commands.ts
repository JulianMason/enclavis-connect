import type { BrowserServer } from "./browser-server.js";
import type { CommandResponse } from "./connection-commands.js";

const artifactIdPattern = /^[0-9a-f-]{36}$/;
const bridgeTokenPattern = /^[A-Za-z0-9_-]{43}$/;

type JsonValue = string | number | boolean | null | readonly JsonValue[] | JsonRecord;
interface JsonRecord { readonly [key: string]: JsonValue | undefined }

const objectValue = (value: JsonValue): JsonRecord | undefined => {
  if (Object.prototype.toString.call(value) !== "[object Object]") return undefined;
  // SAFETY: the JSON object tag check above establishes the JsonRecord shape.
  return value as JsonRecord;
};

const stringValue = (value: JsonValue | undefined): string | undefined =>
  Object.prototype.toString.call(value) === "[object String]" ? String(value) : undefined;

const parseObject = (raw: string): JsonRecord | undefined => {
  try {
    // SAFETY: JSON.parse returns only the closed JsonValue grammar declared above.
    return objectValue(JSON.parse(raw) as JsonValue);
  } catch { return undefined; }
};

const artifactId = (value: JsonValue | undefined): string | undefined => {
  const candidate = stringValue(value);
  return candidate !== undefined && artifactIdPattern.test(candidate) ? candidate : undefined;
};

const bridgeToken = (value: JsonValue | undefined): string | undefined => {
  const candidate = stringValue(value);
  return candidate !== undefined && bridgeTokenPattern.test(candidate) ? candidate : undefined;
};

/** Opens exactly one immutable app artifact through the Desktop-only capability. */
export const handleMcpAppOpen = (browser: Pick<BrowserServer, "openMcpApp">, raw: string): CommandResponse => {
  const value = parseObject(raw);
  const candidate = artifactId(value?.artifactId);
  if (candidate === undefined) return { status: 400, body: JSON.stringify({ error: "invalid_mcp_app_request" }) };
  const app = browser.openMcpApp(candidate);
  return app === undefined ? { status: 404, body: JSON.stringify({ error: "mcp_app_unavailable" }) } : { status: 200, body: JSON.stringify(app) };
};

/** Reads one declared bundle member; the Desktop keeps the bridge capability. */
export const handleMcpAppRead = (browser: Pick<BrowserServer, "readMcpAppArtifact">, raw: string): CommandResponse => {
  const value = parseObject(raw);
  const token = bridgeToken(value?.bridgeToken);
  const candidate = artifactId(value?.artifactId);
  if (token === undefined || candidate === undefined) return { status: 400, body: JSON.stringify({ error: "invalid_mcp_app_bridge_request" }) };
  const artifact = browser.readMcpAppArtifact(token, candidate);
  return artifact === undefined ? { status: 404, body: JSON.stringify({ error: "mcp_app_bridge_unavailable" }) } : { status: 200, body: JSON.stringify(artifact) };
};
