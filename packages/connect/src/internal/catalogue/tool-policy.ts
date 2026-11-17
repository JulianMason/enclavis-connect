import type { ToolkitCapabilityV1 } from "../../contracts/types.js";

/** Policy is derived from the durable recipe, never from agent-supplied input. */
export type ToolPolicy = "allow" | "require_approval";

const readMethods = new Set(["GET", "HEAD", "OPTIONS"]);

interface RecipeObject {
  readonly schema?: string | boolean;
  readonly kind?: string | boolean;
  readonly method?: string | boolean;
  readonly operationKey?: string | boolean;
  readonly readOnly?: string | boolean;
  readonly destructive?: string | boolean;
  readonly origin?: string | boolean;
  readonly requiredCapability?: string | boolean;
}

const textField = (value: string | boolean | undefined): string | undefined => Object.prototype.toString.call(value) === "[object String]" ? String(value) : undefined;

const parseRecipeObject = (recipe: string | undefined): RecipeObject | undefined => {
  if (recipe === undefined || recipe.length > 65_536) return undefined;
  try {
    const value: unknown = JSON.parse(recipe);
    if (value === null || Array.isArray(value) || Object(value) !== value) return undefined;
    // SAFETY: JSON null, arrays, and primitives are rejected immediately above; JSON.parse creates a plain record.
    return value as RecipeObject;
  } catch { return undefined; }
};

const methodFromRecipe = (recipe: string | undefined): string | undefined => {
  const value = parseRecipeObject(recipe);
  const method = value?.method;
  return textField(method)?.toUpperCase();
};

/** GraphQL's operation kind is its method: queries are read-only, mutations are not. */
const isGraphqlQuery = (recipe: string | undefined): boolean => {
  const value = parseRecipeObject(recipe);
  return value?.schema === "GraphqlDeliveryRecipeV1" && value.kind === "query";
};

/** MCP reads are eligible only when the connected source declared that exact tool read-only. */
const isDeclaredMcpRead = (recipe: string | undefined): boolean => {
  const value = parseRecipeObject(recipe);
  return value?.schema === "McpDeliveryRecipeV1" && textField(value.operationKey) !== undefined && value.readOnly === true;
};

/** A governed website exposes exactly one credential-free same-origin GET capability. */
const isGovernedWebsiteRead = (recipe: string | undefined): boolean => {
  const value = parseRecipeObject(recipe);
  return value?.schema === "GovernedWebsiteDeliveryRecipeV1" && value.operationKey === "website.read" && textField(value.origin) !== undefined;
};

/** A built tool of the read class. Connect enforces the class at send time, so the recipe is not taken on trust. */
const isBuiltRead = (recipe: string | undefined): boolean => {
  const value = parseRecipeObject(recipe);
  return value?.schema === "BuiltToolDeliveryRecipeV1" && value.readOnly === true;
};

/** Unknown operations are conservative: only durable, typed read recipes bypass approval. */
export const policyForToolRecipe = (recipe: string | undefined): ToolPolicy =>
  isGraphqlQuery(recipe) || isDeclaredMcpRead(recipe) || isGovernedWebsiteRead(recipe) || isBuiltRead(recipe) || readMethods.has(methodFromRecipe(recipe) ?? "") ? "allow" : "require_approval";

/** A call that removes something: an HTTP DELETE, or an MCP tool its source declared destructive. Shown on the approval card. */
export const isDestructiveToolRecipe = (recipe: string | undefined): boolean => {
  const value = parseRecipeObject(recipe);
  return methodFromRecipe(recipe) === "DELETE" || value?.schema === "McpDeliveryRecipeV1" && value.destructive === true;
};

/** A future source declares this in its durable recipe; callers cannot opt in. */
export const requiredCapabilityForToolRecipe = (recipe: string | undefined): ToolkitCapabilityV1 | undefined =>
  textField(parseRecipeObject(recipe)?.requiredCapability) === "financial" ? "financial" : undefined;
