import { describe, expect, it, vi } from "vitest";
import { handleConnectionPrepare } from "../../packages/connect/src/internal/control/connection-commands.js";
import type { Connections } from "../../packages/connect/src/connections/index.js";

describe("the connection control boundary", () => {
  it("preserves curated OAuth profile and authorization parameters into the owner", async () => {
    let received: unknown;
    const connections: Connections = {
      snapshot: vi.fn(),
      prepare: vi.fn(async (command) => { received = command; return { schema: "ConnectionPlanV1", status: "rejected", planId: "plan", reason: "invalid_command" }; }),
      apply: vi.fn(),
    } as unknown as Connections;
    const response = await handleConnectionPrepare(connections, JSON.stringify({
      kind: "add_model", provider: "OpenAI Codex", endpoint: "https://chatgpt.com/backend-api/codex",
      credential: {
        kind: "oauth", provider: "OpenAI Codex", authorizationEndpoint: "https://auth.openai.com/oauth/authorize",
        tokenEndpoint: "https://auth.openai.com/oauth/token", clientId: "public-client", scopes: ["openid"],
        subscriptionProfile: "codex_subscription", authorizationParameters: { prompt: "login", codex_cli_simplified_flow: "true" },
      },
    }));
    expect(response.status).toBe(200);
    expect(received).toMatchObject({ kind: "add_model", credential: { subscriptionProfile: "codex_subscription", authorizationParameters: { prompt: "login", codex_cli_simplified_flow: "true" } } });
  });
});
