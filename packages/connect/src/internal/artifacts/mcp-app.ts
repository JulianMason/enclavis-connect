import type { ArtifactStore } from "./local-owner.js";

const maximumMcpAppBytes = 512 * 1024;
const artifactIdPattern = /^[0-9a-f-]{36}$/;
const declaredExternal = /<(?:script|link|iframe|img|audio|video|source|embed|object|track)\b[^>]*\b(?:src|href|poster|srcset)\s*=\s*["']?\s*(?!data:image\/)[^\s"'>]+|\b(?:action|formaction)\s*=\s*["']?\s*[^\s"'>]+|\burl\(\s*["']?\s*(?!data:image\/)[^)"']+/i;

export interface McpAppArtifactV1 {
  readonly schema: "McpAppArtifactV1";
  readonly artifactId: string;
  readonly sha256: string;
  readonly html: string;
}

/**
 * The sole admission boundary for an artifact opened as an MCP App.
 *
 * It deliberately accepts one immutable, self-contained HTML document only.
 * An app may have inline scripts and styles for its own interaction, but every
 * external resource is refused before the browser's deny-by-default CSP gets a
 * second chance to block it.  The Desktop host never gives this document an
 * agent grant, browser session, filesystem path, or daemon command channel.
 */
export const readMcpAppArtifact = (artifacts: ArtifactStore | undefined, artifactId: string): McpAppArtifactV1 | undefined => {
  if (!artifactIdPattern.test(artifactId)) return undefined;
  const stored = artifacts?.read(artifactId);
  if (!stored || stored.mediaType.toLowerCase().split(";", 1)[0] !== "text/html" || stored.bytes.byteLength === 0 || stored.bytes.byteLength > maximumMcpAppBytes) return undefined;
  const html = stored.bytes.toString("utf8");
  // Invalid UTF-8 is not a stable UI document. Re-encoding also makes a
  // malformed byte sequence fail before it can acquire browser semantics.
  if (!Buffer.from(html, "utf8").equals(stored.bytes) || declaredExternal.test(html) || /<meta\b[^>]*\bhttp-equiv\s*=\s*["']?refresh/i.test(html) || /<base\b/i.test(html)) return undefined;
  return { schema: "McpAppArtifactV1", artifactId, sha256: stored.sha256, html };
};

/** Headers on the distinct app document, in addition to the iframe sandbox. */
export const mcpAppCsp = "default-src 'none'; base-uri 'none'; connect-src 'none'; font-src 'none'; form-action 'none'; frame-ancestors 'none'; frame-src 'none'; img-src data:; media-src 'none'; object-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; worker-src 'none'; sandbox allow-scripts";
