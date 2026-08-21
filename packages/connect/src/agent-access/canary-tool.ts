/**
 * Whether an agent attachment can honestly invoke a tool with no owner input.
 *
 * This is deliberately a small schema question, not a second schema validator:
 * it only chooses a harmless attachment probe.  Invocation remains the
 * protocol adapter's authority and validates the actual request.
 */
export const acceptsEmptyCanaryInput = (inputSchema: string): boolean => {
  try {
    const schema = JSON.parse(inputSchema) as { readonly required?: unknown; readonly minProperties?: unknown; readonly anyOf?: unknown; readonly oneOf?: unknown };
    if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return false;
    return (schema.required === undefined || (Array.isArray(schema.required) && schema.required.length === 0))
      && (schema.minProperties === undefined || schema.minProperties === 0)
      && schema.anyOf === undefined
      && schema.oneOf === undefined;
  } catch { return false; }
};
export const selectCanaryTool = <T extends { readonly inputSchema: string }>(tools: readonly T[]): T | undefined =>
  tools.find((tool) => acceptsEmptyCanaryInput(tool.inputSchema)) ?? tools[0];
