import { createHash } from "node:crypto";
import type { PackageConnectionRecipeContributionV1, PackageManifestV1, PublishedIntegrationRequestV1, PublishedIntegrationSourceV1 } from "../contracts/types.js";
import { canonicalJson } from "../internal/canonical-json.js";
import { sendOutbound } from "../internal/upstream/http-request.js";
import type { PackageSourceSearchItemV1, PackageSourceSearchResultV1, PackageSourceSearchV1 } from "./index.js";

const registryUrl = "https://integrations.sh/api.json";
const maximumRegistryBytes = 4 * 1024 * 1024;
const hash = (value: string): string => createHash("sha256").update(value).digest("hex");
const text = (value: unknown, maximum = 4096): value is string => typeof value === "string" && value.length > 0 && value.length <= maximum;
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
type RegistrySurface = Readonly<{ id: string; kind: "mcp" | "openapi" | "graphql" | "cli"; slug: string; name: string; description: string; domain: string; connectUrl?: string; auth?: Readonly<{ kind?: string }> }>;
type Registry = Readonly<{ version: number; generatedAt: string; data: readonly RegistrySurface[] }>;

/** The registry could not be reached or read. A missing outside list, not a fault in Connect. */
export class PublishedIntegrationSourceUnavailableError extends Error { constructor() { super("published source registry is unavailable"); this.name = "PublishedIntegrationSourceUnavailableError"; } }

const fetchRegistry = async (): Promise<Registry> => {
  let parsed: unknown;
  try {
    const response = await sendOutbound({ url: registryUrl, method: "GET", headers: { accept: "application/json", "cache-control": "no-cache", "user-agent": "enclavis-connect/0.1" }, timeoutMs: 8_000, overallTimeoutMs: 8_000, maximumBytes: maximumRegistryBytes });
    if (response.status < 200 || response.status > 299 || response.headers["content-type"]?.toLowerCase().includes("json") !== true) throw new PublishedIntegrationSourceUnavailableError();
    parsed = JSON.parse(response.body);
  } catch { throw new PublishedIntegrationSourceUnavailableError(); }
  if (!record(parsed) || !Number.isSafeInteger(parsed.version) || !text(parsed.generatedAt, 128) || !Array.isArray(parsed.data) || parsed.data.length > 10_000) throw new PublishedIntegrationSourceUnavailableError();
  const data: RegistrySurface[] = [];
  for (const raw of parsed.data) {
    if (!record(raw) || !text(raw.id, 512) || !text(raw.slug, 256) || !text(raw.name, 256) || !text(raw.description, 4096) || !text(raw.domain, 256) || !["mcp", "openapi", "graphql", "cli"].includes(String(raw.kind))) continue;
    const auth = record(raw.auth) && (raw.auth.kind === undefined || text(raw.auth.kind, 64)) ? { kind: raw.auth.kind as string | undefined } : undefined;
    data.push({ id: raw.id, kind: raw.kind as RegistrySurface["kind"], slug: raw.slug, name: raw.name, description: raw.description, domain: raw.domain, ...(text(raw.connectUrl, 2048) ? { connectUrl: raw.connectUrl } : {}), ...(auth === undefined ? {} : { auth }) });
  }
  return { version: Number(parsed.version), generatedAt: parsed.generatedAt, data };
};
/* The list the window searches comes from one kept copy: a window load does not fetch the whole
   registry again, and a registry that cannot be reached leaves the last copy in use until the next try. */
const keptForMs = 15 * 60_000;
let kept: Readonly<{ registry: Registry; readAt: number }> | undefined;
let reading: Promise<Registry> | undefined;
const keptRegistry = async (): Promise<Registry> => {
  if (kept !== undefined && Date.now() - kept.readAt < keptForMs) return kept.registry;
  reading ??= fetchRegistry().then((registry) => { kept = { registry, readAt: Date.now() }; return registry; }).finally(() => { reading = undefined; });
  try { return await reading; } catch (error) { if (kept === undefined) throw error; kept = { registry: kept.registry, readAt: Date.now() }; return kept.registry; }
};
const authStatus = (surface: RegistrySurface): "none" | "setup_required" | "unknown" => surface.auth?.kind === "none" ? "none" : surface.auth?.kind === undefined ? "unknown" : "setup_required";
const sourceFor = (surface: RegistrySurface): string | undefined => {
  if (surface.kind === "cli" || surface.connectUrl === undefined) return undefined;
  try { const url = new URL(surface.connectUrl); return url.protocol === "https:" && url.username === "" && url.password === "" ? url.href : undefined; } catch { return undefined; }
};
const surfaceDigest = (surface: RegistrySurface): string => hash(canonicalJson(surface) ?? "");
export class PublishedIntegrationSourceChangedError extends Error { constructor() { super("published source changed"); this.name = "PublishedIntegrationSourceChangedError"; } }

export const searchPublishedIntegrationSources = async (query: PackageSourceSearchV1): Promise<PackageSourceSearchResultV1> => {
  const registry = await keptRegistry(); const needle = query.query.toLowerCase();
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
