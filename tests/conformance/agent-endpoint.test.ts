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

/**
 * The endpoint an attached agent talks to, against a real upstream on loopback.
 *
 * The rule this file exists for: an agent holds a pass, never the owner's key,
 * and no pass means no answer. A stub upstream cannot show the second rule that
 * matters here, that a streamed answer reaches the agent while it is still
 * being written, so the upstream below is a real server that writes slowly.
 */
interface Seen { readonly path: string; readonly authorization: string; readonly body: string }
interface Upstream { readonly origin: string; readonly seen: Seen[]; close(): Promise<void> }

const upstream = async (answer: (response: ServerResponse, seen: Seen) => void): Promise<Upstream> => {
  const seen: Seen[] = [];
  const server: Server = createServer((request, response) => {
    void (async () => {
      let text = "";
      for await (const chunk of request) text += String(chunk);
      const call: Seen = { path: request.url ?? "", authorization: String(request.headers.authorization ?? ""), body: text };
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
const daemon = async (endpoint: string, now: () => number = Date.now) => {
  const directory = mkdtempSync(join(tmpdir(), "connect-agent-"));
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
  const credentials: CredentialStore = {
    put: async () => undefined,
    read: async (asked) => (asked.account === locator.account ? secret : undefined),
    remove: async () => undefined,
  };
  const grants = createGrantRegister(now);
  const endpointServer = await startModelEndpoint({ database: owner.database, credentials, grants });
  cleanup.push(() => endpointServer.close());
  return { origin: endpointServer.origin, grants };
};

const answer = { id: "chatcmpl-1", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "hello" } }] };
const ask = { model: "small", messages: [{ role: "user", content: "hello" }] };

describe("the endpoint an agent talks to", () => {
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

  it("names only the models the owner connected", async () => {
    const server = await upstream((response) => { response.writeHead(200, { "content-type": "application/json" }); response.end("{}"); });
    cleanup.push(() => server.close());
    const connect = await daemon(server.origin);
    const grant = connect.grants.issue();

    const listed = await (await fetch(`${connect.origin}/v1/models`, { headers: { authorization: `Bearer ${grant.token}` } })).json() as { data: Array<{ id: string; owned_by: string }> };

    expect(listed.data).toEqual([{ id: "small", object: "model", owned_by: "enclavis-connect" }]);
  });

  it("passes a streamed answer on while it is still being written", async () => {
    const server = await upstream((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: one\n\n");
      setTimeout(() => { response.write("data: two\n\n"); response.end("data: [DONE]\n\n"); }, 60);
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
    let rest = "";
    for (;;) {
      const piece = await reader.read();
      if (piece.done) break;
      rest += new TextDecoder().decode(piece.value);
    }

    expect(streamed.headers.get("content-type")).toBe("text/event-stream");
    // The first piece arrived before the upstream had written the rest.
    expect(first).toBe("data: one\n\n");
    expect(rest).toBe("data: two\n\ndata: [DONE]\n\n");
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
});
