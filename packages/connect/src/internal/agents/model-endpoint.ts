import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fsyncSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { CredentialStore } from "../credentials/os-credential-store.js";
import { readConnectionCredential } from "../credentials/connection-secret.js";
import { isOAuthAccountLabel } from "../credentials/oauth-audience.js";
import type { OAuthOperations } from "../credentials/oauth-operations.js";
import { listCatalogueModels, listModelConnections, type ModelConnectionRow } from "../persistence/model-connection-store.js";
import { listCurrentModelRoutes, readDefaultModelRoute } from "../persistence/model-route-store.js";
import { listToolConnections } from "../persistence/tool-connection-store.js";
import { findLiveAttachment, liveAttachments } from "../persistence/attachment-store.js";
import { resolveCurrentAttachmentCredential } from "./attachment-credentials.js";
import { mayCarryCredential, OutboundTransportError, sendOutbound, type OutboundDispatchState, type OutboundRequest } from "../upstream/http-request.js";
import type { Catalogue } from "../../catalogue/index.js";
import type { ArtifactStore } from "../artifacts/local-owner.js";
import { deliverArtifact, issueArtifactTicket, redeemArtifactTicket } from "./artifact-delivery.js";
import { allowedContentType, carriesSecret, createStreamGuard } from "./egress-guard.js";
import type { EndpointWitness } from "./canary-witness.js";
import { answerMcpMessage, mcpProtocolVersion, type McpAnswer } from "./mcp-resource.js";
import { chatRequestToResponses, chatToMessage, chatToMessages, chatToResponse, chatToResponses, completedCodexResponse, createResponsesToChatCompletionsStreamRewriter, hasAdditionalTools, hasResponsesTerminal, lowerOllamaAdditionalTools, messagesToChat, needsChatCompatibility, responsesToChat, responsesToChatCompletions, type ModelConversionState, type ModelStreamRewriter } from "./opencode-responses-compat.js";
import { isWireArray, isWireNumber, isWireObject, isWireText, parseWireObject, parseWireValue, type WireObject, type WireValue } from "./wire-value.js";
import { createOllamaAdditionalToolsStreamRewriter } from "./ollama-additional-tools.js";
import { createModelStreamRefusalWatch } from "./model-stream-refusal-watch.js";
import { createIncrementalModelEventParser, normalizeModelRequest } from "./model-contract.js";
import { grantLifetimeMs, type GrantRegister } from "./grants.js";
import { claudeOAuthIdentity, codexUserAgent } from "../upstream/model-probe.js";
import { createMcpOAuthIssuer } from "./mcp-oauth.js";
import { canonicalJson } from "../canonical-json.js";
import { ModelDispatchabilityError, ModelInvocationConflictError, type ModelDeliveryOwnerV1, type ModelOutputObserverV1, type ModelPhysicalResultV1, type ModelUsageV1, type ProviderNoEffectEvidenceV1 } from "../../catalogue/model-delivery.js";
import { currentModelAttempt } from "../persistence/invocation-store.js";

type AuthenticatedPrincipal =
  | { readonly kind: "attachment"; readonly agentId: string; readonly attachmentId: string; readonly generation: number; readonly budgetMs: number; readonly isCurrent: () => boolean }
  | { readonly kind: "grant"; readonly agentId: string | undefined; readonly budgetMs: number; readonly isCurrent: () => boolean };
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

/**
 * Whether an answer that arrived whole says the model refused.
 *
 * An upstream may report a failure under a 200, and both dialects report it the
 * same way: a body whose top level is an error. A canary counts an answer the
 * agent received, so a refusal dressed as success counts as nothing.
 */
const bodyRefuses = (body: string): boolean => {
  try { return refuses(JSON.parse(body) as unknown); } catch {
    // The OpenCode compatibility seam intentionally buffers chat-completions
    // SSE so it can translate it to the caller's dialect. A 200 error event
    // is still a refusal, just like one observed while relaying a native
    // stream; do not let it satisfy an attachment canary.
    const watch = createModelStreamRefusalWatch();
    watch.read(Buffer.from(body));
    watch.finish();
    return watch.refused();
  }
};

const providerErrorCode = (connection: ModelConnectionRow, path: string, body: string): ProviderNoEffectEvidenceV1 | undefined => {
  try {
    const value = parseWireObject(JSON.parse(body));
    if (value === undefined) return undefined;
    const error = isWireObject(value.error) ? value.error : undefined;
    const dialect = path === "/v1/messages" || path === "/messages" ? "anthropic_messages" : path === "/v1/responses" || path === "/responses" ? "openai_responses" : "openai_chat";
    // Provider is user-supplied metadata. Only the built-in cards with their
    // exact approved origin/profile establish the vocabulary needed to prove
    // a no-effect retry; compatible or custom origins remain non-retryable.
    const certified = connection.provider === "OpenAI" && connection.endpoint === "https://api.openai.com/v1" && connection.wireProfile === "openai_compatible" && connection.subscriptionProfile === "generic_oauth"
      ? "OpenAI"
      : connection.provider === "Claude" && connection.endpoint === "https://api.anthropic.com/v1" && (connection.subscriptionProfile === "claude_subscription" || connection.wireProfile === "anthropic_api")
        ? "Claude"
        : undefined;
    if (certified === undefined) return undefined;
    // OpenAI's retry vocabulary is error.code; Anthropic's is error.type.
    // Keep these provider/dialect pairs exact so a compatible endpoint cannot
    // smuggle an arbitrary field into the retry classifier.
    const code = certified === "Claude" && dialect === "anthropic_messages" ? error?.type : certified === "OpenAI" ? error?.code : undefined;
    if (!isWireText(code) || code.length === 0 || code.length > 64 || !/^[\x21-\x7e]+$/.test(code)) return undefined;
    return { schema: "ProviderNoEffectEvidenceV1", provider: certified, dialect, code, source: "structured_error_code" };
  } catch { return undefined; }
};

const providerRequestId = (headers: Readonly<Record<string, string>>): string | undefined => {
  const value = headers["x-request-id"] ?? headers["request-id"];
  return value !== undefined && value.length > 0 && value.length <= 256 && /^[\x21-\x7e]+$/.test(value) ? value : undefined;
};

const retryAfterMs = (headers: Readonly<Record<string, string>>): number | undefined => {
  const value = headers["retry-after"];
  if (value === undefined || !/^\d{1,4}$/.test(value)) return undefined;
  const seconds = Number(value);
  return Number.isSafeInteger(seconds) && seconds <= 3600 ? seconds * 1000 : undefined;
};

const usageFromValue = (value: WireObject | undefined): ModelUsageV1 | undefined => {
  const usage = value === undefined ? undefined : isWireObject(value.usage) ? value.usage : undefined;
  if (usage === undefined) return undefined;
  type MutableUsage = { -readonly [Key in keyof ModelUsageV1]: ModelUsageV1[Key] };
  const result: MutableUsage = {};
  const copy = (source: import("./wire-value.js").WireValue | undefined, target: "inputTokens" | "outputTokens" | "totalTokens" | "cacheReadTokens" | "cacheWriteTokens" | "costUsd"): void => { if (isWireNumber(source) && Number.isFinite(source) && source >= 0) result[target] = source; };
  copy(usage.input_tokens ?? usage.prompt_tokens, "inputTokens");
  copy(usage.output_tokens ?? usage.completion_tokens, "outputTokens");
  copy(usage.total_tokens, "totalTokens");
  copy(usage.cache_read_input_tokens ?? (isWireObject(usage.prompt_tokens_details) ? usage.prompt_tokens_details.cached_tokens : undefined), "cacheReadTokens");
  copy(usage.cache_creation_input_tokens, "cacheWriteTokens");
  copy(usage.cost_usd, "costUsd");
  return Object.keys(result).length === 0 ? undefined : result;
};

const usageFromEventValue = (value: WireObject | undefined): ModelUsageV1 | undefined => {
  if (value === undefined) return undefined;
  let usage = usageFromValue(value);
  if (isWireObject(value.response)) usage = mergeUsage(usage, usageFromEventValue(value.response));
  if (isWireObject(value.message)) usage = mergeUsage(usage, usageFromEventValue(value.message));
  return usage;
};

const mergeUsage = (prior: ModelUsageV1 | undefined, next: ModelUsageV1 | undefined): ModelUsageV1 | undefined => {
  if (prior === undefined) return next;
  if (next === undefined) return prior;
  const merged = { ...prior };
  if (next.inputTokens !== undefined) merged.inputTokens = next.inputTokens;
  if (next.outputTokens !== undefined) merged.outputTokens = next.outputTokens;
  if (next.totalTokens !== undefined) merged.totalTokens = next.totalTokens;
  if (next.cacheReadTokens !== undefined) merged.cacheReadTokens = next.cacheReadTokens;
  if (next.cacheWriteTokens !== undefined) merged.cacheWriteTokens = next.cacheWriteTokens;
  if (next.costUsd !== undefined) merged.costUsd = next.costUsd;
  return merged;
};

const usageFromBody = (body: string): ModelUsageV1 | undefined => {
  let latest: ModelUsageV1 | undefined;
  const inspect = (value: WireValue | undefined): void => {
    if (!isWireObject(value)) return;
    latest = mergeUsage(latest, usageFromEventValue(value));
    inspect(isWireObject(value.response) ? value.response : undefined);
    inspect(isWireObject(value.message) ? value.message : undefined);
  };
  try { inspect(parseWireValue(JSON.parse(body))); } catch { /* SSE or an incomplete JSON body; inspect data records below. */ }
  const parser = createIncrementalModelEventParser((event) => { if ((event.kind === "data" || event.kind === "terminal") && event.payload !== undefined) inspect(parseWireValue(event.payload)); });
  parser.push(Buffer.from(body, "utf8"));
  parser.finish();
  return latest;
};

/** The one tool address. An agent's configuration names this and nothing else. */
const toolPath = "/mcp";
const maximumRequestBytes = 1024 * 1024;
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
/** Claude Code validates this name locally before it ever calls a gateway. */
const claudeLocalModelAlias = "claude-sonnet-4-6";
const affinityPattern = /^[A-Za-z0-9._~-]{1,128}$/;

/**
 * A buffered chat-completions stream is complete only at its own terminal
 * marker. OpenCode-compatible upstreams may keep that HTTP socket alive after
 * `[DONE]`; waiting for close turns an already complete compatibility turn
 * into a later timeout.
 */
const hasChatCompletionTerminal = (body: string): boolean => /(?:^|\n)data:\s*\[DONE\][ \t]*(?:\n|$)/.test(body.replace(/\r\n/g, "\n"));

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

/** The named headers this request carried, and nothing besides. */
const carriedFrom = (request: IncomingMessage): Readonly<Record<string, string>> => {
  const named: Record<string, string> = {};
  for (const name of carriedHeaders) {
    const value = request.headers[name];
    if (typeof value === "string") named[name] = value;
  }
  return named;
};

const passShape = /^[A-Za-z0-9_-]{43}$/;

/**
 * The pass this request carried, in whichever header its dialect uses.
 *
 * An Anthropic client sends its key as `x-api-key`, an OpenAI client as
 * `Authorization: Bearer`, and Claude Code sends both. Two different values is
 * not a client Connect can read: it would have to guess which one the caller
 * meant, so it reads neither.
 */
const bearer = (request: IncomingMessage): string | undefined => {
  const header = request.headers.authorization;
  const authorization = typeof header === "string" && /^Bearer [A-Za-z0-9_-]{43}$/.test(header) ? header.slice(7) : undefined;
  const key = request.headers["x-api-key"];
  const apiKey = typeof key === "string" && passShape.test(key) ? key : undefined;
  if (authorization !== undefined && apiKey !== undefined) return authorization === apiKey ? authorization : undefined;
  return authorization ?? apiKey;
};

const readBody = (request: IncomingMessage): Promise<string> => new Promise((resolve, reject) => {
  const chunks: Buffer[] = [];
  let read = 0;
  let refused = false;
  request.on("data", (chunk: Buffer) => {
    // Counted as it arrives. Measuring the whole body again for every piece
    // would let a caller who sends one byte at a time spend this daemon's time
    // in proportion to the square of what they sent.
    if (refused) return;
    read += chunk.byteLength;
    if (read > maximumRequestBytes) { refused = true; request.resume(); reject(new EndpointRefusal(413, "Connect accepts model requests up to 1 MiB.", "invalid_request")); return; }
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

/**
 * The upstream call address. The endpoint the owner approved is never
 * rewritten, only extended.
 *
 * The query is the agent's own: Claude Code names the parts of the API it wants
 * in one, and dropping it would send the upstream a call the agent did not
 * write.
 */
const upstreamUrl = (endpoint: string, path: string, search: string): string => `${endpoint.replace(/\/+$/, "")}${path}${search}`;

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
};

/**
 * OpenCode's compatible endpoint speaks Chat Completions, while current Codex
 * speaks Responses. Direct OpenAI can also serve Claude Code's Messages route
 * through that same target dialect. These are explicit provider seams; other
 * providers retain their approved wire bytes unchanged.
 */

/**
 * Whether a call is written in the Anthropic dialect.
 *
 * The path the agent chose says which dialect it speaks, and the dialect
 * decides how the owner's key is carried: Anthropic reads a key from
 * `x-api-key`, everything else from `Authorization`. Connect does not translate
 * between the two. An upstream that speaks neither says so itself, and the
 * agent is told what it said.
 */
const anthropicDialect = (path: string): boolean => path === "/v1/messages" || path === "/v1/messages/count_tokens";
const supportsConnectionDialect = (connection: ModelConnectionRow, path: string): boolean =>
  (connection.wireProfile !== "anthropic_api" && connection.subscriptionProfile !== "claude_subscription") || anthropicDialect(path);
type SubscriptionKind = "codex" | "claude";
const subscriptionKind = (connection: ModelConnectionRow): SubscriptionKind | undefined => connection.subscriptionProfile === "codex_subscription" ? "codex" : connection.subscriptionProfile === "claude_subscription" ? "claude" : undefined;

/**
 * Codex's subscription Responses endpoint is stricter than its OpenAI-shaped
 * clients. Keep this seam local to that credential profile: ordinary API-key
 * and other provider requests retain the exact wire object their caller sent.
 */
const codexResponsesUnsupportedFields = [
  "max_output_tokens",
  "max_completion_tokens",
  "temperature",
  "top_p",
  "truncation",
  "prompt_cache_options",
  "context_management",
  "user",
] as const;

const hasModelTools = (value: WireObject): boolean =>
  isWireArray(value.tools) && value.tools.length > 0
  || isWireArray(value.input) && value.input.some((item) => isWireObject(item) && item.type === "additional_tools" && isWireArray(item.tools) && item.tools.length > 0);

const normalizeCodexSubscriptionRequest = (asked: WireObject): WireObject => {
  const normalized = { ...asked };
  for (const field of codexResponsesUnsupportedFields) delete normalized[field];
  if (normalized.service_tier !== "priority") delete normalized.service_tier;
  if (normalized.instructions === undefined || normalized.instructions === null) normalized.instructions = "";
  if (isWireText(normalized.input)) {
    normalized.input = [{ type: "message", role: "user", content: [{ type: "input_text", text: normalized.input }] }];
  } else if (isWireArray(normalized.input)) {
    normalized.input = normalized.input.map((item) => isWireObject(item) && item.role === "system" ? { ...item, role: "developer" } : item);
  }
  normalized.stream = true;
  normalized.store = false;
  if (hasModelTools(normalized)) normalized.parallel_tool_calls = true;
  else delete normalized.parallel_tool_calls;
  normalized.include = ["reasoning.encrypted_content"];
  return normalized;
};

/**
 * The headers an agent may have carried upstream, by name.
 *
 * Anthropic refuses a call with no version, and an agent names the parts of the
 * API it expects. Both belong to the request the agent wrote. Nothing else the
 * agent sent is passed on: a header Connect does not know the meaning of is a
 * header it cannot say is safe to repeat to the upstream.
 */
const carriedHeaders = ["anthropic-version", "anthropic-beta", "x-client-request-id"] as const;

/** Counting or compacting context is not a model answer a canary may claim. */
const countsTokensOnly = (path: string): boolean => path === "/v1/messages/count_tokens" || path === "/v1/responses/compact";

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
  contentType?: string;
  providerRequestId?: string;
  usage?: ModelUsageV1;
  retryAfterMs?: number;
}

/**
 * What the file holding the served address had to say.
 *
 * A missing record and an unreadable one are not the same answer. Nothing was
 * ever written means no agent can be holding an address from this daemon. A
 * record this daemon cannot read means an agent may well be holding one, and
 * this daemon cannot say it is the address it is now serving on.
 */
type AddressRecord =
  | { readonly kind: "none" }
  | { readonly kind: "lost" }
  | { readonly kind: "port"; readonly port: number };

/** A record is a port number in a line of text. Anything larger is not one. */
const addressRecordLimit = 4096;

/** The port this daemon served on last, when one was written and is usable. */
const rememberedPort = (file: string | undefined): AddressRecord => {
  if (file === undefined) return { kind: "none" };
  let handle: number;
  try {
    // Opened without following a link and without waiting. The only file this
    // daemon reads here is the file it wrote itself. A link put in its place
    // names somewhere else, and a pipe put there would hold this start open for
    // as long as nobody writes to it, which is to say for as long as it is left.
    handle = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    // Not there at all is the one case where nothing was kept, so nothing was
    // lost. Every other refusal is a record this daemon cannot read.
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "none" } : { kind: "lost" };
  }
  try {
    const held = fstatSync(handle);
    // Read only after it is known to be a plain file of a few bytes, so a pipe
    // that never ends or a large file cannot be read into memory here.
    if (!held.isFile() || held.size > addressRecordLimit) return { kind: "lost" };
    const port = (JSON.parse(readFileSync(handle, "utf8")) as { readonly port?: unknown }).port;
    // Below 1024 needs privilege this daemon does not have and must never ask
    // for, so such a number is not a record this daemon can have written.
    return typeof port === "number" && Number.isInteger(port) && port >= 1024 && port <= 65_535
      ? { kind: "port", port }
      : { kind: "lost" };
  } catch { return { kind: "lost" }; }
  finally { closeSync(handle); }
};

/**
 * Writes the served address whole or not at all.
 *
 * A half written file would read back as a lost address, which would send the
 * next start to a new port and break every attached agent. The rename is the
 * commit. A failure is thrown, never swallowed: the caller decides what to do
 * about an address it cannot write down, and it does not carry on serving on
 * one no later start will ask for.
 */
const rememberPort = (file: string | undefined, port: number): void => {
  if (file === undefined) return;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // A name nobody else can guess, made only if it is not already there, so a
  // file laid in the way beforehand is neither written through nor followed.
  const beside = `${file}.tmp-${randomBytes(12).toString("hex")}`;
  try {
    // Flushed before the rename, so a machine that stops right after it does
    // not come back to a name that points at nothing.
    writeFileSync(beside, `${JSON.stringify({ port })}\n`, { mode: 0o600, flag: "wx", flush: true });
    renameSync(beside, file);
    // The new name is flushed as well. Without this a machine that stops right
    // after the rename can come back to the contents but not the name, which
    // reads as a lost address and sends the next start to a new port. That is
    // the very outcome this file exists to prevent.
    //
    // A flush that fails is raised, not swallowed. Reporting a name written
    // down when it may not be is the failure this whole function is here to
    // avoid, and the caller gives the socket back rather than serve on an
    // address no later start may ask for. This is ordinary filesystem crash
    // consistency: it does not promise anything about a drive's own cache.
    const folder = openSync(dirname(file), "r");
    try { fsyncSync(folder); } finally { closeSync(folder); }
  } catch (error) {
    // Sweeping up may itself be refused, in the very case that brought us here.
    // The failure to report is the one the caller asked about, not this one.
    try { rmSync(beside, { force: true }); } catch { throw error; }
    throw error;
  }
};

/**
 * Takes one address, and says whether it could be had.
 *
 * A port another program holds is an answer, not a failure: the caller then
 * takes a free one. Anything else is thrown, because a daemon that cannot bind
 * loopback at all must not carry on as though it had.
 */
const bindLoopback = async (server: Server, port: number): Promise<boolean> =>
  await new Promise<boolean>((resolve, reject) => {
    const refused = (error: NodeJS.ErrnoException): void => {
      server.off("listening", ready);
      if (error.code === "EADDRINUSE" || error.code === "EACCES") resolve(false);
      else reject(error);
    };
    const ready = (): void => { server.off("error", refused); resolve(true); };
    server.once("error", refused);
    server.once("listening", ready);
    server.listen(port, "127.0.0.1");
  });

export const startModelEndpoint = async ({ database, credentials, oauth, grants, catalogue, modelDelivery, artifacts, witness, addressFile, isAgentCurrent }: ModelEndpointOptions): Promise<ModelEndpoint> => {
  /**
   * The owner's own name for each tool source.
   *
   * Read at the moment it is needed, never held, because the owner may connect
   * or end a source between one message and the next, and a held copy would
   * name a source that is gone or miss one that is there.
   */
  const sourceNames = (): ReadonlyMap<string, string> => new Map(listToolConnections(database).map((row) => [row.connectionId, row.label]));

  let origin = "";
  let carrying = 0;
  let reading = 0;
  const mcpOAuth = createMcpOAuthIssuer(database, credentials, () => origin);

  /** The settled connection that serves this model, and the model's own name. */
  const forward = async (call: UpstreamCallV1, token: string | undefined, principal: AuthenticatedPrincipal, stop: AbortController, relay?: Relay, bufferedSse = false, assertDispatchable?: () => void): Promise<{ status: number; headers: Readonly<Record<string, string>>; body: string }> => {
    const connection = call.connection;
    if (!supportsConnectionDialect(connection, call.requestPath)) {
      throw new EndpointRefusal(400, "This model connection does not support the requested model dialect.", "unsupported_model_dialect", "not_sent");
    }
    // The pass is read again here, immediately before the owner's key is. A
    // pass that was live when the request arrived may have ended while the
    // request was still being sent, and the key must not be spent on an
    // authority that has already run out.
    const lease = principal.budgetMs;
    if (!principal.isCurrent()) throw new EndpointRefusal(401, "This attachment is no longer current.", "invalid_grant", "not_sent");
    if (lease <= 0) throw new EndpointRefusal(401, "This request's Connect grant ended before the call went out.", "invalid_grant", "not_sent");
    const stale = new EndpointRefusal(401, "This request's Connect grant ended before the call went out.", "invalid_grant", "not_sent");
    // A locally stalled credential read is not a lapsed agent grant. Keeping
    // those failures distinct means the user is not sent to reattach or sign
    // in when the macOS credential store is the thing that needs attention.
    const credentialUnavailable = new EndpointRefusal(503, "Connect could not read this model's credential in time.", "credential_unavailable", "not_sent");
    const subscriptionUnavailable = new EndpointRefusal(503, "Connect could not refresh this model subscription in time.", "subscription_unavailable", "not_sent");
    if (isOAuthAccountLabel(connection.accountLabel) && connection.credentialLocator !== undefined) {
      if (oauth === undefined) throw new EndpointRefusal(502, "This model subscription cannot be maintained in this Connect runtime, so Connect did not call it.", "subscription_unavailable", "not_sent");
      const maintained = await beforeDeadline(oauth.maintain({ connectionId: connection.connectionId, grantLocator: { kind: "oauth_grant", account: connection.credentialLocator } }), Math.min(credentialReadMs, lease), subscriptionUnavailable);
      if (maintained.status === "unavailable") throw new EndpointRefusal(401, "This model subscription needs you to sign in again before Connect can call it.", "subscription_unavailable", "not_sent");
    }
    const credential = await beforeDeadline(readConnectionCredential(credentials, connection), Math.min(credentialReadMs, lease), credentialUnavailable);
    const secret = credential.secret;
    // Reading the key took time out of the same pass. What is left of it now,
    // not what was left before, is what this call may have.
    const left = principal.kind === "grant" ? grants.remainingMs(token) : principal.budgetMs;
    if (!principal.isCurrent()) throw stale;
    if (left <= 0) throw stale;
    // A key only travels where nothing in between can read it or answer in the
    // upstream's name. On this machine that is loopback; anywhere else it is
    // HTTPS, or the call does not go.
    if (secret !== undefined && !mayCarryCredential(connection.endpoint)) {
      throw new EndpointRefusal(502, "This model address cannot carry your key safely, so Connect did not call it.", "insecure_endpoint", "not_sent");
    }
    // Nothing the upstream says reaches the agent unread. An upstream that
    // echoes the request it received would hand the owner's key straight back
    // through the one place built to keep it.
    const guard = createStreamGuard(secret);
    let fault: string | undefined;
    let streamed = false;
    let upstreamStatus = 0;
    let outboundStarted: OutboundDispatchState = "not_sent";
    let answer;
    // A pass can be given back before it runs out, and an upstream that has
    // gone quiet gives Connect nothing to notice that on. So the pass is read
    // on a clock of its own for as long as the call is out, and a call whose
    // authority has gone ends then, not when the next byte happens to arrive.
    const watch = setInterval(() => { if (!principal.isCurrent() || (principal.kind === "grant" ? grants.remainingMs(token) : principal.budgetMs) <= 0) { fault = "grant"; stop.abort(); } }, grantWatchMs);
    watch.unref();
    try {
      const outboundBase = {
        url: upstreamUrl(connection.endpoint, call.path, call.search),
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: relay === undefined && !bufferedSse ? "application/json" : "text/event-stream",
          // The agent's own named headers go first, so nothing it sends can
          // stand in place of the credential Connect adds.
          ...call.carried,
          ...(secret === undefined ? {} : call.anthropic || connection.wireProfile === "anthropic_api" ? subscriptionKind(connection) === "claude" ? { authorization: `Bearer ${secret}`, "anthropic-version": "2023-06-01", "anthropic-beta": "oauth-2025-04-20,extended-cache-ttl-2025-04-11", ...claudeOAuthIdentity, "x-claude-code-session-id": randomBytes(16).toString("hex"), "x-client-request-id": randomBytes(16).toString("hex") } : { "x-api-key": secret, "anthropic-version": "2023-06-01" } : { authorization: `Bearer ${secret}` }),
          ...(subscriptionKind(connection) === "codex" ? { ...(credential.accountId === undefined ? {} : { "chatgpt-account-id": credential.accountId }), originator: "codex-tui", "user-agent": codexUserAgent } : {}),
        },
        body: call.body,
        timeoutMs: relay === undefined ? upstreamTimeoutMs : streamIdleMs,
        // Authority bounds duration. No call outlives the pass that began it,
        // however much the upstream keeps sending.
        overallTimeoutMs: Math.max(1, Math.min(relay === undefined ? upstreamTimeoutMs : grantLifetimeMs, left)),
        maximumBytes: relay === undefined ? maximumAnswerBytes : maximumStreamBytes,
        stop: stop.signal,
        incremental: relay === undefined ? undefined : {
          head: (status, upstream) => {
            upstreamStatus = status;
            const requestId = providerRequestId(upstream);
            // Error responses are reported with their status and a generic
            // Connect-owned body. Their MIME is not part of the successful
            // model contract, so it must not decide whether their body is
            // passed through or cause the honest upstream status to be lost.
            if (status < 200 || status > 299) { relay.head(status, "application/json", requestId); return; }
            const type = allowedContentType(upstream["content-type"])
              ?? (upstream["content-type"] === undefined && connection.subscriptionProfile === "codex_subscription" && call.path === "/responses"
                ? "text/event-stream"
                : undefined);
            // Only these two forms are passed on, and only by name. A type the
            // upstream chooses is a type the upstream controls.
            if (type === undefined) {
              relay.head(status, undefined, requestId);
              console.error(JSON.stringify({
                event: "model_upstream_form_refused",
                profile: connection.subscriptionProfile ?? "api_key",
                requestPath: call.requestPath,
                upstreamPath: call.path,
                status,
                contentTypeState: upstream["content-type"] === undefined ? "missing" : "unsupported",
              }));
              fault = "form";
              stop.abort();
              return;
            }
            // An upstream may answer a request to stream with the whole answer
            // at once, and several do. That is a whole answer, not a stream cut
            // short, so the end marker is looked for only when a stream is what
            // arrived. An agent given a broken connection here simply asks
            // again, and again, and never gets an answer at all.
            streamed = type.startsWith("text/event-stream");
            relay.head(status, type, requestId);
          },
          chunk: (bytes) => {
            // The pass is read again with every piece that arrives. A stream
            // admitted on a live pass must not keep spending the owner's key
            // after that pass has gone: a launcher killed part way through an
            // answer ends its agent's authority at that moment, not five
            // minutes later.
            if (!principal.isCurrent() || (principal.kind === "grant" && grants.remainingMs(token) <= 0)) { fault = "grant"; stop.abort(); return true; }
            if (!guard.accepts(bytes)) { fault = "key"; stop.abort(); return true; }
            return relay === undefined ? true : relay.chunk(bytes);
          },
          drain: relay?.drain,
          // An upstream may hold a finished stream open. The answer is whole,
          // so nothing is gained by waiting for a close that may never come.
          // Responses must still deliver its terminal event and [DONE] trailer
          // to the agent before the upstream read is closed.
          done: () => upstreamStatus >= 200 && upstreamStatus <= 299 && (relay?.done?.() ?? guard.complete()),
        },
      } satisfies Omit<OutboundRequest, "complete">;
    const outbound: OutboundRequest = bufferedSse
        ? { ...outboundBase, complete: call.path === "/responses" ? hasResponsesTerminal : hasChatCompletionTerminal }
        : outboundBase;
      assertDispatchable?.();
      outboundStarted = "possibly_sent";
      answer = await sendOutbound(outbound);
    } catch (error) {
      if (fault === "grant") throw new EndpointRefusal(401, "This request's Connect grant ended while the model was answering.", "invalid_grant", outboundStarted);
      if (fault === "key") throw new EndpointRefusal(502, "The model's answer carried your key back, so Connect stopped it.", "upstream_unsafe", outboundStarted);
      if (fault === "form") throw new EndpointRefusal(502, "The model answered in a form Connect does not pass on.", "upstream_unsafe", outboundStarted);
      throw error;
    } finally {
      clearInterval(watch);
    }
    if (relay === undefined) {
      if (carriesSecret(answer.body, secret)) throw new EndpointRefusal(502, "The model's answer carried your key back, so Connect withheld it.", "upstream_unsafe");
      return answer;
    }
    // A stream that stops early and closes tidily reads as a whole answer, so
    // the end has to be said, not merely reached.
    if (streamed && !guard.complete()) throw new EndpointRefusal(502, "The model stopped part way through its answer.", "upstream_incomplete");
    return answer;
  };

  /** Relays a stream progressively while Catalogue captures its durable result. */
  const relayAnswer = async (response: ServerResponse, call: UpstreamCallV1, token: string | undefined, principal: AuthenticatedPrincipal, stop: AbortController, rewrite?: ModelStreamRewriter, buffer = false, output?: ModelOutputObserverV1, assertDispatchable?: () => void): Promise<RelayAnswer> => {
    // The status the upstream gave, and nothing else, is what this reports. A
    // model that refuses in a tidy stream of events is still a model that
    // refused, and calling that an answer would let Connect tell an owner
    // their agent is working when it is not.
    let given: number | undefined;
    let rejected = false;
    let started = false;
    let contentType: string | undefined;
    let committed = false;
    let malformed = false;
    let doneMarker = false;
    let responseCompleted = false;
    let savedProviderRequestId: string | undefined;
    let usage: ModelUsageV1 | undefined;
    const chunks: Buffer[] = [];
    const bodyChunks: Buffer[] = [];
    const framed: Buffer[] = [];
    const converted: Buffer[] = [];
    let eventStream = false;
      const incoming = createIncrementalModelEventParser((event) => {
      if (event.kind === "comment") return;
      if (event.kind === "malformed") { malformed = true; return; }
      if ((event.kind === "data" || event.kind === "terminal") && event.payload !== undefined) usage = mergeUsage(usage, usageFromEventValue(event.payload));
      if (event.kind === "terminal" && event.event === "response.completed") responseCompleted = true;
      if ((event.kind === "data" || event.kind === "terminal") && (event.event === "error" || event.event === "response.incomplete" || event.event === "response.failed" || event.event === "response.error" || event.payload?.error !== undefined)) malformed = true;
      if (event.kind === "terminal" && event.event === undefined) doneMarker = true;
      if (!malformed) {
        if (rewrite !== undefined) converted.push(rewrite.pushEvent(event));
        else framed.push(event.raw);
      }
    });
    const write = (bytes: Buffer): boolean => {
      if (bytes.byteLength === 0) return true;
      if (buffer) { chunks.push(bytes); return true; }
      const commit = (): void => {
        if (!committed) {
          response.writeHead(given ?? 200, { "content-type": contentType ?? "text/event-stream", "cache-control": "no-store", "x-content-type-options": "nosniff" });
          committed = true;
        }
      };
      if (output === undefined) { commit(); return response.write(bytes); }
      return output.emit(bytes, () => { commit(); return response.write(bytes); });
    };
    try {
      const answer = await forward(call, token, principal, stop, {
        head: (status, upstreamContentType, providerRequestId) => {
          given = status;
          savedProviderRequestId = providerRequestId;
          rejected = status < 200 || status > 299;
          if (rejected) return;
          if (upstreamContentType === undefined) return;
          contentType = upstreamContentType;
          eventStream = upstreamContentType.startsWith("text/event-stream");
        },
        chunk: (bytes) => {
          if (rejected) return true;
          const outgoingParts: Buffer[] = [];
          const sse = contentType?.startsWith("text/event-stream") === true;
          if (sse) {
            incoming.push(bytes);
            if (malformed) { stop.abort(); return true; }
            // The shared parser frames input; compatibility conversion owns its
            // own conversion state and receives only complete frames.
            outgoingParts.push(...converted.splice(0));
            // Native relay uses the framed bytes captured by the parser. The
            // parser callback does not retain a second output queue, so native
            // streams continue to use the original bytes only when the chunk is
            // already a complete frame; partial frames wait for conversion.
            if (rewrite === undefined) outgoingParts.push(...framed.splice(0));
          } else {
            bodyChunks.push(bytes);
            return true;
          }
          const outgoing = Buffer.concat(outgoingParts);
          // A partial SSE record is intentionally held until its delimiter
          // arrives. That consumes no downstream capacity, so it must not
          // tell the upstream to pause waiting for a drain event that cannot
          // happen before this very record is completed.
          if (outgoing.byteLength === 0) return true;
          const accepted = write(outgoing);
          started = true;
          return accepted;
        },
        drain: () => waitForRoom(response),
          done: () => call.path === "/responses" || call.path === "/responses/compact" ? responseCompleted && doneMarker : rewrite?.done() ?? doneMarker,
      }, buffer, assertDispatchable);
      if (rejected) {
        if (output === undefined) send(response, given ?? 502, failure("The model upstream rejected the request.", "upstream_rejected"));
        return { status: given, outputStarted: started, completed: false, body: Buffer.from(answer.body), providerRequestId: savedProviderRequestId ?? providerRequestId(answer.headers), usage: mergeUsage(usage, usageFromBody(answer.body)), retryAfterMs: retryAfterMs(answer.headers) };
      }
      incoming.finish();
      if (malformed) return { status: given, outputStarted: started, completed: false, providerRequestId: savedProviderRequestId, usage };
      if (!eventStream && bodyChunks.length > 0) {
        const body = Buffer.concat(bodyChunks);
        if (bodyRefuses(body.toString("utf8"))) return { status: given, outputStarted: started, completed: false, providerRequestId: savedProviderRequestId, usage };
        const outgoing = rewrite === undefined ? body : rewrite.push(body);
        if (outgoing.byteLength > 0) {
          const accepted = write(outgoing);
          started = true;
          if (!accepted) await waitForRoom(response);
        }
      }
      if (rewrite === undefined && framed.length > 0) {
        const accepted = write(Buffer.concat(framed.splice(0)));
        started = true;
        if (!accepted) await waitForRoom(response);
      }
      const final = rewrite?.finish();
      if (final !== undefined && final.byteLength > 0) {
        if (buffer) chunks.push(final);
        else {
          const accepted = write(final);
          started = true;
          if (!accepted) await waitForRoom(response);
        }
      }
      if (!buffer && output !== undefined) output.finishStream(contentType ?? "text/event-stream");
      const completed: RelayAnswer = { status: given, outputStarted: started, completed: true, providerRequestId: savedProviderRequestId ?? providerRequestId(answer.headers), usage, retryAfterMs: retryAfterMs(answer.headers) };
      if (buffer) {
        completed.body = Buffer.concat(chunks);
        completed.contentType = contentType;
      }
      return completed;
    } catch (error) {
      // Preserve failures proven before dispatch for Catalogue's bounded
      // retry grammar. Once output has started, or once the request may have
      // left Connect, the outer transport maps the error to effect_unknown.
      if (!started && (error instanceof OutboundTransportError && error.dispatch === "not_sent" || error instanceof ModelDispatchabilityError || error instanceof EndpointRefusal && error.dispatch === "not_sent")) throw error;
      if (started && !buffer) response.destroy();
      else if (output === undefined && error instanceof EndpointRefusal) send(response, error.status, failure(error.plain, error.kind));
      else if (output === undefined) send(response, 502, failure("The model did not answer.", "upstream_unavailable"));
      return { status: given, outputStarted: started, completed: false, providerRequestId: savedProviderRequestId, usage };
    }
  };

  const server: Server = createServer({ maxHeaderSize: 16 * 1024, requireHostHeader: true }, async (request, response) => {
    // Counted here, before a single byte of the body is read. A caller who
    // opens more requests than this endpoint will serve is told so straight
    // away rather than after Connect has held a megabyte for each of them.
    if (reading >= maximumRequestsAtOnce) { send(response, 503, failure("Connect is reading as many requests as it can. Ask again in a moment.", "too_many_calls")); return; }
    reading += 1;
    let requestFinished = false;
    let responseFinished = false;
    const releaseReading = (): void => { if (requestFinished && responseFinished) reading -= 1; };
    const finishRequest = (): void => { if (!requestFinished) { requestFinished = true; releaseReading(); } };
    request.once("end", finishRequest);
    request.once("error", finishRequest);
    request.once("close", finishRequest);
    response.once("close", () => { responseFinished = true; releaseReading(); });
    void (async () => {
      // Only the address this endpoint listens on may reach it. A page in a
      // browser that resolves some other name to this port is not this endpoint.
      if (request.headers.host !== new URL(origin).host) { send(response, 400, failure("This is not the address Connect serves.", "invalid_host")); return; }
      const askedUrl = new URL(request.url ?? "/", origin);
      const path = askedUrl.pathname;

      if (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp") {
        const issued = mcpOAuth.protectedResource(); send(response, issued.status, issued.body); return;
      }
      if (path === "/.well-known/oauth-authorization-server") {
        const issued = mcpOAuth.metadata(); send(response, issued.status, issued.body); return;
      }
      if (path === "/oauth/authorize" && request.method === "GET") {
        let issued; try { issued = await mcpOAuth.authorize(askedUrl); } catch { send(response, 503, { error: "temporarily_unavailable" }); return; }
        if (issued.redirect !== undefined) { response.writeHead(issued.status, { location: issued.redirect, "cache-control": "no-store" }); response.end(); }
        else send(response, issued.status, issued.body);
        return;
      }
      if (path === "/oauth/token" && request.method === "POST") {
        let raw: string; try { raw = await readBody(request); } catch { send(response, 400, { error: "invalid_request" }); return; }
        let issued; try { issued = await mcpOAuth.token(raw); } catch { send(response, 503, { error: "temporarily_unavailable" }); return; }
        send(response, issued.status, issued.body); return;
      }

      // Claude Code checks an Anthropic gateway with this unauthenticated HEAD
      // before it asks its configured key helper for a model request. It is a
      // liveness response only: no state, catalogue, or credential is exposed.
      if (path === "/api/hello" && request.method === "HEAD") {
        response.writeHead(200, { "content-length": 0 });
        response.end();
        return;
      }

      const ticketedArtifact = /^\/artifacts\/([0-9a-f-]{36})\/([A-Za-z0-9_-]{43})$/.exec(path);
      if (ticketedArtifact !== null && request.method === "GET") {
        if (!redeemArtifactTicket(ticketedArtifact[2], ticketedArtifact[1], (grant) => grants.holds(grant), artifacts)) { send(response, 401, failure("This artifact link is invalid or expired.", "invalid_grant")); return; }
        deliverArtifact(response, artifacts, ticketedArtifact[1]);
        return;
      }
      const token = bearer(request);
      const attachment = token === undefined ? undefined : await resolveCurrentAttachmentCredential(database, credentials, token, () => liveAttachments(database), witness !== undefined && typeof (witness as { isWatched?: unknown }).isWatched === "function" && (witness as import("./canary-witness.js").CanaryWitness).isWatched(token));
      // A settled attachment must still point at this endpoint. A staging
      // attachment is different: its exact credential is admitted only while
      // the canary witness watches it, so the current-route probe must not
      // veto the canary before the agent can prove that route.
      if (attachment?.lifecycleState === "attached" && !(await isAgentCurrent(attachment.agentId))) {
        send(response, 401, failure("This attachment no longer reaches the current Connect endpoint.", "invalid_grant"));
        return;
      }
      const principal: AuthenticatedPrincipal | undefined = attachment === undefined
          ? (grants.holds(token) ? { kind: "grant", agentId: grants.ownerOf(token), budgetMs: grants.remainingMs(token), isCurrent: () => grants.holds(token) } : undefined)
        : { kind: "attachment", agentId: attachment.agentId, attachmentId: attachment.attachmentId, generation: attachment.generation, budgetMs: 120_000, isCurrent: () => liveAttachments(database).some((row) => row.attachmentId === attachment.attachmentId && row.generation === attachment.generation && (row.lifecycleState === "attached" || row.lifecycleState === "staging")) };
      if (principal === undefined) {
        // A tool client is told where to ask, in the words its protocol uses.
        const advertise = path === toolPath ? { "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` } : {};
        const body = JSON.stringify(failure("This request carried no live Connect grant.", "invalid_grant"));
        response.writeHead(401, { ...headers, ...advertise, "content-length": Buffer.byteLength(body) });
        response.end(body);
        return;
      }

      const artifact = /^\/artifacts\/([0-9a-f-]{36})$/.exec(path);
      if (artifact !== null && request.method === "GET") {
        deliverArtifact(response, artifacts, artifact[1]);
        return;
      }

      if (path === toolPath && request.method === "POST") {
        let message: unknown;
        try { message = JSON.parse(await readBody(request)) as unknown; }
        catch { send(response, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Connect could not read that message." } }); return; }
        // The pass is read again now the body is here. A request may be sent
        // slowly enough that the pass it arrived with has since ended, and work
        // done after that is work nobody authorized.
        if (!principal.isCurrent()) { send(response, 401, { jsonrpc: "2.0", id: null, error: { code: -32001, message: "This request's Connect authority ended before its message arrived." } }); return; }
        // A tool call holds a socket to the source while it runs, exactly as a
        // model call does, so the same bound answers both.
        if (carrying >= maximumCallsAtOnce) { send(response, 503, { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Connect is carrying as many calls as it can. Ask again in a moment." } }); return; }
        carrying += 1;
        let answer: McpAnswer;
        let completedInvocation = false;
        try {
          // Every agent at this address is one caller for now. Telling them
          // apart is the attachment's job, and no part of a pass belongs in a
          // call's stored identity. What is left of that pass is the time the
          // call has: authority ends when the pass does.
          const agentId = principal.agentId;
        const currentAttachment = principal.kind === "attachment" ? attachment : (agentId === undefined ? undefined : findLiveAttachment(database, agentId));
          if (principal.kind === "attachment" && currentAttachment?.credentialToolKey !== "invoke") { send(response, 403, { jsonrpc: "2.0", id: null, error: { code: -32003, message: "This attachment is not authorised for MCP tools." } }); return; }
          // The grant owner is the endpoint's authenticated agent identity. Use
          // its current durable attachment for Toolkit policy resolution; the
          // old literal was only a pre-Toolkit compatibility fallback.
          answer = await answerMcpMessage(catalogue, sourceNames(), currentAttachment?.attachmentId ?? "local-agent", message, principal.budgetMs, (artifactId) => { const ticket = token === undefined ? undefined : issueArtifactTicket(artifacts, artifactId, token, principal.budgetMs); return ticket === undefined ? `${origin}/artifacts/${artifactId}` : `${origin}/artifacts/${artifactId}/${ticket}`; }, artifacts, () => { completedInvocation = true; });
        } catch {
          // A malformed source result or a local implementation fault must not
          // tear down the HTTP request.  Agents receive one valid JSON-RPC
          // internal error and can safely decide whether to retry.
          const errorId = typeof message === "object" && message !== null && "id" in message ? (message as { id?: unknown }).id ?? null : null;
          answer = { status: 200, value: { jsonrpc: "2.0", id: errorId, error: { code: -32603, message: "Connect could not complete this tool operation." } } };
        } finally {
          carrying -= 1;
        }
        // A listing proves only that the agent can reach Connect and discover
        // the catalogue. It must never satisfy the attachment tool canary:
        // that claim means this exact tool actually ran upstream.
        const answered = answer.status >= 200 && answer.status <= 299 && !refuses(answer.value);
        const calledTool = asks(message, "tools/call") ? toolNamed(message) : undefined;
        if (answered && completedInvocation && calledTool === "invoke") witness?.saw(token, "tool", calledTool);
        if (answer.value === undefined) { response.writeHead(202, { ...headers, "mcp-protocol-version": mcpProtocolVersion, "content-length": 0 }); response.end(); return; }
        const body = JSON.stringify(answer.value);
        response.writeHead(answer.status, { ...headers, "mcp-protocol-version": mcpProtocolVersion, "content-length": Buffer.byteLength(body) });
        response.end(body);
        return;
      }

      // Every answer here comes back on the call that asked for it. A client
      // that opens a stream to wait for messages Connect never sends is told
      // so, in the words its protocol uses, rather than told there is nothing
      // at this address.
      if (path === toolPath && (request.method === "GET" || request.method === "DELETE")) {
        const body = JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Connect answers on the request that asked. It holds no stream open." } });
        response.writeHead(405, { ...headers, allow: "POST", "mcp-protocol-version": mcpProtocolVersion, "content-length": Buffer.byteLength(body) });
        response.end(body);
        return;
      }

      const requestedModel = /^\/(?:v1\/)?models\/([^/]+)$/.exec(path);
      if (requestedModel !== null && request.method === "GET") {
        let modelId: string;
        try { modelId = decodeURIComponent(requestedModel[1]); } catch { send(response, 404, failure("That model is not available through Connect.", "unknown_model")); return; }
        const model = listCatalogueModels(database).find((entry) => entry.operationKey === modelId);
        if (model === undefined) { send(response, 404, failure("That model is not available through Connect.", "unknown_model")); return; }
        send(response, 200, { id: model.operationKey, object: "model", owned_by: "enclavis-connect", name: model.operationKey });
        return;
      }

      if (path === "/v1/models" && request.method === "GET") {
        // Native Codex accepts the OpenAI list envelope, but its provider
        // catalogue uses a compact model card. These are presentation defaults
        // for Connect's existing operation keys; they do not change upstream
        // routing or advertise a second model identity.
        const reasoningLevels = [
          { effort: "low", description: "Faster responses with lighter reasoning." },
          { effort: "medium", description: "Balanced speed and reasoning." },
          { effort: "high", description: "More reasoning for complex work." },
        ];
        const codexCardDefaults = {
          apply_patch_tool_type: "freeform",
          web_search_tool_type: "text_and_image",
          supports_image_detail_original: false,
          tool_mode: "conductor_only",
          multi_agent_version: "v1",
          include_skills_usage_instructions: false,
          auto_review_model_override: null,
          auto_compact_token_limit: null,
          comp_hash: "connect",
          base_instructions: "You are Codex operating through Enclavis Connect.",
          availability_nux: null,
          upgrade: null,
          experimental_supported_tools: [],
          available_in_plans: [],
          default_service_tier: null,
          additional_speed_tiers: [],
        };
        const models = listCatalogueModels(database).map((row, priority) => ({
          ...codexCardDefaults,
          id: row.operationKey,
          slug: row.operationKey,
          object: "model",
          owned_by: "enclavis-connect",
          display_name: row.operationKey,
          description: "Available through Enclavis Connect.",
          default_reasoning_level: "medium",
          supported_reasoning_levels: reasoningLevels,
          service_tiers: [],
          prefer_websockets: false,
          support_verbosity: true,
          default_verbosity: "low",
          input_modalities: ["text"],
          truncation_policy: { mode: "tokens", limit: 10_000 },
          supports_parallel_tool_calls: true,
          use_responses_lite: false,
          context_window: 272_000,
          max_context_window: 272_000,
          reasoning_summary_format: "experimental",
          default_reasoning_summary: "none",
          shell_type: "shell_command",
          visibility: "list",
          minimal_client_version: "0.124.0",
          supported_in_api: true,
          supports_search_tool: false,
          supports_reasoning_summary_parameter: true,
          supports_reasoning_summaries: true,
          priority: priority + 1,
        }));
        // Codex reads its catalogue from `models`; OpenAI-compatible clients
        // read `data`. Both name the same immutable local catalogue.
        send(response, 200, { object: "list", data: models, models });
        return;
      }

      const upstreamPath = relayedPaths[path];
      if (upstreamPath !== undefined && request.method === "POST") {
        let raw: string;
        try { raw = await readBody(request); }
        catch (error) { if (error instanceof EndpointRefusal) send(response, error.status, failure(error.plain, error.kind)); else send(response, 400, failure("Connect could not read that request.", "invalid_request")); return; }
        let asked: ReturnType<typeof parseWireObject>;
        try { asked = parseWireObject(JSON.parse(raw)); }
        catch { send(response, 400, failure("Connect could not read that request.", "invalid_request")); return; }
        if (asked === undefined) { send(response, 400, failure("Connect could not read that request.", "invalid_request")); return; }
        const normalized = normalizeModelRequest(path, asked);
        if (normalized === undefined) { send(response, 400, failure("Name the model to use.", "invalid_request")); return; }
        const counted = countsTokensOnly(path);
        const affinityHeader = request.headers["x-enclavis-affinity-key"];
        const affinityKey = affinityHeader === undefined ? undefined : Array.isArray(affinityHeader) ? undefined : affinityPattern.test(affinityHeader) && principal.kind === "attachment" ? affinityHeader : undefined;
        if (affinityHeader !== undefined && affinityKey === undefined) { send(response, 400, failure("The affinity key is invalid.", "invalid_request")); return; }
        // Pi selects a custom provider as `provider/model`, but OpenAI wire
        // requests must name the model that Connect catalogued.  The provider
        // prefix is Connect-owned and has no upstream meaning.
        const requestedModel = normalized.model;
        const routedModel = requestedModel.startsWith("enclavis-connect/") ? requestedModel.slice("enclavis-connect/".length) : requestedModel;
        const model = requestedModel === claudeLocalModelAlias && principal.agentId === "claude-code" && principal.kind === "attachment"
          ? attachment?.credentialModelKey ?? requestedModel
          : routedModel;
        if (model === undefined) { send(response, 404, failure("No connected model of that name.", "unknown_model")); return; }
        const connection = countsTokensOnly(path) ? (() => {
          const offeredModels = listCatalogueModels(database).filter((row) => row.operationKey === model);
          const legacyRoute = readDefaultModelRoute(database);
          const offered = legacyRoute === undefined
            ? (offeredModels.length === 1 ? offeredModels[0] : undefined)
            : offeredModels.find((row) => row.connectionId === legacyRoute.connectionId && row.connectionGeneration === legacyRoute.connectionGeneration) ?? (offeredModels.length === 1 ? offeredModels[0] : undefined);
          return offered === undefined ? undefined : listModelConnections(database).find((row) => row.connectionId === offered.connectionId && row.generation === offered.connectionGeneration && row.lifecycleState === "connected" && row.enabled);
        })() : undefined;
        const route = listCurrentModelRoutes(database).find((candidate) => candidate.modelId === model);
        if (route === undefined && connection === undefined) { send(response, 404, failure("No connected model of that name.", "unknown_model")); return; }
        if (model !== requestedModel) asked = { ...asked, model };
        if (counted && connection === undefined) { send(response, 404, failure("No connected model of that name.", "unknown_model")); return; }
        if (carrying >= maximumCallsAtOnce) { send(response, 503, failure("Connect is carrying as many model calls as it can. Ask again in a moment.", "too_many_calls")); return; }
        // An agent that walks away must not leave a call running upstream in
        // its name, so its going stops the call it started.
        const stop = new AbortController();
        const halt = (): void => { if (!response.writableEnded) stop.abort(); };
        response.once("close", halt);
        if (!counted) {
          const idempotencyKeyHeader = request.headers["idempotency-key"];
          const attachmentId = principal.kind === "attachment" ? principal.attachmentId : `grant:${principal.agentId ?? "local"}`;
          const idempotencyKey = Array.isArray(idempotencyKeyHeader) ? "" : idempotencyKeyHeader ?? "";
          const invocationId = createHash("sha256").update(idempotencyKey.length > 0 ? `${attachmentId}:${idempotencyKey}` : `${attachmentId}:${Date.now()}:${randomBytes(16).toString("hex")}`).digest("hex");
          const body = JSON.stringify(asked);
          if (Buffer.byteLength(body) > maximumRequestBytes) { response.off("close", halt); send(response, 413, failure("Connect accepts model requests up to 1 MiB.", "invalid_request")); return; }
          const delivery: Parameters<ModelDeliveryOwnerV1["deliver"]>[0] = {
            identity: { invocationId, request: { attachmentId, clientRequestId: idempotencyKey.length > 0 ? idempotencyKey : invocationId, catalogueRevision: route!.revision }, resourceAddress: JSON.stringify({ schema: "ModelRouteAddressV1", authorityId: "local", routeId: route!.routeId, routeGeneration: route!.generation, modelId: model }), inputDigest: createHash("sha256").update(body).digest("hex"), requestInline: body, policyContext: JSON.stringify({ schema: "InvocationPolicyContextV1", version: "no_toolkit", action: "allow", sourceMinimum: "allow" }) },
            modelId: model,
            routeId: route!.routeId,
            routeGeneration: route!.generation,
            attachmentId,
            attachmentGeneration: principal.kind === "attachment" ? principal.generation : 0,
            affinityKey,
            transport: async (lease, output): Promise<ModelPhysicalResultV1> => {
              const targetConnection = listModelConnections(database).find((candidate) => candidate.connectionId === lease.target.connectionId && candidate.generation === lease.target.connectionGeneration && candidate.lifecycleState === "connected" && candidate.enabled);
              if (targetConnection === undefined) return { outcome: "proved_not_dispatched", reason: "target_stale_before_send" };
              const assertDispatchable = (): void => { if (!principal.isCurrent() || (principal.kind === "grant" ? grants.remainingMs(token) <= 0 : principal.budgetMs <= 0)) throw new EndpointRefusal(401, "This request's Connect grant ended before the call went out.", "invalid_grant", "not_sent"); lease.assertDispatchable(); };
              const codexChatCompatibility = targetConnection.subscriptionProfile === "codex_subscription" && path === "/v1/chat/completions";
              const codexMessagesCompatibility = targetConnection.subscriptionProfile === "codex_subscription" && path === "/v1/messages" && principal.agentId === "claude-code";
              const codexCompatibility = codexChatCompatibility || codexMessagesCompatibility;
              const compatibility = codexCompatibility || needsChatCompatibility(targetConnection.provider, path, asked);
              const directCodexResponses = targetConnection.subscriptionProfile === "codex_subscription" && path === "/v1/responses" && !compatibility;
              const outboundAsked = { ...asked, model: lease.target.upstreamModelId };
              const upstreamRequest = codexCompatibility ? normalizeCodexSubscriptionRequest(codexMessagesCompatibility ? { ...chatRequestToResponses(messagesToChat(outboundAsked)), stream: true } : chatRequestToResponses(outboundAsked)) : directCodexResponses ? normalizeCodexSubscriptionRequest(outboundAsked) : targetConnection.provider === "ollama" ? lowerOllamaAdditionalTools(outboundAsked) : outboundAsked;
              const call: UpstreamCallV1 = { connection: targetConnection, requestPath: path, path: codexCompatibility ? "/responses" : compatibility ? "/chat/completions" : upstreamPath, search: askedUrl.search, body: JSON.stringify(codexCompatibility ? upstreamRequest : compatibility ? path === "/v1/messages" ? messagesToChat(outboundAsked) : responsesToChat(outboundAsked) : upstreamRequest), carried: compatibility ? {} : carriedFrom(request), anthropic: !compatibility && anthropicDialect(path) };
              carrying += 1;
              try {
              if (compatibility) {
                const answer = await forward(call, token, principal, stop, undefined, true, assertDispatchable);
                const answerProviderRequestId = providerRequestId(answer.headers);
                const answerUsage = usageFromBody(answer.body);
                const answerRetryAfterMs = retryAfterMs(answer.headers);
                if (answer.status < 200 || answer.status > 299) return { outcome: "provider_rejected", status: answer.status, retryAfterMs: answerRetryAfterMs, providerRequestId: answerProviderRequestId, usage: answerUsage, noEffectEvidence: providerErrorCode(targetConnection, call.path, answer.body) };
                const conversion: ModelConversionState = { done: false, succeeded: false, failed: false };
                const chatBody = codexCompatibility ? responsesToChatCompletions(answer.body, asked, conversion) : answer.body;
                if (asked.stream === true) {
                  const body = codexChatCompatibility ? chatBody : codexMessagesCompatibility ? chatToMessages(chatBody, asked) : path === "/v1/messages" ? chatToMessages(chatBody, asked) : chatToResponses(chatBody, asked, conversion);
                  const bytes = Buffer.from(body);
                  if ((codexCompatibility || path === "/v1/responses" || path === "/v1/responses/compact") && (conversion.failed || !conversion.done || !conversion.succeeded)) {
                    // The converter's bounded error is a controlled response,
                    // not a successful model output. End this buffered call
                    // before Catalogue's output observer or canary sees it.
                    response.writeHead(answer.status, { "content-type": "text/event-stream", "cache-control": "no-store", "x-content-type-options": "nosniff" });
                    response.end(body);
                    return { outcome: "provider_rejected", status: answer.status, providerRequestId: answerProviderRequestId, usage: answerUsage };
                  }
                  response.writeHead(answer.status, { "content-type": "text/event-stream", "cache-control": "no-store", "x-content-type-options": "nosniff" });
                  output.emit(bytes, () => response.write(bytes));
                  output.finishStream("text/event-stream");
                  witness?.saw(token, "model", model);
                  return { outcome: "completed", completion: "stream", providerRequestId: answerProviderRequestId, usage: answerUsage };
                }
                const value = codexChatCompatibility ? chatToResponse(chatBody, asked) : codexMessagesCompatibility ? chatToMessage(chatBody, asked) : path === "/v1/messages" ? chatToMessage(answer.body, asked) : chatToResponse(answer.body, asked);
                if (refuses(value)) return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: false, providerRequestId: answerProviderRequestId, usage: answerUsage };
                const canonical = canonicalJson(value);
                if (canonical === undefined) return { outcome: "effect_unknown", reason: "process_crash", outputStarted: false, providerRequestId: answerProviderRequestId, usage: answerUsage };
                output.completeJson(canonical);
                witness?.saw(token, "model", model);
                return { outcome: "completed", completion: "json", providerRequestId: answerProviderRequestId, usage: answerUsage };
              }
              if (asked.stream === true) {
                  const rewrite = codexChatCompatibility ? createResponsesToChatCompletionsStreamRewriter(asked) : targetConnection.provider === "ollama" && hasAdditionalTools(asked) ? createOllamaAdditionalToolsStreamRewriter(asked) : undefined;
                  const relayed = await relayAnswer(response, call, token, principal, stop, rewrite, false, output, assertDispatchable);
                  if (relayed.status !== undefined && (relayed.status < 200 || relayed.status > 299)) return { outcome: "provider_rejected", status: relayed.status, retryAfterMs: relayed.retryAfterMs, providerRequestId: relayed.providerRequestId, usage: relayed.usage, noEffectEvidence: providerErrorCode(targetConnection, call.path, relayed.body?.toString("utf8") ?? "") };
                  if (relayed.completed && relayed.outputStarted && (rewrite === undefined || rewrite.succeeded())) { witness?.saw(token, "model", model); return { outcome: "completed", completion: "stream", providerRequestId: relayed.providerRequestId, usage: relayed.usage }; }
                  return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: relayed.outputStarted, providerRequestId: relayed.providerRequestId, usage: relayed.usage };
                }
                const answer = await forward(call, token, principal, stop, undefined, false, assertDispatchable);
                const answerProviderRequestId = providerRequestId(answer.headers);
                const answerUsage = usageFromBody(answer.body);
                const answerRetryAfterMs = retryAfterMs(answer.headers);
                if (answer.status < 200 || answer.status > 299) return { outcome: "provider_rejected", status: answer.status, retryAfterMs: answerRetryAfterMs, providerRequestId: answerProviderRequestId, usage: answerUsage, noEffectEvidence: providerErrorCode(targetConnection, call.path, answer.body) };
                let value: ReturnType<typeof parseWireObject>;
                try { value = directCodexResponses ? completedCodexResponse(answer.body) : parseWireObject(JSON.parse(answer.body)); }
                catch { return { outcome: "effect_unknown", reason: "process_crash", outputStarted: false, providerRequestId: answerProviderRequestId, usage: answerUsage }; }
                if (value === undefined || refuses(value)) return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: false, providerRequestId: answerProviderRequestId, usage: answerUsage };
                const canonical = canonicalJson(value);
                if (canonical === undefined) return { outcome: "effect_unknown", reason: "process_crash", outputStarted: false, providerRequestId: answerProviderRequestId, usage: answerUsage };
                output.completeJson(canonical);
                witness?.saw(token, "model", model);
                return { outcome: "completed", completion: "json", providerRequestId: answerProviderRequestId, usage: answerUsage };
              } catch (error) {
                if (error instanceof OutboundTransportError) return error.dispatch === "not_sent" ? { outcome: "proved_not_dispatched", reason: "transport_not_sent" } : { outcome: "effect_unknown", reason: "connection_lost", outputStarted: false };
                if (error instanceof ModelDispatchabilityError) return { outcome: "proved_not_dispatched", reason: error.reason };
                if (error instanceof EndpointRefusal && error.dispatch === "not_sent") return { outcome: "proved_not_dispatched", reason: error.kind === "invalid_grant" ? "authority_changed_before_send" : error.kind === "credential_unavailable" || error.kind === "subscription_unavailable" ? "credential_unavailable_before_send" : error.kind === "unsupported_model_dialect" ? "unsupported_dialect_before_send" : "unsafe_endpoint_before_send" };
                return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: false };
              } finally { carrying -= 1; }
            },
          };
          const outcome = await modelDelivery.deliver(delivery);
          if (asked.stream === true && response.headersSent && !response.writableEnded) {
            if (outcome.status === "completed") response.end();
            else response.destroy();
          }
          if (outcome.status === "completed" && !response.headersSent) {
            if (outcome.output.kind === "inline_json") sendRaw(response, 200, outcome.output.canonicalJson);
            else sendArtifact(response, artifacts, outcome.output.artifactId, outcome.output.sha256, outcome.output.size);
          } else if (outcome.status === "failed" && !response.headersSent) {
            const settled = currentModelAttempt(database, outcome.invocationId);
            const status = settled?.providerStatus ?? 503;
            const retry = settled?.providerRetryAfterMs;
            const body = JSON.stringify(failure(outcome.message, outcome.reason));
            if (retry === undefined) response.writeHead(status, { ...headers, "content-length": Buffer.byteLength(body) });
            else response.writeHead(status, { ...headers, "retry-after": String(Math.ceil(retry / 1000)), "content-length": Buffer.byteLength(body) });
            response.end(body);
          }
          else if (outcome.status === "effect_unknown" && !response.headersSent) send(response, 502, failure("The model did not answer.", "upstream_unavailable"));
        } else if (connection !== undefined) {
          const call: UpstreamCallV1 = { connection, requestPath: path, path: upstreamPath, search: askedUrl.search, body: JSON.stringify(asked), carried: carriedFrom(request), anthropic: anthropicDialect(path) };
          try { const answer = await forward(call, token, principal, stop); if (answer.status >= 200 && answer.status <= 299) sendRaw(response, answer.status, answer.body); else send(response, answer.status, failure("The model upstream rejected the request.", "upstream_rejected")); }
          catch (error) { if (error instanceof EndpointRefusal) send(response, error.status, failure(error.plain, error.kind)); else send(response, 502, failure("The model did not answer.", "upstream_unavailable")); }
        }
        response.off("close", halt);
        return;
      }

      send(response, 404, failure("Connect does not serve that.", "not_found"));
    })().catch((error) => { if (!response.headersSent) send(response, error instanceof ModelInvocationConflictError ? 409 : 500, failure(error instanceof ModelInvocationConflictError ? "That idempotency key was already used for different model input." : "Connect could not answer that.", error instanceof ModelInvocationConflictError ? "invocation_conflict" : "internal")); else if (!response.writableEnded) response.destroy(); });
  });
  server.headersTimeout = 10_000;
  // Loopback, one owner, a handful of agents. A caller opening more sockets
  // than this is not doing work this endpoint exists for.
  server.maxConnections = 128;
  server.requestTimeout = upstreamTimeoutMs + 20_000;
  server.maxHeadersCount = 64;
  // The address an agent was attached to comes first, so a restart leaves every
  // attached agent talking to the same place. A free port is the fallback, not
  // the habit.
  const record = rememberedPort(addressFile);
  const wanted = record.kind === "port" ? record.port : undefined;
  const kept = wanted !== undefined && await bindLoopback(server, wanted);
  const giveBack = async (): Promise<void> => { await new Promise<void>((resolve) => server.close(() => resolve())); };
  if (!kept && liveAttachments(database).length > 0) {
    await giveBack();
    throw new Error("Connect could not recover the remembered agent endpoint while live attachments still exist; detach and reattach those agents to recover safely");
  }
  if (!kept && !(await bindLoopback(server, 0))) throw new Error("connectd could not open the agent model endpoint");
  const address = server.address();
  if (address === null || typeof address === "string") { await giveBack(); throw new Error("connectd could not open the agent model endpoint"); }
  try {
    rememberPort(addressFile, address.port);
  } catch (error) {
    // An address that cannot be written down is an address no later start will
    // ask for, so every agent attached from now on would be cut off by the next
    // restart without a word. The socket is given back instead of served on.
    await giveBack();
    throw error;
  }
  origin = `http://127.0.0.1:${address.port}`;
  return {
    origin,
    // Moved means an agent attached before now names an address this daemon is
    // not at. A record it cannot read counts the same as one naming another
    // port: neither can be shown to match the address now being served.
    moved: record.kind === "lost" || (wanted !== undefined && address.port !== wanted),
    close: () => new Promise<void>((resolve, reject) => { server.closeAllConnections(); server.close((error) => (error ? reject(error) : resolve())); }),
  };
};
