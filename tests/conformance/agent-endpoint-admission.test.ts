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
import { maximumRequestsAtOnce } from "../../packages/connect/src/internal/agents/model-endpoint-primitives.js";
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

/** Reads a streamed answer to its end, saying whether the connection broke. */
const drain = async (body: ReadableStream<Uint8Array>): Promise<{ text: string; broke: boolean }> => {
  const reader = body.getReader();
  let text = "";
  try {
    for (;;) {
      const piece = await reader.read();
      if (piece.done) return { text, broke: false };
      text += new TextDecoder().decode(piece.value);
    }
  } catch {
    return { text, broke: true };
  }
};

const answer = { id: "chatcmpl-1", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "hello" } }] };
const ask = { model: "small", messages: [{ role: "user", content: "hello" }] };

describe("endpoint admission and provider wire behavior", () => {
  it("answers nothing without a live pass, and does not call the upstream", async () => {
    const server = await upstream((response) => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(answer)); });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin);

    const models = await fetch(`${connect.origin}/v1/models`);
    const called = await fetch(`${connect.origin}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(ask) });

    expect(models.status).toBe(401);
    expect(called.status).toBe(401);
    expect(server.seen).toEqual([]);
  });

  it("admits a watched staged attachment but rejects unwatched and stale ones", async () => {
    const server = await upstream((response) => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(answer)); });
    cleanup.push(() => server.close());
    const token = "a".repeat(43);
    const attachmentId = "11111111-1111-4111-8111-111111111111";
    const generation = 1;
    const connect = await daemon(server.origin, Date.now, undefined, "test", {
      attachmentCredentials: new Map([[attachmentCredentialLocator(attachmentId, generation).account, token]]),
      isAgentCurrent: async () => false,
    });
    const at = new Date(0).toISOString();
    insertStagedAttachment(connect.database, {
      attachmentId,
      toolkitId: "default",
      agentId: "opencode",
      generation,
      lifecycleState: "staging",
      binaryPath: "/usr/local/bin/opencode",
      binaryVersion: "1.18.20",
      configPath: "/tmp/opencode.json",
      sourceDigest: "1".repeat(64),
      managedDigest: "2".repeat(64),
      restoreDigest: "3".repeat(64),
      restoreBytes: undefined,
      modelCanary: "pending",
      toolCanary: "pending",
      planId: "staged-plan",
      planDigest: "4".repeat(64),
      verifierDigest: credentialVerifierDigest(token),
    }, at);
    const call = () => fetch(`${connect.origin}/v1/models`, { headers: { authorization: `Bearer ${token}` } });

    connect.witness.watch(token);
    expect((await call()).status).toBe(200);
    connect.witness.forget(token);
    expect((await call()).status).toBe(401);

    settleStagedAttachment(connect.database, attachmentId, "pass", "skipped", { restoreDigest: "3".repeat(64), restoreBytes: undefined }, at);
    expect((await call()).status).toBe(401);
    expect(server.seen).toEqual([]);
  });

  it("refuses a pass that has run out", async () => {
    const server = await upstream((response) => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(answer)); });
    cleanup.push(() => server.close());
    let clock = 1_000;
    const connect = await daemon(server.origin, () => clock);
    const grant = connect.grants.issue();

    const live = await fetch(`${connect.origin}/v1/models`, { headers: { authorization: `Bearer ${grant.token}` } });
    clock += grantLifetimeMs + 1;
    const stale = await fetch(`${connect.origin}/v1/models`, { headers: { authorization: `Bearer ${grant.token}` } });

    expect(live.status).toBe(200);
    expect(stale.status).toBe(401);
  });

  it("adds the owner's key on the way out, so the agent never holds it", async () => {
    const server = await upstream((response) => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(answer)); });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin);
    const grant = connect.grants.issue();

    const called = await fetch(`${connect.origin}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` },
      body: JSON.stringify(ask),
    });

    expect(called.status).toBe(200);
    expect(await called.json()).toEqual(answer);
    expect(server.seen[0]?.path).toBe("/v1/chat/completions");
    expect(server.seen[0]?.authorization).toBe(`Bearer ${secret}`);
    // The pass the agent held is not what went upstream.
    expect(server.seen[0]?.authorization).not.toContain(grant.token);
  });

  it("durably admits and replays a model request larger than the old inline limit without provider egress", async () => {
    const server = await upstream(() => { throw new Error("large admission must settle before any provider call"); });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin);
    const requestInline = JSON.stringify({ model: "small", messages: [{ role: "user", content: "x".repeat(70 * 1024) }] });
    const identity = {
      invocationId: "i".repeat(64),
      request: { attachmentId: "attachment-1", clientRequestId: "large-request", catalogueRevision: 1 },
      resourceAddress: JSON.stringify({ schema: "ModelRouteAddressV1", authorityId: "local", routeId: "default", routeGeneration: 1, modelId: "small" }),
      inputDigest: "d".repeat(64),
      requestInline,
      policyContext: JSON.stringify({ schema: "InvocationPolicyContextV1", version: "no_toolkit", action: "allow", sourceMinimum: "allow" }),
    };

    expect(Buffer.byteLength(requestInline)).toBeGreaterThan(65_536);
    const delivery = { identity, modelId: "small", routeId: "default", routeGeneration: 1, attachmentId: "attachment-1", attachmentGeneration: 1, transport: async (_lease: ModelDispatchLeaseV1, output: ModelOutputObserverV1) => { output.completeJson("{\"ok\":true}"); return { outcome: "completed" as const, completion: "json" as const }; } };
    const admitted = await connect.modelDelivery.deliver(delivery);
    expect(admitted).toMatchObject({ status: "completed", invocationId: identity.invocationId });
    expect(await connect.modelDelivery.deliver(delivery)).toMatchObject({ status: "completed", invocationId: identity.invocationId });
    expect(connect.database.prepare("SELECT request_inline FROM invocation_requests WHERE invocation_id = ?").get(identity.invocationId)).toEqual({ request_inline: requestInline });
    expect(server.seen).toEqual([]);
  });

  it("returns a typed refusal for a model request over 32 MiB without provider dispatch", async () => {
    const server = await upstream(() => { throw new Error("oversized request must not reach a provider"); });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin);
    const grant = connect.grants.issue();
    const response = await fetch(`${connect.origin}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` },
      body: JSON.stringify({ model: "small", messages: [{ role: "user", content: "x".repeat(32 * 1024 * 1024) }] }),
    });

    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: { type: "invalid_request", message: "Connect accepts requests up to 32 MiB." } });
    expect(server.seen).toEqual([]);
  });

  it("keeps each slow oversized request in the read bound until its body closes", async () => {
    const server = await upstream(() => { throw new Error("oversized request must not reach a provider"); });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin);
    const grant = connect.grants.issue();
    // One buffer over the cap, shared by every request, so the test holds 32 MiB and not a copy per request.
    const overflow = Buffer.alloc(32 * 1024 * 1024, "x");
    const openOverflow = (): Promise<ClientRequest> => new Promise((resolve, reject) => {
      const request = httpRequest(`${connect.origin}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` } }, async (response) => {
        try {
          expect(response.statusCode).toBe(413);
          let body = "";
          for await (const chunk of response) body += String(chunk);
          expect(JSON.parse(body)).toMatchObject({ error: { type: "invalid_request" } });
          resolve(request);
        } catch (error) { reject(error); }
      });
      request.once("error", reject);
      request.write('{"model":"small","messages":[{"role":"user","content":"');
      request.write(overflow);
    });
    const slow = await Promise.all(Array.from({ length: maximumRequestsAtOnce }, openOverflow));
    const refused = await fetch(`${connect.origin}/v1/models`, { headers: { authorization: `Bearer ${grant.token}` } });
    expect(refused.status).toBe(503);
    await Promise.all(slow.map((request) => new Promise<void>((resolve) => { request.once("finish", resolve); request.end('"}]}'); })));
    // Each slot comes back when Connect reads that body to its end, which a client cannot see, so ask until it does.
    let models = 503;
    while (models === 503) models = (await fetch(`${connect.origin}/v1/models`, { headers: { authorization: `Bearer ${grant.token}` } })).status;
    expect(models).toBe(200);
    expect(server.seen).toEqual([]);
  });

  it("maintains a Codex subscription and sends its account-bound wire headers", async () => {
    const server = await upstream((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end('data: {"type":"response.output_text.delta","delta":"hello"}\n\nevent: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\ndata: [DONE]\n\n');
    });
    cleanup.push(() => server.close());
    const tokenServer: Server = createServer((_request, response) => {
      const idToken = ["eyJhbGciOiJub25lIn0", Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-123" } })).toString("base64url"), "test-signature"].join(".");
      response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ access_token: "fixture-access", id_token: idToken }));
    });
    await new Promise<void>((resolve) => tokenServer.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>((resolve) => tokenServer.close(() => resolve())));
    const tokenAddress = tokenServer.address();
    if (tokenAddress === null || typeof tokenAddress === "string") throw new Error("token server did not bind");
    const exchanged = await createHttpOAuthExchange()({ kind: "authorization_code", subscriptionProfile: "codex_subscription", tokenEndpoint: `http://127.0.0.1:${tokenAddress.port}/token`, clientId: "client", redirectUri: "http://127.0.0.1/callback", code: "code", codeVerifier: "verifier" });
    const oauth = { maintain: async () => ({ status: "current" }) } as unknown as OAuthOperations;
    const connect = await daemon(server.origin, Date.now, undefined, "OpenAI Codex", { accountLabel: "oauth", subscriptionProfile: "codex_subscription", credentialValue: JSON.stringify(exchanged), oauth });
    const grant = connect.grants.issue();
    const response = await fetch(`${connect.origin}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` }, body: JSON.stringify(ask) });
    expect(response.status).toBe(200);
    expect(server.seen[0]).toMatchObject({ authorization: "Bearer fixture-access", accountId: "acct-123", originator: "codex-tui" });
    expect(server.seen[0]?.userAgent).toContain("codex-tui/0.146.0");
    expect(server.seen[0]?.path).toBe("/v1/responses");
  });

  it("normalizes strict Codex Responses request fields only for its subscription", async () => {
    const server = await upstream((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end('data: {"type":"response.output_text.delta","delta":"hello"}\n\nevent: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\ndata: [DONE]\n\n');
    });
    cleanup.push(() => server.close());
    const oauth = { maintain: async () => ({ status: "current" }) } as unknown as OAuthOperations;
    const connect = await daemon(server.origin, Date.now, undefined, "OpenAI Codex", { accountLabel: "oauth", subscriptionProfile: "codex_subscription", credentialValue: JSON.stringify({ accessToken: "codex-token", accountId: "acct-123" }), oauth });
    const grant = connect.grants.issue();

    const response = await fetch(`${connect.origin}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` },
      body: JSON.stringify({
        model: "small",
        stream: true,
        input: [{ type: "message", role: "system", content: [{ type: "input_text", text: "system" }] }, { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }],
        max_output_tokens: 17,
        max_completion_tokens: 18,
        temperature: 0.2,
        top_p: 0.8,
        truncation: "auto",
        prompt_cache_options: { retention: "24h" },
        context_management: { compact_threshold: 1000 },
        service_tier: "default",
        user: "owner",
        custom: "preserved",
      }),
    });
    const forwarded = JSON.parse(server.seen[0]?.body ?? "{}");

    expect(response.status).toBe(200);
    expect(forwarded).toMatchObject({
      model: "small",
      stream: true,
      input: [{ type: "message", role: "developer" }, { type: "message", role: "user" }],
      store: false,
      include: ["reasoning.encrypted_content"],
      custom: "preserved",
    });
    expect(forwarded).not.toHaveProperty("max_output_tokens");
    expect(forwarded).not.toHaveProperty("max_completion_tokens");
    expect(forwarded).not.toHaveProperty("temperature");
    expect(forwarded).not.toHaveProperty("top_p");
    expect(forwarded).not.toHaveProperty("truncation");
    expect(forwarded).not.toHaveProperty("prompt_cache_options");
    expect(forwarded).not.toHaveProperty("context_management");
    expect(forwarded).not.toHaveProperty("service_tier");
    expect(forwarded).not.toHaveProperty("user");
    expect(forwarded).not.toHaveProperty("parallel_tool_calls");
  });

  it("maintains a Claude subscription and sends OAuth Bearer identity, not x-api-key", async () => {
    const server = await upstream((response) => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(answer)); });
    cleanup.push(() => server.close());
    const oauth = { maintain: async () => ({ status: "current" }) } as unknown as OAuthOperations;
    const connect = await daemon(server.origin, Date.now, undefined, "Claude", { accountLabel: "oauth", subscriptionProfile: "claude_subscription", credentialValue: JSON.stringify({ accessToken: "claude-token" }), oauth });
    const grant = connect.grants.issue();
    const response = await fetch(`${connect.origin}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}`, "anthropic-version": "2023-06-01" }, body: JSON.stringify({ model: "small", max_tokens: 10, messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }] }) });
    expect(response.status).toBe(200);
    expect(server.seen[0]).toMatchObject({ authorization: "Bearer claude-token", anthropicVersion: "2023-06-01", anthropicBeta: "oauth-2025-04-20,extended-cache-ttl-2025-04-11", claudeIdentity: "true", xApiKey: "" });
  });

  it("names only the models the owner connected", async () => {
    const server = await upstream((response) => { response.writeHead(200, { "content-type": "application/json" }); response.end("{}"); });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin);
    const grant = connect.grants.issue();

    const listed = await (await fetch(`${connect.origin}/v1/models`, { headers: { authorization: `Bearer ${grant.token}` } })).json() as { data: Array<{ id: string; slug: string; display_name: string; owned_by: string; base_instructions: string; experimental_supported_tools: unknown[]; truncation_policy: { mode: string; limit: number } }> };

    expect(listed.data).toMatchObject([{
      id: "small",
      slug: "small",
      display_name: "small",
      object: "model",
      owned_by: "enclavis-connect",
      base_instructions: "You are Codex operating through Enclavis Connect.",
      experimental_supported_tools: [],
      truncation_policy: { mode: "tokens", limit: 10_000 },
    }]);
  });

  it("delivers an immutable artifact only to a live local grant", async () => {
    const server = await upstream((response) => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(answer)); });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin);
    const stored = connect.artifacts.putJson('{"large":"result"}', new Date().toISOString());
    if (stored.kind !== "artifact") throw new Error("fixture did not create an artifact");

    const missing = await fetch(`${connect.origin}/artifacts/${stored.artifactId}`);
    const grant = connect.grants.issue();
    const delivered = await fetch(`${connect.origin}/artifacts/${stored.artifactId}`, { headers: { authorization: `Bearer ${grant.token}` } });
    expect(missing.status).toBe(401);
    expect(delivered.status).toBe(200);
    expect(delivered.headers.get("content-type")).toBe("application/json");
    expect(delivered.headers.get("etag")).toBe(`\"${stored.sha256}\"`);
    expect(await delivered.text()).toBe('{"large":"result"}');

    expect(connect.artifacts.remove(stored.artifactId, new Date().toISOString())).toBe(true);
    const tombstoned = await fetch(`${connect.origin}/artifacts/${stored.artifactId}`, { headers: { authorization: `Bearer ${grant.token}` } });
    expect(tombstoned.status).toBe(404);
    // Deletion appends a content-free lineage version. Current delivery is
    // gone, while the immutable row remains available for replay/history.
    expect(connect.artifacts.readCurrent(stored.artifactId)).toBeUndefined();
    expect(connect.artifacts.read(stored.artifactId)?.sha256).toBe(stored.sha256);
    // SAFETY: this query selects only the two columns asserted below from the
    // owner-created artifacts table, whose schema is validated at open.
    const rows = connect.database.prepare("SELECT lifecycle_state, sha256 FROM artifacts WHERE lineage_id = (SELECT lineage_id FROM artifacts WHERE artifact_id = ?) ORDER BY version").all(stored.artifactId) as Array<{ lifecycle_state: string; sha256: string | null }>;
    expect(rows.map((row) => row.lifecycle_state)).toEqual(["available", "tombstoned"]);
    expect(rows[1]?.sha256).toBeNull();
    connect.artifacts.reconcile();
    expect(connect.artifacts.read(stored.artifactId)?.sha256).toBe(stored.sha256);
    const restarted = await connect.restart();
    expect(restarted.artifacts.readCurrent(stored.artifactId)).toBeUndefined();
    expect(restarted.artifacts.read(stored.artifactId)?.sha256).toBe(stored.sha256);
  });

  it("lets an attached MCP agent create, show, update and tombstone a durable artifact", async () => {
    const server = await upstream((response) => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(answer)); });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin);
    let origin = connect.origin;
    let token = connect.grants.issue().token;
    const askMcp = async (id: number, name: string, arguments_: Record<string, unknown>) => {
      const response = await fetch(`${origin}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: arguments_ } }),
      });
      expect(response.status).toBe(200);
      return await response.json() as { result: { structuredContent: Record<string, unknown> } };
    };

    const textWithOpenCodeOmission = await askMcp(0, "artifact_create", { content: "first version", contentBase64: "", mediaType: "text/plain", label: "OpenCode artifact" });
    const textArtifact = textWithOpenCodeOmission.result.structuredContent.output as { mediaType: string };
    expect(await (await fetch(String(textWithOpenCodeOmission.result.structuredContent.uri), { headers: { authorization: `Bearer ${token}` } })).text()).toBe("first version");
    expect(textArtifact.mediaType).toBe("text/plain");

    // Compared byte for byte with Buffer.equals: a deep toEqual walks all 300 KiB one element at a time, about a second each.
    const binary = Buffer.alloc(300 * 1024, 0x5a);
    const created = await askMcp(1, "artifact_create", { contentBase64: binary.toString("base64"), mediaType: "application/octet-stream", label: "Agent binary" });
    const first = created.result.structuredContent.output as { artifactId: string; sha256: string };
    const firstUri = String(created.result.structuredContent.uri);
    expect(first.sha256).toMatch(/^[0-9a-f]{64}$/);
    const initiallyDelivered = await fetch(firstUri, { headers: { authorization: `Bearer ${token}` } });
    expect(initiallyDelivered.status).toBe(200);
    expect(Buffer.from(await initiallyDelivered.arrayBuffer()).equals(binary)).toBe(true);

    const restarted = await connect.restart();
    origin = restarted.origin;
    token = restarted.grants.issue().token;

    const shown = await askMcp(2, "artifact_show", { artifactId: first.artifactId });
    const replayUri = String(shown.result.structuredContent.uri);
    expect(shown.result.structuredContent).toMatchObject({ artifactId: first.artifactId, sha256: first.sha256, uri: replayUri });
    expect(Buffer.from(await (await fetch(replayUri, { headers: { authorization: `Bearer ${token}` } })).arrayBuffer()).equals(binary)).toBe(true);

    const updated = await askMcp(3, "artifact_update", { artifactId: first.artifactId, content: "second version", mediaType: "text/plain", label: "Agent note v2" });
    const second = updated.result.structuredContent.output as { artifactId: string; sha256: string };
    const secondUri = String(updated.result.structuredContent.uri);
    expect(second.artifactId).not.toBe(first.artifactId);
    expect(second.sha256).not.toBe(first.sha256);
    expect(connect.artifacts.read(first.artifactId)?.sha256).toBe(first.sha256);
    expect(connect.artifacts.readCurrent(first.artifactId)?.artifactId).toBe(second.artifactId);
    expect(Buffer.from(await (await fetch(`${origin}/artifacts/${first.artifactId}`, { headers: { authorization: `Bearer ${token}` } })).arrayBuffer()).equals(binary)).toBe(true);
    expect(await (await fetch(secondUri, { headers: { authorization: `Bearer ${token}` } })).text()).toBe("second version");

    // Only the current lineage version has authority to mutate its current
    // state; a historical replay reference must not delete its replacement.
    expect(connect.artifacts.remove(first.artifactId, new Date().toISOString())).toBe(false);
    expect(connect.artifacts.readCurrent(first.artifactId)?.artifactId).toBe(second.artifactId);

    const deleted = await askMcp(4, "artifact_delete", { artifactId: second.artifactId });
    expect(deleted.result.structuredContent).toEqual({ artifactId: second.artifactId, tombstoned: true });
    expect((await fetch(secondUri, { headers: { authorization: `Bearer ${token}` } })).status).toBe(401);
  });

  it("answers Codex's optional resource discovery with empty lists", async () => {
    const server = await upstream((response) => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(answer)); });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin);
    const grant = connect.grants.issue();
    const askMcp = async (id: number, method: string) => await fetch(`${connect.origin}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params: {} }),
    });

    const resources = await askMcp(1, "resources/list");
    const templates = await askMcp(2, "resources/templates/list");

    expect(resources.status).toBe(200);
    expect(await resources.json()).toMatchObject({ result: { resources: [] } });
    expect(templates.status).toBe(200);
    expect(await templates.json()).toMatchObject({ result: { resourceTemplates: [] } });
  });
});
