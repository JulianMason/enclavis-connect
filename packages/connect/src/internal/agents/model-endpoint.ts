import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { credentialLocator, type CredentialStore } from "../credentials/os-credential-store.js";
import { listCatalogueModels, listModelConnections, type ModelConnectionRow } from "../persistence/model-connection-store.js";
import { sendOutbound } from "../upstream/http-request.js";
import type { GrantRegister } from "./grants.js";

/**
 * The model endpoint an attached agent talks to.
 *
 * It speaks the OpenAI shape, because that is what the agents this product
 * attaches already speak. It binds loopback only, it answers nothing without a
 * live grant, and it is the only place an upstream key is added to a call. The
 * agent sends its short lived grant; Connect sends the owner's key. That
 * exchange is the whole point of this endpoint: the key never reaches an agent's
 * configuration, its prompts or its logs.
 */
export interface ModelEndpoint {
  readonly origin: string;
  close(): Promise<void>;
}

export interface ModelEndpointOptions {
  readonly database: DatabaseSync;
  readonly credentials: CredentialStore;
  readonly grants: GrantRegister;
}

const maximumRequestBytes = 1024 * 1024;
const maximumAnswerBytes = 8 * 1024 * 1024;
/** A streamed answer is passed straight on, so its size is a transfer bound, not memory. */
const maximumStreamBytes = 64 * 1024 * 1024;
/** A local model answers in its own time. This is long enough to let it think. */
const upstreamTimeoutMs = 180_000;
/** While a stream is still arriving the call has not hung. This is the quiet time allowed. */
const streamIdleMs = 120_000;

const headers = {
  "content-type": "application/json",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

const send = (response: ServerResponse, status: number, value: unknown): void => {
  const body = JSON.stringify(value);
  response.writeHead(status, { ...headers, "content-length": Buffer.byteLength(body) });
  response.end(body);
};

const sendRaw = (response: ServerResponse, status: number, body: string): void => {
  response.writeHead(status, { ...headers, "content-length": Buffer.byteLength(body) });
  response.end(body);
};

const failure = (message: string, type: string): { error: { message: string; type: string } } => ({ error: { message, type } });

const bearer = (request: IncomingMessage): string | undefined => {
  const value = request.headers.authorization;
  return typeof value === "string" && /^Bearer [A-Za-z0-9_-]{43}$/.test(value) ? value.slice(7) : undefined;
};

const readBody = (request: IncomingMessage): Promise<string> => new Promise((resolve, reject) => {
  let value = "";
  request.setEncoding("utf8");
  request.on("data", (chunk: string) => {
    value += chunk;
    if (Buffer.byteLength(value) > maximumRequestBytes) { request.destroy(); reject(new Error("request body exceeded 1 MiB")); }
  });
  request.on("end", () => resolve(value));
  request.on("error", reject);
});

/** The upstream call address. The endpoint the owner approved is never rewritten, only extended. */
const upstreamUrl = (endpoint: string, path: string): string => `${endpoint.replace(/\/+$/, "")}${path}`;

/**
 * The calls an agent may make, and where each one goes upstream.
 *
 * Both shapes are the same conversation in different clothes: one agent asks
 * for a chat completion, another asks for a response. Connect carries either to
 * the endpoint the owner approved and does not rewrite what is inside.
 */
const relayedPaths: Readonly<Record<string, string>> = {
  "/v1/chat/completions": "/chat/completions",
  "/v1/responses": "/responses",
};

/** Where an arriving answer is written as it arrives. */
interface Relay {
  head(status: number, headers: Readonly<Record<string, string>>): void;
  chunk(text: string): void;
}

export const startModelEndpoint = async ({ database, credentials, grants }: ModelEndpointOptions): Promise<ModelEndpoint> => {
  let origin = "";

  /** The settled connection that serves this model, and the model's own name. */
  const servingConnection = (model: string): ModelConnectionRow | undefined => {
    const offered = listCatalogueModels(database).find((row) => row.operationKey === model);
    if (offered === undefined) return undefined;
    return listModelConnections(database).find((row) => row.connectionId === offered.connectionId && row.generation === offered.connectionGeneration && row.lifecycleState === "connected" && row.enabled);
  };

  const forward = async (connection: ModelConnectionRow, path: string, body: string, relay?: Relay): Promise<{ status: number; body: string }> => {
    const secret = connection.credentialKind === "api_key" && connection.credentialLocator !== undefined
      ? await credentials.read(credentialLocator(connection.connectionId, "api_key", connection.generation))
      : undefined;
    const answer = await sendOutbound({
      url: upstreamUrl(connection.endpoint, path),
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: relay === undefined ? "application/json" : "text/event-stream",
        ...(secret === undefined ? {} : { authorization: `Bearer ${secret}` }),
      },
      body,
      timeoutMs: relay === undefined ? upstreamTimeoutMs : streamIdleMs,
      maximumBytes: relay === undefined ? maximumAnswerBytes : maximumStreamBytes,
      incremental: relay,
    });
    return { status: answer.status, body: answer.body };
  };

  /**
   * Passes a streamed answer straight through to the agent.
   *
   * An answer that fails after it has started cannot be taken back, and a half
   * answer that ends cleanly reads as a whole one. So a failure part way
   * through breaks the connection instead: the agent sees the truth.
   */
  const relayAnswer = async (response: ServerResponse, connection: ModelConnectionRow, path: string, body: string): Promise<void> => {
    let opened = false;
    try {
      await forward(connection, path, body, {
        head: (status, upstream) => {
          opened = true;
          response.writeHead(status, {
            "content-type": upstream["content-type"] ?? "text/event-stream",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          });
        },
        chunk: (piece) => { response.write(piece); },
      });
      response.end();
    } catch {
      if (opened) response.destroy();
      else send(response, 502, failure("The model did not answer.", "upstream_unavailable"));
    }
  };

  const server: Server = createServer({ maxHeaderSize: 16 * 1024, requireHostHeader: true }, (request, response) => {
    void (async () => {
      // Only the address this endpoint listens on may reach it. A page in a
      // browser that resolves some other name to this port is not this endpoint.
      if (request.headers.host !== new URL(origin).host) { send(response, 400, failure("This is not the address Connect serves.", "invalid_host")); return; }
      const path = new URL(request.url ?? "/", origin).pathname;
      if (!grants.holds(bearer(request))) { send(response, 401, failure("This request carried no live Connect grant.", "invalid_grant")); return; }

      if (path === "/v1/models" && request.method === "GET") {
        const models = listCatalogueModels(database).map((row) => ({ id: row.operationKey, object: "model", owned_by: "enclavis-connect" }));
        send(response, 200, { object: "list", data: models });
        return;
      }

      const upstreamPath = relayedPaths[path];
      if (upstreamPath !== undefined && request.method === "POST") {
        let asked: Record<string, unknown>;
        try { asked = JSON.parse(await readBody(request)) as Record<string, unknown>; }
        catch { send(response, 400, failure("Connect could not read that request.", "invalid_request")); return; }
        const model = typeof asked.model === "string" ? asked.model : undefined;
        if (model === undefined) { send(response, 400, failure("Name the model to use.", "invalid_request")); return; }
        const connection = servingConnection(model);
        if (connection === undefined) { send(response, 404, failure("No connected model of that name.", "unknown_model")); return; }
        if (asked.stream === true) { await relayAnswer(response, connection, upstreamPath, JSON.stringify(asked)); return; }
        try {
          const answer = await forward(connection, upstreamPath, JSON.stringify(asked));
          sendRaw(response, answer.status, answer.body);
        } catch {
          // What the upstream said is never invented here. The agent is told the
          // call did not complete rather than handed an answer nobody gave.
          send(response, 502, failure("The model did not answer.", "upstream_unavailable"));
        }
        return;
      }

      send(response, 404, failure("Connect does not serve that.", "not_found"));
    })().catch(() => { if (!response.headersSent) send(response, 500, failure("Connect could not answer that.", "internal")); });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = upstreamTimeoutMs + 20_000;
  server.maxHeadersCount = 64;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") { await new Promise<void>((resolve) => server.close(() => resolve())); throw new Error("connectd could not open the agent model endpoint"); }
  origin = `http://127.0.0.1:${address.port}`;
  return {
    origin,
    close: () => new Promise<void>((resolve, reject) => { server.closeAllConnections(); server.close((error) => (error ? reject(error) : resolve())); }),
  };
};
