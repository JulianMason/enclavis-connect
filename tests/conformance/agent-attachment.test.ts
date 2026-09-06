import { afterEach, describe, expect, it } from "vitest";
import { createServer, request as httpRequest, type Server, type ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerDatabase } from "../../packages/connect/src/internal/persistence/owner-database.js";
import { migrateOwnerDatabase } from "../../packages/connect/src/internal/persistence/migrations.js";
import { insertStagedModelConnection, replaceCatalogueModels, settleStagedModelConnection } from "../../packages/connect/src/internal/persistence/model-connection-store.js";
import { insertStagedToolConnection, replaceCatalogueTools, settleStagedToolConnection } from "../../packages/connect/src/internal/persistence/tool-connection-store.js";
import { writeDefaultModelRoute } from "../../packages/connect/src/internal/persistence/model-route-store.js";
import { insertStagedAttachment, nextAttachmentGeneration, releaseAttachment } from "../../packages/connect/src/internal/persistence/attachment-store.js";
import { credentialLocator, type CredentialStore } from "../../packages/connect/src/internal/credentials/os-credential-store.js";
import { createGrantRegister } from "../../packages/connect/src/internal/agents/grants.js";
import { createCanaryWitness } from "../../packages/connect/src/internal/agents/canary-witness.js";
import { startModelEndpoint } from "../../packages/connect/src/internal/agents/model-endpoint.js";
import { createLocalConnections } from "../../packages/connect/src/connections/local-owner.js";
import { createModelDelivery } from "../../packages/connect/src/catalogue/model-delivery.js";
import { createHttpToolCallChannel } from "../../packages/connect/src/internal/upstream/mcp-client.js";
import { createLocalCatalogue } from "../../packages/connect/src/catalogue/local-owner.js";
import { createLocalAgentAccess } from "../../packages/connect/src/agent-access/local-owner.js";
import { createLocalToolkits } from "../../packages/connect/src/toolkits/local-owner.js";
import { createOwnerConfirmation } from "../../packages/connect/src/contracts/validation.js";
import { startControlServer } from "../../packages/connect/src/internal/control/control-server.js";
import { requestGrant } from "../../packages/connect/src/internal/control/control-client.js";
import type { AgentAdapter, CanaryKindV1, CanaryReportV1, ConnectSurfaceV1 } from "../../packages/connect/src/internal/agents/agent-adapter.js";
import type { AgentPlanV1, ReadyAgentPlanV1 } from "../../packages/connect/src/contracts/types.js";

/**
 * The one attachment transition, driven end to end.
 *
 * The claim this file measures is narrow and the whole product rests on it: an
 * agent counts as attached only when its own run reached this daemon. So a
 * canary that says it worked without calling Connect must not attach, an
 * interrupted attachment must leave the agent's file exactly as it was found,
 * and a spent generation must never be handed out again.
 *
 * The adapter here stands in for a real agent binary. It writes a real file,
 * reads its own configuration back and makes real calls to the running
 * endpoint, so everything the transition depends on is exercised.
 */
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const undo of cleanup.splice(0).reverse()) await undo(); });

const ownerKey = "sk-owner-key-2b71ff";
const toolKey = "mcp-owner-key-8c04";

const helper = (socketPath: string, agentId: string, generation: number): Promise<{ readonly status: number; readonly body: string }> => new Promise((resolve, reject) => {
  const request = httpRequest({ socketPath, path: `/v1/control/credential-helper?agent=${encodeURIComponent(agentId)}&generation=${generation}`, method: "GET" }, (response) => {
    let body = "";
    response.setEncoding("utf8");
    response.on("data", (chunk: string) => { body += chunk; });
    response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
  });
  request.on("error", reject);
  request.end();
});
/** An upstream model that answers, and an MCP source that has one tool. */
const upstreams = async (): Promise<{ readonly models: string; readonly tools: string }> => {
  const modelServer: Server = createServer((request, response: ServerResponse) => {
    void (async () => {
      for await (const chunk of request) void chunk;
      const body = JSON.stringify({ id: "answer-1", choices: [{ message: { role: "assistant", content: "hello back" } }] });
      response.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
      response.end(body);
    })();
  });
  const toolServer: Server = createServer((request, response) => {
    void (async () => {
      let text = "";
      for await (const chunk of request) text += String(chunk);
      const message = JSON.parse(text || "{}") as Record<string, unknown>;
      if (message.id === undefined) { response.writeHead(202).end(); return; }
      const result = message.method === "initialize"
        ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "Test tool source", version: "1.0.0" } }
        : message.method === "tools/list"
          ? { tools: [{ name: "echo", description: "Says back what it was given", inputSchema: { type: "object" } }] }
          : { content: [{ type: "text", text: "echoed" }] };
      const body = JSON.stringify({ jsonrpc: "2.0", id: message.id, result });
      response.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
      response.end(body);
    })();
  });
  for (const server of [modelServer, toolServer]) {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  }
  const modelAddress = modelServer.address();
  const toolAddress = toolServer.address();
  if (modelAddress === null || typeof modelAddress === "string" || toolAddress === null || typeof toolAddress === "string") throw new Error("a test upstream did not take a port");
  return { models: `http://127.0.0.1:${modelAddress.port}/v1`, tools: `http://127.0.0.1:${toolAddress.port}/mcp` };
};

type CanaryStyle = "call" | "silent" | "fail" | "hang" | "wrong-tool" | "meddle";

interface FakeAgent extends AgentAdapter {
  /** Resolves the first time the agent's configuration file is written. */
  readonly written: Promise<void>;
  version: string;
  supported: boolean;
  style: CanaryStyle;
  projection: string;
  capabilities: { readonly model: boolean; readonly tools: boolean };
  /**
   * Writes only the first half of the fragment, as a daemon stopped between two
   * of its own writes would leave it. A real agent keeps its settings and its
   * tool servers in different places.
   */
  landsHalf: boolean;
  /** The pass the last canary was given, so a test can see whether it still works. */
  lastPass: string | undefined;
}

const managedMarker = "# enclavis connect";

/**
 * An adapter that behaves like a real one: it writes a real file, and its
 * canary reads that file back and calls whatever address it finds there.
 */
const fakeAgent = (configPath: string, style: CanaryStyle = "call", binaryPath: string): FakeAgent => {
  let announce: () => void = () => undefined;
  const written = new Promise<void>((resolve) => { announce = resolve; });
  const agent: FakeAgent = {
    agentId: "test-agent",
    displayName: "Test agent",
    version: "1.4.0",
    supported: true,
    capabilities: { model: true, tools: true },
    style,
    projection: "old",
    landsHalf: false,
    lastPass: undefined,
    written,
    detect: async () => ({ agentId: "test-agent", displayName: "Test agent", binaryPath, binaryVersion: agent.version, configPath, supported: agent.supported }),
    readSource: async () => (existsSync(configPath) ? readFileSync(configPath, "utf8") : undefined),
    compileManagedFragment: (_installation, source, surface: ConnectSurfaceV1) => ({
      bytes: `${source ?? ""}${managedMarker}\nprojection = "${agent.projection}"\nmodel_url = "${surface.modelOrigin}"\nmodel = "${surface.modelKey}"\n${surface.toolUrl === undefined ? "" : `tool_url = "${surface.toolUrl}"\ntool = "${surface.toolKey}"\ntool_invocation = '${JSON.stringify(surface.toolInvocation)}'\n`}token_env = "${surface.tokenEnvName}"\n`,
      redactedChanges: ["point the agent at Connect on this machine", "name the model and the tool Connect serves", "read the pass from the environment, never from this file"],
    }),
    holdsOwnFragment: (source) => source !== undefined && source.includes(managedMarker),
    holdsOwnBody: (source) => source !== undefined && source.includes("model_url = "),
    holdsConnect: (source) => source !== undefined && source.includes(managedMarker),
    removeManagedFragment: (_installation, source, options) => {
      // A file with no mark of Connect's in it comes back unchanged rather than
      // as nothing. An adapter that works on whole file bytes cannot tell a
      // file it never wrote in from one its lines have already been taken out
      // of, and a real one answers the same way. That is why restoring asks
      // whether the file holds Connect's work as a question of its own.
      const marked = source !== undefined && source.includes(managedMarker);
      // The block ends with the line naming the environment. A block written
      // only in part has no such line, and everything from the mark on is
      // Connect's. Whatever comes after the block is somebody else's and stays.
      const spliced = (): string => {
        const start = (source ?? "").indexOf(managedMarker);
        const ends = /token_env = "[^"]*"\n/.exec((source ?? "").slice(start));
        return (source ?? "").slice(0, start) + (ends === null ? "" : (source ?? "").slice(start + ends.index + ends[0].length));
      };
      // The real structured adapters use their exact pre-image only when the
      // bytes still match their managed output. Keep this fixture honest so a
      // repair/detach test cannot pass merely because its fake splices text.
      if (marked && options.sourceMatchesManaged === true) return { bytes: options.restoreBytes, redactedChanges: ["take the Connect block out of this file"] };
      const kept = marked ? spliced() : source ?? "";
      return { bytes: kept.length === 0 && !options.fileExistedBefore ? undefined : kept, redactedChanges: ["take the Connect block out of this file"] };
    },
    applyManagedFragment: async (_installation, bytes, expected) => {
      // A real adapter refuses to write over anything but what it was told is
      // there, so a file the owner saved in the moment between is not lost.
      const onDisk = existsSync(configPath) ? readFileSync(configPath, "utf8") : undefined;
      if (onDisk !== expected) throw new Error("the file changed underneath this write");
      const landed = agent.landsHalf && bytes !== undefined ? bytes.slice(0, bytes.indexOf("tool_url")) : bytes;
      if (landed === undefined) rmSync(configPath, { force: true });
      else writeFileSync(configPath, landed, { mode: 0o600 });
      announce();
    },
    runCanary: async (request, kind: CanaryKindV1): Promise<CanaryReportV1> => {
      if (agent.style === "fail") return { ran: false, detail: "the agent would not start" };
      if (agent.style === "silent") return { ran: true, detail: "the agent said it worked" };
      if (agent.style === "hang") return new Promise<CanaryReportV1>(() => undefined);
      // A real binary reads its own configuration. So does this one, which is
      // what makes the call proof that the file was written.
      const written = readFileSync(configPath, "utf8");
      const modelUrl = /model_url = "([^"]+)"/.exec(written)?.[1] ?? "";
      const toolUrl = /tool_url = "([^"]+)"/.exec(written)?.[1] ?? "";
      const model = /model = "([^"]+)"/.exec(written)?.[1] ?? "";
      const tool = /tool = "([^"]+)"/.exec(written)?.[1] ?? "";
      const invocation = /tool_invocation = '([^']+)'/.exec(written)?.[1] ?? "{}";
      const pass = { "content-type": "application/json", authorization: `Bearer ${request.grantToken}` };
      agent.lastPass = request.grantToken;
      // An agent that rewrites its own configuration while proving itself.
      if (agent.style === "meddle" && kind === "tool") writeFileSync(configPath, `${written}other = "the agent edited this"\n`, { mode: 0o600 });
      if (kind === "model") {
        const answered = await fetch(`${modelUrl}/v1/chat/completions`, { method: "POST", headers: pass, body: JSON.stringify({ model, messages: [{ role: "user", content: "are you there" }] }) });
        return { ran: answered.status === 200, detail: `the model answered ${answered.status}` };
      }
      await fetch(toolUrl, { method: "POST", headers: pass, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test agent", version: "1.4.0" } } }) });
      const asked = agent.style === "wrong-tool" ? "shout" : tool;
      const called = await fetch(toolUrl, { method: "POST", headers: pass, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: asked, arguments: { ...JSON.parse(invocation), input: {} } } }) });
      return { ran: called.status === 200, detail: `the tool answered ${called.status}` };
    },
  };
  return agent;
};

/** One owner with a connected model, a connected tool source and a running endpoint. */
const world = async (options: { readonly twinSource?: boolean; readonly selectedModel?: string; readonly now?: () => Date } = {}) => {
  const addresses = await upstreams();
  const directory = mkdtempSync(join(tmpdir(), "connect-attach-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const owner = openOwnerDatabase(join(directory, "connect.sqlite"));
  cleanup.push(() => owner.close());
  const at = new Date(0).toISOString();
  const modelLocator = credentialLocator("models-1", "api_key", 1);
  const toolLocator = credentialLocator("tools-1", "api_key", 1);
  insertStagedModelConnection(owner.database, {
    connectionId: "models-1", provider: "test", endpoint: addresses.models, label: options.selectedModel ?? "Test models", enabled: true, generation: 1,
    lifecycleState: "staging", credentialKind: "api_key", credentialLocator: modelLocator.account,
    accountLabel: undefined, planId: "model-plan", planDigest: "a".repeat(64), revision: 1,
  }, at);
  replaceCatalogueModels(owner.database, "models-1", [
    { connectionId: "models-1", connectionGeneration: 1, operationKey: "small", label: "small", description: "served by Test models" },
    ...(options.selectedModel === undefined ? [] : [{ connectionId: "models-1", connectionGeneration: 1, operationKey: options.selectedModel, label: options.selectedModel, description: "selected model" }]),
  ], at);
  settleStagedModelConnection(owner.database, "models-1", at);
  writeDefaultModelRoute(owner.database, { connectionId: "models-1", connectionGeneration: 1, modelKey: options.selectedModel ?? "small", revision: 1, planId: "model-route-plan", planDigest: "e".repeat(64) }, at);
  insertStagedToolConnection(owner.database, {
    connectionId: "tools-1", protocol: "mcp", source: addresses.tools, label: "Test tool source", enabled: true, generation: 1,
    lifecycleState: "staging", credentialKind: "api_key", credentialLocator: toolLocator.account,
    accountLabel: undefined, planId: "tool-plan", planDigest: "b".repeat(64), revision: 2,
  }, at);
  replaceCatalogueTools(owner.database, "tools-1", [
    { connectionId: "tools-1", connectionGeneration: 1, operationKey: "a-required", label: "Required", description: "Needs an owner-provided field", inputSchema: JSON.stringify({ type: "object", required: ["owner"], properties: { owner: { type: "string" } } }) },
    { connectionId: "tools-1", connectionGeneration: 1, operationKey: "echo", label: "Echo", description: "Says back what it was given", inputSchema: JSON.stringify({ type: "object" }), deliveryRecipe: JSON.stringify({ schema: "OpenApiDeliveryRecipeV1", method: "GET" }) },
    { connectionId: "tools-1", connectionGeneration: 1, operationKey: "shout", label: "Shout", description: "Says it back loudly", inputSchema: JSON.stringify({ type: "object" }) },
  ], at);
  settleStagedToolConnection(owner.database, "tools-1", at);
  // A second source offering a tool of the same name. This is the ordinary case
  // once an owner connects more than one source, not an exotic one.
  if (options.twinSource === true) {
    insertStagedToolConnection(owner.database, {
      connectionId: "tools-2", protocol: "mcp", source: `${addresses.tools}?second=1`, label: "Other tool source", enabled: true, generation: 1,
      lifecycleState: "staging", credentialKind: "none", credentialLocator: undefined,
      accountLabel: undefined, planId: "tool-plan-2", planDigest: "c".repeat(64), revision: 3,
    }, at);
    replaceCatalogueTools(owner.database, "tools-2", [
      { connectionId: "tools-2", connectionGeneration: 1, operationKey: "echo", label: "Echo", description: "Says back what it was given", inputSchema: JSON.stringify({ type: "object" }) },
    ], at);
    settleStagedToolConnection(owner.database, "tools-2", at);
  }
  const attachmentSecrets = new Map<string, string>();
  const credentials: CredentialStore = {
    put: async (asked, secret) => { if (asked.kind === "attachment_credential") attachmentSecrets.set(asked.account, secret); },
    read: async (asked) => (asked.account === modelLocator.account ? ownerKey : asked.account === toolLocator.account ? toolKey : attachmentSecrets.get(asked.account)),
    present: async (asked) => asked.account === modelLocator.account || asked.account === toolLocator.account || attachmentSecrets.has(asked.account),
    remove: async (asked) => { attachmentSecrets.delete(asked.account); },
  };
  const grants = createGrantRegister();
  const witness = createCanaryWitness();
  const catalogue = createLocalCatalogue({ database: owner.database, credentials, tools: createHttpToolCallChannel() });
  const connections = createLocalConnections({ database: owner.database, credentials });
  const modelDelivery = createModelDelivery({ database: owner.database, eligibility: connections.modelTargetEligibility });
  const endpoint = await startModelEndpoint({ database: owner.database, credentials, grants, catalogue, modelDelivery, witness, isAgentCurrent: async () => true });
  cleanup.push(() => endpoint.close());

  const configPath = join(directory, "agent.toml");
  const binaryPath = join(directory, "test-agent");
  writeFileSync(binaryPath, "#!/bin/sh\n", { mode: 0o755 });
  const ownSettings = "# the owner's own settings\ntheme = \"quiet\"\n";
  writeFileSync(configPath, ownSettings, { mode: 0o600 });
  const toolkits = createLocalToolkits({ database: owner.database });
  const adapter = fakeAgent(configPath, "call", binaryPath);
  const agent = (style: CanaryStyle): FakeAgent => fakeAgent(configPath, style, binaryPath);
  const access = (chosen: FakeAgent = adapter, budgetMs = 60_000, startWaitBudgetMs?: number, attachmentCredentials?: CredentialStore) =>
    createLocalAgentAccess({ database: owner.database, adapters: [chosen], grants, witness, modelOrigin: () => endpoint.origin, canaryBudgetMs: budgetMs, startWaitBudgetMs, toolkits, ...(options.now === undefined ? {} : { now: options.now }), ...(attachmentCredentials === undefined ? {} : { credentials: attachmentCredentials }) });
  return { directory, owner, adapter, agent, access, configPath, binaryPath, ownSettings, grants, witness, toolkits, credentials };
};

const ready = (plan: AgentPlanV1): ReadyAgentPlanV1 => {
  if (plan.status !== "ready") throw new Error(`the plan was ${plan.status}`);
  return plan;
};

const approval = (plan: ReadyAgentPlanV1) => createOwnerConfirmation({
  planId: plan.planId,
  planDigest: plan.planDigest,
  decision: "approve",
  confirmationContext: "test",
  confirmedAt: new Date().toISOString(),
});
describe("the one attachment transition", () => {
  it("migrates a C1 attachment with an existing invocation without losing either durable identity", () => {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec(`CREATE TABLE attachments (
          attachment_id TEXT NOT NULL PRIMARY KEY, agent_id TEXT NOT NULL, generation INTEGER NOT NULL, lifecycle_state TEXT NOT NULL,
          binary_path TEXT NOT NULL, binary_version TEXT NOT NULL, config_path TEXT NOT NULL, source_digest TEXT NOT NULL,
          managed_digest TEXT NOT NULL, restore_digest TEXT NOT NULL, restore_bytes TEXT, model_canary TEXT NOT NULL,
          tool_canary TEXT NOT NULL, plan_id TEXT NOT NULL, plan_digest TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
          CHECK (lifecycle_state <> 'attached' OR (model_canary = 'pass' AND tool_canary = 'pass'))
        ) STRICT;
        CREATE TABLE invocations (
          invocation_id TEXT NOT NULL PRIMARY KEY, attachment_id TEXT NOT NULL, client_request_id TEXT NOT NULL,
          resource_address TEXT NOT NULL, catalogue_revision INTEGER NOT NULL, input_digest TEXT NOT NULL,
          lifecycle_state TEXT NOT NULL, result_inline TEXT, result_artifact_id TEXT, result_sha256 TEXT,
          result_media_type TEXT, result_size INTEGER, failure_reason TEXT, failure_message TEXT,
          reconciliation_id TEXT, effect_reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE artifacts (artifact_id TEXT NOT NULL PRIMARY KEY) STRICT;
        -- A version-13 owner database already has these source-owned tables.
        CREATE TABLE tool_connections (connection_id TEXT NOT NULL PRIMARY KEY) STRICT;
        CREATE TABLE tool_catalogue (
          connection_id TEXT NOT NULL, connection_generation INTEGER NOT NULL,
          operation_key TEXT NOT NULL, label TEXT NOT NULL, description TEXT NOT NULL,
          input_schema TEXT NOT NULL, created_at TEXT NOT NULL, delivery_recipe TEXT NOT NULL
        ) STRICT;
        CREATE TABLE oauth_operations (
          operation_id TEXT NOT NULL PRIMARY KEY, connection_id TEXT, operation_kind TEXT NOT NULL,
          provider TEXT NOT NULL, lifecycle_state TEXT NOT NULL, operation_locator TEXT, grant_locator TEXT,
          state_sha256 TEXT, request_digest TEXT NOT NULL, expires_at TEXT NOT NULL, failure_code TEXT,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        ) STRICT;`);
      database.prepare("INSERT INTO attachments VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("attachment-1", "test-agent", 1, "attached", "/bin/test", "1.0.0", "/tmp/test", "a".repeat(64), "b".repeat(64), "a".repeat(64), null, "pass", "pass", "plan-1", "c".repeat(64), "1970-01-01T00:00:00.000Z", "1970-01-01T00:00:00.000Z");
      const invocationId = "f".repeat(64);
      database.prepare("INSERT INTO invocations (invocation_id, attachment_id, client_request_id, resource_address, catalogue_revision, input_digest, lifecycle_state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(invocationId, "attachment-1", "request-1", "{\"schema\":\"ResourceAddressV1\"}", 1, "a".repeat(64), "dispatching", "1970-01-01T00:00:00.000Z", "1970-01-01T00:00:00.000Z");
      database.prepare("INSERT INTO tool_connections VALUES (?)").run("source-1");
      database.prepare("INSERT INTO tool_catalogue VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("source-1", 1, "operation-with-a-durable-recipe", "Operation", "Preserved across the C1 to C2 schema rebuild", "{}", "1970-01-01T00:00:00.000Z", '{"schema":"OpenApiDeliveryRecipeV1","method":"GET"}');
      expect(migrateOwnerDatabase(database, 13)).toBe(27);
      expect(database.prepare("SELECT tool_canary FROM attachments WHERE attachment_id = ?").get("attachment-1")).toEqual({ tool_canary: "pass" });
      expect(database.prepare("SELECT attachment_id FROM invocations WHERE invocation_id = ?").get(invocationId)).toEqual({ attachment_id: "attachment-1" });
      expect(database.prepare("SELECT operation_key, delivery_recipe, app_artifact_id FROM tool_catalogue WHERE connection_id = ?").get("source-1")).toEqual({ operation_key: "operation-with-a-durable-recipe", delivery_recipe: '{"schema":"OpenApiDeliveryRecipeV1","method":"GET"}', app_artifact_id: null });
      expect(() => database.prepare("INSERT INTO attachments VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("attachment-2", "model-only", 1, "attached", "/bin/test", "1.0.0", "/tmp/test", "d".repeat(64), "e".repeat(64), "d".repeat(64), null, "pass", "skipped", "plan-2", "f".repeat(64), "1970-01-01T00:00:00.000Z", "1970-01-01T00:00:00.000Z")).not.toThrow();
    } finally { database.close(); }
  });

  it("attaches only after this daemon has seen the agent's own model and tool calls", async () => {
    const stage = await world();
    const connect = stage.access();
    const toolkitPlan = await stage.toolkits.prepare({ kind: "create", slug: "engineering", label: "Engineering", defaultAction: "allow", capabilities: [], rules: [] });
    if (toolkitPlan.status !== "ready") throw new Error("custom Toolkit was not ready");
    const toolkit = await stage.toolkits.apply(toolkitPlan.planId, createOwnerConfirmation({ planId: toolkitPlan.planId, planDigest: toolkitPlan.planDigest, decision: "approve", confirmationContext: "test", confirmedAt: new Date().toISOString() }));
    if (toolkit.status !== "applied") throw new Error("custom Toolkit was not applied");

    const plan = ready(await connect.prepare({ kind: "attach", agentId: "test-agent", toolkitId: toolkit.toolkitId }));
    expect(plan.expectedGeneration).toBe(0);
    expect(plan.nextGeneration).toBe(1);
    expect(plan.changeSummary.redactedChanges.join(" ")).not.toContain(ownerKey);
    const result = await connect.apply(plan.planId, approval(plan));

    expect(result).toMatchObject({ status: "applied", currentGeneration: 1, verification: { modelCanary: "pass", mcpToolCanary: "pass" } });
    const written = readFileSync(stage.configPath, "utf8");
    expect(written.startsWith(stage.ownSettings)).toBe(true);
    expect(written).toContain(managedMarker);
    // No upstream address and no key ever reach the agent's file.
    expect(written).not.toContain(ownerKey);
    expect(written).not.toContain(toolKey);
    expect(stage.owner.database.prepare("SELECT toolkit_id FROM attachments WHERE agent_id = ? AND lifecycle_state = 'attached'").get("test-agent")).toEqual({ toolkit_id: toolkit.toolkitId });
    const snapshot = await connect.snapshot({});
    expect(snapshot.agents).toMatchObject([{ agentId: "test-agent", displayName: "Test agent", installed: true, attached: true, toolkitId: toolkit.toolkitId, modelAttached: true, toolsAttached: true, attachmentMode: "model_and_tools", generation: 1, lastGeneration: 1 }]);
  });

  it("keeps the current Toolkit in a drifted attachment snapshot", async () => {
    const stage = await world();
    const connect = stage.access();
    const create = await stage.toolkits.prepare({ kind: "create", slug: "engineering", label: "Engineering", defaultAction: "allow", capabilities: [], rules: [] });
    if (create.status !== "ready") throw new Error("custom Toolkit was not ready");
    const toolkit = await stage.toolkits.apply(create.planId, createOwnerConfirmation({ planId: create.planId, planDigest: create.planDigest, decision: "approve", confirmationContext: "test", confirmedAt: new Date().toISOString() }));
    if (toolkit.status !== "applied") throw new Error("custom Toolkit was not applied");
    const attach = ready(await connect.prepare({ kind: "attach", agentId: "test-agent", toolkitId: toolkit.toolkitId }));
    await connect.apply(attach.planId, approval(attach));

    writeFileSync(stage.configPath, `${stage.ownSettings}owner_drift = true\n`, { mode: 0o600 });
    await expect(connect.snapshot({})).resolves.toMatchObject({ agents: [{ agentId: "test-agent", attached: false, needsRepair: true, toolkitId: toolkit.toolkitId }] });
  });

  it("hydrates an attached credential before helper readiness and invalidates it when the installation moves", async () => {
    const stage = await world();
    let detections = 0;
    let reads = 0;
    const credentials: CredentialStore = { put: stage.credentials.put, read: async (locator) => { reads += 1; return stage.credentials.read(locator); }, present: stage.credentials.present, remove: stage.credentials.remove };
    const adapter: FakeAgent = { ...stage.adapter, attachmentCredentialLeaf: { schema: "AttachmentCredentialLeafV1", mode: "auth_command", refreshBehavior: "per_request", removal: "revoke_store_entry" }, detect: async () => { detections += 1; return stage.adapter.detect(); } };
    const access = stage.access(adapter, 60_000, undefined, credentials);
    await access.recover();
    const plan = ready(await access.prepare({ kind: "attach_model", agentId: "test-agent" }));
    await expect(access.apply(plan.planId, approval(plan))).resolves.toMatchObject({ status: "applied", currentGeneration: 1 });
    reads = 0;
    const restarted = stage.access(adapter, 60_000, undefined, credentials);
    await restarted.recover();
    expect(reads).toBe(1);
    const beforeHotCheck = { detections, reads };
    await expect(restarted.readAttachmentCredential?.("test-agent", 1)).resolves.toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect({ detections, reads }).toEqual(beforeHotCheck);

    const moved: FakeAgent = { ...adapter, detect: async () => ({ ...(await stage.adapter.detect())!, configPath: `${stage.configPath}.moved` }) };
    const movedAfterRestart = stage.access(moved, 60_000, undefined, credentials);
    await movedAfterRestart.recover();
    await expect(movedAfterRestart.readAttachmentCredential?.("test-agent", 1)).resolves.toBeUndefined();
  });

  it("uses settled attachment attestation for repeated grants after a later detect hangs", async () => {
    const stage = await world();
    const access = stage.access();
    await access.recover();
    const plan = ready(await access.prepare({ kind: "attach", agentId: "test-agent" }));
    await expect(access.apply(plan.planId, approval(plan))).resolves.toMatchObject({ status: "applied", currentGeneration: 1 });
    const socketPath = join(stage.directory, "control.sock");
    // SAFETY: inert projection/browser/connection stubs are test-only; grant and attachment decisions remain real owner paths.
    const control = await startControlServer({ projection: {} as never, database: stage.owner, browser: {} as never, connections: {} as never, agents: access, agent: { origin: "http://127.0.0.1:1" } as never, grants: stage.grants, agentIds: ["test-agent"], credentials: stage.credentials, socketPath });
    cleanup.push(() => control.close());
    const managedSource = readFileSync(stage.configPath, "utf8");
    rmSync(stage.configPath);
    const detach = ready(await access.prepare({ kind: "detach", agentId: "test-agent" }));
    writeFileSync(stage.configPath, managedSource, { mode: 0o600 });
    const never = new Promise<never>(() => undefined);
    stage.adapter.detect = async () => never;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(Promise.race([
        access.isAttached("test-agent"),
        new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("isAttached waited on a later native detect")), 500)),
      ])).resolves.toBe(true);
      await expect(Promise.race([
        requestGrant("test-agent", socketPath),
        new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("grant waited on a later native detect")), 500)),
      ])).resolves.toMatchObject({ schema: "AgentGrantV1" });
    }

    rmSync(stage.configPath);
    await expect(access.isAttached("test-agent")).resolves.toBe(false);
    await expect(requestGrant("test-agent", socketPath)).rejects.toThrow(/not connected/);

    await expect(access.apply(detach.planId, approval(detach))).resolves.toMatchObject({ status: "detached" });
    await expect(access.isAttached("test-agent")).resolves.toBe(false);
    await expect(requestGrant("test-agent", socketPath)).rejects.toThrow(/not connected/);
  });

  it("rejects a public grant after the attached executable disappears", async () => {
    const stage = await world();
    const access = stage.access();
    await access.recover();
    const plan = ready(await access.prepare({ kind: "attach", agentId: "test-agent" }));
    await expect(access.apply(plan.planId, approval(plan))).resolves.toMatchObject({ status: "applied", currentGeneration: 1 });
    const socketPath = join(stage.directory, "control.sock");
    // SAFETY: inert projection/browser/connection stubs are test-only; grant and attachment decisions remain real owner paths.
    const control = await startControlServer({ projection: {} as never, database: stage.owner, browser: {} as never, connections: {} as never, agents: access, agent: { origin: "http://127.0.0.1:1" } as never, grants: stage.grants, agentIds: ["test-agent"], credentials: stage.credentials, socketPath });
    cleanup.push(() => control.close());
    await expect(requestGrant("test-agent", socketPath)).resolves.toMatchObject({ schema: "AgentGrantV1" });

    rmSync(stage.binaryPath);
    await expect(access.isAttached("test-agent")).resolves.toBe(false);
    await expect(requestGrant("test-agent", socketPath)).rejects.toThrow(/not connected/);
  });

  it("serves a staged credential only in its watched canary window", async () => {
    const at = new Date();
    const stage = await world({ now: () => at });
    const socketPath = join(stage.directory, "control.sock");
    let check: ((token: string) => Promise<boolean>) | undefined;
    let generation = 1;
    let forgetBeforeResponse = false;
    let canaryHelperStatus = 0;
    const adapter: FakeAgent = {
      ...stage.adapter,
      attachmentCredentialLeaf: { schema: "AttachmentCredentialLeafV1", mode: "auth_command", refreshBehavior: "per_request", removal: "revoke_store_entry" },
      runCanary: async (request, kind) => {
        if (kind === "model" && check !== undefined && !await check(request.grantToken)) return { ran: false, detail: "credential helper refused the staged pass" };
        return await stage.adapter.runCanary(request, kind);
      },
    };
    const access = stage.access(adapter, 60_000, undefined, stage.credentials);
    const attachmentCredential = async (agentId: string, askedGeneration: number): Promise<string | undefined> => {
      const secret = await access.readAttachmentCredential(agentId, askedGeneration);
      if (forgetBeforeResponse && secret !== undefined) { forgetBeforeResponse = false; stage.witness.forget(secret); }
      return secret;
    };
    const control = await startControlServer({ projection: {} as never, database: stage.owner, browser: {} as never, connections: {} as never, agents: access, attachmentCredential, agent: {} as never, grants: stage.grants, agentIds: ["test-agent"], credentials: stage.credentials, socketPath });
    cleanup.push(() => control.close());
    check = async (token) => {
      const watched = await helper(socketPath, "test-agent", generation);
      canaryHelperStatus = watched.status;
      stage.witness.forget(token);
      const unwatched = await helper(socketPath, "test-agent", generation);
      stage.witness.watch(token);
      return watched.status === 200 && watched.body === token && unwatched.status === 404;
    };

    const attach = ready(await access.prepare({ kind: "attach_model", agentId: "test-agent" }));
    await expect(access.apply(attach.planId, approval(attach))).resolves.toMatchObject({ status: "applied", currentGeneration: 1 });
    const predecessor = stage.owner.database.prepare("SELECT attachment_id FROM attachments WHERE agent_id = ? AND lifecycle_state = 'attached'").get("test-agent") as { readonly attachment_id: string };
    stage.owner.database.prepare("INSERT INTO attachments (attachment_id, agent_id, generation, lifecycle_state, binary_path, binary_version, config_path, source_digest, managed_digest, restore_digest, restore_bytes, model_canary, tool_canary, plan_id, plan_digest, created_at, updated_at, toolkit_id, verifier_digest, delivery_mode, managed_effect_digest, credential_binding_digest, predecessor_attachment_id, credential_model_key, credential_tool_key) SELECT ?, agent_id, ?, 'detached', binary_path, binary_version, config_path, source_digest, managed_digest, restore_digest, restore_bytes, 'pass', 'skipped', ?, plan_digest, ?, ?, toolkit_id, verifier_digest, delivery_mode, managed_effect_digest, credential_binding_digest, NULL, credential_model_key, credential_tool_key FROM attachments WHERE attachment_id = ?").run("older-detached", 2, "older-detached-plan", at.toISOString(), at.toISOString(), predecessor.attachment_id);
    await expect(helper(socketPath, "test-agent", 2)).resolves.toMatchObject({ status: 404 });

    stage.adapter.projection = "new";
    generation = 3;
    forgetBeforeResponse = true;
    const repair = ready(await access.prepare({ kind: "repair", agentId: "test-agent" }));
    await expect(access.apply(repair.planId, approval(repair))).resolves.toMatchObject({ status: "rolled_back" });
    expect(canaryHelperStatus).toBe(404);
    expect(stage.owner.database.prepare("SELECT predecessor_attachment_id FROM attachments WHERE plan_id = ?").get(repair.planId)).toEqual({ predecessor_attachment_id: predecessor.attachment_id });
    expect(stage.owner.database.prepare("SELECT attachment_id, generation FROM attachments WHERE agent_id = ? AND lifecycle_state = 'attached'").get("test-agent")).toEqual({ attachment_id: predecessor.attachment_id, generation: 1 });
    await expect(helper(socketPath, "test-agent", 3)).resolves.toMatchObject({ status: 404 });
    await expect(helper(socketPath, "test-agent", 1)).resolves.toMatchObject({ status: 200 });

    const detach = ready(await access.prepare({ kind: "detach", agentId: "test-agent" }));
    await expect(access.apply(detach.planId, approval(detach))).resolves.toMatchObject({ status: "detached" });
    await expect(helper(socketPath, "test-agent", 1)).resolves.toMatchObject({ status: 404 });
  });

  it("refuses an approved attachment when its selected Toolkit was removed", async () => {
    const stage = await world();
    const connect = stage.access();
    const create = await stage.toolkits.prepare({ kind: "create", slug: "temporary", label: "Temporary", defaultAction: "allow", capabilities: [], rules: [] });
    if (create.status !== "ready") throw new Error("custom Toolkit was not ready");
    const created = await stage.toolkits.apply(create.planId, createOwnerConfirmation({ planId: create.planId, planDigest: create.planDigest, decision: "approve", confirmationContext: "test", confirmedAt: new Date().toISOString() }));
    if (created.status !== "applied") throw new Error("custom Toolkit was not applied");
    const attach = ready(await connect.prepare({ kind: "attach", agentId: "test-agent", toolkitId: created.toolkitId }));
    const remove = await stage.toolkits.prepare({ kind: "delete", toolkitId: created.toolkitId, generation: created.generation });
    if (remove.status !== "ready") throw new Error("Toolkit removal was not ready");
    await expect(stage.toolkits.apply(remove.planId, createOwnerConfirmation({ planId: remove.planId, planDigest: remove.planDigest, decision: "approve", confirmationContext: "test", confirmedAt: new Date().toISOString() }))).resolves.toMatchObject({ status: "applied", lifecycleState: "tombstoned" });

    await expect(connect.apply(attach.planId, approval(attach))).resolves.toMatchObject({ status: "rejected", reason: "generation_conflict" });
    await expect(connect.snapshot({})).resolves.toMatchObject({ agents: [{ agentId: "test-agent", attached: false }] });
  });

  it("attaches a real model surface before any MCP source is chosen, without inventing a tool pass", async () => {
    const stage = await world();
    const connect = stage.access();

    const plan = ready(await connect.prepare({ kind: "attach_model", agentId: "test-agent" }));
    const result = await connect.apply(plan.planId, approval(plan));

    expect(result).toMatchObject({ status: "applied", currentGeneration: 1, verification: { modelCanary: "pass", mcpToolCanary: "not_configured" } });
    const written = readFileSync(stage.configPath, "utf8");
    expect(written).toContain('model = "small"');
    expect(written).not.toContain("tool_url");
    expect(written).not.toContain("tool_invocation");
  });

  it("attaches a certified MCP-only agent without running or claiming a model canary", async () => {
    const stage = await world();
    stage.adapter.capabilities = { model: false, tools: true };
    const connect = stage.access();
    const plan = ready(await connect.prepare({ kind: "attach", agentId: "test-agent" }));
    expect(plan).toMatchObject({ attachmentMode: "mcp_only" });
    const result = await connect.apply(plan.planId, approval(plan));
    expect(result).toMatchObject({ status: "applied", verification: { modelCanary: "not_configured", mcpToolCanary: "pass", attachmentMode: "mcp_only" } });
    await expect(connect.snapshot({})).resolves.toMatchObject({ agents: [{ attached: true, modelAttached: false, toolsAttached: true, attachmentMode: "mcp_only" }] });
    await expect(connect.isAttached("test-agent")).resolves.toBe(true);
    const socketPath = join(stage.directory, "control.sock");
    // SAFETY: inert projection/browser/connection stubs are test-only; grant and attachment decisions remain real owner paths.
    const control = await startControlServer({ projection: {} as never, database: stage.owner, browser: {} as never, connections: {} as never, agents: connect, agent: { origin: "http://127.0.0.1:1" } as never, grants: stage.grants, agentIds: ["test-agent"], credentials: stage.credentials, socketPath });
    cleanup.push(() => control.close());
    await expect(requestGrant("test-agent", socketPath)).resolves.toMatchObject({ schema: "AgentGrantV1" });
  });

  it("upgrades one model-only attachment to tools with a new proved generation", async () => {
    const stage = await world();
    const connect = stage.access();
    const modelOnly = ready(await connect.prepare({ kind: "attach_model", agentId: "test-agent" }));
    await expect(connect.apply(modelOnly.planId, approval(modelOnly))).resolves.toMatchObject({ status: "applied", currentGeneration: 1, verification: { mcpToolCanary: "not_configured" } });

    const upgrade = ready(await connect.prepare({ kind: "attach", agentId: "test-agent" }));
    expect(upgrade).toMatchObject({ expectedGeneration: 1, nextGeneration: 2, command: { kind: "attach" } });
    await expect(connect.apply(upgrade.planId, approval(upgrade))).resolves.toMatchObject({ status: "applied", currentGeneration: 2, verification: { modelCanary: "pass", mcpToolCanary: "pass" } });
    expect(readFileSync(stage.configPath, "utf8")).toContain("tool_url");
    await expect(connect.snapshot({})).resolves.toMatchObject({ agents: [{ agentId: "test-agent", attached: true, toolsAttached: true, generation: 2 }] });
    const detach = ready(await connect.prepare({ kind: "detach", agentId: "test-agent" }));
    await expect(connect.apply(detach.planId, approval(detach))).resolves.toMatchObject({ status: "detached", releasedGeneration: 2 });
    expect(readFileSync(stage.configPath, "utf8")).toBe(stage.ownSettings);
  });

  it("keeps the proved model-only attachment when its explicit tools upgrade fails", async () => {
    const stage = await world();
    const connect = stage.access();
    const modelOnly = ready(await connect.prepare({ kind: "attach_model", agentId: "test-agent" }));
    await connect.apply(modelOnly.planId, approval(modelOnly));

    stage.adapter.style = "wrong-tool";
    const upgrade = ready(await connect.prepare({ kind: "attach", agentId: "test-agent" }));
    await expect(connect.apply(upgrade.planId, approval(upgrade))).resolves.toMatchObject({ status: "rolled_back", reason: "mcp_canary_failed" });

    await expect(connect.snapshot({})).resolves.toMatchObject({ agents: [{ agentId: "test-agent", attached: true, toolsAttached: false, generation: 1 }] });
    const restored = readFileSync(stage.configPath, "utf8");
    expect(restored).toContain('model = "small"');
    expect(restored).not.toContain("tool_url");
  });

  it("uses the advertised model intentionally named by its connection", async () => {
    const stage = await world({ selectedModel: "chosen-model" });
    const connect = stage.access();
    const plan = ready(await connect.prepare({ kind: "attach", agentId: "test-agent" }));
    await expect(connect.apply(plan.planId, approval(plan))).resolves.toMatchObject({ status: "applied" });
    expect(readFileSync(stage.configPath, "utf8")).toContain('model = "chosen-model"');
  });

  it("does not silently choose the first model from a multi-model connection", async () => {
    const stage = await world({ selectedModel: "another-model" });
    stage.owner.database.prepare("UPDATE model_connections SET label = ? WHERE connection_id = ?").run("A multi-model proxy", "models-1");
    const connect = stage.access();

    await expect(connect.prepare({ kind: "attach_model", agentId: "test-agent" })).resolves.toMatchObject({
      schema: "AgentPlanV1",
      status: "rejected",
      reason: "model_selection_required",
    });
    expect(readFileSync(stage.configPath, "utf8")).toBe(stage.ownSettings);
  });

  it("answers status while an installed agent's version probe is still running", async () => {
    const stage = await world();
    let settle: (() => void) | undefined;
    const detected = new Promise<void>((resolve) => { settle = resolve; });
    const originalDetect = stage.adapter.detect;
    stage.adapter.detect = async () => {
      await detected;
      return originalDetect();
    };
    const connect = stage.access();

    // The native command is allowed to take as long as it needs.  A control
    // read is not: it gives the window a bounded, truthful in-progress view.
    const first = await Promise.race([
      connect.snapshot({}),
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("snapshot waited for agent discovery")), 500)),
    ]);
    expect(first.agents).toEqual([{ agentId: "test-agent", displayName: "Test agent", installed: false, attached: false, generation: 0, lastGeneration: 0 }]);
    settle?.();
    await Promise.resolve();
    await expect(connect.snapshot({})).resolves.toMatchObject({ status: "ready", agents: [{ installed: true }] });
  });

  it("checks the attach through the stable tool and qualified operation", async () => {
    // Two sources offer a tool called echo. The agent vocabulary does not grow
    // or rename: it calls Connect's stable tool with a qualified address.
    const stage = await world({ twinSource: true });
    const connect = stage.access();
    const plan = ready(await connect.prepare({ kind: "attach", agentId: "test-agent" }));
    const result = await connect.apply(plan.planId, approval(plan));
    expect(result).toMatchObject({ status: "applied", verification: { modelCanary: "pass", mcpToolCanary: "pass" } });
    const written = readFileSync(stage.configPath, "utf8");
    expect(written).toContain("tool = \"invoke\"");
    expect(written).toContain('"connectionId":"tools-1"');
    expect(written).toContain('"operationKey":"echo"');
  });

  it("retries one failed tool canary only when its normalized recipe proves a read", async () => {
    const stage = await world();
    const agent = stage.agent("call");
    const original = agent.runCanary;
    let toolAttempts = 0;
    agent.runCanary = async (request, kind) => {
      if (kind === "tool" && ++toolAttempts === 1) return { ran: false, detail: "the model declined its first safe tool prompt" };
      return original(request, kind);
    };
    const connect = stage.access(agent);
    const plan = ready(await connect.prepare({ kind: "attach", agentId: "test-agent" }));
    await expect(connect.apply(plan.planId, approval(plan))).resolves.toMatchObject({ status: "applied", verification: { modelCanary: "pass", mcpToolCanary: "pass" } });
    expect(toolAttempts).toBe(2);
  });

  it("does not attach an agent whose canary says it worked without calling Connect", async () => {
    const stage = await world();
    const connect = stage.access(stage.agent("silent"));

    const plan = ready(await connect.prepare({ kind: "attach", agentId: "test-agent" }));
    const result = await connect.apply(plan.planId, approval(plan));

    expect(result).toMatchObject({ status: "rolled_back", reason: "both_canaries_failed" });
    // The file is exactly what it was, byte for byte.
    expect(readFileSync(stage.configPath, "utf8")).toBe(stage.ownSettings);
    const snapshot = await connect.snapshot({});
    expect(snapshot.agents[0]?.attached).toBe(false);
  });

  it("undoes an interrupted attachment at the next start, and never reissues its generation", async () => {
    const stage = await world();
    // This adapter never comes back from its canary, so the daemon is left
    // where a kill would leave it: the file written, nothing settled.
    const stalled = stage.agent("hang");
    const first = stage.access(stalled);
    const plan = ready(await first.prepare({ kind: "attach", agentId: "test-agent" }));
    void first.apply(plan.planId, approval(plan));
    await stalled.written;
    expect(readFileSync(stage.configPath, "utf8")).toContain(managedMarker);

    // A new run of the daemon, over the same database and the same file.
    const restarted = stage.access(stage.agent("call"));
    const snapshot = await restarted.snapshot({});

    expect(readFileSync(stage.configPath, "utf8")).toBe(stage.ownSettings);
    expect(snapshot.agents[0]).toMatchObject({ attached: false, generation: 0 });
    // The number that was written into a file is spent, whatever happened next.
    expect(nextAttachmentGeneration(stage.owner.database, "test-agent")).toBe(2);
    const second = ready(await restarted.prepare({ kind: "attach", agentId: "test-agent" }));
    const done = await restarted.apply(second.planId, approval(second));
    expect(done).toMatchObject({ status: "applied", currentGeneration: 2 });
  });

  it("takes back a fragment that only half landed before the daemon stopped", async () => {
    const stage = await world();
    // A real agent is written to in more than one place, so a daemon killed
    // between two of its own writes leaves a file that matches neither the
    // state it found nor the one it meant to leave.
    const stalled = stage.agent("hang");
    stalled.landsHalf = true;
    const first = stage.access(stalled);
    const plan = ready(await first.prepare({ kind: "attach", agentId: "test-agent" }));
    void first.apply(plan.planId, approval(plan));
    await stalled.written;
    const half = readFileSync(stage.configPath, "utf8");
    expect(half).toContain(managedMarker);
    expect(half).not.toContain("tool_url");

    // A new run of the daemon, over the same database and the same file.
    const restarted = stage.access(stage.agent("call"));
    const snapshot = await restarted.snapshot({});

    expect(readFileSync(stage.configPath, "utf8")).toBe(stage.ownSettings);
    expect(snapshot.agents[0]).toMatchObject({ attached: false, generation: 0 });
  });

  it("leaves a file that carries nothing of Connect's alone at the next start", async () => {
    const stage = await world();
    const stalled = stage.agent("hang");
    const first = stage.access(stalled);
    const plan = ready(await first.prepare({ kind: "attach", agentId: "test-agent" }));
    void first.apply(plan.planId, approval(plan));
    await stalled.written;
    // The owner rewrote the file themselves while the daemon was down.
    const theirs = "# the owner wrote this instead\ntheme = \"loud\"\n";
    writeFileSync(stage.configPath, theirs, { mode: 0o600 });

    const restarted = stage.access(stage.agent("call"));
    await restarted.snapshot({});

    expect(readFileSync(stage.configPath, "utf8")).toBe(theirs);
  });

  it("leaves an empty file the owner made where Connect never had one", async () => {
    const stage = await world();
    // Connect finds no file here, so the file it would give back is no file at
    // all: the record says the owner had none.
    rmSync(stage.configPath, { force: true });
    const stalled = stage.agent("hang");
    const first = stage.access(stalled);
    const plan = ready(await first.prepare({ kind: "attach", agentId: "test-agent" }));
    void first.apply(plan.planId, approval(plan));
    await stalled.written;
    // The owner made a file of their own while the daemon was down. It holds
    // nothing of Connect's, and an empty file of theirs is still theirs.
    writeFileSync(stage.configPath, "", { mode: 0o600 });

    const restarted = stage.access(stage.agent("call"));
    await restarted.snapshot({});

    expect(existsSync(stage.configPath)).toBe(true);
  });

  it("refuses to apply a plan against a file that changed after the owner saw it", async () => {
    const stage = await world();
    const connect = stage.access();
    const plan = ready(await connect.prepare({ kind: "attach", agentId: "test-agent" }));

    const meanwhile = `${stage.ownSettings}theme = "loud"\n`;
    writeFileSync(stage.configPath, meanwhile, { mode: 0o600 });
    const result = await connect.apply(plan.planId, approval(plan));

    expect(result).toEqual({ schema: "AgentResultV1", status: "rejected", planId: plan.planId, reason: "generation_conflict" });
    expect(readFileSync(stage.configPath, "utf8")).toBe(meanwhile);
  });

  it("refuses to apply a plan against an agent that was upgraded after the owner saw it", async () => {
    const stage = await world();
    const connect = stage.access();
    const plan = ready(await connect.prepare({ kind: "attach", agentId: "test-agent" }));

    stage.adapter.version = "2.0.0";
    const result = await connect.apply(plan.planId, approval(plan));

    expect(result).toMatchObject({ status: "rejected", reason: "generation_conflict" });
    expect(readFileSync(stage.configPath, "utf8")).toBe(stage.ownSettings);
  });

  it("repairs only a file that has drifted", async () => {
    const stage = await world();
    const connect = stage.access();
    const attach = ready(await connect.prepare({ kind: "attach", agentId: "test-agent" }));
    await connect.apply(attach.planId, approval(attach));

    const settled = await connect.prepare({ kind: "repair", agentId: "test-agent" });
    expect(settled).toMatchObject({ status: "rejected", reason: "conflict" });

    const create = await stage.toolkits.prepare({ kind: "create", slug: "engineering", label: "Engineering", defaultAction: "allow", capabilities: [], rules: [] });
    if (create.status !== "ready") throw new Error("custom Toolkit was not ready");
    const toolkit = await stage.toolkits.apply(create.planId, createOwnerConfirmation({ planId: create.planId, planDigest: create.planDigest, decision: "approve", confirmationContext: "test", confirmedAt: new Date().toISOString() }));
    if (toolkit.status !== "applied") throw new Error("custom Toolkit was not applied");
    const rebinding = ready(await connect.prepare({ kind: "repair", agentId: "test-agent", toolkitId: toolkit.toolkitId }));
    await expect(connect.apply(rebinding.planId, approval(rebinding))).resolves.toMatchObject({ status: "applied", currentGeneration: 2 });
    expect(stage.owner.database.prepare("SELECT toolkit_id FROM attachments WHERE agent_id = ? AND lifecycle_state = 'attached'").get("test-agent")).toEqual({ toolkit_id: toolkit.toolkitId });

    writeFileSync(stage.configPath, `${stage.ownSettings}someone_else = "edited this"\n`, { mode: 0o600 });
    const drifted = await connect.prepare({ kind: "repair", agentId: "test-agent" });
    expect(drifted.status).toBe("ready");
  });

  it("updates an exact owned projection only after the owner explicitly repairs it", async () => {
    const stage = await world();
    const connect = stage.access();
    const attached = ready(await connect.prepare({ kind: "attach", agentId: "test-agent" }));
    await expect(connect.apply(attached.planId, approval(attached))).resolves.toMatchObject({ status: "applied", currentGeneration: 1 });
    const oldDigest = (stage.owner.database.prepare("SELECT managed_digest FROM attachments WHERE agent_id = ? AND lifecycle_state = 'attached'").get("test-agent") as { readonly managed_digest: string }).managed_digest;
    stage.adapter.projection = "new";

    await connect.recover();
    expect(readFileSync(stage.configPath, "utf8")).toContain('projection = "old"');

    const repair = ready(await connect.prepare({ kind: "repair", agentId: "test-agent" }));
    await expect(connect.apply(repair.planId, approval(repair))).resolves.toMatchObject({ status: "applied", currentGeneration: 2 });
    const bytes = readFileSync(stage.configPath, "utf8");
    expect(bytes).toContain('projection = "new"');
    expect((stage.owner.database.prepare("SELECT managed_digest FROM attachments WHERE agent_id = ? AND lifecycle_state = 'attached'").get("test-agent") as { readonly managed_digest: string }).managed_digest).not.toBe(oldDigest);
  });

  it("refuses a projection repair when the adapter cannot own the changed source", async () => {
    const stage = await world();
    const connect = stage.access();
    const attached = ready(await connect.prepare({ kind: "attach", agentId: "test-agent" }));
    await connect.apply(attached.planId, approval(attached));
    stage.adapter.projection = "new";
    const foreign = `${stage.ownSettings}foreign = "owner"\n`;
    writeFileSync(stage.configPath, foreign, { mode: 0o600 });
    const guarded: FakeAgent = { ...stage.adapter, compileManagedFragment: (installation, source, surface) => source?.includes("foreign") ? undefined : stage.adapter.compileManagedFragment(installation, source, surface) };
    await expect(stage.access(guarded).prepare({ kind: "repair", agentId: "test-agent" })).resolves.toMatchObject({ status: "rejected", reason: "unsupported_in_c0" });
    expect(readFileSync(stage.configPath, "utf8")).toBe(foreign);
  });

  it("puts the file back and gives up the generation when the owner detaches", async () => {
    const stage = await world();
    const connect = stage.access();
    const attach = ready(await connect.prepare({ kind: "attach", agentId: "test-agent" }));
    await connect.apply(attach.planId, approval(attach));

    const detach = ready(await connect.prepare({ kind: "detach", agentId: "test-agent" }));
    const result = await connect.apply(detach.planId, approval(detach));

    expect(result).toMatchObject({ status: "detached", releasedGeneration: 1 });
    expect(readFileSync(stage.configPath, "utf8")).toBe(stage.ownSettings);
    const snapshot = await connect.snapshot({});
    expect(snapshot.agents[0]).toMatchObject({ attached: false, generation: 0 });
  });

  it("leaves a file the owner wrote where Connect had made one", async () => {
    const stage = await world();
    rmSync(stage.configPath, { force: true });
    const connect = stage.access();
    const attach = ready(await connect.prepare({ kind: "attach", agentId: "test-agent" }));
    await connect.apply(attach.planId, approval(attach));

    // The owner clears the file out themselves and keeps it. What is there now
    // is theirs: Connect made the file, and it is not Connect's to take away.
    writeFileSync(stage.configPath, "", { mode: 0o600 });
    const detach = ready(await connect.prepare({ kind: "detach", agentId: "test-agent" }));
    const result = await connect.apply(detach.planId, approval(detach));

    expect(result).toMatchObject({ status: "detached" });
    expect(existsSync(stage.configPath)).toBe(true);
    expect(readFileSync(stage.configPath, "utf8")).toBe("");
  });

  it("does not put a file back that the owner threw away", async () => {
    const stage = await world();
    const connect = stage.access();
    const attach = ready(await connect.prepare({ kind: "attach", agentId: "test-agent" }));
    await connect.apply(attach.planId, approval(attach));

    // The owner deletes their agent's configuration and then detaches. There is
    // nothing of Connect's left to take out, and nothing to write in its place.
    rmSync(stage.configPath, { force: true });
    const detach = ready(await connect.prepare({ kind: "detach", agentId: "test-agent" }));
    const result = await connect.apply(detach.planId, approval(detach));

    expect(result).toMatchObject({ status: "detached" });
    expect(result).not.toHaveProperty("settingsLeftBehind");
    expect(existsSync(stage.configPath)).toBe(false);
  });

  it("does not call a file clean when its marks are gone and Connect's settings are still in it", async () => {
    const stage = await world();
    const connect = stage.access();
    const attach = ready(await connect.prepare({ kind: "attach", agentId: "test-agent" }));
    await connect.apply(attach.planId, approval(attach));

    // The owner takes the mark out by hand and leaves the rest. The file still
    // sends the agent to Connect, and Connect can no longer tell where its own
    // lines end, so it must neither edit the file nor call it clean.
    const marked = readFileSync(stage.configPath, "utf8");
    writeFileSync(stage.configPath, marked.split("\n").filter((line) => !line.includes(managedMarker)).join("\n"), { mode: 0o600 });
    const stripped = readFileSync(stage.configPath, "utf8");

    const detach = ready(await connect.prepare({ kind: "detach", agentId: "test-agent" }));
    expect(detach.changeSummary.redactedChanges.some((line) => line.includes("pointed at an address on this machine, are still in your file"))).toBe(true);
    expect(detach.changeSummary.redactedChanges.some((line) => line.includes("nothing of Connect's is in it"))).toBe(false);

    const result = await connect.apply(detach.planId, approval(detach));
    // The record is closed, and the answer says Connect's lines are still there.
    expect(result).toMatchObject({ status: "detached", settingsLeftBehind: true });
    // Detaching still leaves the owner's file exactly as they left it.
    expect(readFileSync(stage.configPath, "utf8")).toBe(stripped);
  });

  it("repairs a file that drifted, and moves the agent to a new generation", async () => {
    const stage = await world();
    const connect = stage.access();
    const attach = ready(await connect.prepare({ kind: "attach", agentId: "test-agent" }));
    await connect.apply(attach.planId, approval(attach));

    const meddled = `${stage.ownSettings}someone_else = "edited this"\n`;
    writeFileSync(stage.configPath, meddled, { mode: 0o600 });
    const repair = ready(await connect.prepare({ kind: "repair", agentId: "test-agent" }));
    const result = await connect.apply(repair.planId, approval(repair));

    expect(result).toMatchObject({ status: "applied", currentGeneration: 2 });
    const written = readFileSync(stage.configPath, "utf8");
    expect(written.startsWith(meddled)).toBe(true);
    expect(written).toContain(managedMarker);
    const snapshot = await connect.snapshot({});
    // One live attachment, at the new generation. Not two.
    expect(snapshot.agents).toMatchObject([{ agentId: "test-agent", displayName: "Test agent", installed: true, attached: true, toolkitId: "default", modelAttached: true, toolsAttached: true, attachmentMode: "model_and_tools", generation: 2, lastGeneration: 2 }]);
    const detach = ready(await connect.prepare({ kind: "detach", agentId: "test-agent" }));
    await expect(connect.apply(detach.planId, approval(detach))).resolves.toMatchObject({ status: "detached" });
    // A successful repair now owns the owner's current drifted file as its
    // pre-image. Detach must remove only Connect's replacement fragment.
    expect(readFileSync(stage.configPath, "utf8")).toBe(meddled);
  });

  it("reinstates the proven tools attachment when a drift repair's tool canary fails", async () => {
    const stage = await world();
    const attached = stage.access();
    const initial = ready(await attached.prepare({ kind: "attach", agentId: "test-agent" }));
    await expect(attached.apply(initial.planId, approval(initial))).resolves.toMatchObject({ status: "applied", currentGeneration: 1 });

    // The owner removes Connect's old fragment while resolving a conflict.
    // The failed replacement must restore those exact owner bytes and bring
    // back the already-proven full-tools generation, not leave the agent
    // detached merely because the replacement did not prove its tool route.
    const ownerDrift = `${stage.ownSettings}someone_else = "edited this"\n`;
    writeFileSync(stage.configPath, ownerDrift, { mode: 0o600 });
    const repairing = stage.access(stage.agent("wrong-tool"));
    const repair = ready(await repairing.prepare({ kind: "repair", agentId: "test-agent" }));
    await expect(repairing.apply(repair.planId, approval(repair))).resolves.toMatchObject({ status: "rolled_back", reason: "mcp_canary_failed" });
    expect(readFileSync(stage.configPath, "utf8")).toBe(ownerDrift);
    await expect(repairing.snapshot({})).resolves.toMatchObject({ agents: [{ agentId: "test-agent", attached: true, toolsAttached: true, generation: 1, lastGeneration: 2 }] });
  });

  it("gives up on an agent that never comes back, and puts the file back", async () => {
    const stage = await world();
    const connect = stage.access(stage.agent("hang"), 200);
    const plan = ready(await connect.prepare({ kind: "attach", agentId: "test-agent" }));

    const result = await connect.apply(plan.planId, approval(plan));

    expect(result).toMatchObject({ status: "rolled_back", reason: "both_canaries_failed" });
    expect(readFileSync(stage.configPath, "utf8")).toBe(stage.ownSettings);
    // The next operation still answers, so one stuck agent cannot hold the rest.
    await expect(connect.snapshot({})).resolves.toMatchObject({ status: "ready" });
  });

  it("does not count a call to a tool the plan did not name", async () => {
    const stage = await world();
    const connect = stage.access(stage.agent("wrong-tool"));
    const plan = ready(await connect.prepare({ kind: "attach", agentId: "test-agent" }));

    const result = await connect.apply(plan.planId, approval(plan));

    expect(result).toMatchObject({ status: "rolled_back", reason: "mcp_canary_failed" });
    expect(readFileSync(stage.configPath, "utf8")).toBe(stage.ownSettings);
  });

  it("removes Connect's fragment when the agent adds foreign metadata during proof", async () => {
    const stage = await world();
    const connect = stage.access(stage.agent("meddle"));
    const plan = ready(await connect.prepare({ kind: "attach", agentId: "test-agent" }));

    const result = await connect.apply(plan.planId, approval(plan));

    // Recovery removes only the verified Connect block and preserves the
    // metadata the agent added. The failed generation is therefore closed,
    // rather than leaving a stale managed fragment that blocks the next plan.
    expect(result).toMatchObject({ status: "rejected", reason: "generation_conflict" });
    expect(readFileSync(stage.configPath, "utf8")).toBe(`${stage.ownSettings}other = "the agent edited this"\n`);
    const snapshot = await connect.snapshot({});
    expect(snapshot.agents[0]?.attached).toBe(false);

    // A fresh attachment can now compile over the preserved owner/agent bytes.
    const retryAccess = stage.access(stage.agent("call"));
    const retry = ready(await retryAccess.prepare({ kind: "attach", agentId: "test-agent" }));
    await expect(retryAccess.apply(retry.planId, approval(retry))).resolves.toMatchObject({ status: "applied" });
    expect(readFileSync(stage.configPath, "utf8")).toContain('other = "the agent edited this"');
  });

  it("cleans a valid marked fragment left by detached history before a new plan", async () => {
    const stage = await world();
    const connect = stage.access();
    const first = ready(await connect.prepare({ kind: "attach", agentId: "test-agent" }));

    // Reproduce the old failure shape: the file contains Connect's complete
    // marked output, while its durable attempt has already been released.
    writeFileSync(stage.configPath, `${stage.ownSettings}${managedMarker}\nmodel_url = "http://127.0.0.1:1"\nmodel = "small"\ntool_url = "http://127.0.0.1:1/mcp"\ntool = "echo"\ntool_invocation = '{}'\ntoken_env = "ENCLAVIS_CONNECT_TOKEN"\n`, { mode: 0o600 });
    insertStagedAttachment(stage.owner.database, {
      attachmentId: "stale-detached",
      toolkitId: "default",
      agentId: "test-agent",
      generation: 1,
      lifecycleState: "staging",
      binaryPath: "/usr/local/bin/test-agent",
      binaryVersion: "1.4.0",
      configPath: stage.configPath,
      sourceDigest: first.expectedSourceDigest,
      managedDigest: "a".repeat(64),
      restoreDigest: first.expectedSourceDigest,
      restoreBytes: stage.ownSettings,
      modelCanary: "fail",
      toolCanary: "fail",
      planId: "stale-plan",
      planDigest: "b".repeat(64),
    }, new Date(0).toISOString());
    releaseAttachment(stage.owner.database, "stale-detached", { model: "fail", tool: "fail" }, new Date(0).toISOString());

    const retry = ready(await connect.prepare({ kind: "attach", agentId: "test-agent" }));
    expect(readFileSync(stage.configPath, "utf8")).toBe(stage.ownSettings);
    await expect(connect.apply(retry.planId, approval(retry))).resolves.toMatchObject({ status: "applied" });
  });

  it("accepts only an adapter-validated agent setting written during its canary", async () => {
    const stage = await world();
    const agent = stage.agent("meddle");
    agent.holdsConnectAfterCanary = (source) => source?.endsWith('other = "the agent edited this"\n') === true && source.includes(managedMarker);
    const connect = stage.access(agent);
    const plan = ready(await connect.prepare({ kind: "attach", agentId: "test-agent" }));

    await expect(connect.apply(plan.planId, approval(plan))).resolves.toMatchObject({ status: "applied", verification: { modelCanary: "pass", mcpToolCanary: "pass" } });
    const detach = ready(await connect.prepare({ kind: "detach", agentId: "test-agent" }));
    await connect.apply(detach.planId, approval(detach));
    expect(readFileSync(stage.configPath, "utf8")).toBe(`${stage.ownSettings}other = "the agent edited this"\n`);
  });

  it("gives up on a change that waited too long for its turn", async () => {
    const stage = await world();
    // One change at a time. This one holds the queue for two whole check
    // budgets, which is longer than the second change is allowed to wait.
    const slow = stage.agent("hang");
    const connect = stage.access(slow, 400, 50);
    const first = ready(await connect.prepare({ kind: "attach", agentId: "test-agent" }));
    const second = ready(await connect.prepare({ kind: "attach", agentId: "test-agent" }));
    const running = connect.apply(first.planId, approval(first));
    await slow.written;

    const late = await connect.apply(second.planId, approval(second));

    // The owner's window would have given up before this could have finished,
    // so connectd does not start it. Nothing of theirs is touched late.
    expect(late).toMatchObject({ status: "rejected", reason: "plan_expired" });
    expect(await running).toMatchObject({ status: "rolled_back" });
    expect(readFileSync(stage.configPath, "utf8")).toBe(stage.ownSettings);
  });

  it("ends the canary's pass with the canary", async () => {
    const stage = await world();
    const agent = stage.agent("call");
    const connect = stage.access(agent);
    const plan = ready(await connect.prepare({ kind: "attach", agentId: "test-agent" }));
    await connect.apply(plan.planId, approval(plan));

    expect(agent.lastPass).toBeTypeOf("string");
    expect(stage.grants.holds(agent.lastPass)).toBe(false);
    expect(stage.grants.live()).toBe(0);
  });

  it("changes nothing when the owner says no", async () => {
    const stage = await world();
    const connect = stage.access();
    const plan = ready(await connect.prepare({ kind: "attach", agentId: "test-agent" }));

    const denial = createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "deny", confirmationContext: "test", confirmedAt: new Date().toISOString() });
    const result = await connect.apply(plan.planId, denial);

    expect(result).toMatchObject({ status: "rejected", reason: "owner_denied" });
    expect(readFileSync(stage.configPath, "utf8")).toBe(stage.ownSettings);
  });

  it("ends the passes that agent was using when it is detached, and nobody else's", async () => {
    const stage = await world();
    const connect = stage.access();
    const attach = ready(await connect.prepare({ kind: "attach", agentId: "test-agent" }));
    expect(await connect.apply(attach.planId, approval(attach))).toMatchObject({ status: "applied" });

    // One pass a launcher is holding for this agent, and one for another agent
    // the owner has not touched. Detaching is about one agent, not all of them.
    const mine = stage.grants.issueHeld("test-agent");
    const someoneElse = stage.grants.issueHeld("other-agent");
    const timed = stage.grants.issue("test-agent");
    expect(stage.grants.holds(mine.token)).toBe(true);
    expect(stage.grants.holds(timed.token)).toBe(true);

    const detach = ready(await connect.prepare({ kind: "detach", agentId: "test-agent" }));
    expect(await connect.apply(detach.planId, approval(detach))).toMatchObject({ status: "detached" });

    // The file came back and so did the authority. An agent still running on a
    // pass issued while it was attached can no longer reach this daemon.
    expect(stage.grants.holds(mine.token)).toBe(false);
    expect(stage.grants.holds(timed.token)).toBe(false);
    expect(stage.grants.holds(someoneElse.token)).toBe(true);
  });

  it("answers a repeated apply with the outcome the first one had", async () => {
    const stage = await world();
    const connect = stage.access();
    const plan = ready(await connect.prepare({ kind: "attach", agentId: "test-agent" }));
    const confirmation = approval(plan);

    const first = await connect.apply(plan.planId, confirmation);
    const second = await connect.apply(plan.planId, confirmation);

    expect(first).toMatchObject({ status: "applied", currentGeneration: 1 });
    expect(second).toEqual(first);
    expect(nextAttachmentGeneration(stage.owner.database, "test-agent")).toBe(2);
  });
});
