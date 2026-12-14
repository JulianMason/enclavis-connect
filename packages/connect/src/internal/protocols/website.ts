import { sendOutbound } from "../upstream/http-request.js";
import type { ProtocolAdapter } from "./registry.js";

/**
 * Websites are a distinct, deliberately tiny capability.  A connection grants
 * read-only access to one web origin; it is not a server-side HTTP client.
 * There are no credentials, arbitrary headers, methods, or cross-origin URLs.
 */
const maximumPageBytes = 1024 * 1024;
const maximumRecipeBytes = 4096;
interface Recipe { readonly schema: "GovernedWebsiteDeliveryRecipeV1"; readonly operationKey: "website.read"; readonly origin: string }

const origin = (source: string): string | undefined => {
  try {
    const parsed = new URL(source);
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username !== "" || parsed.password !== "") return undefined;
    return parsed.origin;
  } catch { return undefined; }
};
const recipeFor = (value: string): string => JSON.stringify({ schema: "GovernedWebsiteDeliveryRecipeV1", operationKey: "website.read", origin: value } satisfies Recipe);
const recipe = (value: string | undefined, key: string): Recipe | undefined => {
  if (key !== "website.read" || value === undefined || value.length > maximumRecipeBytes) return undefined;
  try {
    const item = JSON.parse(value) as Partial<Recipe>;
    return item.schema === "GovernedWebsiteDeliveryRecipeV1" && item.operationKey === "website.read" && typeof item.origin === "string" && origin(item.origin) === item.origin ? item as Recipe : undefined;
  } catch { return undefined; }
};
const pageAt = (site: string, page: unknown): URL | undefined => {
  if (page !== undefined && (typeof page !== "string" || !page.startsWith("/") || page.startsWith("//") || page.length > 2048)) return undefined;
  try { const target = new URL(page ?? "/", site); return target.origin === site ? target : undefined; } catch { return undefined; }
};

export const createGovernedWebsiteProtocolAdapter = (): ProtocolAdapter => ({
  discoverTools: async (source, secret) => {
    const site = origin(source);
    // Authentication or browser automation would be a different future
    // capability.  This release never puts a stored credential on a website
    // request, even when a caller accidentally supplies one.
    if (site === undefined || secret !== undefined) return undefined;
    return { serverLabel: new URL(site).host, protocolVersion: "GovernedWebsiteV1", tools: [{ operationKey: "website.read", label: "Read page", description: "Read a public page at this configured website origin. The page must be an absolute same-origin path.", inputSchema: JSON.stringify({ type: "object", properties: { page: { type: "string", description: "An absolute same-origin path, for example /docs/getting-started" } }, additionalProperties: false }), deliveryRecipe: recipeFor(site) }] };
  },
  callTool: async (_source, secret, operationKey, deliveryRecipe, input, budgetMs, _audience, context) => {
    const operation = recipe(deliveryRecipe, operationKey);
    if (operation === undefined) return { outcome: "refused", message: "This website catalogue entry has no valid durable delivery recipe; reconnect the source." };
    if (secret !== undefined) return { outcome: "refused", message: "Governed websites are public read-only connections and cannot carry an owner credential." };
    if (Object.keys(input).some((key) => key !== "page")) return { outcome: "refused", message: "A governed website read accepts only a same-origin page path." };
    const target = pageAt(operation.origin, input.page);
    if (target === undefined) return { outcome: "refused", message: "The website page must be an absolute path at the configured origin." };
    try {
      const answer = await sendOutbound({ withdrawn: context?.withdrawn, url: target.toString(), method: "GET", headers: { accept: "text/html, text/plain, application/json;q=0.9" }, timeoutMs: Math.max(1, Math.min(30_000, budgetMs ?? 30_000)), overallTimeoutMs: Math.max(1, Math.min(30_000, budgetMs ?? 30_000)), maximumBytes: maximumPageBytes });
      if (answer.status < 200 || answer.status > 299) return { outcome: "refused", message: `The website returned HTTP ${answer.status}.` };
      return { outcome: "answered", result: { url: target.toString(), contentType: answer.headers["content-type"] ?? "", body: answer.body } };
    } catch { return { outcome: "unreachable", message: "The website did not answer." }; }
  },
});
