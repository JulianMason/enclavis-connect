import { createHash } from "node:crypto";

const tag = (value) => Object.prototype.toString.call(value);
const string = (value) => tag(value) === "[object String]";

/** Hash bytes returned by the protocol's real source/introspection exchange. */
export const sourceBytesDigest = async (source, { fetchImplementation = fetch } = {}) => {
  const request = source.protocol === "mcp" ? {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "enclavis-c2-proof", version: "1" } } }),
  } : source.protocol === "graphql" ? {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ query: "query EnclavisSourceIdentity { __schema { queryType { name } } }" }),
  } : { method: "GET", headers: { accept: "*/*" } };
  const response = await fetchImplementation(source.source, { ...request, redirect: "follow", signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${source.label} source observation returned HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength === 0) throw new Error(`${source.label} source observation returned no bytes`);
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (!string(digest) || !/^[0-9a-f]{64}$/.test(digest)) throw new Error(`${source.label} source identity digest was invalid`);
  return digest;
};
