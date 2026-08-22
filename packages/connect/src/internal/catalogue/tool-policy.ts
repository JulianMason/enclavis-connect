/** Policy is derived from the durable recipe, never from agent-supplied input. */
export type ToolPolicy = "allow" | "require_approval";

const readMethods = new Set(["GET", "HEAD", "OPTIONS"]);

const methodFromRecipe = (recipe: string | undefined): string | undefined => {
  if (recipe === undefined || recipe.length > 65_536) return undefined;
  try {
    const value: unknown = JSON.parse(recipe);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    const method = (value as { method?: unknown }).method;
    return typeof method === "string" ? method.toUpperCase() : undefined;
  } catch { return undefined; }
};

/** GraphQL's operation kind is its method: queries are read-only, mutations are not. */
const isGraphqlQuery = (recipe: string | undefined): boolean => {
  if (recipe === undefined || recipe.length > 65_536) return false;
  try {
    const value: unknown = JSON.parse(recipe);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      && (value as { schema?: unknown }).schema === "GraphqlDeliveryRecipeV1"
      && (value as { kind?: unknown }).kind === "query";
  } catch { return false; }
};

/** MCP reads are eligible only when the connected source declared that exact tool read-only. */
const isDeclaredMcpRead = (recipe: string | undefined): boolean => {
  if (recipe === undefined || recipe.length > 65_536) return false;
  try {
    const value: unknown = JSON.parse(recipe);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      && (value as { schema?: unknown }).schema === "McpDeliveryRecipeV1"
      && (value as { operationKey?: unknown }).operationKey !== undefined
      && typeof (value as { operationKey?: unknown }).operationKey === "string"
      && (value as { readOnly?: unknown }).readOnly === true;
  } catch { return false; }
};

/** Unknown and MCP operations are conservative: only declared safe reads bypass approval. */
export const policyForToolRecipe = (recipe: string | undefined): ToolPolicy =>
  isGraphqlQuery(recipe) || isDeclaredMcpRead(recipe) || readMethods.has(methodFromRecipe(recipe) ?? "") ? "allow" : "require_approval";
