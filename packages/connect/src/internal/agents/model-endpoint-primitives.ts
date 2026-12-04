import { type IncomingMessage, type ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import type { CredentialStore } from "../credentials/os-credential-store.js";
import type { OAuthOperations } from "../credentials/oauth-operations.js";
import { type ModelConnectionRow } from "../persistence/model-connection-store.js";
import { geminiNativeCall } from "./gemini-native.js";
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
  | { readonly kind: "grant"; readonly agentId: string | undefined; readonly budgetMs: number; readonly isCurrent: () => boolean }
  | { readonly kind: "token"; readonly agentId: string; readonly tokenId: string; readonly budgetMs: number; readonly isCurrent: () => boolean };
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
/** While a stream is still arriving the call has not hung. This is the quiet time allowed. */
const streamIdleMs = 120_000;
/** How often a call in flight looks again at whether it still has authority. */
const grantWatchMs = 250;
/**
 * How many model calls Connect carries at once.
 *
 * One pass may start any number of calls, and each held call holds a socket to
 * the upstream and memory here. A bound means a careless or hostile agent
 * slows itself down rather than the daemon.
 */
// Measured with 64 slow streamed calls at once: each added about 1 MiB and none failed, but past 32 the p99 SQLite write wait rose from 13 ms to 56 ms.
const maximumCallsAtOnce = 32;
/**
 * How many requests this endpoint reads at once.
 *
 * A request is counted before its body is read, because a model request may
 * be 32 MiB and the cost of holding it starts long before the call it asks for
 * is admitted. A call holds its count until its answer ends, so the bodies
 * being read keep 32 places beside the calls being carried.
 */
const maximumRequestsAtOnce = maximumCallsAtOnce + 32;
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

const send = (response: ServerResponse, status: number, value: unknown, extra: Readonly<Record<string, string>> = {}): void => {
  const body = JSON.stringify(value);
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

const failure = (message: string, type: string): { error: { message: string; type: string } } => ({ error: { message, type } });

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
 * meant, so it reads neither. A named harness token (ect_) comes only as
 * `Authorization: Bearer`.
 */
const bearer = (request: IncomingMessage): string | undefined => {
  const header = request.headers.authorization;
  const authorization = typeof header === "string" && /^Bearer (?:ect_)?[A-Za-z0-9_-]{43}$/.test(header) ? header.slice(7) : undefined;
  const keys = [request.headers["x-api-key"], request.headers["x-goog-api-key"]].filter((key): key is string => typeof key === "string" && passShape.test(key));
  const presented = authorization === undefined ? keys : [authorization, ...keys];
  return presented.every((key) => key === presented[0]) ? presented[0] : undefined;
};

const readBody = (request: IncomingMessage, maximumBytes = 1024 * 1024): Promise<string> => new Promise((resolve, reject) => {
  const chunks: Buffer[] = [];
  let read = 0;
  let refused = false;
  request.on("data", (chunk: Buffer) => {
    // Counted as it arrives. Measuring the whole body again for every piece
    // would let a caller who sends one byte at a time spend this daemon's time
    // in proportion to the square of what they sent.
    if (refused) return;
    read += chunk.byteLength;
    if (read > maximumBytes) { refused = true; request.resume(); reject(new EndpointRefusal(413, `Connect accepts requests up to ${maximumBytes / (1024 * 1024)} MiB.`, "invalid_request")); return; }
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
};

/** Counting or compacting context is not a model answer a canary may claim. */
const countsTokensOnly = (path: string): boolean => path === "/v1/messages/count_tokens" || path === "/v1/responses/compact" || geminiNativeCall(path)?.method === "countTokens";

/** One call an agent asked for, as it goes upstream. */
interface UpstreamCallV1 {
  readonly connection: ModelConnectionRow;
  /** The endpoint path the attached agent requested, before dialect mapping. */
  readonly requestPath: string;
  /** The upstream path, already mapped from the path the agent asked for. */
  readonly path: string;
  /** The query the agent wrote, carried whole or not at all. */
  readonly search: string;
  readonly body: string;
  /** The named headers of the agent's own request that go with it. */
  readonly carried: Readonly<Record<string, string>>;
  /** True when the owner's key goes as `x-api-key` rather than `Authorization`. */
  readonly anthropic: boolean;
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
  streamIdleMs,
  grantWatchMs,
  maximumCallsAtOnce,
  maximumRequestsAtOnce,
  credentialReadMs,
  claudeLocalModelAlias,
  affinityPattern,
  headers,
  send,
  sendRaw,
  sendArtifact,
  failure,
  bearer,
  readBody,
  beforeDeadline,
  waitForRoom,
  relayedPaths,
  countsTokensOnly,
};
export type { AuthenticatedPrincipal, UpstreamCallV1, Relay, RelayAnswer };
