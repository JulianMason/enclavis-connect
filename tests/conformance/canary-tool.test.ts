import { describe, expect, it } from "vitest";
import { selectCanaryTool } from "../../packages/connect/src/agent-access/canary-tool.js";
import { toolCanaryArguments } from "../../packages/connect/src/internal/agents/agent-adapter.js";

describe("agent tool canary selection", () => {
  it("prefers the pinned public Countries GraphQL canary over an empty operation", () => {
    const selected = selectCanaryTool([
      { operationKey: "private.empty", inputSchema: JSON.stringify({ type: "object" }), deliveryRecipe: JSON.stringify({ schema: "GoogleDiscoveryDeliveryRecipeV1", operationKey: "private.empty" }) },
      { operationKey: "query.continents", inputSchema: JSON.stringify({ type: "object", properties: { filter: { type: "string" } } }), deliveryRecipe: JSON.stringify({ schema: "GraphqlDeliveryRecipeV1", operationKey: "query.continents", kind: "query", endpoint: "https://countries.trevorblades.com/", argumentNames: ["filter"], requiredArgumentNames: [], query: "query Continents($filter: ContinentFilterInput) { continents(filter: $filter) { __typename } }" }) },
    ]);
    expect(selected).toMatchObject({ tool: { operationKey: "query.continents" }, input: {}, retrySafe: true });
  });

  it("uses unknown empty operations once, but prefers a declared GET", () => {
    expect(selectCanaryTool([{ operationKey: "read", inputSchema: JSON.stringify({ type: "object" }) }])).toMatchObject({ tool: { operationKey: "read" }, input: {}, retrySafe: false });
    expect(selectCanaryTool([
      { operationKey: "unknown", inputSchema: JSON.stringify({ type: "object" }) },
      { operationKey: "safe.get", inputSchema: JSON.stringify({ type: "object" }), deliveryRecipe: JSON.stringify({ schema: "OpenApiDeliveryRecipeV1", method: "GET" }) },
    ])).toMatchObject({ tool: { operationKey: "safe.get" }, input: {}, retrySafe: true });
  });

  it("prefers the pinned public GitHub rate-limit read over an anonymous endpoint that requires authorization", () => {
    const selected = selectCanaryTool([
      { operationKey: "activity/get-feeds", inputSchema: JSON.stringify({ type: "object" }), deliveryRecipe: JSON.stringify({ schema: "OpenApiDeliveryRecipeV1", operationKey: "activity/get-feeds", method: "GET", path: "/feeds", server: "https://api.github.com" }) },
      { operationKey: "rate-limit/get", inputSchema: JSON.stringify({ type: "object" }), deliveryRecipe: JSON.stringify({ schema: "OpenApiDeliveryRecipeV1", operationKey: "rate-limit/get", method: "GET", path: "/rate_limit", server: "https://api.github.com" }) },
    ]);
    expect(selected).toMatchObject({ tool: { operationKey: "rate-limit/get" }, input: {}, retrySafe: true });
  });

  it("prefers the pinned Microsoft Graph profile read over another empty GET", () => {
    const source = "https://raw.githubusercontent.com/microsoftgraph/msgraph-metadata/f54f11b60956ea7b185ca0447b2b80805836ec7b/openapi/v1.0/openapi.yaml";
    const recipe = (operationKey: string, path: string) => JSON.stringify({ schema: "OpenApiDeliveryRecipeV1", operationKey, method: "GET", path, server: "https://graph.microsoft.com/v1.0" });
    const selected = selectCanaryTool([
      { source, operationKey: "applications.get", inputSchema: JSON.stringify({ type: "object" }), deliveryRecipe: recipe("applications.get", "/applications") },
      { source, operationKey: "me.get", inputSchema: JSON.stringify({ type: "object" }), deliveryRecipe: recipe("me.get", "/me") },
    ]);
    expect(selected).toMatchObject({ tool: { operationKey: "me.get" }, input: {}, retrySafe: true });
  });

  it("does not accept a forged Countries GraphQL canary", () => {
    const selected = selectCanaryTool([
      { operationKey: "query.continents", inputSchema: JSON.stringify({ type: "object" }), deliveryRecipe: JSON.stringify({ schema: "GraphqlDeliveryRecipeV1", operationKey: "query.continents", kind: "query", endpoint: "https://countries.trevorblades.com/", argumentNames: ["filter"], requiredArgumentNames: [], query: "query Continents($filter: ContinentFilterInput) { continents(filter: $filter) { __typename } } forged" }) },
    ]);
    expect(selected).toBeUndefined();
  });

  it("accepts the canonical Countries GraphQL path used by installed sources", () => {
    const selected = selectCanaryTool([
      { operationKey: "query.continents", inputSchema: JSON.stringify({ type: "object" }), deliveryRecipe: JSON.stringify({ schema: "GraphqlDeliveryRecipeV1", operationKey: "query.continents", kind: "query", endpoint: "https://countries.trevorblades.com/graphql", argumentNames: ["filter"], requiredArgumentNames: [], query: "query Continents($filter: ContinentFilterInput) { continents(filter: $filter) { __typename } }" }) },
    ]);
    expect(selected).toMatchObject({ tool: { operationKey: "query.continents" }, input: {}, retrySafe: true });
  });

  it("gives each real tool canary the transition's explicit replay key", () => {
    expect(toolCanaryArguments({
      installation: { agentId: "test", displayName: "Test", binaryPath: "/bin/test", binaryVersion: "1", configPath: "/tmp/test", supported: true },
      surface: {
        modelOrigin: "http://127.0.0.1:43121", tokenEnvName: "ENCLAVIS_CONNECT_TOKEN", modelKey: "test-model",
        toolInvocation: { address: { schema: "ResourceAddressV1", authorityId: "local", resourceKind: "tool", connectionId: "source", connectionGeneration: 1, operationKey: "read" }, catalogueRevision: 4, input: { page: 1 } },
      },
      grantToken: "not-a-real-token", toolCanaryRequestId: "canary-unique", budgetMs: 1_000,
    })).toEqual({
      clientRequestId: "canary-unique",
      address: { schema: "ResourceAddressV1", authorityId: "local", resourceKind: "tool", connectionId: "source", connectionGeneration: 1, operationKey: "read" },
      catalogueRevision: 4,
      input: { page: 1 },
    });
  });
});
