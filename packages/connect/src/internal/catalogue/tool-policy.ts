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

/** Unknown and MCP operations are conservative: only declared safe reads bypass approval. */
export const policyForToolRecipe = (recipe: string | undefined): ToolPolicy =>
  readMethods.has(methodFromRecipe(recipe) ?? "") ? "allow" : "require_approval";
