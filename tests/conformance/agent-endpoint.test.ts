import { afterEach, describe, expect, it } from "vitest";
import { createServer, request as httpRequest, type ClientRequest, type Server, type ServerResponse } from "node:http";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerDatabase } from "../../packages/connect/src/internal/persistence/owner-database.js";
import { insertStagedModelConnection, replaceCatalogueModels, settleStagedModelConnection } from "../../packages/connect/src/internal/persistence/model-connection-store.js";
import { credentialLocator, type CredentialStore } from "../../packages/connect/src/internal/credentials/os-credential-store.js";
import { attachmentCredentialLocator, credentialVerifierDigest } from "../../packages/connect/src/internal/agents/attachment-credentials.js";
import { insertStagedAttachment, settleStagedAttachment } from "../../packages/connect/src/internal/persistence/attachment-store.js";
import { createGrantRegister, grantLifetimeMs } from "../../packages/connect/src/internal/agents/grants.js";
import { createCanaryWitness } from "../../packages/connect/src/internal/agents/canary-witness.js";
import { startModelEndpoint } from "../../packages/connect/src/internal/agents/model-endpoint.js";
import { createLocalConnections } from "../../packages/connect/src/connections/local-owner.js";
import { createModelDelivery, type ModelDispatchLeaseV1, type ModelOutputObserverV1 } from "../../packages/connect/src/catalogue/model-delivery.js";
import { createHttpOAuthExchange } from "../../packages/connect/src/internal/credentials/oauth-http-exchange.js";
import { agentToolNames } from "../../packages/connect/src/internal/agents/mcp-resource.js";
import { writeDefaultModelRoute } from "../../packages/connect/src/internal/persistence/model-route-store.js";
import type { Catalogue } from "../../packages/connect/src/catalogue/index.js";
import type { ResourceSummaryV1 } from "../../packages/connect/src/contracts/types.js";
import { createArtifactStore } from "../../packages/connect/src/internal/artifacts/local-owner.js";
import type { OAuthOperations } from "../../packages/connect/src/internal/credentials/oauth-operations.js";
import type { ModelWireProfile, OAuthSubscriptionProfile } from "../../packages/connect/src/contracts/types.js";

/**
 * The endpoint an attached agent talks to, against a real upstream on loopback.
 *
 * The rule this file exists for: an agent holds a pass, never the owner's key,
 * and no pass means no answer. A stub upstream cannot show the second rule that
 * matters here, that a streamed answer reaches the agent while it is still
 * being written, so the upstream below is a real server that writes slowly.
 */
interface Seen { readonly path: string; readonly authorization: string; readonly anthropicVersion: string; readonly anthropicBeta: string; readonly accountId: string; readonly originator: string; readonly userAgent: string; readonly claudeIdentity: string; readonly xApiKey: string; readonly body: string }
interface Upstream { readonly origin: string; readonly seen: Seen[]; close(): Promise<void> }

const upstream = async (answer: (response: ServerResponse, seen: Seen) => void): Promise<Upstream> => {
  const seen: Seen[] = [];
  const server: Server = createServer((request, response) => {
    void (async () => {
      let text = "";
      for await (const chunk of request) text += String(chunk);
      const call: Seen = {
        path: request.url ?? "",
        authorization: String(request.headers.authorization ?? ""),
        anthropicVersion: String(request.headers["anthropic-version"] ?? ""),
        anthropicBeta: String(request.headers["anthropic-beta"] ?? ""),
        accountId: String(request.headers["chatgpt-account-id"] ?? ""),
        originator: String(request.headers.originator ?? ""),
        userAgent: String(request.headers["user-agent"] ?? ""),
        claudeIdentity: String(request.headers["anthropic-dangerous-direct-browser-access"] ?? ""),
        xApiKey: String(request.headers["x-api-key"] ?? ""),
        body: text,
      };
      seen.push(call);
      answer(response, call);
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the test upstream did not take a port");
  return {
    origin: `http://127.0.0.1:${address.port}/v1`,
    seen,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
};

const secret = "sk-owner-key-9f2c4d";
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const undo of cleanup.splice(0).reverse()) await undo(); });

/** A daemon with one connected model, its catalogue and its stored key. */
interface DaemonModelOptions {
  readonly credentialValue?: string;
  readonly attachmentCredentials?: ReadonlyMap<string, string>;
  readonly accountLabel?: string;
  readonly subscriptionProfile?: OAuthSubscriptionProfile;
  readonly wireProfile?: ModelWireProfile;
  readonly oauth?: OAuthOperations;
  readonly isAgentCurrent?: (agentId: string) => Promise<boolean>;
}
const daemon = async (endpoint: string, now: () => number = Date.now, addressFile?: string, provider = "test", modelOptions: DaemonModelOptions = {}) => {
  const directory = mkdtempSync(join(tmpdir(), "connect-agent-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const owner = openOwnerDatabase(join(directory, "connect.sqlite"));
  cleanup.push(() => owner.close());
  const connectionId = "connection-1";
  const credentialKind = "api_key" as const;
  const locator = credentialLocator(connectionId, modelOptions.accountLabel === "oauth" ? "oauth_grant" : credentialKind, 1);
  const at = new Date(0).toISOString();
  insertStagedModelConnection(owner.database, {
    connectionId, provider, endpoint, label: "Test models", enabled: true, generation: 1,
    lifecycleState: "staging", credentialKind, credentialLocator: locator.account,
    accountLabel: modelOptions.accountLabel, subscriptionProfile: modelOptions.subscriptionProfile, wireProfile: modelOptions.wireProfile, planId: "plan-1", planDigest: "d".repeat(64), revision: 1,
  }, at);
  replaceCatalogueModels(owner.database, connectionId, [{ connectionId, connectionGeneration: 1, operationKey: "small", label: "small", description: "served by Test models" }], at);
  settleStagedModelConnection(owner.database, connectionId, at);
  writeDefaultModelRoute(owner.database, { connectionId, connectionGeneration: 1, modelKey: "small", revision: 1, planId: "route-plan-1", planDigest: "r".repeat(64) }, at);
  const credentials: CredentialStore = {
    put: async () => undefined,
    read: async (asked) => asked.account === locator.account ? modelOptions.credentialValue ?? secret : modelOptions.attachmentCredentials?.get(asked.account),
    present: async (asked) => asked.account === locator.account,
    remove: async () => undefined,
  };
  const witness = createCanaryWitness();
  const artifacts = createArtifactStore(owner.database, join(directory, "artifacts"));
  const catalogue = {} as Catalogue;
  const connections = createLocalConnections({ database: owner.database, credentials });
  const modelDelivery = createModelDelivery({ database: owner.database, artifacts, eligibility: connections.modelTargetEligibility });
  let grants = createGrantRegister(now);
  const start = async () => await startModelEndpoint({ database: owner.database, credentials, grants, catalogue, modelDelivery, artifacts, witness, isAgentCurrent: modelOptions.isAgentCurrent ?? (async () => true), ...(modelOptions.oauth === undefined ? {} : { oauth: modelOptions.oauth }), ...(addressFile === undefined ? {} : { addressFile }) });
  let endpointServer = await start();
  // A test may close the endpoint itself to restart it, so closing twice is
  // not a failure of the thing under test.
  cleanup.push(() => endpointServer.close().catch(() => undefined));
  const restart = async () => {
    await endpointServer.close();
    grants = createGrantRegister(now);
    endpointServer = await start();
    return { origin: endpointServer.origin, grants, artifacts };
  };
  return { origin: endpointServer.origin, grants, witness, endpoint: endpointServer, artifacts, database: owner.database, credentials, modelDelivery, restart };
};

/** A streamed answer the upstream says is whole, under the status given. */
const streamed = (status: number) => (response: ServerResponse) => {
  response.writeHead(status, { "content-type": "text/event-stream" });
  response.write("data: {\"type\":\"response.output_text.delta\"}\n\n");
  response.end("event: response.completed\ndata: {\"type\":\"response.completed\"}\n\n");
};

/** Reads a streamed answer to its end, saying whether the connection broke. `afterFirst` runs once the first piece is in hand. */
const drain = async (body: ReadableStream<Uint8Array>, afterFirst?: () => void): Promise<{ text: string; broke: boolean }> => {
  const reader = body.getReader();
  let text = "";
  try {
    for (;;) {
      const piece = await reader.read();
      if (piece.done) return { text, broke: false };
      text += new TextDecoder().decode(piece.value);
      afterFirst?.();
      afterFirst = undefined;
    }
  } catch {
    return { text, broke: true };
  }
};

const answer = { id: "chatcmpl-1", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "hello" } }] };
const ask = { model: "small", messages: [{ role: "user", content: "hello" }] };

describe("the endpoint an agent talks to", () => {
  it("passes a streamed answer on while it is still being written", async () => {
    // The upstream writes the rest only once the agent holds the first piece. A timer
    // here raced a busy machine, which could join both pieces into one read.
    let release = (): void => undefined;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const server = await upstream((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write('data: {"type":"response.output_text.delta","delta":"one"}\n\n');
      void released.then(() => { response.write('data: {"type":"response.output_text.delta","delta":"two"}\n\n'); response.end("data: [DONE]\n\n"); });
    });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin);
    const grant = connect.grants.issue();

    const streamed = await fetch(`${connect.origin}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` },
      body: JSON.stringify({ ...ask, stream: true }),
    });
    const reader = (streamed.body as ReadableStream<Uint8Array>).getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    release();
    let rest = "";
    for (;;) {
      const piece = await reader.read();
      if (piece.done) break;
      rest += new TextDecoder().decode(piece.value);
    }

    expect(streamed.headers.get("content-type")).toBe("text/event-stream");
    // The first piece arrived before the upstream had written the rest.
    expect(first).toBe('data: {"type":"response.output_text.delta","delta":"one"}\n\n');
    expect(rest).toBe('data: {"type":"response.output_text.delta","delta":"two"}\n\ndata: [DONE]\n\n');
  });

  it("adapts an OpenCode Responses tool turn to chat-completions and back", async () => {
    const server = await upstream((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end('data: {"id":"chatcmpl-tool","object":"chat.completion.chunk","created":1,"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call-tool","type":"function","function":{"name":"mcp__enclavis_connect__probe","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n');
    });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin, Date.now, undefined, "opencode");
    const grant = connect.grants.issue();

    const response = await fetch(`${connect.origin}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` },
      body: JSON.stringify({ model: "small", stream: true, input: "call probe", tools: [{ type: "namespace", name: "mcp__enclavis_connect", tools: [{ type: "function", name: "probe", parameters: { type: "object", properties: {} } }] }], tool_choice: "required" }),
    });
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(server.seen[0]?.path).toBe("/v1/chat/completions");
    expect(JSON.parse(server.seen[0]?.body ?? "{}")).toMatchObject({ model: "small", stream: true, messages: [{ role: "user", content: "call probe" }], tool_choice: "required" });
    expect(body).toContain("event: response.function_call_arguments.done");
    expect(body).toContain("event: response.completed");
    expect(body).toContain('"name":"probe"');
    expect(body).toContain('"namespace":"mcp__enclavis_connect"');
  });

  it("uses the opencode-owned grant for the Codex Chat-to-Responses bridge", async () => {
    const server = await upstream((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end([
        'data: {"type":"response.created","response":{"id":"resp-owner","model":"small","created_at":1}}',
        'data: {"type":"response.output_text.delta","delta":"ok"}',
        'data: {"type":"response.completed","response":{"id":"resp-owner","model":"small","created_at":1}}',
        "",
      ].join("\n\n"));
    });
    cleanup.push(() => server.close());
    const oauth = { maintain: async () => ({ status: "current" }) } as unknown as OAuthOperations;
    const connect = await daemon(server.origin, Date.now, undefined, "OpenAI Codex", { accountLabel: "oauth", subscriptionProfile: "codex_subscription", credentialValue: JSON.stringify({ accessToken: "codex-token", accountId: "acct-123" }), oauth });
    const grant = connect.grants.issue("opencode");
    connect.witness.watch(grant.token);

    const response = await fetch(`${connect.origin}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` },
      body: JSON.stringify({ model: "small", stream: true, messages: [{ role: "user", content: "say ok" }] }),
    });
    const body = await response.text();
    const forwarded = JSON.parse(server.seen[0]?.body ?? "{}");

    expect(response.status).toBe(200);
    expect(server.seen[0]?.path).toBe("/v1/responses");
    expect(forwarded).toMatchObject({ model: "small", stream: true, instructions: "", input: [{ type: "message", role: "user" }] });
    expect(body).toContain('"content":"ok"');
    expect(body).toContain('"finish_reason":"stop"');
    expect(connect.witness.sawCall(grant.token, "model", "small")).toBe(true);
  });

  it("does not count a failed Codex Responses stream through the OpenCode bridge", async () => {
    const server = await upstream((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end('data: {"type":"response.failed","response":{"status":"failed"}}\n\n');
    });
    cleanup.push(() => server.close());
    const oauth = { maintain: async () => ({ status: "current" }) } as unknown as OAuthOperations;
    const connect = await daemon(server.origin, Date.now, undefined, "OpenAI Codex", { accountLabel: "oauth", subscriptionProfile: "codex_subscription", credentialValue: JSON.stringify({ accessToken: "codex-token", accountId: "acct-123" }), oauth });
    const grant = connect.grants.issue("opencode");
    connect.witness.watch(grant.token);

    const response = await fetch(`${connect.origin}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` },
      body: JSON.stringify({ model: "small", stream: true, messages: [{ role: "user", content: "fail" }] }),
    });

    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: { message: "the model returned an error", type: "response.failed" } });
    expect(connect.witness.sawCall(grant.token, "model", "small")).toBe(false);
  });

  it("does not count a malformed Codex Responses stream through the OpenCode bridge", async () => {
    const server = await upstream((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end([
        'data: {"type":"response.output_item.done","output_index":0,"item":{"type":"function_call","arguments":"{}"}}',
        'data: {"type":"response.completed","response":{"status":"completed"}}',
        "",
      ].join("\n\n"));
    });
    cleanup.push(() => server.close());
    const oauth = { maintain: async () => ({ status: "current" }) } as unknown as OAuthOperations;
    const connect = await daemon(server.origin, Date.now, undefined, "OpenAI Codex", { accountLabel: "oauth", subscriptionProfile: "codex_subscription", credentialValue: JSON.stringify({ accessToken: "codex-token", accountId: "acct-123" }), oauth });
    const grant = connect.grants.issue("opencode");
    connect.witness.watch(grant.token);

    const response = await fetch(`${connect.origin}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` },
      body: JSON.stringify({ model: "small", stream: true, messages: [{ role: "user", content: "malformed" }] }),
    });

    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: { message: "The model did not answer.", type: "dispatch_failed" } });
    expect(connect.witness.sawCall(grant.token, "model", "small")).toBe(false);
  });

  it("finishes a buffered OpenCode compatibility stream at [DONE] when the upstream keeps its socket open", async () => {
    const server = await upstream((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write('data: {"id":"chatcmpl-open","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin, Date.now, undefined, "opencode");
    const grant = connect.grants.issue();

    const body = await Promise.race([
      fetch(`${connect.origin}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` },
        body: JSON.stringify({ model: "small", stream: true, input: "say ok" }),
      }).then(async (response) => ({ status: response.status, body: await response.text() })),
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("the completed upstream stream was not released")), 1_000)),
    ]);

    expect(body.status).toBe(200);
    expect(body.body).toContain('"text":"ok"');
    expect(body.body).toContain("event: response.completed");
  });

  it("does not count a CRLF-framed refusal from a buffered OpenCode compatibility stream", async () => {
    const server = await upstream((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end('event: error\r\ndata: {"error":{"message":"refused"}}\r\n\r\ndata: [DONE]\r\n\r\n');
    });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin, Date.now, undefined, "opencode");
    const grant = connect.grants.issue();
    connect.witness.watch(grant.token);

    const response = await fetch(`${connect.origin}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` },
      body: JSON.stringify({ model: "small", stream: true, input: "say hello" }),
    });

    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: { message: "The model did not answer.", type: "dispatch_failed" } });
    expect(connect.witness.sawCall(grant.token, "model", "small")).toBe(false);
  });

  it("does not count an incomplete compatible tool call as a model answer", async () => {
    const server = await upstream((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end('data: {"id":"chatcmpl-malformed","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_missing_name","function":{"arguments":"{}"}}]}}]}\n\ndata: [DONE]\n\n');
    });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin, Date.now, undefined, "opencode");
    const grant = connect.grants.issue();
    connect.witness.watch(grant.token);

    const response = await fetch(`${connect.origin}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` },
      body: JSON.stringify({ model: "small", stream: true, input: "call probe" }),
    });

    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: { message: "The model did not answer.", type: "dispatch_failed" } });
    expect(connect.witness.sawCall(grant.token, "model", "small")).toBe(false);
  });

  it("adapts a Claude Messages tool turn to an OpenAI-compatible OpenCode model", async () => {
    const server = await upstream((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end('data: {"id":"chatcmpl-claude","choices":[{"index":0,"delta":{"tool_calls":[{"index":7,"id":"call-claude","type":"function","function":{"name":"probe","arguments":"{"}}]}}]}\n\ndata: {"id":"chatcmpl-claude","choices":[{"index":0,"delta":{"tool_calls":[{"index":7,"function":{"arguments":"}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n');
    });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin, Date.now, undefined, "opencode");
    const grant = connect.grants.issue();

    const response = await fetch(`${connect.origin}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}`, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "small", stream: true, max_tokens: 100, system: [{ type: "text", text: "be helpful" }], messages: [{ role: "user", content: [{ type: "text", text: "call probe" }] }], tools: [{ name: "probe", input_schema: { type: "object", properties: {} } }], tool_choice: { type: "any" } }),
    });
    const body = await response.text();
    const forwarded = JSON.parse(server.seen[0]?.body ?? "{}");

    expect(response.status).toBe(200);
    expect(server.seen[0]?.path).toBe("/v1/chat/completions");
    expect(forwarded).toMatchObject({ model: "small", stream: true, max_tokens: 100, messages: [{ role: "system", content: "be helpful" }, { role: "user", content: "call probe" }], tool_choice: "required" });
    expect(body).toContain("event: content_block_start");
    expect(body).toContain('"index":0,"content_block":{"type":"tool_use"');
    expect(body).toContain('"type":"tool_use"');
    expect(body).toContain('"name":"probe"');
    expect(body).toContain("event: message_stop");
  });

  it("returns an ordinary Messages object when Claude retries a compatible tool turn without streaming", async () => {
    const server = await upstream((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end('data: {"id":"chatcmpl-claude-json","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call-claude-json","type":"function","function":{"name":"probe","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n');
    });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin, Date.now, undefined, "opencode");
    const grant = connect.grants.issue();

    const response = await fetch(`${connect.origin}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}`, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "small", max_tokens: 100, messages: [{ role: "user", content: [{ type: "text", text: "call probe" }] }], tools: [{ name: "probe", input_schema: { type: "object", properties: {} } }], tool_choice: { type: "any" } }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toMatchObject({
      type: "message",
      role: "assistant",
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "call-claude-json", name: "probe", input: {} }],
    });
  });

  it("adapts a Claude Messages tool turn to a direct OpenAI connection without forwarding Anthropic headers", async () => {
    const server = await upstream((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end('data: {"id":"chatcmpl-openai","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call-openai","type":"function","function":{"name":"probe","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n');
    });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin, Date.now, undefined, "openai");
    const grant = connect.grants.issue();

    const response = await fetch(`${connect.origin}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}`, "anthropic-version": "2023-06-01", "anthropic-beta": "tools-2025-01-01" },
      body: JSON.stringify({ model: "small", stream: true, max_tokens: 100, messages: [{ role: "user", content: [{ type: "text", text: "call probe" }] }], tools: [{ name: "probe", input_schema: { type: "object", properties: {} } }], tool_choice: { type: "any" } }),
    });
    const forwarded = JSON.parse(server.seen[0]?.body ?? "{}");

    expect(response.status).toBe(200);
    expect(server.seen[0]?.path).toBe("/v1/chat/completions");
    expect(server.seen[0]?.authorization).toBe(`Bearer ${secret}`);
    expect(server.seen[0]?.anthropicVersion).toBe("");
    expect(server.seen[0]?.anthropicBeta).toBe("");
    expect(forwarded).toMatchObject({ model: "small", stream: true, messages: [{ role: "user", content: "call probe" }], tool_choice: "required" });
    expect(await response.text()).toContain('"name":"probe"');
  });

  it("preserves Pi's untyped OpenAI Responses messages through the OpenCode seam", async () => {
    const server = await upstream((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end('data: {"id":"chatcmpl-pi","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin, Date.now, undefined, "opencode");
    const grant = connect.grants.issue();

    const response = await fetch(`${connect.origin}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` },
      body: JSON.stringify({ model: "small", stream: true, max_output_tokens: 17, input: [{ role: "system", content: "Pi system" }, { role: "user", content: [{ type: "input_text", text: "Reply with ok" }] }] }),
    });
    const forwarded = JSON.parse(server.seen[0]?.body ?? "{}");

    expect(response.status).toBe(200);
    expect(forwarded).toMatchObject({ model: "small", stream: true, max_tokens: 17, messages: [{ role: "system", content: "Pi system" }, { role: "user", content: "Reply with ok" }] });
    expect(await response.text()).toContain('"text":"ok"');
  });

  it("keeps late chat-completions usage in the final OpenCode Responses event", async () => {
    const server = await upstream((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end('data: {"id":"chatcmpl-usage","object":"chat.completion.chunk","created":1,"choices":[{"index":0,"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: {"id":"chatcmpl-usage","object":"chat.completion.chunk","created":1,"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":7,"total_tokens":18}}\n\ndata: [DONE]\n\n');
    });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin, Date.now, undefined, "opencode");
    const grant = connect.grants.issue();

    const response = await fetch(`${connect.origin}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` },
      body: JSON.stringify({ model: "small", stream: true, input: "say done" }),
    });
    const body = await response.text();
    const completed = body.split("\n\n").find((event) => event.startsWith("event: response.completed"));

    expect(completed).toContain('"usage":{"input_tokens":11,"input_tokens_details":{"cached_tokens":0},"output_tokens":7,"output_tokens_details":{"reasoning_tokens":0},"total_tokens":18}');
  });

  it("lowers Codex additional_tools into Ollama's native Responses tools", async () => {
    const server = await upstream((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      // The first JSON-RPC record is split across network writes. The relay
      // must buffer it without applying downstream backpressure to the model.
      response.write('event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"type":"function_call","call_id":"call-additional-tool","name":"mcp__enclavis_');
      setTimeout(() => response.end('connect__probe","arguments":"{}"}}\n\nevent: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[{"type":"function_call","call_id":"call-additional-tool","name":"mcp__enclavis_connect__probe","arguments":"{}"}]}}\n\ndata: [DONE]\n\n'), 5);
    });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin, Date.now, undefined, "ollama");
    const grant = connect.grants.issue();

    const response = await fetch(`${connect.origin}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` },
      body: JSON.stringify({
        model: "small",
        stream: true,
        input: [
          { type: "message", role: "user", content: [{ type: "input_text", text: "call probe" }] },
          { type: "additional_tools", tools: [{ type: "namespace", name: "mcp__enclavis_connect", tools: [{ type: "function", name: "probe", parameters: { type: "object", properties: {} } }] }] },
        ],
        tool_choice: "required",
      }),
    });
    const body = await response.text();
    const forwarded = JSON.parse(server.seen[0]?.body ?? "{}");

    expect(forwarded.tools).toEqual([{ type: "function", name: "mcp__enclavis_connect__probe", parameters: { type: "object", properties: {} } }]);
    expect(body).toContain('"name":"probe"');
    expect(body).toContain('"namespace":"mcp__enclavis_connect"');
  });

  it("keeps simultaneous streamed function arguments separated by call", async () => {
    const server = await upstream((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end('data: {"id":"chatcmpl-parallel-tools","object":"chat.completion.chunk","created":1,"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call-one","type":"function","function":{"name":"first","arguments":"{}"}},{"index":1,"id":"call-two","type":"function","function":{"name":"second","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n');
    });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin, Date.now, undefined, "opencode");
    const grant = connect.grants.issue();

    const response = await fetch(`${connect.origin}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` },
      body: JSON.stringify({ model: "small", stream: true, input: "call both", tools: [{ type: "function", name: "first", parameters: { type: "object", properties: {} } }, { type: "function", name: "second", parameters: { type: "object", properties: {} } }], tool_choice: "required", parallel_tool_calls: true }),
    });
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toContain('"call_id":"call-one"');
    expect(body).toContain('"call_id":"call-two"');
    expect(body).not.toContain('"arguments":"{}{}"');
    expect(JSON.parse(server.seen[0]?.body ?? "{}")).toMatchObject({ parallel_tool_calls: true });
  });

  it("counts a streamed answer only when the model said yes", async () => {
    const refused = await upstream(streamed(429));
    cleanup.push(() => refused.close());
    const connect = await daemon(refused.origin);
    const grant = connect.grants.issue();
    connect.witness.watch(grant.token);

    const call = (origin: string) => fetch(`${origin}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` },
      body: JSON.stringify({ ...ask, stream: true }),
    });
    const turned = await call(connect.origin);
    await drain(turned.body as ReadableStream<Uint8Array>);

    // A model that refuses in a tidy stream of events is still a model that
    // refused. Counting that would let Connect attach an agent that never got
    // an answer.
    expect(turned.status).toBe(429);
    expect(connect.witness.sawCall(grant.token, "model", "small")).toBe(false);

    // The same shape, answered rather than refused, is what does count.
    const served = await upstream(streamed(200));
    cleanup.push(() => served.close());
    const working = await daemon(served.origin);
    const pass = working.grants.issue();
    working.witness.watch(pass.token);
    const answered = await fetch(`${working.origin}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${pass.token}` },
      body: JSON.stringify({ ...ask, stream: true }),
    });
    await drain(answered.body as ReadableStream<Uint8Array>);

    expect(answered.status).toBe(200);
    expect(working.witness.sawCall(pass.token, "model", "small")).toBe(true);
  });

  it("stops a stream the moment the pass that began it runs out", async () => {
    let clock = 1_000;
    let release = (): void => undefined;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const server = await upstream((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write('data: {"type":"response.output_text.delta","delta":"one"}\n\n');
      // The agent that asked for this is gone, or its five minutes are up,
      // while the model is still writing. That happens once the agent holds the first piece.
      void released.then(() => {
        clock += grantLifetimeMs + 1;
        response.write('data: {"type":"response.output_text.delta","delta":"two"}\n\n');
        response.end("event: response.completed\ndata: {\"type\":\"response.completed\"}\n\n");
      });
    });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin, () => clock);
    const grant = connect.grants.issue();
    connect.witness.watch(grant.token);

    const opened = await fetch(`${connect.origin}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` },
      body: JSON.stringify({ ...ask, stream: true }),
    });
    const read = await drain(opened.body as ReadableStream<Uint8Array>, release);

    // What was written before the pass ended is the agent's. Nothing after it
    // is, and the broken connection tells the agent so.
    expect(opened.status).toBe(200);
    expect(read.text).toBe('data: {"type":"response.output_text.delta","delta":"one"}\n\n');
    expect(read.broke).toBe(true);
    expect(connect.witness.sawCall(grant.token, "model", "small")).toBe(false);
  });

  it("does not count a refusal an upstream dressed as a success", async () => {
    // Both dialects report a failure the same way: a body whose top level is an
    // error. A 200 on the front of one does not make it an answer, and counting
    // it would attach an agent whose model turned it down.
    const whole = await upstream((response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "refused", type: "server_error" } }));
    });
    cleanup.push(() => whole.close());
    const first = await daemon(whole.origin);
    const wholePass = first.grants.issue();
    first.witness.watch(wholePass.token);
    const told = await fetch(`${first.origin}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${wholePass.token}` },
      body: JSON.stringify(ask),
    });

    // The agent is told exactly what the upstream said. Only Connect's own
    // account of what it watched changes.
    expect(told.status).toBe(502);
    expect(await told.json()).toEqual({ error: { message: "The model did not answer.", type: "upstream_unavailable" } });
    expect(first.witness.sawCall(wholePass.token, "model", "small")).toBe(false);

    // The same refusal, written inside a stream that begins and ends tidily.
    const streaming = await upstream((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("event: error\ndata: {\"type\":\"error\",\"error\":{\"message\":\"refused\"}}\n\n");
      response.end("event: response.completed\ndata: {\"type\":\"response.completed\"}\n\n");
    });
    cleanup.push(() => streaming.close());
    const second = await daemon(streaming.origin);
    const streamPass = second.grants.issue();
    second.witness.watch(streamPass.token);
    const opened = await fetch(`${second.origin}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${streamPass.token}` },
      body: JSON.stringify({ ...ask, stream: true }),
    });
    const read = await drain(opened.body as ReadableStream<Uint8Array>);

    expect(opened.status).toBe(502);
    expect(read.text).toContain('"type":"upstream_unavailable"');
    expect(second.witness.sawCall(streamPass.token, "model", "small")).toBe(false);
  });

  it("passes on a whole answer to a call that asked for a stream", async () => {
    // Claude Code asks to stream and takes an answer in either shape, and some
    // upstreams answer whole whatever was asked. A whole answer is not a stream
    // that stopped early, so it must reach the agent rather than being cut off
    // for having no end marker. An agent that meets a broken connection here
    // simply asks again, and again, until the owner gives up.
    const answer = { id: "msg_1", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" };
    const server = await upstream((response) => {
      const body = JSON.stringify(answer);
      response.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
      response.end(body);
    });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin, Date.now, undefined, "Anthropic");
    const grant = connect.grants.issue();
    connect.witness.watch(grant.token);

    const opened = await fetch(`${connect.origin}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}`, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ ...ask, stream: true }),
    });
    const read = await drain(opened.body as ReadableStream<Uint8Array>);

    expect(opened.status).toBe(200);
    expect(read.broke).toBe(false);
    expect(JSON.parse(read.text)).toEqual(answer);
    expect(connect.witness.sawCall(grant.token, "model", "small")).toBe(true);
  });

  it("keeps the Responses terminal marker after response.completed for Codex", async () => {
    const server = await upstream((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("event: response.completed\ndata: {\"type\":\"response.completed\"}\n\n");
      setTimeout(() => response.end("data: [DONE]\n\n"), 25);
    });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin);
    const grant = connect.grants.issue();

    const opened = await fetch(`${connect.origin}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` },
      body: JSON.stringify({ model: "small", input: "ok", stream: true }),
    });
    const read = await drain(opened.body as ReadableStream<Uint8Array>);

    expect(opened.status).toBe(200);
    expect(read.broke).toBe(false);
    expect(read.text).toContain("response.completed");
    expect(read.text).toContain("data: [DONE]");
  });

  it("ends a call whose pass is given back while the model is quiet", async () => {
    // The upstream writes the start of an answer and then says nothing more. A
    // pass given back at that moment leaves nothing arriving to notice it on.
    const server = await upstream((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write('data: {"type":"response.output_text.delta","delta":"one"}\n\n');
    });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin);
    const grant = connect.grants.issue();

    const opened = await fetch(`${connect.origin}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` },
      body: JSON.stringify({ ...ask, stream: true }),
    });
    const started = Date.now();
    const reading = drain(opened.body as ReadableStream<Uint8Array>);
    connect.grants.revoke(grant.token);
    const read = await reading;

    // Authority ended, so the call ended. Waiting for the quiet time to run out
    // would keep spending the owner's key on a pass that is gone.
    expect(read.text).toBe('data: {"type":"response.output_text.delta","delta":"one"}\n\n');
    expect(read.broke).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("says the model did not answer rather than inventing one", async () => {
    const server = await upstream((response) => { response.destroy(); });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin);
    const grant = connect.grants.issue();

    const called = await fetch(`${connect.origin}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` },
      body: JSON.stringify(ask),
    });

    expect(called.status).toBe(502);
    expect(await called.json()).toEqual({ error: { message: "The model did not answer.", type: "upstream_unavailable" } });
  });

  /**
   * The names an agent is given for the tools it may call.
   *
   * Two sources offering one tool is ordinary: a connection is a place, not a
   * vocabulary, and `echo`, `search` or `create` belong to many of them. Both
   * must reach the agent, because a tool with no name is a tool the owner
   * connected and can never use.
   */
  const tool = (connectionId: string, operationKey: string, label: string): ResourceSummaryV1 => ({
    address: { schema: "ResourceAddressV1", authorityId: "local", connectionId, connectionGeneration: 1, resourceKind: "tool", operationKey },
    label,
    description: label,
  });

  it("gives every tool a name, even where two sources offer the same one", () => {
    const items = [tool("connection-a", "echo", "Echo Tool"), tool("connection-b", "echo", "Echo Tool"), tool("connection-b", "add", "Add Tool")];
    const named = agentToolNames(items, new Map([["connection-a", "Everything tools"], ["connection-b", "Second everything server"]]));

    expect(named).toHaveLength(3);
    expect(named.map((one) => one.name)).toEqual(["everything-tools__echo", "second-everything-server__echo", "add"]);
    // The name says which source answers it, so a call cannot reach the wrong one.
    expect(named.map((one) => one.item.address.connectionId)).toEqual(["connection-a", "connection-b", "connection-b"]);
  });

  it("still names a tool whose every obvious name is taken", () => {
    // The first tool is called what the third tool's qualified name would be,
    // and the second is called what the third's connection qualified name would
    // be. Every candidate for the third tool is gone.
    const items = [
      tool("connection-x", "red__echo", "Echo Tool"),
      tool("connection-b", "connection-b__echo", "Echo Tool"),
      tool("connection-b", "echo", "Echo Tool"),
      tool("connection-c", "echo", "Echo Tool"),
    ];
    const named = agentToolNames(items, new Map([["connection-b", "Red"], ["connection-c", "Blue"], ["connection-x", "Green"]]));

    expect(named).toHaveLength(4);
    // Every name is different, so no call can reach a tool it did not name.
    expect(new Set(named.map((one) => one.name)).size).toBe(4);
    for (const one of named) expect(one.name).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("names the same tools the same way whatever order they arrive in", () => {
    const items = [tool("connection-a", "echo", "Echo Tool"), tool("connection-b", "echo", "Echo Tool"), tool("connection-b", "add", "Add Tool"), tool("connection-c", "echo", "Echo Tool")];
    const sources = new Map([["connection-a", "Everything"], ["connection-b", "Everything"], ["connection-c", "Blue"]]);
    const naming = (order: readonly ResourceSummaryV1[]): ReadonlyMap<string, string> =>
      new Map(agentToolNames(order, sources).map((one) => [`${one.item.address.connectionId}/${one.item.address.operationKey}`, one.name]));

    // A tool an agent listed must still reach that tool when the agent calls it,
    // however the catalogue happened to hand the list over that time.
    expect(naming([...items].reverse())).toEqual(naming(items));
    expect(naming([items[2], items[0], items[3], items[1]])).toEqual(naming(items));
  });

  it("tells two sources apart even where the owner gave them one name", () => {
    const items = [tool("connection-a", "echo", "Echo Tool"), tool("connection-b", "echo", "Echo Tool")];
    const named = agentToolNames(items, new Map([["connection-a", "Everything"], ["connection-b", "Everything"]]));

    expect(named).toHaveLength(2);
    expect(new Set(named.map((one) => one.name)).size).toBe(2);
    for (const one of named) expect(one.name).toContain(one.item.address.connectionId.slice(0, 8));
  });
});

/**
 * An attached agent holds Connect's address in its own configuration file. The
 * daemon that hands out that address must still answer at it after a restart,
 * or every agent it ever attached is quietly cut off.
 */
describe("the address the endpoint serves on", () => {
  const port = (origin: string): number => Number(new URL(origin).port);

  it("comes back at the address it served on before, so an attached agent still finds it", async () => {
    const directory = mkdtempSync(join(tmpdir(), "connect-address-"));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const file = join(directory, "runtime", "agent-endpoint.json");
    const first = await daemon("http://127.0.0.1:1/v1", Date.now, file);
    expect(Number(JSON.parse(readFileSync(file, "utf8")).port)).toBe(port(first.origin));
    await first.endpoint.close();
    const second = await daemon("http://127.0.0.1:1/v1", Date.now, file);
    expect(second.origin).toBe(first.origin);
    expect(second.endpoint.moved).toBe(false);
  });

  it("takes another address and says so when the one it served on is taken", async () => {
    const directory = mkdtempSync(join(tmpdir(), "connect-address-"));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const file = join(directory, "runtime", "agent-endpoint.json");
    const first = await daemon("http://127.0.0.1:1/v1", Date.now, file);
    const held = port(first.origin);
    await first.endpoint.close();
    // Another program on this machine now holds that address.
    const blocker = createServer(() => undefined);
    await new Promise<void>((resolve) => blocker.listen(held, "127.0.0.1", () => resolve()));
    cleanup.push(() => new Promise<void>((resolve) => { blocker.close(() => resolve()); }));
    const second = await daemon("http://127.0.0.1:1/v1", Date.now, file);
    expect(port(second.origin)).not.toBe(held);
    expect(second.endpoint.moved).toBe(true);
    // The new address is the one it will ask for next time.
    expect(Number(JSON.parse(readFileSync(file, "utf8")).port)).toBe(port(second.origin));
  });

  it("says an agent may be cut off when the address it kept cannot be read", async () => {
    const directory = mkdtempSync(join(tmpdir(), "connect-address-"));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const file = join(directory, "runtime", "agent-endpoint.json");
    mkdirSync(join(directory, "runtime"), { recursive: true });
    writeFileSync(file, "not json at all");
    const started = await daemon("http://127.0.0.1:1/v1", Date.now, file);
    expect(port(started.origin)).toBeGreaterThan(0);
    // Something was kept here and cannot be read, so an agent attached before
    // now may be naming an address this daemon cannot show it is serving on.
    expect(started.endpoint.moved).toBe(true);
    expect(Number(JSON.parse(readFileSync(file, "utf8")).port)).toBe(port(started.origin));
  });

  it("does not say it moved when it has never served here before", async () => {
    const directory = mkdtempSync(join(tmpdir(), "connect-address-"));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const started = await daemon("http://127.0.0.1:1/v1", Date.now, join(directory, "runtime", "agent-endpoint.json"));
    // No agent can hold an address from a daemon that never wrote one down.
    expect(started.endpoint.moved).toBe(false);
  });

  it("does not take an address through a link left in place of its record", async () => {
    const directory = mkdtempSync(join(tmpdir(), "connect-address-"));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const file = join(directory, "runtime", "agent-endpoint.json");
    const first = await daemon("http://127.0.0.1:1/v1", Date.now, file);
    const held = port(first.origin);
    await first.endpoint.close();
    // Somebody puts a link where the record was, naming a file of their own.
    const theirs = join(directory, "theirs.json");
    writeFileSync(theirs, `${JSON.stringify({ port: held })}\n`);
    rmSync(file);
    symlinkSync(theirs, file);
    const second = await daemon("http://127.0.0.1:1/v1", Date.now, file);
    expect(second.endpoint.moved).toBe(true);
    // The record is this daemon's own file again, and their file is untouched.
    expect(lstatSync(file).isSymbolicLink()).toBe(false);
    expect(Number(JSON.parse(readFileSync(file, "utf8")).port)).toBe(port(second.origin));
    expect(Number(JSON.parse(readFileSync(theirs, "utf8")).port)).toBe(held);
  });

  it.skipIf(process.platform === "win32")("does not wait on a pipe left in place of its record (no FIFOs on Windows)", async () => {
    const directory = mkdtempSync(join(tmpdir(), "connect-address-"));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const runtime = join(directory, "runtime");
    mkdirSync(runtime, { recursive: true });
    const file = join(runtime, "agent-endpoint.json");
    // A pipe nobody is writing to. Opening one and waiting for a writer would
    // hold this daemon at its start for as long as the pipe is left there.
    execFileSync("/usr/bin/mkfifo", [file]);
    const started = await daemon("http://127.0.0.1:1/v1", Date.now, file);
    expect(started.endpoint.moved).toBe(true);
    expect(Number(JSON.parse(readFileSync(file, "utf8")).port)).toBe(port(started.origin));
  });

  it.skipIf(process.platform === "win32")("gives the address back when it cannot write down where it is serving (makes the folder read only with POSIX mode bits, so not on Windows)", async () => {
    const directory = mkdtempSync(join(tmpdir(), "connect-address-"));
    const runtime = join(directory, "runtime");
    cleanup.push(() => { chmodSync(runtime, 0o700); rmSync(directory, { recursive: true, force: true }); });
    const file = join(runtime, "agent-endpoint.json");
    // The address it will ask for next. Served a moment ago by this test, so it
    // is free and it is known, and the check at the end is a real observation.
    const first = await daemon("http://127.0.0.1:1/v1", Date.now, file);
    const asked = port(first.origin);
    await first.endpoint.close();
    // The owner's directory is no longer one this daemon may write in.
    chmodSync(runtime, 0o500);
    await expect(daemon("http://127.0.0.1:1/v1", Date.now, file)).rejects.toThrow();
    // That address is free, so no daemon is serving agents on an address it
    // could not write down. Every agent given it would be lost at the next start.
    const after = createServer(() => undefined);
    cleanup.push(() => new Promise<void>((resolve) => { after.close(() => resolve()); }));
    await new Promise<void>((resolve, reject) => { after.once("error", reject); after.listen(asked, "127.0.0.1", () => resolve()); });
    expect(port(`http://127.0.0.1:${(after.address() as { readonly port: number }).port}`)).toBe(asked);
  });
});
