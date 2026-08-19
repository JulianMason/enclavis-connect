import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { credentialLocator, type CredentialStore } from "../credentials/os-credential-store.js";
import { listCatalogueModels, listModelConnections, type ModelConnectionRow } from "../persistence/model-connection-store.js";
import { mayCarryCredential, sendOutbound } from "../upstream/http-request.js";
import type { Catalogue } from "../../catalogue/index.js";
import { allowedContentType, carriesSecret, createStreamGuard } from "./egress-guard.js";
import type { EndpointWitness } from "./canary-witness.js";
import { answerMcpMessage, mcpProtocolVersion, type McpAnswer } from "./mcp-resource.js";
import { grantLifetimeMs, type GrantRegister } from "./grants.js";

/**
 * The endpoint an attached agent talks to.
 *
 * One address carries both authorities an agent needs: the models, in the
 * OpenAI shape those agents already speak, and the tools, as one MCP server.
 * It binds loopback only, it answers nothing without a live grant, and it is
 * the only place an upstream key is added to a call. The agent sends its short
 * lived grant; Connect sends the owner's key. That exchange is the whole point
 * of this endpoint: the key never reaches an agent's configuration, its prompts
 * or its logs.
 */
export interface ModelEndpoint {
  readonly origin: string;
  close(): Promise<void>;
}

export interface ModelEndpointOptions {
  readonly database: DatabaseSync;
  readonly credentials: CredentialStore;
  readonly grants: GrantRegister;
  readonly catalogue: Catalogue;
  /**
   * Told what arrived, so an attachment is proved by this daemon's own reading
   * rather than by what an agent's command printed.
   */
  readonly witness?: EndpointWitness;
}

/** Whether this message is a call of the named method. */
const asks = (message: unknown, method: string): boolean =>
  typeof message === "object" && message !== null && (message as { method?: unknown }).method === method;

/** The tool a call names, when it names one as text. */
const toolNamed = (message: unknown): string | undefined => {
  if (typeof message !== "object" || message === null) return undefined;
  const params = (message as { params?: unknown }).params;
  if (typeof params !== "object" || params === null) return undefined;
  const name = (params as { name?: unknown }).name;
  return typeof name === "string" ? name : undefined;
};

/** The tools a listing carried, read back from the answer Connect gave. */
const toolsListed = (value: unknown): readonly string[] => {
  if (typeof value !== "object" || value === null) return [];
  const result = (value as { result?: unknown }).result;
  if (typeof result !== "object" || result === null) return [];
  const tools = (result as { tools?: unknown }).tools;
  if (!Array.isArray(tools)) return [];
  const names: string[] = [];
  for (const tool of tools) {
    const named = typeof tool === "object" && tool !== null ? (tool as { name?: unknown }).name : undefined;
    if (typeof named === "string") names.push(named);
  }
  return names;
};

/** Whether a JSON-RPC answer carries an error rather than a result. */
const refuses = (value: unknown): boolean =>
  typeof value === "object" && value !== null && (value as { error?: unknown }).error !== undefined;

/** The one tool address. An agent's configuration names this and nothing else. */
const toolPath = "/mcp";
/** Where a caller with no pass is told how to get one. Public by design: it holds no secret. */
const discoveryPaths = new Set(["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]);

const maximumRequestBytes = 1024 * 1024;
const maximumAnswerBytes = 8 * 1024 * 1024;
/** A streamed answer is passed straight on, so its size is a transfer bound, not memory. */
const maximumStreamBytes = 64 * 1024 * 1024;
/** A local model answers in its own time. This is long enough to let it think. */
const upstreamTimeoutMs = 180_000;
/** While a stream is still arriving the call has not hung. This is the quiet time allowed. */
const streamIdleMs = 120_000;
/**
 * How many model calls Connect carries at once.
 *
 * One pass may start any number of calls, and each held call holds a socket to
 * the upstream and memory here. A bound means a careless or hostile agent
 * slows itself down rather than the daemon.
 */
const maximumCallsAtOnce = 8;
/**
 * How many requests this endpoint reads at once.
 *
 * A request is counted before its body is read, because a body may be a
 * megabyte and the cost of holding it starts long before the call it asks for
 * is admitted.
 */
const maximumRequestsAtOnce = 32;
/** A read from the credential store that takes longer than this is a read that has stalled. */
const credentialReadMs = 10_000;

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

/** A refusal this endpoint decided on, with the words the agent is given. */
class EndpointRefusal extends Error {
  constructor(readonly status: number, readonly plain: string, readonly kind: string) {
    super(plain);
  }
}

const bearer = (request: IncomingMessage): string | undefined => {
  const value = request.headers.authorization;
  return typeof value === "string" && /^Bearer [A-Za-z0-9_-]{43}$/.test(value) ? value.slice(7) : undefined;
};

const readBody = (request: IncomingMessage): Promise<string> => new Promise((resolve, reject) => {
  const chunks: Buffer[] = [];
  let read = 0;
  request.on("data", (chunk: Buffer) => {
    // Counted as it arrives. Measuring the whole body again for every piece
    // would let a caller who sends one byte at a time spend this daemon's time
    // in proportion to the square of what they sent.
    read += chunk.byteLength;
    if (read > maximumRequestBytes) { request.destroy(); reject(new Error("request body exceeded 1 MiB")); return; }
    chunks.push(chunk);
  });
  request.on("end", () => {
    // Read once, at the end, and only if it is text. Decoding as it arrives
    // would put a replacement character where a malformed byte was, and Connect
    // would send the upstream a request the agent never wrote.
    try { resolve(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
    catch { reject(new Error("the request was not valid text")); }
  });
  request.on("error", reject);
});

/**
 * Refuses work that outlives the time it was given.
 *
 * A call slot is held for as long as the work inside it runs. Anything that can
 * hang, including a read from the credential store, must therefore have an end,
 * or one stalled call would hold a slot for the life of the daemon.
 */
const beforeDeadline = async <T>(work: Promise<T>, ms: number, refusal: EndpointRefusal): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(refusal), Math.max(1, ms)); })]);
  } finally {
    clearTimeout(timer);
  }
};

/** Waits until the agent's own connection can take more bytes. */
const waitForRoom = (response: ServerResponse): Promise<void> => new Promise((resolve, reject) => {
  const ready = (): void => { response.off("close", gone); resolve(); };
  const gone = (): void => { response.off("drain", ready); reject(new Error("the agent stopped reading")); };
  response.once("drain", ready);
  response.once("close", gone);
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
  head(status: number, contentType: string): void;
  /** False when the agent's connection cannot take more for now. */
  chunk(bytes: Buffer): boolean;
  drain(): Promise<void>;
}

export const startModelEndpoint = async ({ database, credentials, grants, catalogue, witness }: ModelEndpointOptions): Promise<ModelEndpoint> => {
  let origin = "";
  let carrying = 0;
  let reading = 0;

  /** The settled connection that serves this model, and the model's own name. */
  const servingConnection = (model: string): ModelConnectionRow | undefined => {
    const offered = listCatalogueModels(database).find((row) => row.operationKey === model);
    if (offered === undefined) return undefined;
    return listModelConnections(database).find((row) => row.connectionId === offered.connectionId && row.generation === offered.connectionGeneration && row.lifecycleState === "connected" && row.enabled);
  };

  const forward = async (connection: ModelConnectionRow, path: string, body: string, token: string | undefined, stop: AbortController, relay?: Relay): Promise<{ status: number; body: string }> => {
    // The pass is read again here, immediately before the owner's key is. A
    // pass that was live when the request arrived may have ended while the
    // request was still being sent, and the key must not be spent on an
    // authority that has already run out.
    const lease = grants.remainingMs(token);
    if (lease <= 0) throw new EndpointRefusal(401, "This request's Connect grant ended before the call went out.", "invalid_grant");
    const stale = new EndpointRefusal(401, "This request's Connect grant ended before the call went out.", "invalid_grant");
    const secret = connection.credentialKind === "api_key" && connection.credentialLocator !== undefined
      ? await beforeDeadline(credentials.read(credentialLocator(connection.connectionId, "api_key", connection.generation)), Math.min(credentialReadMs, lease), stale)
      : undefined;
    // Reading the key took time out of the same pass. What is left of it now,
    // not what was left before, is what this call may have.
    const left = grants.remainingMs(token);
    if (left <= 0) throw stale;
    // A key only travels where nothing in between can read it or answer in the
    // upstream's name. On this machine that is loopback; anywhere else it is
    // HTTPS, or the call does not go.
    if (secret !== undefined && !mayCarryCredential(connection.endpoint)) {
      throw new EndpointRefusal(502, "This model address cannot carry your key safely, so Connect did not call it.", "insecure_endpoint");
    }
    // Nothing the upstream says reaches the agent unread. An upstream that
    // echoes the request it received would hand the owner's key straight back
    // through the one place built to keep it.
    const guard = createStreamGuard(secret);
    let fault: string | undefined;
    let answer;
    try {
      answer = await sendOutbound({
        url: upstreamUrl(connection.endpoint, path),
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: relay === undefined ? "application/json" : "text/event-stream",
          ...(secret === undefined ? {} : { authorization: `Bearer ${secret}` }),
        },
        body,
        timeoutMs: relay === undefined ? upstreamTimeoutMs : streamIdleMs,
        // Authority bounds duration. No call outlives the pass that began it,
        // however much the upstream keeps sending.
        overallTimeoutMs: Math.max(1, Math.min(relay === undefined ? upstreamTimeoutMs : grantLifetimeMs, left)),
        maximumBytes: relay === undefined ? maximumAnswerBytes : maximumStreamBytes,
        stop: stop.signal,
        incremental: relay === undefined ? undefined : {
          head: (status, upstream) => {
            const type = allowedContentType(upstream["content-type"]);
            // Only these two forms are passed on, and only by name. A type the
            // upstream chooses is a type the upstream controls.
            if (type === undefined) { fault = "form"; stop.abort(); return; }
            relay.head(status, type);
          },
          chunk: (bytes) => {
            // The pass is read again with every piece that arrives. A stream
            // admitted on a live pass must not keep spending the owner's key
            // after that pass has gone: a launcher killed part way through an
            // answer ends its agent's authority at that moment, not five
            // minutes later.
            if (grants.remainingMs(token) <= 0) { fault = "grant"; stop.abort(); return true; }
            if (!guard.accepts(bytes)) { fault = "key"; stop.abort(); return true; }
            return relay.chunk(bytes);
          },
          drain: relay.drain,
          // An upstream may hold a finished stream open. The answer is whole,
          // so nothing is gained by waiting for a close that may never come.
          done: () => guard.complete(),
        },
      });
    } catch (error) {
      if (fault === "grant") throw new EndpointRefusal(401, "This request's Connect grant ended while the model was answering.", "invalid_grant");
      if (fault === "key") throw new EndpointRefusal(502, "The model's answer carried your key back, so Connect stopped it.", "upstream_unsafe");
      if (fault === "form") throw new EndpointRefusal(502, "The model answered in a form Connect does not pass on.", "upstream_unsafe");
      throw error;
    }
    if (relay === undefined) {
      if (carriesSecret(answer.body, secret)) throw new EndpointRefusal(502, "The model's answer carried your key back, so Connect withheld it.", "upstream_unsafe");
      return answer;
    }
    // A stream that stops early and closes tidily reads as a whole answer, so
    // the end has to be said, not merely reached.
    if (!guard.complete()) throw new EndpointRefusal(502, "The model stopped part way through its answer.", "upstream_incomplete");
    return answer;
  };

  /**
   * Passes a streamed answer straight through to the agent.
   *
   * An answer that fails after it has started cannot be taken back, and a half
   * answer that ends cleanly reads as a whole one. So a failure part way
   * through breaks the connection instead: the agent sees the truth.
   */
  const relayAnswer = async (response: ServerResponse, connection: ModelConnectionRow, path: string, body: string, token: string | undefined, stop: AbortController): Promise<number | undefined> => {
    // The status the upstream gave, and nothing else, is what this reports. A
    // model that refuses in a tidy stream of events is still a model that
    // refused, and calling that an answer would let Connect tell an owner
    // their agent is working when it is not.
    let given: number | undefined;
    try {
      await forward(connection, path, body, token, stop, {
        head: (status, contentType) => {
          given = status;
          response.writeHead(status, { "content-type": contentType, "cache-control": "no-store", "x-content-type-options": "nosniff" });
        },
        chunk: (bytes) => response.write(bytes),
        drain: () => waitForRoom(response),
      });
      response.end();
      return given;
    } catch (error) {
      if (given !== undefined) response.destroy();
      else if (error instanceof EndpointRefusal) send(response, error.status, failure(error.plain, error.kind));
      else send(response, 502, failure("The model did not answer.", "upstream_unavailable"));
      return undefined;
    }
  };

  const server: Server = createServer({ maxHeaderSize: 16 * 1024, requireHostHeader: true }, (request, response) => {
    // Counted here, before a single byte of the body is read. A caller who
    // opens more requests than this endpoint will serve is told so straight
    // away rather than after Connect has held a megabyte for each of them.
    if (reading >= maximumRequestsAtOnce) { send(response, 503, failure("Connect is reading as many requests as it can. Ask again in a moment.", "too_many_calls")); return; }
    reading += 1;
    response.once("close", () => { reading -= 1; });
    void (async () => {
      // Only the address this endpoint listens on may reach it. A page in a
      // browser that resolves some other name to this port is not this endpoint.
      if (request.headers.host !== new URL(origin).host) { send(response, 400, failure("This is not the address Connect serves.", "invalid_host")); return; }
      const path = new URL(request.url ?? "/", origin).pathname;

      // How to get a pass is not itself a secret, and a caller who cannot ask
      // has no way to start.
      if (discoveryPaths.has(path) && request.method === "GET") {
        send(response, 200, {
          resource: `${origin}${toolPath}`,
          resource_name: "Enclavis Connect",
          bearer_methods_supported: ["header"],
          authorization_servers: [],
          // The pass comes from the owner's own machine, over the control
          // socket only they can reach. There is no authorization server.
          token_command: "enclavis-connect token",
        });
        return;
      }

      const token = bearer(request);
      if (!grants.holds(token)) {
        // A tool client is told where to ask, in the words its protocol uses.
        const advertise = path === toolPath ? { "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` } : {};
        const body = JSON.stringify(failure("This request carried no live Connect grant.", "invalid_grant"));
        response.writeHead(401, { ...headers, ...advertise, "content-length": Buffer.byteLength(body) });
        response.end(body);
        return;
      }

      if (path === toolPath && request.method === "POST") {
        let message: unknown;
        try { message = JSON.parse(await readBody(request)) as unknown; }
        catch { send(response, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Connect could not read that message." } }); return; }
        // The pass is read again now the body is here. A request may be sent
        // slowly enough that the pass it arrived with has since ended, and work
        // done after that is work nobody authorized.
        if (!grants.holds(token)) { send(response, 401, { jsonrpc: "2.0", id: null, error: { code: -32001, message: "This request's Connect grant ended before its message arrived." } }); return; }
        // A tool call holds a socket to the source while it runs, exactly as a
        // model call does, so the same bound answers both.
        if (carrying >= maximumCallsAtOnce) { send(response, 503, { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Connect is carrying as many calls as it can. Ask again in a moment." } }); return; }
        carrying += 1;
        let answer: McpAnswer;
        try {
          // Every agent at this address is one caller for now. Telling them
          // apart is the attachment's job, and no part of a pass belongs in a
          // call's stored identity. What is left of that pass is the time the
          // call has: authority ends when the pass does.
          answer = await answerMcpMessage(catalogue, "local-agent", message, grants.remainingMs(token));
        } finally {
          carrying -= 1;
        }
        // Two things count as an agent reaching a tool: a tool that ran and
        // answered, and a listing that carried that tool by name.
        //
        // The listing counts because every agent fetches it as its session
        // starts, and no agent can be made to call a tool on demand: whether it
        // calls one is its model's choice. So a listing is the one moment an
        // agent's own process reliably proves it can reach this address with
        // its pass. It is the weaker of the two claims, and it is the claim
        // Connect makes when it attaches: this agent reached Connect and was
        // given this tool. It is not a claim that the tool ran.
        //
        // A greeting or a refusal counts as neither.
        const answered = answer.status >= 200 && answer.status <= 299 && !refuses(answer.value);
        const calledTool = asks(message, "tools/call") ? toolNamed(message) : undefined;
        if (answered && calledTool !== undefined) witness?.saw(token, "tool", calledTool);
        if (answered && asks(message, "tools/list")) for (const listed of toolsListed(answer.value)) witness?.saw(token, "tool", listed);
        if (answer.value === undefined) { response.writeHead(202, { ...headers, "mcp-protocol-version": mcpProtocolVersion, "content-length": 0 }); response.end(); return; }
        const body = JSON.stringify(answer.value);
        response.writeHead(answer.status, { ...headers, "mcp-protocol-version": mcpProtocolVersion, "content-length": Buffer.byteLength(body) });
        response.end(body);
        return;
      }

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
        if (carrying >= maximumCallsAtOnce) { send(response, 503, failure("Connect is carrying as many model calls as it can. Ask again in a moment.", "too_many_calls")); return; }
        // An agent that walks away must not leave a call running upstream in
        // its name, so its going stops the call it started.
        const stop = new AbortController();
        const halt = (): void => { if (!response.writableEnded) stop.abort(); };
        response.once("close", halt);
        carrying += 1;
        try {
          if (asked.stream === true) {
            const relayed = await relayAnswer(response, connection, upstreamPath, JSON.stringify(asked), token, stop);
            // Recorded on the same rule as an answer that arrives whole: the
            // upstream said yes, or nothing is recorded at all.
            if (relayed !== undefined && relayed >= 200 && relayed <= 299) witness?.saw(token, "model", model);
            return;
          }
          const answer = await forward(connection, upstreamPath, JSON.stringify(asked), token, stop);
          // Recorded only for an answer the agent actually received, because
          // this is the evidence an attachment is judged on.
          if (answer.status >= 200 && answer.status <= 299) witness?.saw(token, "model", model);
          sendRaw(response, answer.status, answer.body);
        } catch (error) {
          // What the upstream said is never invented here. The agent is told the
          // call did not complete rather than handed an answer nobody gave.
          if (error instanceof EndpointRefusal) send(response, error.status, failure(error.plain, error.kind));
          else send(response, 502, failure("The model did not answer.", "upstream_unavailable"));
        } finally {
          carrying -= 1;
          response.off("close", halt);
        }
        return;
      }

      send(response, 404, failure("Connect does not serve that.", "not_found"));
    })().catch(() => { if (!response.headersSent) send(response, 500, failure("Connect could not answer that.", "internal")); });
  });
  server.headersTimeout = 10_000;
  // Loopback, one owner, a handful of agents. A caller opening more sockets
  // than this is not doing work this endpoint exists for.
  server.maxConnections = 128;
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
