import { afterEach, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerDatabase } from "../../packages/connect/src/internal/persistence/owner-database.js";
import { insertStagedToolConnection, listCatalogueTools, replaceCatalogueTools, settleStagedToolConnection } from "../../packages/connect/src/internal/persistence/tool-connection-store.js";
import { insertStagedAttachment, settleStagedAttachment } from "../../packages/connect/src/internal/persistence/attachment-store.js";
import { currentAuthorityRevision } from "../../packages/connect/src/internal/persistence/authority-revision.js";
import { credentialLocator, type CredentialStore } from "../../packages/connect/src/internal/credentials/os-credential-store.js";
import { createHttpToolCallChannel } from "../../packages/connect/src/internal/upstream/mcp-client.js";
import { createLocalCatalogue } from "../../packages/connect/src/catalogue/local-owner.js";
import { createArtifactStore } from "../../packages/connect/src/internal/artifacts/local-owner.js";
import type { InvocationRequestV1 } from "../../packages/connect/src/contracts/types.js";
import { createApprovalResume, createOwnerConfirmation } from "../../packages/connect/src/contracts/validation.js";
import { createLocalToolkits } from "../../packages/connect/src/toolkits/local-owner.js";

/**
 * Calling one connected tool, against a real tool source on loopback.
 *
 * The rules this file exists for: the owner's key reaches the source and
 * nothing else; an address the owner has changed fails before the call goes
 * out; and an answer that is lost is reported as lost, because a caller told
 * "failed" will try again and the tool may have already run.
 */
interface Seen { readonly method: string; readonly authorization: string; readonly params: Record<string, unknown> }
interface Source { readonly origin: string; readonly seen: Seen[]; close(): Promise<void> }

const source = async (answer: (message: Record<string, unknown>, response: ServerResponse) => void): Promise<Source> => {
  const seen: Seen[] = [];
  const server: Server = createServer((request: IncomingMessage, response) => {
    if (request.method !== "POST") { response.writeHead(405).end(); return; }
    void (async () => {
      let text = "";
      for await (const chunk of request) text += String(chunk);
      const message = JSON.parse(text) as Record<string, unknown>;
      seen.push({
        method: String(message.method),
        authorization: String(request.headers.authorization ?? ""),
        params: (message.params ?? {}) as Record<string, unknown>,
      });
      answer(message, response);
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the test tool source did not take a port");
  return {
    origin: `http://127.0.0.1:${address.port}/mcp`,
    seen,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
};

const opening = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "Test tool source", version: "1.0.0" } };
const secret = "mcp-owner-key-4b81";
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const undo of cleanup.splice(0).reverse()) await undo(); });

/** An owner with one connected tool source, its catalogue and its stored key. */
const owner = (address: string, enabled = true, allowTools = true) => {
  const directory = mkdtempSync(join(tmpdir(), "connect-invoke-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const database = openOwnerDatabase(join(directory, "connect.sqlite"));
  cleanup.push(() => { try { database.close(); } catch {} });
  const connectionId = "tools-1";
  const locator = credentialLocator(connectionId, "api_key", 1);
  const at = new Date(0).toISOString();
  insertStagedToolConnection(database.database, {
    connectionId, protocol: "mcp", source: address, label: "Test tool source", enabled, generation: 1,
    lifecycleState: "staging", credentialKind: "api_key", credentialLocator: locator.account,
    accountLabel: undefined, planId: "plan-1", planDigest: "d".repeat(64), revision: 1,
  }, at);
  replaceCatalogueTools(database.database, connectionId, [{ connectionId, connectionGeneration: 1, operationKey: "echo", label: "Echo", description: "Says back what it was given", inputSchema: JSON.stringify({ type: "object" }) }], at);
  settleStagedToolConnection(database.database, connectionId, at);
  const credentials: CredentialStore = {
    put: async () => undefined,
    read: async (asked) => (asked.account === locator.account ? secret : undefined),
    present: async (asked) => asked.account === locator.account,
    remove: async () => undefined,
  };
  const artifacts = createArtifactStore(database.database, join(directory, "artifacts"));
  const catalogue = createLocalCatalogue({ database: database.database, credentials, tools: createHttpToolCallChannel(), artifacts, ...(allowTools ? { toolPolicy: () => "allow" as const } : {}) });
  return { catalogue, artifacts, revision: currentAuthorityRevision(database.database), owner: database, path: join(directory, "connect.sqlite"), credentials };
};

const call = (revision: number, extra: Partial<InvocationRequestV1> = {}): InvocationRequestV1 => ({
  schema: "InvocationRequestV1",
  clientRequestId: "request-1",
  attachmentId: "attachment-1",
  catalogueRevision: revision,
  address: { schema: "ResourceAddressV1", authorityId: "local", resourceKind: "tool", connectionId: "tools-1", connectionGeneration: 1, operationKey: "echo" },
  input: { text: "hello" },
  ...extra,
});

describe("calling one connected tool", () => {
  it("keeps an advertised MCP App bundle inside the one immutable artifact owner", () => {
    const { owner: database, artifacts } = owner("http://127.0.0.1:9/mcp");
    const app = artifacts.put(Buffer.from("<!doctype html><p>app</p>"), "text/html", "App", new Date().toISOString());
    const at = new Date().toISOString();
    const tool = { connectionId: "tools-1", connectionGeneration: 1, operationKey: "echo", label: "Echo", description: "Says back what it was given", inputSchema: JSON.stringify({ type: "object" }), appArtifactId: app.artifactId };
    replaceCatalogueTools(database.database, "tools-1", [tool], at);
    expect(listCatalogueTools(database.database)).toMatchObject([{ operationKey: "echo", appArtifactId: app.artifactId }]);
    expect(() => replaceCatalogueTools(database.database, "tools-1", [{ ...tool, appArtifactId: "123e4567-e89b-12d3-a456-426614174000" }], at)).toThrow(/FOREIGN KEY/);
  });

  it("calls the source with the owner's key and returns what it said", async () => {
    const server = await source((message, response) => {
      if (message.method === "notifications/initialized") { response.writeHead(202).end(); return; }
      const result = message.method === "initialize" ? opening : { content: [{ type: "text", text: "hello" }], isError: false };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
    try {
      const { catalogue, revision } = owner(server.origin);
      const outcome = await catalogue.invoke(call(revision));
      expect(outcome.status).toBe("completed");
      if (outcome.status !== "completed" || outcome.output.kind !== "inline_json") throw new Error("the call did not complete inline");
      // Keys are written in one order, so the same answer always hashes the same.
      expect(outcome.output.canonicalJson).toBe('{"content":[{"text":"hello","type":"text"}],"isError":false}');
      expect(outcome.output.size).toBe(Buffer.byteLength(outcome.output.canonicalJson));
      expect(outcome.output.sha256).toMatch(/^[0-9a-f]{64}$/);
      // The key the owner stored reached the source, and the arguments the
      // caller sent arrived unchanged.
      expect(server.seen.map((one) => one.method)).toEqual(["initialize", "notifications/initialized", "tools/call"]);
      expect(server.seen.every((one) => one.authorization === `Bearer ${secret}`)).toBe(true);
      expect(server.seen[2].params).toEqual({ name: "echo", arguments: { text: "hello" } });
      // The same request asked twice is the same call, named by what it is.
      const again = await catalogue.invoke(call(revision));
      expect(again.invocationId).toBe(outcome.invocationId);
      expect(server.seen.map((one) => one.method)).toEqual(["initialize", "notifications/initialized", "tools/call"]);
      const changed = await catalogue.invoke(call(revision, { input: { text: "different" } }));
      expect(changed).toMatchObject({ status: "failed", reason: "invalid_request" });
      expect(server.seen.map((one) => one.method)).toEqual(["initialize", "notifications/initialized", "tools/call"]);
    } finally { await server.close(); }
  });

  it("runs bounded code through the same durable ledger and replays its child call", async () => {
    const server = await source((message, response) => {
      if (message.method === "notifications/initialized") { response.writeHead(202).end(); return; }
      const result = message.method === "initialize" ? opening : { content: [{ type: "text", text: "from bounded code" }], isError: false };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
    cleanup.push(() => server.close());
    const { catalogue, owner: database } = owner(server.origin);
    const program = `
      const page = await catalogue.search({ resourceKind: "tool" });
      const description = await catalogue.describe({ address: page.items[0].address, catalogueRevision: page.authorityRevision });
      const invoked = await catalogue.invoke({ address: description.address, catalogueRevision: page.authorityRevision, input: { text: "code" } });
      return { childInvocationId: invoked.invocationId, childStatus: invoked.status };
    `;
    const request = { schema: "CodeExecutionRequestV1" as const, clientRequestId: "program-1", attachmentId: "attachment-1", code: program };
    const completed = await catalogue.execute(request);
    expect(completed.status).toBe("completed");
    expect(await catalogue.execute(request)).toEqual(completed);
    // One program parent and three ordinary callback children, in the exact
    // program order. Only the final invoke reaches the upstream source.
    const lineage = database.database.prepare("SELECT invocation_id, parent_invocation_id, child_ordinal FROM invocations ORDER BY parent_invocation_id, child_ordinal").all() as Array<{ invocation_id: string; parent_invocation_id: string | null; child_ordinal: number | null }>;
    expect(lineage).toHaveLength(4);
    const parent = lineage.find((row) => row.parent_invocation_id === null);
    const child = lineage.find((row) => row.parent_invocation_id !== null);
    expect(parent?.invocation_id).toBe(completed.invocationId);
    expect(lineage.filter((row) => row.parent_invocation_id === completed.invocationId).map((row) => row.child_ordinal)).toEqual([1, 2, 3]);
    expect(child).toMatchObject({ parent_invocation_id: completed.invocationId, child_ordinal: 1 });
    expect(server.seen.map((one) => one.method)).toEqual(["initialize", "notifications/initialized", "tools/call"]);
  });

  it("scopes Conductor catalogue reads to the attachment and fails closed on malformed cursors", async () => {
    const server = await source((message, response) => {
      if (message.method === "notifications/initialized") { response.writeHead(202).end(); return; }
      const result = message.method === "initialize" ? opening : { content: [{ type: "text", text: "countries" }], isError: false };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
    try {
      const scoped = owner(server.origin, true, true);
      replaceCatalogueTools(scoped.owner.database, "tools-1", [
        { connectionId: "tools-1", connectionGeneration: 1, operationKey: "countries", label: "Countries", description: "Lists countries", inputSchema: JSON.stringify({ type: "object" }) },
        { connectionId: "tools-1", connectionGeneration: 1, operationKey: "google-books", label: "Google Books", description: "Searches Google Books", inputSchema: JSON.stringify({ type: "object" }) },
      ], new Date().toISOString());
      const toolkits = createLocalToolkits({ database: scoped.owner.database });
      const toolkitPlan = await toolkits.prepare({
        kind: "create",
        slug: "countries-only",
        label: "Countries only",
        defaultAction: "block",
        capabilities: [],
        rules: [{ ruleId: "allow-countries", position: 0, action: "allow", selector: { schema: "ToolkitSelectorV1", authorityId: "local", connectionId: "tools-1", resourceKind: "tool", operationKey: { kind: "exact", value: "countries" } } }],
      });
      if (toolkitPlan.status !== "ready") throw new Error("the restricted Toolkit was not ready");
      const toolkit = await toolkits.apply(toolkitPlan.planId, createOwnerConfirmation({ planId: toolkitPlan.planId, planDigest: toolkitPlan.planDigest, decision: "approve", confirmationContext: "tool-invocation", confirmedAt: new Date().toISOString() }));
      if (toolkit.status !== "applied") throw new Error("the restricted Toolkit was not applied");
      const at = new Date().toISOString();
      insertStagedAttachment(scoped.owner.database, {
        attachmentId: "attachment-1", toolkitId: toolkit.toolkitId, agentId: "test-agent", generation: 1, lifecycleState: "staging",
        binaryPath: "/bin/test", binaryVersion: "1.0.0", configPath: "/tmp/test", sourceDigest: "a".repeat(64), managedDigest: "b".repeat(64), restoreDigest: "a".repeat(64), restoreBytes: undefined,
        modelCanary: "pending", toolCanary: "pending", planId: "attachment-plan", planDigest: "c".repeat(64),
      }, at);
      settleStagedAttachment(scoped.owner.database, "attachment-1", "pass", "pass", { restoreDigest: "a".repeat(64), restoreBytes: undefined }, at);
      const program = `
        const page = await catalogue.search({ resourceKind: "tool", sourceLabel: "   ", cursor: "", attachmentId: "spoofed" });
        const blocked = await catalogue.describe({ address: { schema: "ResourceAddressV1", authorityId: "local", resourceKind: "tool", connectionId: "tools-1", connectionGeneration: 1, operationKey: "google-books" }, catalogueRevision: page.authorityRevision, attachmentId: "spoofed", ignored: true });
        const allowed = page.items.find((item) => item.address.operationKey === "countries");
        const invoked = await catalogue.invoke({ address: allowed.address, catalogueRevision: page.authorityRevision, input: {} });
        const malformed = await catalogue.search({ resourceKind: "tool", cursor: "malformed" });
        return { labels: page.items.map((item) => item.label), blocked: blocked.status, invoked: invoked.status, malformed: malformed.status };
      `;
      const request = { schema: "ConductorRunRequestV1" as const, clientRequestId: "scoped-program", attachmentId: "attachment-1", code: program };
      const completed = await scoped.catalogue.execute(request);
      expect(completed).toMatchObject({ status: "completed" });
      if (completed.status !== "completed" || completed.output.kind !== "inline_json") throw new Error("the scoped program did not complete inline");
      expect(JSON.parse(completed.output.canonicalJson)).toEqual({ labels: ["Countries"], blocked: "not_found", invoked: "completed", malformed: "catalogue_changed" });
      // SAFETY: The SELECT projects these three columns from invocation rows filtered to this parent.
      const callbacks = scoped.owner.database.prepare("SELECT attachment_id, child_ordinal, request_inline FROM invocations WHERE parent_invocation_id = ? ORDER BY child_ordinal").all(completed.invocationId) as Array<{ attachment_id: string; child_ordinal: number; request_inline: string }>;
      expect(callbacks).toHaveLength(4);
      expect(callbacks.every((callback) => callback.attachment_id === "attachment-1")).toBe(true);
      expect(JSON.parse(callbacks[0]?.request_inline ?? "null")).toEqual({ attachmentId: "attachment-1", resourceKind: "tool" });
      expect(JSON.parse(callbacks[1]?.request_inline ?? "null")).toMatchObject({ address: { schema: "ResourceAddressV1", authorityId: "local", resourceKind: "tool", connectionId: "tools-1", connectionGeneration: 1, operationKey: "google-books" }, catalogueRevision: expect.any(Number) });
      expect(JSON.parse(callbacks[1]?.request_inline ?? "null")).not.toHaveProperty("attachmentId");
      expect(JSON.parse(callbacks[3]?.request_inline ?? "null")).toEqual({ attachmentId: "attachment-1", resourceKind: "tool", cursor: "malformed" });
      const invalid = await scoped.catalogue.execute({ schema: "ConductorRunRequestV1", clientRequestId: "invalid-address-program", attachmentId: "attachment-1", code: `return await catalogue.describe({ address: { schema: "ResourceAddressV1", authorityId: "local", resourceKind: "tool", connectionId: "tools-1", connectionGeneration: 0, operationKey: "countries" }, catalogueRevision: 1 });` });
      expect(invalid).toMatchObject({ status: "failed", reason: "dispatch_failed" });
    } finally { await server.close(); }
  });

  it("pauses a bounded program at its write child, then reruns it without repeating prior reads", async () => {
    const server = await source((message, response) => {
      if (message.method === "notifications/initialized") { response.writeHead(202).end(); return; }
      const result = message.method === "initialize" ? opening : { content: [{ type: "text", text: "program-approved" }], isError: false };
      response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
    try {
      const first = owner(server.origin, true, false);
      const request = { schema: "CodeExecutionRequestV1" as const, clientRequestId: "program-approval", attachmentId: "attachment-1", code: `
        const page = await catalogue.search({ resourceKind: "tool" });
        const description = await catalogue.describe({ address: page.items[0].address, catalogueRevision: page.authorityRevision });
        const invoked = await catalogue.invoke({ address: description.address, catalogueRevision: page.authorityRevision, input: { text: "approve code" } });
        return { invoked: invoked.status };
      ` };
      const pending = await first.catalogue.execute(request);
      expect(pending).toMatchObject({ schema: "InvocationContinuationV1", status: "continuation", invocationId: expect.any(String) });
      if (pending.status !== "continuation") throw new Error("the program did not pause");
      expect(server.seen).toEqual([]);
      first.owner.close();
      const reopened = openOwnerDatabase(first.path);
      cleanup.push(() => { try { reopened.close(); } catch {} });
      const catalogue = createLocalCatalogue({ database: reopened.database, credentials: first.credentials, tools: createHttpToolCallChannel() });
      const outcome = await catalogue.resume({ schema: "ResumeRequestV1", invocationId: pending.invocationId, continuationId: pending.continuationId, completion: createApprovalResume({ invocationId: pending.invocationId, continuationId: pending.continuationId, decision: "approve" }) });
      expect(outcome).toMatchObject({ status: "completed", invocationId: pending.invocationId });
      expect(server.seen.map((one) => one.method)).toEqual(["initialize", "notifications/initialized", "tools/call"]);
      expect(reopened.database.prepare("SELECT parent_invocation_id, child_ordinal, lifecycle_state FROM invocations WHERE parent_invocation_id = ? ORDER BY child_ordinal").all(pending.invocationId)).toMatchObject([{ child_ordinal: 1, lifecycle_state: "succeeded" }, { child_ordinal: 2, lifecycle_state: "succeeded" }, { child_ordinal: 3, lifecycle_state: "succeeded" }]);
    } finally { await server.close(); }
  });

  it("replays a settled call after the SQLite owner restarts without reaching the source twice", async () => {
    const server = await source((message, response) => {
      if (message.method === "notifications/initialized") { response.writeHead(202).end(); return; }
      const result = message.method === "initialize" ? opening : { content: [{ type: "text", text: "once" }], isError: false };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
    try {
      const first = owner(server.origin);
      const completed = await first.catalogue.invoke(call(first.revision));
      expect(completed.status).toBe("completed");
      first.owner.close();

      const reopened = openOwnerDatabase(first.path);
      cleanup.push(() => { try { reopened.close(); } catch {} });
      const afterRestart = createLocalCatalogue({ database: reopened.database, credentials: first.credentials, tools: createHttpToolCallChannel() });
      const replayed = await afterRestart.invoke(call(first.revision));
      expect(replayed).toEqual(completed);
      expect(server.seen.map((one) => one.method)).toEqual(["initialize", "notifications/initialized", "tools/call"]);
    } finally { await server.close(); }
  });

  it("holds a non-read tool for owner approval and resumes the same invocation after restart", async () => {
    const server = await source((message, response) => {
      if (message.method === "notifications/initialized") { response.writeHead(202).end(); return; }
      const result = message.method === "initialize" ? opening : { content: [{ type: "text", text: "approved once" }], isError: false };
      response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
    try {
      const first = owner(server.origin, true, false);
      const pending = await first.catalogue.invoke(call(first.revision));
      expect(pending).toMatchObject({ schema: "InvocationContinuationV1", status: "continuation", continuationKind: "approval" });
      if (pending.status !== "continuation") throw new Error("the write did not wait for its owner");
      expect(server.seen).toEqual([]);
      first.owner.close();
      const reopened = openOwnerDatabase(first.path);
      cleanup.push(() => { try { reopened.close(); } catch {} });
      const resumed = createLocalCatalogue({ database: reopened.database, credentials: first.credentials, tools: createHttpToolCallChannel() });
      const outcome = await resumed.resume({ schema: "ResumeRequestV1", invocationId: pending.invocationId, continuationId: pending.continuationId, completion: createApprovalResume({ invocationId: pending.invocationId, continuationId: pending.continuationId, decision: "approve" }) });
      expect(outcome).toMatchObject({ schema: "InvocationResultV1", status: "completed", invocationId: pending.invocationId });
      expect(server.seen.map((one) => one.method)).toEqual(["initialize", "notifications/initialized", "tools/call"]);
      expect(await resumed.resume({ schema: "ResumeRequestV1", invocationId: pending.invocationId, continuationId: pending.continuationId, completion: createApprovalResume({ invocationId: pending.invocationId, continuationId: pending.continuationId, decision: "approve" }) })).toMatchObject({ status: "failed", reason: "invalid_request" });
      expect(server.seen.map((one) => one.method)).toEqual(["initialize", "notifications/initialized", "tools/call"]);
    } finally { await server.close(); }
  });

  it("stores a large tool answer as an immutable artifact and replays that identity", async () => {
    const large = "x".repeat(300 * 1024);
    const server = await source((message, response) => {
      if (message.method === "notifications/initialized") { response.writeHead(202).end(); return; }
      const result = message.method === "initialize" ? opening : { content: [{ type: "text", text: large }], isError: false };
      response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
    try {
      const { catalogue, artifacts, revision } = owner(server.origin);
      const completed = await catalogue.invoke(call(revision));
      if (completed.status !== "completed" || completed.output.kind !== "artifact") throw new Error("the large result was not stored as an artifact");
      const bytes = artifacts.read(completed.output.artifactId);
      expect(bytes?.sha256).toBe(completed.output.sha256);
      expect(bytes?.mediaType).toBe("application/json");
      expect(JSON.parse(bytes?.bytes.toString("utf8") ?? "{}")).toMatchObject({ isError: false });
      expect(await catalogue.invoke(call(revision))).toEqual(completed);
      expect(server.seen.map((one) => one.method)).toEqual(["initialize", "notifications/initialized", "tools/call"]);
    } finally { await server.close(); }
  });

  it("fails a changed catalogue before anything is called", async () => {
    const server = await source((message, response) => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: opening })); });
    try {
      const { catalogue, revision } = owner(server.origin);
      const outcome = await catalogue.invoke(call(revision + 1));
      expect(outcome.status).toBe("failed");
      if (outcome.status !== "failed") throw new Error("a stale revision was accepted");
      expect(outcome.reason).toBe("stale_address");
      expect(server.seen).toEqual([]);
    } finally { await server.close(); }
  });

  it("refuses a source the owner turned off, and says why", async () => {
    const server = await source((message, response) => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: opening })); });
    try {
      const { catalogue, revision } = owner(server.origin, false);
      const outcome = await catalogue.invoke(call(revision));
      if (outcome.status !== "failed") throw new Error("a disabled source was called");
      expect(outcome.reason).toBe("permission_denied");
      expect(server.seen).toEqual([]);
    } finally { await server.close(); }
  });

  it("refuses a tool that is not in the catalogue", async () => {
    const server = await source((message, response) => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: opening })); });
    try {
      const { catalogue, revision } = owner(server.origin);
      const outcome = await catalogue.invoke(call(revision, { address: { schema: "ResourceAddressV1", authorityId: "local", resourceKind: "tool", connectionId: "tools-1", connectionGeneration: 1, operationKey: "delete_everything" } }));
      if (outcome.status !== "failed") throw new Error("an unknown tool was called");
      expect(outcome.reason).toBe("stale_address");
      expect(server.seen).toEqual([]);
    } finally { await server.close(); }
  });

  it("reports a refusal from the source as a call that did not run", async () => {
    const server = await source((message, response) => {
      if (message.method === "notifications/initialized") { response.writeHead(202).end(); return; }
      if (message.method === "initialize") { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: opening })); return; }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "unknown tool" } }));
    });
    try {
      const { catalogue, revision } = owner(server.origin);
      const outcome = await catalogue.invoke(call(revision));
      if (outcome.status !== "failed") throw new Error("a refusal was read as an answer");
      expect(outcome.reason).toBe("dispatch_failed");
      expect(outcome.message).toBe("unknown tool");
    } finally { await server.close(); }
  });

  it("reports a lost answer as unknown, not as a failure", async () => {
    const server = await source((message, response) => {
      if (message.method === "notifications/initialized") { response.writeHead(202).end(); return; }
      if (message.method === "initialize") { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: opening })); return; }
      // The call arrived. The answer never comes back, so from here the tool
      // may well have run.
      response.socket?.destroy();
    });
    try {
      const { catalogue, revision } = owner(server.origin);
      const outcome = await catalogue.invoke(call(revision));
      expect(outcome.status).toBe("effect_unknown");
      if (outcome.status !== "effect_unknown") throw new Error("a lost answer was reported as something else");
      expect(outcome.reason).toBe("connection_lost");
      expect(outcome.reconciliationId).toMatch(/^[0-9a-f]{64}$/);
    } finally { await server.close(); }
  });
});
