import { type IncomingMessage, type ServerResponse } from "node:http";
import { getHeapStatistics } from "node:v8";
import type { DatabaseSync } from "node:sqlite";
import type { CredentialStore } from "../credentials/os-credential-store.js";
import type { OAuthOperations } from "../credentials/oauth-operations.js";
import { type ModelConnectionRow } from "../persistence/model-connection-store.js";
import { geminiNativeCall } from "./gemini-native.js";
import type { ModelSessionV1 } from "./model-session.js";
import { type OutboundDispatchState } from "../upstream/http-request.js";
import type { Catalogue } from "../../catalogue/index.js";
import type { InvocationOutcomeV1 } from "../../contracts/types.js";
import type { ArtifactStore } from "../artifacts/local-owner.js";
import type { EndpointWitness } from "./canary-witness.js";
import { type WireObject } from "./wire-value.js";
import { type GrantRegister } from "./grants.js";
import { type ModelDeliveryOwnerV1, type ModelUsageV1 } from "../../catalogue/model-delivery.js";
import type { EnclavisAuthorityAdapter } from "../adapters/enclavis/enclavis-authority-adapter.js";

type AuthenticatedPrincipal =
  | { readonly kind: "attachment"; readonly agentId: string; readonly attachmentId: string; readonly generation: number; readonly budgetMs: number; readonly isCurrent: () => boolean }
  | { readonly kind: "grant"; readonly agentId: string | undefined; readonly budgetMs: number; readonly isCurrent: () => boolean; readonly projectId?: string | undefined; readonly runId?: string | undefined }
  | { readonly kind: "token"; readonly agentId: string; readonly tokenId: string; readonly budgetMs: number; readonly isCurrent: () => boolean }
  /* A model delegation another Connect holds: models only, the listed ones when there is a list. */
  | { readonly kind: "delegation"; readonly agentId: string; readonly tokenId: string; readonly models: readonly string[] | null; readonly budgetMs: number; readonly isCurrent: () => boolean };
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
  /**
   * True when this daemon served on another address last time and could not
   * have it back. Every agent attached before now names the old address in its
   * own configuration, so those agents cannot reach Connect until they are
   * attached again. Nothing pretends otherwise.
   */
  readonly moved: boolean;
  close(): Promise<void>;
}

export interface ModelEndpointOptions {
  readonly database: DatabaseSync;
  readonly credentials: CredentialStore;
  readonly oauth?: OAuthOperations;
  readonly grants: GrantRegister;
  readonly catalogue: Catalogue;
  /** Hosted authority transport. Its presence is the runtime capability gate. */
  readonly enclavis?: EnclavisAuthorityAdapter;
  readonly modelDelivery: ModelDeliveryOwnerV1;
  /** Immutable tool results, served only through this grant-bound endpoint. */
  readonly artifacts?: ArtifactStore;
  /**
   * Told what arrived, so an attachment is proved by this daemon's own reading
   * rather than by what an agent's command printed.
   */
  readonly witness?: EndpointWitness;
  /**
   * Where the served address is remembered between runs.
   *
   * An attached agent holds this address in its own configuration file, so a
   * daemon that took a new port on every start would break every agent it had
   * ever attached. Left out, the endpoint takes any free port and remembers
   * nothing, which is what a test wants.
   */
  readonly addressFile?: string;
  /** AgentAccess's canonical current-route authority for attachment tokens. */
  readonly isAgentCurrent: (agentId: string) => Promise<boolean>;
  /** AgentAccess settles the fixed external client only after its real MCP handshake. */
  readonly observeExternalMcpHandshake?: (attachmentId: string, generation: number, stage: "initialize" | "tools_list") => Promise<boolean>;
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

/** Whether a JSON-RPC answer carries an error rather than a result. */
const refuses = (value: unknown): boolean =>
  typeof value === "object" && value !== null && (value as { error?: unknown }).error != null;

/** The one tool address. An agent's configuration names this and nothing else. */
const toolPath = "/mcp";
/** One model request on every model route. A long coding session with its history, tool output and images passes 1 MiB easily. */
const maximumRequestBytes = 32 * 1024 * 1024;
const maximumAnswerBytes = 8 * 1024 * 1024;
/** A streamed answer is passed straight on, so its size is a transfer bound, not memory. */
const maximumStreamBytes = 64 * 1024 * 1024;
/** A local model answers in its own time. This is long enough to let it think. */
const upstreamTimeoutMs = 180_000;
/** The longest one request to the door may take, so a call that is out with its upstream still gets its answer. */
const doorRequestTimeoutMs = upstreamTimeoutMs + 20_000;
/** While a stream is still arriving the call has not hung. This is the quiet time allowed. */
const streamIdleMs = 120_000;
/** How often a call in flight looks again at whether it still has authority. */
const grantWatchMs = 250;
/** A read from the credential store that takes longer than this is a read that has stalled. */
const credentialReadMs = 10_000;
/** Claude Code validates this name locally before it ever calls a gateway. */
const claudeLocalModelAlias = "claude-sonnet-4-6";
const affinityPattern = /^[A-Za-z0-9._~-]{1,128}$/;

const headers = {
  "content-type": "application/json",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

/** Connect's own refusal; `send` writes it in the error shape of the dialect the agent spoke. */
class OwnFailure {
  constructor(readonly error: { readonly message: string; readonly type: string }) {}
}

/** The dialect a request path speaks: Gemini under /v1beta/, Anthropic Messages at /v1/messages, OpenAI otherwise. */
const spokeOn = (url: string | undefined): "openai" | "messages" | "gemini" => {
  const path = (url ?? "/").split("?")[0]!;
  return path.startsWith("/v1beta/") ? "gemini" : path === "/v1/messages" || path === "/v1/messages/count_tokens" ? "messages" : "openai";
};

const send = (response: ServerResponse, status: number, value: unknown, extra: Readonly<Record<string, string>> = {}): void => {
  const body = JSON.stringify(value instanceof OwnFailure ? providerFailure(spokeOn(response.req?.url), status, value.error, undefined) : value);
  response.writeHead(status, { ...headers, ...extra, "content-length": Buffer.byteLength(body) });
  response.end(body);
};

const sendRaw = (response: ServerResponse, status: number, body: string): void => {
  response.writeHead(status, { ...headers, "content-length": Buffer.byteLength(body) });
  response.end(body);
};

const sendArtifact = (response: ServerResponse, artifacts: ArtifactStore | undefined, artifactId: string, sha256: string, size: number): void => {
  const stored = artifacts?.read(artifactId);
  if (stored === undefined || stored.sha256 !== sha256 || stored.bytes.byteLength !== size) {
    send(response, 503, failure("Connect could not replay the model result.", "result_unavailable"));
    return;
  }
  response.writeHead(200, { ...headers, "content-type": stored.mediaType, "content-length": stored.bytes.byteLength });
  response.end(stored.bytes);
};

const failure = (message: string, type: string): OwnFailure => new OwnFailure({ message, type });
// Harnesses retry a 403, 404 and most other 4xx but stop at a 400, so a final refusal the owner must fix answers 400.
const refuse = (response: ServerResponse, message: string, type: string): void => send(response, 400, failure(message, type));

const anthropicErrorTypes: Readonly<Record<number, string>> = { 400: "invalid_request_error", 401: "authentication_error", 402: "billing_error", 403: "permission_error", 404: "not_found_error", 409: "conflict_error", 413: "request_too_large", 429: "rate_limit_error", 500: "api_error", 504: "timeout_error", 529: "overloaded_error" };
const geminiErrorStatuses: Readonly<Record<number, string>> = { 400: "INVALID_ARGUMENT", 401: "UNAUTHENTICATED", 403: "PERMISSION_DENIED", 404: "NOT_FOUND", 409: "ABORTED", 429: "RESOURCE_EXHAUSTED", 500: "INTERNAL", 503: "UNAVAILABLE", 504: "DEADLINE_EXCEEDED" };

/** A provider's refusal in the error shape of the dialect the agent spoke, as each provider documents it. */
const providerFailure = (spoke: "openai" | "messages" | "gemini", status: number, said: { readonly message: string; readonly type: string; readonly code?: string }, retryAfterMs: number | undefined): object =>
  spoke === "messages"
    ? { type: "error", error: { type: anthropicErrorTypes[status] ?? (status >= 500 ? "api_error" : "invalid_request_error"), message: said.message } }
    : spoke === "gemini"
      ? { error: { code: status, message: said.message, status: geminiErrorStatuses[status] ?? (status >= 500 ? "INTERNAL" : "FAILED_PRECONDITION") } }
      : { error: { message: said.message, type: said.type, ...(said.code === undefined ? {} : { code: said.code }), ...(retryAfterMs === undefined ? {} : { retry_after_ms: retryAfterMs }) } };

/** A refusal this endpoint decided on, with the words the agent is given. */
class EndpointRefusal extends Error {
  constructor(readonly status: number, readonly plain: string, readonly kind: string, readonly dispatch: OutboundDispatchState = "possibly_sent") {
    super(plain);
  }
}

const passShape = /^[A-Za-z0-9_-]{43}$/;

/**
 * The pass this request carried, in whichever header its dialect uses.
 *
 * An Anthropic client sends its key as `x-api-key`, a Gemini client as
 * `x-goog-api-key`, an OpenAI client as
 * `Authorization: Bearer`, and Claude Code sends both. Two different values is
 * not a client Connect can read: it would have to guess which one the caller
 * meant, so it reads neither. A named harness token (ect_) and a model
 * delegation (ecd_) come only as `Authorization: Bearer`.
 */
const bearer = (request: IncomingMessage): string | undefined => {
  const header = request.headers.authorization;
  const authorization = typeof header === "string" && /^Bearer (?:ect_|ecd_)?[A-Za-z0-9_-]{43}$/.test(header) ? header.slice(7) : undefined;
  const keys = [request.headers["x-api-key"], request.headers["x-goog-api-key"]].filter((key): key is string => typeof key === "string" && passShape.test(key));
  const presented = authorization === undefined ? keys : [authorization, ...keys];
  return presented.every((key) => key === presented[0]) ? presented[0] : undefined;
};

/**
 * The request bytes this daemon holds at one moment, across every request.
 *
 * A body is held from its first byte until its answer ends, because the parsed
 * request lives for the whole call. The bound is memory, not a count: many
 * small calls run side by side, and only a body that would pass this budget
 * is refused, with a hint to ask again.
 *
 * Measured on Node 24 with 1 MiB and 30 MiB bodies, each held byte costs about
 * 2 bytes of V8 heap and 4 to 5 bytes of resident memory. An eighth of the heap
 * limit keeps a full budget under a third of the heap, so the daemon cannot run
 * out of heap from bodies, and the bound follows the machine's memory.
 */
const bodyBudgetBytes = Math.floor(getHeapStatistics().heap_size_limit / 8);
let heldBodyBytes = 0;

const readBytes = (request: IncomingMessage, response: ServerResponse, maximumBytes = 1024 * 1024): Promise<Buffer> => new Promise((resolve, reject) => {
  const chunks: Buffer[] = [];
  let read = 0;
  let refused = false;
  const release = (): void => { heldBodyBytes -= read; read = 0; chunks.length = 0; };
  const refuse = (refusal: EndpointRefusal): void => { refused = true; release(); request.resume(); reject(refusal); };
  if (response.closed) { reject(new Error("the caller went away")); return; }
  response.once("close", () => { refused = true; release(); });
  request.on("data", (chunk: Buffer) => {
    // Counted as it arrives. Measuring the whole body again for every piece
    // would let a caller who sends one byte at a time spend this daemon's time
    // in proportion to the square of what they sent.
    if (refused) return;
    if (read + chunk.byteLength > maximumBytes) { refuse(new EndpointRefusal(413, `Connect accepts requests up to ${maximumBytes / (1024 * 1024)} MiB.`, "invalid_request")); return; }
    if (heldBodyBytes + chunk.byteLength > bodyBudgetBytes) { refuse(new EndpointRefusal(503, "Connect is holding as much as it can. Ask again in a moment.", "too_many_calls")); return; }
    read += chunk.byteLength;
    heldBodyBytes += chunk.byteLength;
    chunks.push(chunk);
  });
  request.on("end", () => {
    if (refused) return;
    resolve(Buffer.concat(chunks));
    chunks.length = 0;
  });
  request.on("error", reject);
});

// Read once, at the end, and only if it is text. Decoding as it arrives
// would put a replacement character where a malformed byte was, and Connect
// would send the upstream a request the agent never wrote.
const readBody = async (request: IncomingMessage, response: ServerResponse, maximumBytes?: number): Promise<string> => {
  const bytes = await readBytes(request, response, maximumBytes);
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { throw new Error("the request was not valid text"); }
};

/** The wait a caller is told when the body budget is full. */
const retryLater = (status: number): Readonly<Record<string, string>> => status === 503 ? { "retry-after": "1" } : {};

/**
 * Refuses work that outlives the time it was given.
 *
 * A call holds its socket and its request body for as long as the work inside
 * it runs. Anything that can hang, including a read from the credential store,
 * must therefore have an end, or one stalled call would hold them for the life
 * of the daemon.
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
  const gone = (): void => { response.off("drain", ready); reject(new Error("the harness stopped reading")); };
  response.once("drain", ready);
  response.once("close", gone);
});

/**
 * The calls an agent may make, and where each one goes upstream.
 *
 * These are the same conversation in different clothes: one agent asks for a
 * chat completion, one asks for a response, one asks for a message. Connect
 * carries any of them to the endpoint the owner approved and does not rewrite
 * what is inside.
 */
const relayedPaths: Readonly<Record<string, string>> = {
  "/v1/chat/completions": "/chat/completions",
  "/chat/completions": "/chat/completions",
  "/v1/responses": "/responses",
  "/responses": "/responses",
  "/v1/responses/compact": "/responses/compact",
  "/responses/compact": "/responses/compact",
  "/v1/messages": "/messages",
  "/messages": "/messages",
  "/v1/messages/count_tokens": "/messages/count_tokens",
  "/messages/count_tokens": "/messages/count_tokens",
  "/v1/completions": "/completions",
  "/v1/images/generations": "/images/generations",
  "/v1/images/edits": "/images/edits",
  "/v1/embeddings": "/embeddings",
  "/v1/audio/speech": "/audio/speech",
  "/v1/audio/transcriptions": "/audio/transcriptions",
  "/v1beta/interactions": "/interactions",
  "/v1/realtime": "/realtime",
  "/v1/realtime/client_secrets": "/realtime/client_secrets",
};

/** Counting or compacting context is not a model answer a canary may claim. */
const countsTokensOnly = (path: string): boolean => path === "/v1/messages/count_tokens" || path === "/v1/responses/compact" || geminiNativeCall(path)?.method === "countTokens";

/** One call an agent asked for, as it goes upstream. */
interface UpstreamCallV1 {
  readonly linkedContext?: boolean;
  readonly connection: ModelConnectionRow;
  /** The endpoint path the attached agent requested, before dialect mapping. */
  readonly requestPath: string;
  /** The upstream path, already mapped from the path the agent asked for. */
  readonly path: string;
  /** The query the agent wrote, carried whole or not at all. */
  readonly search: string;
  readonly body: string;
  /** A form upload, sent in place of the body. */
  readonly form?: { readonly type: string; readonly bytes: Buffer };
  /** The named headers of the agent's own request that go with it. */
  readonly carried: Readonly<Record<string, string>>;
  /** True when the owner's key goes as `x-api-key` rather than `Authorization`. */
  readonly anthropic: boolean;
  /** The conversation this call belongs to, named to subscription upstreams so their caches stay warm. */
  readonly session?: ModelSessionV1;
  /** A Realtime session: the upstream websocket is handed here once it opens, and its summary is the answer. */
  readonly socket?: RealtimeBridgeV1;
  /** A read, cancel or delete of something the provider keeps, sent with this method and no body. */
  readonly method?: "GET" | "POST" | "DELETE";
}

/** Joins a harness's Realtime websocket to the upstream's, and resolves with the session's summed usage as JSON when either side ends. */
interface RealtimeBridgeV1 {
  open(upstream: import("node:stream").Duplex, head: Buffer, secret: string | undefined, stop: AbortSignal): Promise<string>;
}

/** Where an arriving answer is written as it arrives. */
interface Relay {
  head(status: number, contentType: string | undefined, providerRequestId?: string): void;
  /** False when the agent's connection cannot take more for now. */
  chunk(bytes: Buffer): boolean;
  drain(): Promise<void>;
  /** A dialect rewriter may finish before the upstream closes its socket. */
  done?(): boolean;
}

interface RelayAnswer {
  status?: number;
  outputStarted: boolean;
  completed: boolean;
  body?: Buffer;
  providerRequestId?: string;
  usage?: ModelUsageV1;
  retryAfterMs?: number;
  /** The event that ended the stream as failed, when one did. */
  failure?: WireObject;
}

const invocationOutcomeClass = (outcome: InvocationOutcomeV1): string => outcome.status === "completed"
  ? "completed"
  : outcome.status === "continuation"
    ? `continuation_${outcome.continuationKind}`
    : outcome.status === "effect_unknown"
      ? `effect_unknown_${outcome.reason}`
      : `failed_${outcome.reason}`;

export {
  invocationOutcomeClass,
  EndpointRefusal,
  asks,
  toolNamed,
  refuses,
  toolPath,
  maximumRequestBytes,
  maximumAnswerBytes,
  maximumStreamBytes,
  upstreamTimeoutMs,
  doorRequestTimeoutMs,
  streamIdleMs,
  grantWatchMs,
  credentialReadMs,
  claudeLocalModelAlias,
  affinityPattern,
  headers,
  send,
  sendRaw,
  sendArtifact,
  failure,
  refuse,
  providerFailure,
  spokeOn,
  bearer,
  readBody,
  readBytes,
  retryLater,
  beforeDeadline,
  waitForRoom,
  relayedPaths,
  countsTokensOnly,
};
export type { AuthenticatedPrincipal, UpstreamCallV1, RealtimeBridgeV1, Relay, RelayAnswer };
