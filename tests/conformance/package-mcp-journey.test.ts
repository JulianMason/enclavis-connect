import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createLocalCatalogue } from "../../packages/connect/src/catalogue/local-owner.js";
import { createLocalConnections } from "../../packages/connect/src/connections/local-owner.js";
import { handlePackageRecipePrepare } from "../../packages/connect/src/internal/control/package-recipe-commands.js";
import { currentAuthorityRevision } from "../../packages/connect/src/internal/persistence/authority-revision.js";
import { openOwnerDatabase } from "../../packages/connect/src/internal/persistence/owner-database.js";
import { listCatalogueTools, listToolConnections } from "../../packages/connect/src/internal/persistence/tool-connection-store.js";
import { createMcpProtocolAdapter, createProtocolRegistry } from "../../packages/connect/src/internal/protocols/registry.js";
import { createHttpToolCallChannel, createHttpToolSourceProbe } from "../../packages/connect/src/internal/upstream/mcp-client.js";
import { createLocalPackages } from "../../packages/connect/src/packages/local-owner.js";
import { createOwnerConfirmation } from "../../packages/connect/src/contracts/validation.js";
import { createCodexPackageProjectionEffect } from "../../packages/connect/src/internal/agents/package-projection.js";
import { createProjectionOnlyAgentAccess } from "./support/package-agent-access.js";

const approve = (plan: { readonly planId: string; readonly planDigest: string }) => createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "approve", confirmationContext: "claude-mcp-package-journey", confirmedAt: new Date().toISOString() });

const localMcpServer = async (): Promise<{ readonly source: string; readonly calls: string[]; readonly close: () => Promise<void> }> => {
  const calls: string[] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (raw.length === 0) { response.writeHead(200).end(); return; }
      // SAFETY: the fixture accepts only the JSON-RPC request shape it emits below.
      const body = JSON.parse(raw) as { readonly id?: number; readonly method?: string };
      if (body.method !== undefined) calls.push(body.method);
      response.setHeader("content-type", "application/json"); response.setHeader("mcp-session-id", "local-test-session");
      if (body.id === undefined) { response.writeHead(202).end(); return; }
      const result = body.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "Local MCP", version: "1" } } : body.method === "tools/list" ? { tools: [{ name: "ping", title: "Ping", description: "A harmless probe", inputSchema: { type: "object", properties: {} } }] } : { content: [{ type: "text", text: "pong" }], isError: false };
      response.writeHead(200).end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || !("port" in Object(address))) throw new Error("MCP server did not bind");
  // SAFETY: Node's Server.address() is the sole I/O boundary; this check excludes its string form.
  const port = (address as { readonly port: number }).port;
  return { source: `http://127.0.0.1:${port}/mcp`, calls, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
};

describe("the packaged Claude MCP journey", () => {
  it("keeps a plugin recipe inert until Connections approval, then publishes and invokes through real MCP", async () => {
    const mcp = await localMcpServer();
    const root = mkdtempSync(join(tmpdir(), "enclavis-claude-mcp-package-"));
    const pluginRoot = join(root, "plugin"); mkdirSync(join(pluginRoot, ".claude-plugin"), { recursive: true }); mkdirSync(join(pluginRoot, "skills", "example"), { recursive: true });
    writeFileSync(join(pluginRoot, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "example", license: "MIT" })); writeFileSync(join(pluginRoot, "skills", "example", "SKILL.md"), "---\nname: example\ndescription: Portable skill\n---\n# Portable skill\n"); writeFileSync(join(pluginRoot, ".mcp.json"), JSON.stringify({ mcpServers: { local: { url: mcp.source } } }));
    let owner = openOwnerDatabase(join(root, "connect.sqlite"));
    const effect = createCodexPackageProjectionEffect({ installation: { agentId: "codex", displayName: "Codex", binaryPath: "/usr/local/bin/codex", binaryVersion: "0.145.0", configPath: join(root, "codex", "config.toml"), supported: true }, home: join(root, "codex"), attachmentGeneration: 1 });
    try {
      const packages = createLocalPackages({ database: owner.database, agentAccess: createProjectionOnlyAgentAccess(effect) });
      const packagePlan = await packages.prepare({ kind: "install", source: { kind: "claude_plugin_directory", rootPath: pluginRoot, locator: "file://claude-plugin" }, label: "Example", license: "MIT", desiredState: "enabled" });
      expect(packagePlan.status).toBe("ready"); if (packagePlan.status !== "ready") throw new Error("expected Package plan");
      await expect(packages.apply(packagePlan.planId, approve(packagePlan))).resolves.toMatchObject({ status: "applied", lifecycleState: "enabled" }); expect(listToolConnections(owner.database)).toHaveLength(0);
      const recipe = (await packages.snapshot()).packages[0]?.recipeRefs?.[0]; expect(recipe).toMatchObject({ protocol: "mcp", contributionId: "connection-recipe-local" }); if (recipe === undefined) throw new Error("installed recipe missing");
      const credentials = { put: async () => undefined, read: async () => undefined, present: async () => false, remove: async () => undefined };
      const registry = createProtocolRegistry({ mcp: createMcpProtocolAdapter(createHttpToolSourceProbe(), createHttpToolCallChannel()) }); const connections = createLocalConnections({ database: owner.database, credentials, protocolRegistry: registry }); const catalogue = createLocalCatalogue({ database: owner.database, credentials, protocolRegistry: registry, toolPolicy: () => "allow" });
      const bridge = await handlePackageRecipePrepare(packages, connections, JSON.stringify({ packageId: recipe.packageId, revision: recipe.revision, contributionId: recipe.contributionId, credential: { kind: "none" } }));
      // SAFETY: Connections.prepare always returns the documented ConnectionPlanV1 JSON body.
      const connectionPlan = JSON.parse(bridge.body) as { status: string; planId: string; planDigest: string };
      expect(connectionPlan.status).toBe("ready"); expect(listToolConnections(owner.database)).toHaveLength(0); await expect(connections.apply(connectionPlan.planId, approve(connectionPlan))).resolves.toMatchObject({ status: "applied" }); expect(listCatalogueTools(owner.database).map((tool) => tool.operationKey)).toEqual(["ping"]);
      const connection = listToolConnections(owner.database)[0]; if (connection === undefined) throw new Error("MCP connection missing"); const invocation = { schema: "InvocationRequestV1" as const, attachmentId: "diagnostic-agent", clientRequestId: "mcp-package-ping", catalogueRevision: currentAuthorityRevision(owner.database), address: { schema: "ResourceAddressV1" as const, authorityId: "local", connectionId: connection.connectionId, connectionGeneration: connection.generation, resourceKind: "tool" as const, operationKey: "ping" }, input: {} };
      await expect(catalogue.invoke(invocation)).resolves.toMatchObject({ status: "completed" }); owner.close(); owner = openOwnerDatabase(join(root, "connect.sqlite")); const reopened = createLocalCatalogue({ database: owner.database, credentials, protocolRegistry: registry, toolPolicy: () => "allow" }); await expect(reopened.invoke(invocation)).resolves.toMatchObject({ status: "completed" }); expect(mcp.calls).toEqual(["initialize", "notifications/initialized", "tools/list", "initialize", "notifications/initialized", "tools/call"]);
    } finally { owner.close(); rmSync(root, { recursive: true, force: true }); await mcp.close(); }
  }, 20_000);
});
