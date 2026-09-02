import type { ToolInvocationInputV1 } from "../internal/agents/agent-adapter.js";

/**
 * Whether an agent attachment can honestly invoke a tool with no owner input.
 *
 * This is deliberately a small schema question, not a second schema validator:
 * it only chooses a harmless attachment probe.  Invocation remains the
 * protocol adapter's authority and validates the actual request.
 */
export const acceptsEmptyCanaryInput = (inputSchema: string): boolean => {
  try {
    // SAFETY: this view is read-only and every field is checked against its expected literal below.
    const schema = JSON.parse(inputSchema) as { readonly required?: unknown; readonly minProperties?: unknown; readonly anyOf?: unknown; readonly oneOf?: unknown };
    if (Object.prototype.toString.call(schema) !== "[object Object]") return false;
    return (schema.required === undefined || (Array.isArray(schema.required) && schema.required.length === 0))
      && (schema.minProperties === undefined || schema.minProperties === 0)
      && schema.anyOf === undefined
      && schema.oneOf === undefined;
  } catch { return false; }
};

type CanaryTool = { readonly inputSchema: string; readonly operationKey: string; readonly source?: string; readonly deliveryRecipe?: string };
export interface SelectedCanaryTool<T> { readonly tool: T; readonly input: ToolInvocationInputV1; readonly retrySafe: boolean }

/**
 * Fixed public reads are the only source-specific probes declared today.
 *
 * The declaration is carried inside the adapter's own normalized recipe, not
 * by a source-controlled label or description.  Keeping this allow-list here
 * means an arbitrary Discovery document cannot turn attachment into a write or
 * cause Connect to invent an owner-specific value.
 */
const declaredSafeInput = (tool: CanaryTool): ToolInvocationInputV1 | undefined => {
  if (tool.deliveryRecipe === undefined) return undefined;
  try {
    // SAFETY: this view is read-only and every field used below is checked against its expected literal.
    const recipe = JSON.parse(tool.deliveryRecipe) as { readonly schema?: unknown; readonly operationKey?: unknown; readonly method?: unknown; readonly endpoint?: unknown; readonly path?: unknown; readonly server?: unknown; readonly kind?: unknown; readonly query?: unknown; readonly argumentNames?: unknown; readonly requiredArgumentNames?: unknown };
    if (tool.source === "https://mcp.deepwiki.com/mcp" && tool.operationKey === "read_wiki_structure" && recipe.schema === "McpDeliveryRecipeV1" && recipe.operationKey === "read_wiki_structure") return { repoName: "openai/codex" };
    if (recipe.schema === "OpenApiDeliveryRecipeV1" && recipe.operationKey === "rate-limit/get" && recipe.method === "GET" && recipe.path === "/rate_limit" && recipe.server === "https://api.github.com") return {};
    // Countries is the pinned public GraphQL source used by the C2 journey.
    // Validate the complete adapter-owned recipe, including the generated
    // operation and argument declaration, before selecting it as a canary.
    if (recipe.schema !== "GraphqlDeliveryRecipeV1" || recipe.operationKey !== "query.continents" || recipe.kind !== "query" || (recipe.endpoint !== "https://countries.trevorblades.com/" && recipe.endpoint !== "https://countries.trevorblades.com/graphql") || recipe.query !== "query Continents($filter: ContinentFilterInput) { continents(filter: $filter) { __typename } }" || !Array.isArray(recipe.argumentNames) || recipe.argumentNames.length !== 1 || recipe.argumentNames[0] !== "filter" || !Array.isArray(recipe.requiredArgumentNames) || recipe.requiredArgumentNames.length !== 0) return undefined;
    return {};
  } catch { return undefined; }
};

/**
 * A second attachment probe is permissible only for a durable recipe which
 * declares a read.  An unclassified MCP tool, or a POST/PUT/etc. operation,
 * remains strictly one-shot: a model failure must never duplicate its effect.
 */
const retrySafeRead = (tool: CanaryTool): boolean => {
  if (tool.deliveryRecipe === undefined) return false;
  try {
    // SAFETY: this view is read-only and every field used below is checked against its expected literal.
    const recipe = JSON.parse(tool.deliveryRecipe) as { readonly schema?: unknown; readonly method?: unknown; readonly kind?: unknown; readonly operationKey?: unknown };
    if (tool.source === "https://mcp.deepwiki.com/mcp" && tool.operationKey === "read_wiki_structure" && recipe.schema === "McpDeliveryRecipeV1" && recipe.operationKey === "read_wiki_structure") return true;
    if ((recipe.schema === "OpenApiDeliveryRecipeV1" || recipe.schema === "GoogleDiscoveryDeliveryRecipeV1" || recipe.schema === "CustomManifestDeliveryRecipeV1") && (recipe.method === "GET" || recipe.method === "HEAD")) return true;
    if (recipe.schema === "GraphqlDeliveryRecipeV1" && recipe.kind === "query") return true;
    return recipe.schema === "GovernedWebsiteDeliveryRecipeV1" && recipe.operationKey === "website.read";
  } catch { return false; }
};

/**
 * Discovery operations are not all public merely because they are GETs.  A
 * Google API catalogue can contain account-scoped reads alongside a public
 * operation (Books is one example), so generic empty-input selection must not
 * choose one.  Such sources need an explicit, source-owned canary declaration
 * handled by declaredSafeInput above.
 */
const eligibleGenericEmptyTool = (tool: CanaryTool): boolean => {
  if (tool.deliveryRecipe === undefined) return true;
  try {
    // SAFETY: only the parsed schema tag is inspected, and each accepted tag is compared to a fixed literal below.
    const recipe = JSON.parse(tool.deliveryRecipe) as { readonly schema?: unknown };
    return recipe.schema !== "GoogleDiscoveryDeliveryRecipeV1" && recipe.schema !== "GraphqlDeliveryRecipeV1";
  } catch { return false; }
};
const eligibleGenericEmptyRead = (tool: CanaryTool): boolean => retrySafeRead(tool) && eligibleGenericEmptyTool(tool);

export const selectCanaryTool = <T extends CanaryTool>(tools: readonly T[]): SelectedCanaryTool<T> | undefined => {
  // Explicit source-owned probes are stronger than a generic empty read: they
  // identify a known public operation and its safe input without inventing an
  // address or relying on catalogue ordering.
  for (const tool of tools) {
    const input = declaredSafeInput(tool);
    if (input !== undefined) return { tool, input, retrySafe: retrySafeRead(tool) };
  }
  // Prefer a bounded, retry-safe empty-input read before any provider-specific
  // probe.  Google Discovery reads are excluded unless the source declared an
  // explicit probe above; a GET may still require the owner's account.
  const emptyRead = tools.find((tool) => acceptsEmptyCanaryInput(tool.inputSchema) && eligibleGenericEmptyRead(tool));
  if (emptyRead !== undefined) return { tool: emptyRead, input: {}, retrySafe: true };
  const empty = tools.find((tool) => acceptsEmptyCanaryInput(tool.inputSchema) && eligibleGenericEmptyTool(tool));
  return empty === undefined ? undefined : { tool: empty, input: {}, retrySafe: retrySafeRead(empty) };
};
