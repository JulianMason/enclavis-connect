import { afterEach, describe, expect, it } from "vitest";
import { createServer, request as httpRequest, type Server, type ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerDatabase } from "../../packages/connect/src/internal/persistence/owner-database.js";
import { MIGRATION_CHAIN, latestSchemaVersion, migrateOwnerDatabase } from "../../packages/connect/src/internal/persistence/migrations.js";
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
import { controlEndpoint, requestGrant } from "../../packages/connect/src/internal/control/control-client.js";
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
  const request = httpRequest({ socketPath: controlEndpoint(socketPath), path: `/v1/control/credential-helper?agent=${encodeURIComponent(agentId)}&generation=${generation}`, method: "GET" }, (response) => {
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
    createLocalAgentAccess({ database: owner.database, adapters: [chosen], acquisitionRoot: join(directory, "agents"), grants, witness, modelOrigin: () => endpoint.origin, canaryBudgetMs: budgetMs, startWaitBudgetMs, toolkits, ...(options.now === undefined ? {} : { now: options.now }), ...(attachmentCredentials === undefined ? {} : { credentials: attachmentCredentials }) });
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
describe("attachment terminal outcomes", () => {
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
      binaryPath: stage.binaryPath,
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
