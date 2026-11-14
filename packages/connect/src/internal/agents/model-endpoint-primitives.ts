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
import { speaksMessagesOnly, translatedToMessages } from "./anthropic-native.js";
import { geminiNativeCall } from "./gemini-native.js";
import { listCurrentModelRoutes, readDefaultModelRoute } from "../persistence/model-route-store.js";
import { listToolConnections } from "../persistence/tool-connection-store.js";
import { findLiveAttachment, liveAttachments } from "../persistence/attachment-store.js";
import { resolveCurrentAttachmentCredential } from "./attachment-credentials.js";
import { mayCarryCredential, OutboundTransportError, sendOutbound, type OutboundDispatchState, type OutboundRequest } from "../upstream/http-request.js";
import type { Catalogue } from "../../catalogue/index.js";
import type { InvocationOutcomeV1 } from "../../contracts/types.js";
import type { ArtifactStore } from "../artifacts/local-owner.js";
import { deliverArtifact, issueArtifactTicket, redeemArtifactTicket } from "./artifact-delivery.js";
import { allowedContentType, carriesSecret, createStreamGuard } from "./egress-guard.js";
import type { EndpointWitness } from "./canary-witness.js";
import { answerMcpMessage, mcpProtocolVersion, type McpAnswer } from "./mcp-resource.js";
import { chatRequestToResponses, chatToMessage, chatToMessages, chatToResponse, chatToResponses, completedCodexResponse, createResponsesToChatCompletionsStreamRewriter, hasAdditionalTools, hasResponsesTerminal, lowerOllamaAdditionalTools, messagesToChat, needsChatCompatibility, responsesToChat, responsesToChatCompletions, type ModelConversionFailure, type ModelConversionState, type ModelStreamRewriter } from "./opencode-responses-compat.js";
import { isWireArray, isWireNumber, isWireObject, isWireText, parseWireObject, parseWireValue, type WireObject, type WireValue } from "./wire-value.js";
import { createOllamaAdditionalToolsStreamRewriter } from "./ollama-additional-tools.js";
import { createModelStreamRefusalWatch } from "./model-stream-refusal-watch.js";
import { createIncrementalModelEventParser, normalizeModelRequest } from "./model-contract.js";
import { grantLifetimeMs, type GrantRegister } from "./grants.js";
import { claudeOAuthIdentity, codexUserAgent } from "../upstream/model-probe.js";
import { canonicalJson } from "../canonical-json.js";
import { ModelDispatchabilityError, ModelInvocationConflictError, type ModelDeliveryOwnerV1, type ModelOutputObserverV1, type ModelPhysicalResultV1, type ModelUsageV1, type ProviderNoEffectEvidenceV1 } from "../../catalogue/model-delivery.js";
import { currentModelAttempt } from "../persistence/invocation-store.js";
import type { EnclavisAuthorityAdapter } from "../adapters/enclavis/enclavis-authority-adapter.js";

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
  const usage = value === undefined ? undefined : isWireObject(value.usage) ? value.usage : isWireObject(value.usageMetadata) ? value.usageMetadata : undefined;
  if (usage === undefined) return undefined;
  type MutableUsage = { -readonly [Key in keyof ModelUsageV1]: ModelUsageV1[Key] };
  const result: MutableUsage = {};
  const copy = (source: import("./wire-value.js").WireValue | undefined, target: "inputTokens" | "outputTokens" | "totalTokens" | "cacheReadTokens" | "cacheWriteTokens" | "costUsd"): void => { if (isWireNumber(source) && Number.isFinite(source) && source >= 0) result[target] = source; };
  copy(usage.input_tokens ?? usage.prompt_tokens ?? usage.promptTokenCount, "inputTokens");
  copy(usage.output_tokens ?? usage.completion_tokens ?? usage.candidatesTokenCount, "outputTokens");
  copy(usage.total_tokens ?? usage.totalTokenCount, "totalTokens");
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
 * An Anthropic client sends its key as `x-api-key`, a Gemini client as
 * `x-goog-api-key`, an OpenAI client as
 * `Authorization: Bearer`, and Claude Code sends both. Two different values is
 * not a client Connect can read: it would have to guess which one the caller
 * meant, so it reads neither.
 */
const bearer = (request: IncomingMessage): string | undefined => {
  const header = request.headers.authorization;
  const authorization = typeof header === "string" && /^Bearer [A-Za-z0-9_-]{43}$/.test(header) ? header.slice(7) : undefined;
  const keys = [request.headers["x-api-key"], request.headers["x-goog-api-key"]].filter((key): key is string => typeof key === "string" && passShape.test(key));
  const presented = authorization === undefined ? keys : [authorization, ...keys];
  return presented.every((key) => key === presented[0]) ? presented[0] : undefined;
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
  const gone = (): void => { response.off("drain", ready); reject(new Error("the harness stopped reading")); };
  response.once("drain", ready);
  response.once("close", gone);
});

/**
 * The query names each upstream wire format defines on the paths Connect calls.
 *
 * Anthropic's Messages API takes Claude Code's `beta`, and Gemini streams only
 * when asked with `alt`. Chat Completions and Responses define none, so a name
 * an agent sent for another API does not reach them.
 */
const upstreamQueryNames = (path: string): readonly string[] =>
  path === "/messages" || path === "/messages/count_tokens" ? ["beta"] : path.endsWith(":streamGenerateContent") ? ["alt"] : [];

/**
 * The upstream call address. The endpoint the owner approved is never
 * rewritten, only extended, and the query keeps only the names the path's own
 * wire format defines.
 */
const upstreamUrl = (endpoint: string, path: string, search: string): string => {
  const names = upstreamQueryNames(path);
  const kept = new URLSearchParams([...new URLSearchParams(search)].filter(([name]) => names.includes(name))).toString();
  return `${endpoint.replace(/\/+$/, "")}${path}${kept === "" ? "" : `?${kept}`}`;
};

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
  geminiNativeCall(path) !== undefined ? connection.wireProfile === "gemini_api"
    : connection.wireProfile === "gemini_api"
    ? path === "/v1/chat/completions" || path === "/v1/responses" || path === "/v1/messages" || path === "/v1/messages/count_tokens"
    : !speaksMessagesOnly(connection) || anthropicDialect(path) || translatedToMessages(path);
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


const requestHeader = (request: IncomingMessage, name: string): string | undefined => {
  const value = request.headers[name];
  return typeof value === "string" && affinityPattern.test(value) ? value : undefined;
};

const invocationOutcomeClass = (outcome: InvocationOutcomeV1): string => outcome.status === "completed"
  ? "completed"
  : outcome.status === "continuation"
    ? `continuation_${outcome.continuationKind}`
    : outcome.status === "effect_unknown"
      ? `effect_unknown_${outcome.reason}`
      : `failed_${outcome.reason}`;

/**
 * OpenCode uses generic session-affinity headers for custom providers such as
 * Connect. Its own Zen service requires the same identity under the native
 * x-opencode-session name, so translate it only for that exact approved
 * upstream. Other agents receive one delivery-local fallback.
 */
const openCodeSessionHeaders = (connection: ModelConnectionRow, request: IncomingMessage, invocationId: string): Readonly<Record<string, string>> => {
  let endpoint: URL;
  try { endpoint = new URL(connection.endpoint); } catch { return {}; }
  const provider = connection.provider.trim().toLowerCase();
  if (!["opencode", "opencode-zen", "opencode-go"].includes(provider)
    || endpoint.protocol !== "https:"
    || endpoint.hostname !== "opencode.ai"
    || !/^\/zen\/(?:go\/)?v1\/?$/.test(endpoint.pathname)) return {};
  const session = requestHeader(request, "x-opencode-session")
    ?? requestHeader(request, "x-session-id")
    ?? requestHeader(request, "x-session-affinity")
    ?? `enclavis-connect-${invocationId}`;
  return { "x-opencode-session": session };
};

const codexFailureStatus = (failure: ModelConversionFailure | undefined): number => {
  const code = failure?.code?.toLowerCase();
  const type = failure?.type.toLowerCase();
  if (code === "rate_limit_exceeded" || code === "insufficient_quota" || type === "rate_limit_error") return 429;
  if (code === "authentication_error" || code === "invalid_api_key" || type === "authentication_error") return 401;
  if (code === "permission_denied" || type === "permission_error") return 403;
  if (code === "invalid_request_error" || type === "invalid_request_error") return 400;
  if (code === "server_error" || code === "overloaded_error" || type === "server_error" || type === "overloaded_error") return 503;
  return 502;
};

const codexFailureEvidence = (connection: ModelConnectionRow, failure: ModelConversionFailure | undefined): ProviderNoEffectEvidenceV1 | undefined => {
  const code = failure?.code;
  if (connection.subscriptionProfile !== "codex_subscription" || connection.endpoint !== "https://chatgpt.com/backend-api/codex" || code === undefined || code.length === 0 || code.length > 64 || !/^[\x21-\x7e]+$/.test(code)) return undefined;
  return { schema: "ProviderNoEffectEvidenceV1", provider: "OpenAI", dialect: "openai_responses", code, source: "structured_error_code" };
};

export {
  invocationOutcomeClass,
  openCodeSessionHeaders,
  codexFailureStatus,
  codexFailureEvidence,
  EndpointRefusal,
  asks,
  toolNamed,
  refuses,
  bodyRefuses,
  providerErrorCode,
  providerRequestId,
  retryAfterMs,
  usageFromValue,
  usageFromEventValue,
  mergeUsage,
  usageFromBody,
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
  hasChatCompletionTerminal,
  headers,
  send,
  sendRaw,
  sendArtifact,
  failure,
  carriedFrom,
  passShape,
  bearer,
  readBody,
  beforeDeadline,
  waitForRoom,
  upstreamUrl,
  relayedPaths,
  anthropicDialect,
  supportsConnectionDialect,
  subscriptionKind,
  codexResponsesUnsupportedFields,
  hasModelTools,
  normalizeCodexSubscriptionRequest,
  carriedHeaders,
  countsTokensOnly,
  addressRecordLimit,
  rememberedPort,
  rememberPort,
  bindLoopback,
};
export type { AuthenticatedPrincipal, SubscriptionKind, UpstreamCallV1, Relay, RelayAnswer, AddressRecord };
