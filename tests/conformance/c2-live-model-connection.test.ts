import { describe, expect, it } from "vitest";

import { connectC2LiveModel } from "../../scripts/c2-live-model-connection.mjs";

describe("C2 live model connection", () => {
  it("accepts async status and waiter callbacks", async () => {
    await expect(connectC2LiveModel({
      observer: { cdp: {} },
      config: { auth: "unsupported" },
      status: async () => ({}),
      eventually: async () => undefined,
    })).rejects.toThrow("requires auth=api_key or auth=oauth");
  });

  it("returns the exact canonical identity for a direct model connection", async () => {
    let statusCalls = 0;
    const status = async () => {
      statusCalls += 1;
      return statusCalls === 1 ? { product: { connections: { models: [] } } } : { product: { connections: { models: [{ connectionId: "direct-model", provider: "OpenAI", modelKey: "test-model", generation: 3 }] } } };
    };
    const observer = { cdp: { evaluate: async (script: string) => script.includes("modelPlan:") ? JSON.stringify({ modelPlan: true, modelAuthorization: false, modelMessage: "Connected.", sources: [] }) : undefined } };
    await expect(connectC2LiveModel({ observer, config: { auth: "api_key", endpoint: "https://example.test/v1", provider: "OpenAI", name: "test-model", key: "private" }, status, eventually: async (operation: () => Promise<unknown>) => operation() })).resolves.toEqual({ provider: "OpenAI", modelName: "test-model", connectionId: "direct-model", connectionGeneration: 3 });
  });
});
