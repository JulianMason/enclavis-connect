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

type CanaryTool = { readonly inputSchema: string; readonly deliveryRecipe?: string };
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
    const recipe = JSON.parse(tool.deliveryRecipe) as { readonly schema?: unknown; readonly operationKey?: unknown; readonly canaryInput?: unknown; readonly method?: unknown; readonly path?: unknown; readonly server?: unknown };
    if (recipe.schema === "OpenApiDeliveryRecipeV1" && recipe.operationKey === "rate-limit/get" && recipe.method === "GET" && recipe.path === "/rate_limit" && recipe.server === "https://api.github.com") return {};
    const input = recipe.canaryInput;
    if (recipe.schema !== "GoogleDiscoveryDeliveryRecipeV1" || recipe.operationKey !== "volumes.list" || Object.prototype.toString.call(input) !== "[object Object]") return undefined;
    // SAFETY: the object-tag check immediately above excludes primitive and array JSON values.
    const inputObject = input as object;
    const keys = Object.keys(inputObject);
    // SAFETY: the preceding object/one-key checks constrain the representation before this field view.
    const query = (input as { readonly q?: unknown }).q;
    // SAFETY: the literal comparison below proves the field is the required string value.
    const expectedQuery = (input as { readonly q: string }).q;
    return keys.length === 1 && keys[0] === "q" && Object.prototype.toString.call(query) === "[object String]" && expectedQuery === "Enclavis Connect" ? { q: "Enclavis Connect" } : undefined;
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
    if ((recipe.schema === "OpenApiDeliveryRecipeV1" || recipe.schema === "GoogleDiscoveryDeliveryRecipeV1" || recipe.schema === "CustomManifestDeliveryRecipeV1") && (recipe.method === "GET" || recipe.method === "HEAD")) return true;
    if (recipe.schema === "GraphqlDeliveryRecipeV1" && recipe.kind === "query") return true;
    return recipe.schema === "GovernedWebsiteDeliveryRecipeV1" && recipe.operationKey === "website.read";
  } catch { return false; }
};

export const selectCanaryTool = <T extends CanaryTool>(tools: readonly T[]): SelectedCanaryTool<T> | undefined => {
  for (const tool of tools) {
    const input = declaredSafeInput(tool);
    if (input !== undefined) return { tool, input, retrySafe: retrySafeRead(tool) };
  }
  const empty = tools.find((tool) => acceptsEmptyCanaryInput(tool.inputSchema) && retrySafeRead(tool))
    ?? tools.find((tool) => acceptsEmptyCanaryInput(tool.inputSchema));
  return empty === undefined ? undefined : { tool: empty, input: {}, retrySafe: retrySafeRead(empty) };
};
