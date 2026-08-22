import type { ArtifactStore } from "./local-owner.js";

const maximumMcpAppBytes = 512 * 1024;
const maximumDeclaredArtifacts = 16;
const artifactIdPattern = /^[0-9a-f-]{36}$/;
const mcpAppBundleMediaType = "application/vnd.enclavis.mcp-app-bundle+json";
const declaredExternal = /<(?:script|link|iframe|img|audio|video|source|embed|object|track)\b[^>]*\b(?:src|href|poster|srcset)\s*=\s*["']?\s*(?!data:image\/)[^\s"'>]+|\b(?:action|formaction)\s*=\s*["']?\s*[^\s"'>]+|\burl\(\s*["']?\s*(?!data:image\/)[^)"']+/i;

export interface McpAppArtifactV1 {
  readonly schema: "McpAppArtifactV1";
  /** The capability-bearing artifact: either an HTML document or its bundle. */
  readonly artifactId: string;
  readonly sha256: string;
  readonly html: string;
  /** The full immutable bundle the app is permitted to reference in future. */
  readonly declaredArtifactIds: readonly string[];
}

interface McpAppBundleV1 {
  readonly schema: "McpAppBundleV1";
  readonly entryArtifactId: string;
  readonly artifactIds: readonly string[];
}

const mediaType = (value: string): string => value.toLowerCase().split(";", 1)[0]!;

/**
 * The source-side admission check used before a remote MCP resource can become
 * an immutable local artifact. Keeping it beside the browser reader prevents
 * discovery and rendering from disagreeing about what an MCP App is.
 */
export const isMcpAppDocument = (bytes: Buffer, declaredMediaType: string): boolean => {
  if (mediaType(declaredMediaType) !== "text/html" || bytes.byteLength === 0 || bytes.byteLength > maximumMcpAppBytes) return false;
  const html = bytes.toString("utf8");
  return Buffer.from(html, "utf8").equals(bytes)
    && !declaredExternal.test(html)
    && !/<meta\b[^>]*\bhttp-equiv\s*=\s*["']?refresh/i.test(html)
    && !/<base\b/i.test(html);
};

/**
 * Materializes a source-provided app as the smallest valid immutable bundle.
 * The catalogue points to the bundle, never at mutable upstream bytes. Future
 * source formats can add declared siblings without changing that capability.
 */
export const storeMcpAppBundle = (artifacts: ArtifactStore, bytes: Buffer, declaredMediaType: string, label: string, at: string): string => {
  if (!isMcpAppDocument(bytes, declaredMediaType)) throw new Error("Connect refused an invalid MCP App resource");
  // The artifact owner admits labels up to 256 characters. Reserve the suffix
  // before storing so a legal connection and tool label cannot turn into a
  // late staging failure merely because this helper names its sibling bundle.
  const bundleLabel = `${label.slice(0, 249)} bundle`;
  const entry = artifacts.put(bytes, declaredMediaType, label.slice(0, 256), at);
  const bundle = artifacts.put(
    Buffer.from(JSON.stringify({ schema: "McpAppBundleV1", entryArtifactId: entry.artifactId, artifactIds: [entry.artifactId] })),
    mcpAppBundleMediaType,
    bundleLabel,
    at,
  );
  return bundle.artifactId;
};

const readHtml = (artifacts: ArtifactStore, artifactId: string): Omit<McpAppArtifactV1, "declaredArtifactIds"> | undefined => {
  const stored = artifacts.readCurrent(artifactId);
  if (!stored || !isMcpAppDocument(stored.bytes, stored.mediaType)) return undefined;
  const html = stored.bytes.toString("utf8");
  return { schema: "McpAppArtifactV1", artifactId: stored.artifactId, sha256: stored.sha256, html };
};

const parseBundle = (bytes: Buffer): McpAppBundleV1 | undefined => {
  if (bytes.byteLength === 0 || bytes.byteLength > maximumMcpAppBytes) return undefined;
  const json = bytes.toString("utf8");
  if (!Buffer.from(json, "utf8").equals(bytes)) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch { return undefined; }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const value = parsed as Record<string, unknown>;
  if (value.schema !== "McpAppBundleV1" || typeof value.entryArtifactId !== "string" || !artifactIdPattern.test(value.entryArtifactId) || !Array.isArray(value.artifactIds) || value.artifactIds.length === 0 || value.artifactIds.length > maximumDeclaredArtifacts) return undefined;
  if (!value.artifactIds.every((artifactId): artifactId is string => typeof artifactId === "string" && artifactIdPattern.test(artifactId))) return undefined;
  const artifactIds = value.artifactIds as string[];
  if (new Set(artifactIds).size !== artifactIds.length || !artifactIds.includes(value.entryArtifactId)) return undefined;
  return { schema: "McpAppBundleV1", entryArtifactId: value.entryArtifactId, artifactIds };
};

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
  if (!artifacts || !artifactIdPattern.test(artifactId)) return undefined;
  const direct = readHtml(artifacts, artifactId);
  if (direct) return { ...direct, declaredArtifactIds: [artifactId] };
  const stored = artifacts.readCurrent(artifactId);
  if (!stored || mediaType(stored.mediaType) !== mcpAppBundleMediaType) return undefined;
  const bundle = parseBundle(stored.bytes);
  if (!bundle || !bundle.artifactIds.every((declaredArtifactId) => artifacts.readCurrent(declaredArtifactId) !== undefined)) return undefined;
  const entry = readHtml(artifacts, bundle.entryArtifactId);
  return entry === undefined ? undefined : { ...entry, artifactId, declaredArtifactIds: bundle.artifactIds };
};

/** Headers on the distinct app document, in addition to the iframe sandbox. */
// The dedicated Desktop shell serves the document from this same loopback
// origin and embeds it in a sandboxed iframe. `frame-ancestors 'none'` would
// reject that intended renderer before its iframe sandbox can remove origin,
// storage and host bridges; `self` admits only this shell, never a website.
export const mcpAppCsp = "default-src 'none'; base-uri 'none'; connect-src 'none'; font-src 'none'; form-action 'none'; frame-ancestors 'self'; frame-src 'none'; img-src data:; media-src 'none'; object-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; worker-src 'none'; sandbox allow-scripts";
