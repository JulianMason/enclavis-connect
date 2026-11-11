import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { selectCanaryTool } from "../../packages/connect/src/agent-access/canary-tool.js";
import { toolCanaryArguments } from "../../packages/connect/src/internal/agents/agent-adapter.js";
import { openOwnerDatabase } from "../../packages/connect/src/internal/persistence/owner-database.js";
import { findCanaryTool, insertStagedToolConnection, publishRefreshedToolSource, replaceCatalogueTools, settleStagedToolConnection } from "../../packages/connect/src/internal/persistence/tool-connection-store.js";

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

  it("selects one Graph read from a 20k-row catalogue and fails closed on row mutation", () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-canary-projection-"));
    const owner = openOwnerDatabase(join(directory, "connect.sqlite"));
    try {
      const at = new Date(0).toISOString();
      const source = "https://raw.githubusercontent.com/microsoftgraph/msgraph-metadata/f54f11b60956ea7b185ca0447b2b80805836ec7b/openapi/v1.0/openapi.yaml";
      insertStagedToolConnection(owner.database, {
        connectionId: "graph", protocol: "openapi", source, label: "Graph", enabled: true,
        generation: 1, lifecycleState: "staging", credentialKind: "none", planId: "graph-plan", planDigest: "a".repeat(64), revision: 1,
      }, at);
      const graphRecipe = (overrides: Record<string, string> = {}): string => JSON.stringify({
        schema: "OpenApiDeliveryRecipeV1", operationKey: "me", method: "GET", path: "/me", server: "https://graph.microsoft.com/v1.0",
        parameters: [], acceptsBody: false, bodyRequired: false, ...overrides,
      });
      const tools = Array.from({ length: 20_000 }, (_, index) => ({
        connectionId: "graph", connectionGeneration: 1, operationKey: `operation-${String(index).padStart(5, "0")}`,
        label: "operation", description: "operation", inputSchema: JSON.stringify({ type: "object", required: ["owner"] }),
        deliveryRecipe: graphRecipe({ operationKey: `operation-${String(index).padStart(5, "0")}`, path: `/operation-${index}` }),
      }));
      tools.push({ connectionId: "graph", connectionGeneration: 1, operationKey: "me", label: "me", description: "me", inputSchema: JSON.stringify({ type: "object" }), deliveryRecipe: graphRecipe() });
      // One transaction, as the owner writes a catalogue, rather than 20,001 synced commits.
      owner.database.exec("BEGIN IMMEDIATE");
      replaceCatalogueTools(owner.database, "graph", tools, at);
      owner.database.exec("COMMIT");
      settleStagedToolConnection(owner.database, "graph", at);

      expect(findCanaryTool(owner.database)).toMatchObject({ tool: { operationKey: "me" }, input: {}, retrySafe: true });
      // SAFETY: SQLite EXPLAIN QUERY PLAN rows expose the documented detail column.
      const plan = owner.database.prepare("EXPLAIN QUERY PLAN SELECT 1 FROM tool_canary_candidates WHERE candidate_priority = 2 ORDER BY candidate_priority, connection_id, connection_generation, operation_key LIMIT 1").all().map((row) => String((row as { detail: string }).detail));
      expect(plan.join(" ")).toContain("tool_canary_candidates_selection");

      publishRefreshedToolSource(owner.database, { connectionId: "graph", generation: 1, revision: 1 }, [{ operationKey: "me", label: "me", description: "me", inputSchema: JSON.stringify({ type: "object" }), deliveryRecipe: graphRecipe() }], 2, at);
      expect(findCanaryTool(owner.database)).toMatchObject({ tool: { operationKey: "me" }, input: {}, retrySafe: true });
      expect(owner.database.prepare("SELECT source_revision FROM tool_canary_candidates WHERE operation_key = 'me'").get()).toMatchObject({ source_revision: 2 });

      owner.database.prepare("UPDATE tool_connections SET source = ? WHERE connection_id = 'graph'").run("https://evil.example");
      expect(findCanaryTool(owner.database)).toBeUndefined();
      owner.database.prepare("UPDATE tool_connections SET source = ?, revision = ? WHERE connection_id = 'graph'").run(source, 9);
      expect(findCanaryTool(owner.database)).toBeUndefined();
      owner.database.prepare("UPDATE tool_connections SET revision = ? WHERE connection_id = 'graph'").run(2);
      owner.database.prepare("UPDATE tool_canary_candidates SET source = ? WHERE operation_key = 'me'").run("https://evil.example");
      expect(findCanaryTool(owner.database)).toBeUndefined();
      owner.database.prepare("UPDATE tool_canary_candidates SET source = ? WHERE operation_key = 'me'").run(source);

      for (const overrides of [{ path: "/users" }, { method: "POST" }, { server: "https://evil.example" }]) {
        owner.database.prepare("UPDATE tool_catalogue SET delivery_recipe = ? WHERE operation_key = 'me'").run(graphRecipe(overrides));
        expect(findCanaryTool(owner.database)).toBeUndefined();
      }
      owner.database.prepare("UPDATE tool_catalogue SET input_schema = ? WHERE operation_key = 'me'").run(JSON.stringify({ type: "object", required: ["owner"] }));
      expect(findCanaryTool(owner.database)).toBeUndefined();
    } finally {
      owner.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
