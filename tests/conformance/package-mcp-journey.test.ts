import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:https";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import directory from "../../fixtures/executor/ExecutorPresetDirectoryV1.json";

import { createLocalCatalogue } from "../../packages/connect/src/catalogue/local-owner.js";
import { createLocalConnections } from "../../packages/connect/src/connections/local-owner.js";
import { handlePackageRecipePrepare } from "../../packages/connect/src/internal/control/package-recipe-commands.js";
import { openOwnerDatabase } from "../../packages/connect/src/internal/persistence/owner-database.js";
import { currentAuthorityRevision } from "../../packages/connect/src/internal/persistence/authority-revision.js";
import { createHttpToolCallChannel } from "../../packages/connect/src/internal/upstream/mcp-client.js";
import { createMcpProtocolAdapter, createProtocolRegistry } from "../../packages/connect/src/internal/protocols/registry.js";
import { listCatalogueTools, listToolConnections } from "../../packages/connect/src/internal/persistence/tool-connection-store.js";
import { createLocalPackages } from "../../packages/connect/src/packages/local-owner.js";
import { createOwnerConfirmation } from "../../packages/connect/src/contracts/validation.js";
import { createUnavailableAgentAccess } from "./support/package-agent-access.js";

const approve = (plan: { readonly planId: string; readonly planDigest: string }) => createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "approve", confirmationContext: "mcp-package-journey", confirmedAt: new Date().toISOString() });

const localMcpServer = async (): Promise<{ readonly source: string; readonly calls: string[]; readonly close: () => Promise<void> }> => {
  const calls: string[] = [];
  const temp = mkdtempSync(join(tmpdir(), "enclavis-mcp-cert-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=127.0.0.1", "-keyout", join(temp, "key"), "-out", join(temp, "cert"), "-days", "1"], { stdio: "ignore" });
  const server: Server = createServer({ key: readFileSync(join(temp, "key")), cert: readFileSync(join(temp, "cert")) }, (request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (raw.length === 0) { response.writeHead(200).end(); return; }
      // SAFETY: the MCP test server accepts only the JSON-RPC request shape it emits below.
      const body = JSON.parse(raw) as { readonly id?: number; readonly method?: string };
      if (body.method !== undefined) calls.push(body.method);
      response.setHeader("content-type", "application/json");
      response.setHeader("mcp-session-id", "local-test-session");
      if (body.id === undefined) { response.writeHead(202).end(); return; }
      const result = body.method === "initialize"
        ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "Local MCP", version: "1" } }
        : body.method === "tools/list"
          ? { tools: [{ name: "ping", title: "Ping", description: "A harmless probe", inputSchema: { type: "object", properties: {} } }] }
          : { content: [{ type: "text", text: "pong" }], isError: false };
      response.writeHead(200).end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || !("port" in Object(address))) throw new Error("MCP server did not bind");
  // SAFETY: Node's Server.address() is the sole I/O boundary; the port-property check above excludes its string form.
  const port = (address as { readonly port: number }).port;
  return { source: `https://127.0.0.1:${port}/mcp`, calls, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => { rmSync(temp, { recursive: true, force: true }); resolve(); }); }) };
};

describe("the packaged Executor MCP journey", () => {
  it("keeps the Executor recipe inert until Connections approval, then publishes and invokes through real MCP", async () => {
    const previousTlsSetting = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
    const mcp = await localMcpServer();
    const root = mkdtempSync(join(tmpdir(), "enclavis-mcp-package-"));
    let owner = openOwnerDatabase(join(root, "connect.sqlite"));
    const registry = createProtocolRegistry({ mcp: createMcpProtocolAdapter(undefined, createHttpToolCallChannel()) });
    try {
      const packages = createLocalPackages({ database: owner.database, agentAccess: createUnavailableAgentAccess(), executorDescriptorResolver: (capabilityId) => {
        const record = directory.records.find((candidate) => candidate.capability_id === capabilityId);
        if (record === undefined) throw new Error("fixture record missing");
        return { schema: "ExecutorPackageDescriptorV1", source_repository: directory.source_repository, source_commit: directory.source_commit, source_license_digest: directory.source_license_digest, license: "MIT", record: { ...record, source: mcp.source } };
      } });
      const packagePlan = await packages.prepare({ kind: "install", source: { kind: "generated_descriptor", capabilityId: "mcp:axiom" }, label: "Axiom", license: "MIT", desiredState: "enabled" });
      expect(packagePlan.status).toBe("ready");
      if (packagePlan.status !== "ready") throw new Error("expected Package plan");
      await expect(packages.apply(packagePlan.planId, approve(packagePlan))).resolves.toMatchObject({ status: "applied", lifecycleState: "enabled" });
      expect(listToolConnections(owner.database)).toHaveLength(0);
      const packageSnapshot = await packages.snapshot();
      const recipe = packageSnapshot.packages[0]?.recipeRefs?.[0];
      expect(recipe).toMatchObject({ protocol: "mcp", contributionId: "connection-recipe-axiom" });
      if (recipe === undefined) throw new Error("installed recipe missing");

      const credentials = { put: async () => undefined, read: async () => undefined, present: async () => false, remove: async () => undefined };
      const connections = createLocalConnections({ database: owner.database, credentials, protocolRegistry: registry });
      const catalogue = createLocalCatalogue({ database: owner.database, credentials, protocolRegistry: registry, toolPolicy: () => "allow" });
      const bridge = await handlePackageRecipePrepare(packages, connections, JSON.stringify({ packageId: recipe.packageId, revision: recipe.revision, contributionId: recipe.contributionId, credential: { kind: "none" } }));
      // SAFETY: Connections.prepare always returns the documented ConnectionPlanV1 JSON body.
      const connectionPlan = JSON.parse(bridge.body) as { status: string; planId: string; planDigest: string };
      expect(connectionPlan.status).toBe("ready");
      expect(listToolConnections(owner.database)).toHaveLength(0);
      await expect(connections.apply(connectionPlan.planId, approve(connectionPlan))).resolves.toMatchObject({ status: "applied" });
      expect(listCatalogueTools(owner.database).map((tool) => tool.operationKey)).toEqual(["ping"]);
      const connection = listToolConnections(owner.database)[0];
      if (connection === undefined) throw new Error("MCP connection missing");
      const revision = currentAuthorityRevision(owner.database);
      const invocation = { schema: "InvocationRequestV1" as const, attachmentId: "diagnostic-agent", clientRequestId: "mcp-package-ping", catalogueRevision: revision, address: { schema: "ResourceAddressV1" as const, authorityId: "local", connectionId: connection.connectionId, connectionGeneration: connection.generation, resourceKind: "tool" as const, operationKey: "ping" }, input: {} };
      await expect(catalogue.invoke(invocation)).resolves.toMatchObject({ status: "completed" });
      owner.close();
      owner = openOwnerDatabase(join(root, "connect.sqlite"));
      const reopenedCatalogue = createLocalCatalogue({ database: owner.database, credentials, protocolRegistry: registry, toolPolicy: () => "allow" });
      await expect(reopenedCatalogue.invoke(invocation)).resolves.toMatchObject({ status: "completed" });
      expect(mcp.calls).toEqual(["initialize", "notifications/initialized", "tools/list", "initialize", "notifications/initialized", "tools/call"]);
    } finally {
      owner.close(); rmSync(root, { recursive: true, force: true }); await mcp.close();
      if (previousTlsSetting === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED; else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previousTlsSetting;
    }
  }, 20_000);
});
