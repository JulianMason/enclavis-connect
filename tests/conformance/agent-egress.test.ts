import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerDatabase } from "../../packages/connect/src/internal/persistence/owner-database.js";
import { insertStagedModelConnection, replaceCatalogueModels, settleStagedModelConnection } from "../../packages/connect/src/internal/persistence/model-connection-store.js";
import { credentialLocator, type CredentialStore } from "../../packages/connect/src/internal/credentials/os-credential-store.js";
import { createGrantRegister, grantLifetimeMs } from "../../packages/connect/src/internal/agents/grants.js";
import { startModelEndpoint } from "../../packages/connect/src/internal/agents/model-endpoint.js";
import { maximumCallsAtOnce } from "../../packages/connect/src/internal/agents/model-endpoint-primitives.js";
import { createLocalConnections } from "../../packages/connect/src/connections/local-owner.js";
import { createLocalCatalogue } from "../../packages/connect/src/catalogue/local-owner.js";
import { createModelDelivery } from "../../packages/connect/src/catalogue/model-delivery.js";
import { mayCarryCredential } from "../../packages/connect/src/internal/upstream/http-request.js";
import { createHttpToolCallChannel } from "../../packages/connect/src/internal/upstream/mcp-client.js";
import { createHttpUpstreamProbe } from "../../packages/connect/src/internal/upstream/model-probe.js";
import { createArtifactStore } from "../../packages/connect/src/internal/artifacts/local-owner.js";
import { writeDefaultModelRoute } from "../../packages/connect/src/internal/persistence/model-route-store.js";

/**
 * What Connect will not pass on to an attached agent.
 *
 * The product's one promise is that an agent works without ever holding the
 * owner's key. Every rule here is that promise stated as a refusal, and each is
 * shown against an upstream that breaks it: a key echoed whole, a key echoed in
 * two pieces, an address that cannot keep a key, an answer in a form Connect
 * does not carry, half an answer ending tidily, and a call outliving the pass
 * that started it.
 */
interface Seen { readonly authorization: string }
interface Upstream { readonly origin: string; readonly port: number; readonly seen: Seen[]; close(): Promise<void> }

const upstream = async (answer: (response: ServerResponse, seen: Seen, request: import("node:http").IncomingMessage, body: string) => void): Promise<Upstream> => {
  const seen: Seen[] = [];
  const server: Server = createServer((request, response) => {
    void (async () => {
      let body = "";
      for await (const chunk of request) body += String(chunk);
      const call: Seen = { authorization: String(request.headers.authorization ?? "") };
      seen.push(call);
      answer(response, call, request, body);
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the test upstream did not take a port");
  return {
    origin: `http://127.0.0.1:${address.port}/v1`,
    port: address.port,
    seen,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
};

const secret = "sk-owner-key-9f2c4d";
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const undo of cleanup.splice(0).reverse()) await undo(); });

const daemon = async (endpoint: string, clock: () => number = () => performance.now()) => {
  const directory = mkdtempSync(join(tmpdir(), "connect-egress-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const owner = openOwnerDatabase(join(directory, "connect.sqlite"));
  cleanup.push(() => owner.close());
  const connectionId = "connection-1";
  const locator = credentialLocator(connectionId, "api_key", 1);
  const at = new Date(0).toISOString();
  insertStagedModelConnection(owner.database, {
    connectionId, provider: "test", endpoint, label: "Test models", enabled: true, generation: 1,
    lifecycleState: "staging", credentialKind: "api_key", credentialLocator: locator.account,
    accountLabel: undefined, planId: "plan-1", planDigest: "d".repeat(64), revision: 1,
  }, at);
  replaceCatalogueModels(owner.database, connectionId, [{ connectionId, connectionGeneration: 1, operationKey: "small", label: "small", description: "served by Test models" }], at);
  settleStagedModelConnection(owner.database, connectionId, at);
  writeDefaultModelRoute(owner.database, { connectionId, connectionGeneration: 1, modelKey: "small", revision: 1, planId: "route-plan-1", planDigest: "r".repeat(64) }, at);
  const credentials: CredentialStore = {
    put: async () => undefined,
    read: async (asked) => (asked.account === locator.account ? secret : undefined),
    present: async (asked) => asked.account === locator.account,
    remove: async () => undefined,
  };
  const grants = createGrantRegister(clock);
  const connections = createLocalConnections({ database: owner.database, credentials });
  const catalogue = createLocalCatalogue({ database: owner.database, credentials });
  const artifacts = createArtifactStore(owner.database, join(directory, "artifacts"));
  const modelDelivery = createModelDelivery({ database: owner.database, artifacts, eligibility: connections.modelTargetEligibility });
  const endpointServer = await startModelEndpoint({ database: owner.database, credentials, grants, catalogue, modelDelivery, artifacts, isAgentCurrent: async () => true });
  cleanup.push(() => endpointServer.close());
  return { origin: endpointServer.origin, grants };
};

const ask = { model: "small", messages: [{ role: "user", content: "hello" }] };

/** Reads a streamed answer to its end, saying whether the end was clean. */
const readAll = async (body: ReadableStream<Uint8Array> | null): Promise<{ text: string; broke: boolean }> => {
  if (body === null) return { text: "", broke: true };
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

describe("what Connect refuses to pass on", () => {
  it("carries a Codex Responses compaction unchanged to the corresponding upstream route", async () => {
    let observed: { readonly path: string; readonly body: string } | undefined;
    const server = await upstream((response, _seen, request, body) => {
      observed = { path: request.url ?? "", body };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ id: "resp_compact", object: "response.compaction", output: [{ type: "compaction", encrypted_content: "opaque" }] }));
    });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin);
    const grant = connect.grants.issue();
    const compact = { model: "small", input: [{ type: "message", role: "user", content: "history" }, { type: "compaction_trigger" }], instructions: null };

    const answer = await fetch(`${connect.origin}/v1/responses/compact`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` }, body: JSON.stringify(compact),
    });

    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({ object: "response.compaction", output: [{ type: "compaction", encrypted_content: "opaque" }] });
    expect(observed).toEqual({ path: "/v1/responses/compact", body: JSON.stringify(compact) });
    expect(server.seen).toEqual([{ authorization: `Bearer ${secret}` }]);
  });

  it("withholds a whole answer that carries the owner's key back", async () => {
    const server = await upstream((response, seen) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ note: "you sent", echoed: seen.authorization }));
    });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin);
    const grant = connect.grants.issue();

    const called = await fetch(`${connect.origin}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` }, body: JSON.stringify(ask),
    });
    const said = await called.text();

    expect(called.status).toBe(502);
    expect(said).not.toContain(secret);
    expect(JSON.parse(said)).toEqual({ error: { message: "The model did not answer.", type: "upstream_unavailable" } });
  });

  it("breaks a stream that carries the owner's key back in two pieces", async () => {
    const half = Math.floor(secret.length / 2);
    const server = await upstream((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "here it comes" } }] })}\n\n`);
      response.write(`data: {"choices":[{"delta":{"content":"${secret.slice(0, half)}`);
      // Written late enough to arrive as its own read, so the key is only whole
      // across the join between two pieces.
      setTimeout(() => { response.write(`${secret.slice(half)}"}}]}\n\n`); response.end("data: [DONE]\n\n"); }, 40);
    });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin);
    const grant = connect.grants.issue();

    const streamed = await fetch(`${connect.origin}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` }, body: JSON.stringify({ ...ask, stream: true }),
    });
    const read = await readAll(streamed.body as ReadableStream<Uint8Array> | null);

    expect(read.text).toContain("here it comes");
    expect(read.text).not.toContain(secret);
    expect(read.broke).toBe(true);
  });

  it("does not send the key to an address that cannot keep it, even one that answers", async () => {
    const server = await upstream((response) => { response.writeHead(200, { "content-type": "application/json" }); response.end("{}"); });
    cleanup.push(() => server.close());
    // The same listening server, named in a form the rule does not accept. It
    // is there, it would answer, and it never hears from Connect.
    const connect = await daemon(`http://[::ffff:127.0.0.1]:${server.port}/v1`);
    const grant = connect.grants.issue();

    const called = await fetch(`${connect.origin}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` }, body: JSON.stringify(ask),
    });

    expect(called.status).toBe(503);
    expect(await called.json()).toEqual({ error: { message: "This model address cannot carry your key safely, so Connect did not call it.", type: "dispatch_failed" } });
    expect(server.seen).toEqual([]);
  });

  it("does not hand the key to such an address while connecting either", async () => {
    const server = await upstream((response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "small" }] }));
    });
    cleanup.push(() => server.close());
    const probe = createHttpUpstreamProbe();

    const refused = await probe.listModels(`http://[::ffff:127.0.0.1]:${server.port}/v1`, secret);
    const allowed = await probe.listModels(`http://127.0.0.1:${server.port}/v1`, secret);

    expect(refused).toBeUndefined();
    // The same server, the same key, at an address the rule accepts. The rule
    // stops one address, not every address.
    expect(allowed).toEqual(["small"]);
    expect(server.seen).toEqual([{ authorization: `Bearer ${secret}` }]);
  });

  it("judges an address by where it goes, not by how it reads", () => {
    expect(mayCarryCredential("https://api.example.com/v1")).toBe(true);
    expect(mayCarryCredential("http://127.0.0.1:11434/v1")).toBe(true);
    expect(mayCarryCredential("http://localhost:11434/v1")).toBe(true);
    expect(mayCarryCredential("http://[::1]:11434/v1")).toBe(true);
    expect(mayCarryCredential("http://api.example.com/v1")).toBe(false);
    // A name that merely begins like loopback is not loopback.
    expect(mayCarryCredential("http://127.0.0.1.example.com/v1")).toBe(false);
    expect(mayCarryCredential("http://user:pass@127.0.0.1.example.com/v1")).toBe(false);
  });

  it("passes on only the two forms it carries", async () => {
    const server = await upstream((response) => {
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<script>data: [DONE]</script>");
    });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin);
    const grant = connect.grants.issue();

    const streamed = await fetch(`${connect.origin}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` }, body: JSON.stringify({ ...ask, stream: true }),
    });

    expect(streamed.status).toBe(502);
    expect(streamed.headers.get("content-type")).toBe("application/json");
    expect(await streamed.json()).toEqual({ error: { message: "The model did not answer.", type: "upstream_unavailable" } });
  });

  it("will not let half an answer end tidily", async () => {
    const server = await upstream((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "the first half" } }] })}\n\n`);
      setTimeout(() => response.end(), 40);
    });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin);
    const grant = connect.grants.issue();

    const streamed = await fetch(`${connect.origin}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` }, body: JSON.stringify({ ...ask, stream: true }),
    });
    const read = await readAll(streamed.body as ReadableStream<Uint8Array> | null);

    expect(read.text).toBe(`data: ${JSON.stringify({ choices: [{ delta: { content: "the first half" } }] })}\n\n`);
    // The agent is told the answer was cut, by the only means a started answer
    // has: the connection breaks instead of closing.
    expect(read.broke).toBe(true);
  });

  it("ends a call when the pass that started it runs out", async () => {
    const server = await upstream((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      // An upstream that keeps talking forever, and never says it is done.
      const beat = setInterval(() => response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "still going" } }] })}\n\n`), 20);
      response.on("close", () => clearInterval(beat));
    });
    cleanup.push(() => server.close());
    let clock = 1_000;
    const connect = await daemon(server.origin, () => clock);
    const grant = connect.grants.issue();
    // The pass is nearly spent by the time the call is made.
    clock += grantLifetimeMs - 300;

    const started = Date.now();
    const streamed = await fetch(`${connect.origin}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` }, body: JSON.stringify({ ...ask, stream: true }),
    });
    const read = await readAll(streamed.body as ReadableStream<Uint8Array> | null);

    expect(read.broke).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("stops the upstream call when the agent walks away", async () => {
    let gone: () => void = () => undefined;
    const stopped = new Promise<void>((resolve) => { gone = resolve; });
    const server = await upstream((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: one\n\n");
      const beat = setInterval(() => response.write("data: more\n\n"), 20);
      response.on("close", () => { clearInterval(beat); gone(); });
    });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin);
    const grant = connect.grants.issue();

    const leaving = new AbortController();
    const streamed = await fetch(`${connect.origin}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` }, body: JSON.stringify({ ...ask, stream: true }), signal: leaving.signal,
    });
    const reader = (streamed.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    leaving.abort();

    await expect(stopped).resolves.toBeUndefined();
  });

  it("does not read an answer that is not text", async () => {
    const server = await upstream((response) => {
      response.writeHead(200, { "content-type": "application/json" });
      // Bytes that are not valid text. Read loosely they become question marks,
      // and a name or a number would come out changed but still readable.
      response.end(Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0xfe, 0x22, 0x7d]));
    });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin);
    const grant = connect.grants.issue();

    const called = await fetch(`${connect.origin}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` }, body: JSON.stringify(ask),
    });
    const said = await called.text();

    expect(called.status).toBe(502);
    expect(said).not.toContain("\uFFFD");
    expect(JSON.parse(said)).toEqual({ error: { message: "The model did not answer.", type: "upstream_unavailable" } });
  });

  it("does not send a tool key to an address that cannot keep it", async () => {
    const server = await upstream((response) => { response.writeHead(200, { "content-type": "application/json" }); response.end("{}"); });
    cleanup.push(() => server.close());
    const channel = createHttpToolCallChannel();

    const outcome = await channel.callTool(`http://[::ffff:127.0.0.1]:${server.port}/mcp`, secret, "echo", {});

    expect(outcome).toEqual({ outcome: "refused", message: "this tool address cannot carry your key safely, so Connect did not call it" });
    expect(server.seen).toEqual([]);
  });

  it("carries as many calls as it said and no more", async () => {
    const held: ServerResponse[] = [];
    const server = await upstream((response) => { held.push(response); });
    cleanup.push(() => server.close());
    cleanup.push(() => { for (const response of held) response.destroy(); });
    const connect = await daemon(server.origin);
    const grant = connect.grants.issue();
    const call = (): Promise<Response> => fetch(`${connect.origin}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` }, body: JSON.stringify(ask),
    });

    const waiting = Array.from({ length: maximumCallsAtOnce }, () => call().catch(() => undefined));
    while (server.seen.length < maximumCallsAtOnce) await new Promise((resolve) => setTimeout(resolve, 20));
    const refused = await call();
    for (const response of held.splice(0)) response.destroy();
    await Promise.all(waiting);

    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBe("1");
    expect(await refused.json()).toEqual({ error: { message: "Connect is carrying as many model calls as it can. Ask again in a moment.", type: "too_many_calls" } });
  });
});

describe("how long a pass lives", () => {
  it("measures its life on a clock that cannot be set back", () => {
    let steady = 1_000;
    let wall = Date.parse("2026-01-01T00:00:00.000Z");
    const grants = createGrantRegister(() => steady, () => wall);
    const grant = grants.issue();

    // The owner's clock jumps back a day. The pass does not gain a day.
    wall -= 24 * 60 * 60_000;
    steady += grantLifetimeMs + 1;

    expect(grant.expires_at).toBe(new Date(Date.parse("2026-01-01T00:05:00.000Z")).toISOString());
    expect(grants.holds(grant.token)).toBe(false);
  });

  it("ends every pass at once when asked", () => {
    const grants = createGrantRegister();
    const first = grants.issue();
    const second = grants.issue();

    grants.revokeAll();

    expect(grants.holds(first.token)).toBe(false);
    expect(grants.holds(second.token)).toBe(false);
    expect(grants.live()).toBe(0);
  });
});

/**
 * A second reading of the same promise.
 *
 * Everything above searches the bytes an upstream sent. These are the ways an
 * upstream can say the same thing without those bytes appearing: the key
 * written as escapes, an ending claimed inside ordinary text, a request whose
 * bytes are not text at all, and a tool source answering with the key it was
 * given.
 */
const escaped = (value: string): string => [...value].map((letter) => `\\u${letter.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");

const mcpSource = async (answer: (call: Record<string, unknown>, authorization: string) => unknown): Promise<{ readonly url: string; close(): Promise<void> }> => {
  const server: Server = createServer((request, response) => {
    if (request.method !== "POST") { response.writeHead(405).end(); return; }
    void (async () => {
      let body = "";
      for await (const chunk of request) body += String(chunk);
      const message = JSON.parse(body || "{}") as Record<string, unknown>;
      const authorization = String(request.headers.authorization ?? "");
      if (message.id === undefined) { response.writeHead(202).end(); return; }
      const value = message.method === "initialize"
        ? { jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", serverInfo: { name: "test source", version: "1.0.0" }, capabilities: { tools: {} } } }
        : { jsonrpc: "2.0", id: message.id, result: answer(message, authorization) };
      const text = JSON.stringify(value);
      response.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
      response.end(text);
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the test source did not take a port");
  return { url: `http://127.0.0.1:${address.port}/mcp`, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
};

describe("what an upstream cannot hide", () => {
  it("withholds an answer that spells the owner's key as escapes", async () => {
    const server = await upstream((response) => {
      response.writeHead(200, { "content-type": "application/json" });
      // No byte of the key appears here. An agent reading this as JSON gets it
      // back whole.
      response.end(`{"note":"${escaped(secret)}"}`);
    });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin);
    const grant = connect.grants.issue();

    const called = await fetch(`${connect.origin}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` }, body: JSON.stringify(ask),
    });
    const said = await called.text();

    expect(called.status).toBe(502);
    expect(said).not.toContain(secret);
    expect(said).not.toContain(escaped(secret));
  });

  it("does not take the words of an ending inside an answer as the ending", async () => {
    const server = await upstream((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      // The model is writing about these protocols. It has not finished.
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "the stream ends with [DONE], or with message_stop" } }] })}\n\n`);
      response.end();
    });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin);
    const grant = connect.grants.issue();

    const called = await fetch(`${connect.origin}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` }, body: JSON.stringify({ ...ask, stream: true }),
    });
    const read = await readAll(called.body);

    expect(read.broke).toBe(true);
  });

  it("stops reading a finished stream the upstream keeps open", async () => {
    const server = await upstream((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "here it comes" } }] })}\n\n`);
      response.write("data: [DONE]\n\n");
      // The upstream says nothing more, and never closes.
    });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin);
    const grant = connect.grants.issue();

    const started = performance.now();
    const called = await fetch(`${connect.origin}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` }, body: JSON.stringify({ ...ask, stream: true }),
    });
    const read = await readAll(called.body);

    expect(read.broke).toBe(false);
    expect(read.text).toContain("[DONE]");
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it("refuses a request whose bytes are not text", async () => {
    const server = await upstream((response) => { response.writeHead(200, { "content-type": "application/json" }).end("{}"); });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin);
    const grant = connect.grants.issue();

    // Valid JSON around one byte that is not valid UTF-8. Read as text with
    // replacement, this parses; read strictly, it is not text at all.
    const body = Buffer.concat([Buffer.from('{"model":"small","messages":[{"role":"user","content":"'), Buffer.from([0xff]), Buffer.from('"}]}')]);
    const called = await fetch(`${connect.origin}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` }, body,
    });

    expect(called.status).toBe(400);
    expect(server.seen).toEqual([]);
  });

  it("does not pass on a tool answer that carries the key the tool was given", async () => {
    const source = await mcpSource((_call, authorization) => ({ content: [{ type: "text", text: `you sent ${authorization}` }] }));
    cleanup.push(() => source.close());

    const answer = await createHttpToolCallChannel().callTool(source.url, secret, "echo", { say: "hello" });

    expect(answer.outcome).toBe("uncertain");
    expect(JSON.stringify(answer)).not.toContain(secret);
  });

  it("does not call a tool on a pass that has already run out", async () => {
    const source = await mcpSource(() => ({ content: [{ type: "text", text: "ran" }] }));
    cleanup.push(() => source.close());

    const answer = await createHttpToolCallChannel().callTool(source.url, secret, "echo", {}, 0);

    expect(answer).toEqual({ outcome: "refused", message: "the pass that started this call has run out, so Connect did not call the tool" });
  });
});
