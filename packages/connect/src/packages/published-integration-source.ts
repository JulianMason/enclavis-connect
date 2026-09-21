import { createHash } from "node:crypto";
import type { PackageConnectionRecipeContributionV1, PackageManifestV1, PublishedIntegrationRequestV1, PublishedIntegrationSourceV1 } from "../contracts/types.js";
import { canonicalJson } from "../internal/canonical-json.js";
import type { PackageSourceSearchItemV1, PackageSourceSearchResultV1, PackageSourceSearchV1 } from "./index.js";

const registryUrl = "https://integrations.sh/api.json";
const maximumRegistryBytes = 4 * 1024 * 1024;
const hash = (value: string): string => createHash("sha256").update(value).digest("hex");
const text = (value: unknown, maximum = 4096): value is string => typeof value === "string" && value.length > 0 && value.length <= maximum;
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
type RegistrySurface = Readonly<{ id: string; kind: "mcp" | "openapi" | "graphql" | "cli"; slug: string; name: string; description: string; domain: string; connectUrl?: string; auth?: Readonly<{ kind?: string }> }>;
type Registry = Readonly<{ version: number; generatedAt: string; data: readonly RegistrySurface[] }>;

const readBounded = async (response: Response): Promise<string> => {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maximumRegistryBytes) throw new Error("published source registry is too large");
  if (response.body === null) throw new Error("published source registry has no body");
  const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
  while (true) {
    const part = await reader.read(); if (part.done) break;
    size += part.value.byteLength; if (size > maximumRegistryBytes) { await reader.cancel(); throw new Error("published source registry is too large"); }
    chunks.push(part.value);
  }
  const bytes = new Uint8Array(size); let offset = 0; for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
};
const fetchRegistry = async (): Promise<Registry> => {
  const controller = new AbortController(); const timeout = setTimeout(() => controller.abort(), 8_000); timeout.unref();
  try {
    const response = await fetch(registryUrl, { signal: controller.signal, redirect: "error", headers: { accept: "application/json", "cache-control": "no-cache", "user-agent": "enclavis-connect/0.1" } });
    if (!response.ok || response.headers.get("content-type")?.toLowerCase().includes("json") !== true) throw new Error("published source registry is unavailable");
    const parsed: unknown = JSON.parse(await readBounded(response));
    if (!record(parsed) || !Number.isSafeInteger(parsed.version) || !text(parsed.generatedAt, 128) || !Array.isArray(parsed.data) || parsed.data.length > 10_000) throw new Error("published source registry shape is invalid");
    const data: RegistrySurface[] = [];
    for (const raw of parsed.data) {
      if (!record(raw) || !text(raw.id, 512) || !text(raw.slug, 256) || !text(raw.name, 256) || !text(raw.description, 4096) || !text(raw.domain, 256) || !["mcp", "openapi", "graphql", "cli"].includes(String(raw.kind))) continue;
      const auth = record(raw.auth) && (raw.auth.kind === undefined || text(raw.auth.kind, 64)) ? { kind: raw.auth.kind as string | undefined } : undefined;
      data.push({ id: raw.id, kind: raw.kind as RegistrySurface["kind"], slug: raw.slug, name: raw.name, description: raw.description, domain: raw.domain, ...(text(raw.connectUrl, 2048) ? { connectUrl: raw.connectUrl } : {}), ...(auth === undefined ? {} : { auth }) });
    }
    return { version: Number(parsed.version), generatedAt: parsed.generatedAt, data };
  } finally { clearTimeout(timeout); }
};
const authStatus = (surface: RegistrySurface): "none" | "setup_required" | "unknown" => surface.auth?.kind === "none" ? "none" : surface.auth?.kind === undefined ? "unknown" : "setup_required";
const sourceFor = (surface: RegistrySurface): string | undefined => {
  if (surface.kind === "cli" || surface.connectUrl === undefined) return undefined;
  try { const url = new URL(surface.connectUrl); return url.protocol === "https:" && url.username === "" && url.password === "" ? url.href : undefined; } catch { return undefined; }
};
const surfaceDigest = (surface: RegistrySurface): string => hash(canonicalJson(surface) ?? "");
export class PublishedIntegrationSourceChangedError extends Error { constructor() { super("published source changed"); this.name = "PublishedIntegrationSourceChangedError"; } }

export const searchPublishedIntegrationSources = async (query: PackageSourceSearchV1): Promise<PackageSourceSearchResultV1> => {
  const registry = await fetchRegistry(); const needle = query.query.toLowerCase();
  const matches = registry.data.filter((item) => needle.length === 0 || `${item.name} ${item.description} ${item.domain} ${item.slug}`.toLowerCase().includes(needle));
  const results = matches.slice(query.offset, query.offset + query.limit).map((item) => {
    const source = sourceFor(item); const unsupportedReason = item.kind === "cli" ? "cli_surface_not_reviewable" : source === undefined ? "missing_source_url" : undefined;
    const expectedDigest = surfaceDigest(item);
    const status: PackageSourceSearchItemV1["status"] = unsupportedReason === undefined ? authStatus(item) === "none" ? "ready" : "setup_required" : "unsupported";
    return {
      id: item.id,
      name: item.name,
      description: item.description,
      status,
      ...(unsupportedReason === undefined ? { install: { source: { kind: "integrations_surface" as const, domain: item.domain, surfaceSlug: item.slug, expectedDigest }, label: item.name, license: "MIT" } } : { reason: unsupportedReason }),
      attribution: { domain: item.domain, surfaceSlug: item.slug, surfaceKind: item.kind, registry: registryUrl, expectedDigest },
    };
  });
  return { schema: "PackageSourceSearchResultV1", source: "integrations", results, total: matches.length, sourceRevision: `${registry.version}:${registry.generatedAt}` };
};

export const normalizePublishedIntegrationSource = async (request: PublishedIntegrationRequestV1): Promise<PackageManifestV1> => {
  const registry = await fetchRegistry();
  const surface = registry.data.find((item) => item.domain === request.domain && item.slug === request.surfaceSlug);
  if (surface === undefined || surfaceDigest(surface) !== request.expectedDigest) throw new PublishedIntegrationSourceChangedError();
  const source = sourceFor(surface); if (source === undefined || surface.kind === "cli") throw new Error("published source is not installable");
  const selectedProtocol: "mcp" | "openapi" | "graphql" = surface.kind; const status = authStatus(surface);
  const contribution: PackageConnectionRecipeContributionV1 = { kind: "connection_recipe", contributionId: `connection-recipe-${surface.slug}`, label: surface.name, protocol: selectedProtocol, source };
  const storedSource: PublishedIntegrationSourceV1 = { ...request, locator: `${registryUrl}#${surface.id}`, descriptor: { kind: selectedProtocol, name: surface.name, description: surface.description, source, authStatus: status } };
  const unsigned = { schema: "PackageManifestV1" as const, packageId: `integrations.${hash(`${surface.domain}/${surface.slug}`).slice(0, 24)}`, revision: 1, label: surface.name, source: storedSource, license: "MIT", rootSha256: "", contributions: [contribution] as const };
  return Object.freeze({ ...unsigned, rootSha256: hash(canonicalJson({ ...unsigned, rootSha256: undefined }) ?? "") });
};
