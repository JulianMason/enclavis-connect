import { describe, expect, it } from "vitest";
import { selectCanaryTool } from "../../packages/connect/src/agent-access/canary-tool.js";

describe("agent tool canary selection", () => {
  it("prefers an adapter-declared safe input over an empty but unactionable operation", () => {
    const selected = selectCanaryTool([
      { operationKey: "private.empty", inputSchema: JSON.stringify({ type: "object" }), deliveryRecipe: JSON.stringify({ schema: "GoogleDiscoveryDeliveryRecipeV1", operationKey: "private.empty" }) },
      { operationKey: "volumes.list", inputSchema: JSON.stringify({ type: "object", required: ["q"] }), deliveryRecipe: JSON.stringify({ schema: "GoogleDiscoveryDeliveryRecipeV1", operationKey: "volumes.list", canaryInput: { q: "Enclavis Connect" } }) },
    ]);
    expect(selected).toMatchObject({ tool: { operationKey: "volumes.list" }, input: { q: "Enclavis Connect" } });
  });

  it("uses empty input only when no adapter declared a safer call", () => {
    const selected = selectCanaryTool([{ operationKey: "read", inputSchema: JSON.stringify({ type: "object" }) }]);
    expect(selected).toMatchObject({ tool: { operationKey: "read" }, input: {} });
  });
});
