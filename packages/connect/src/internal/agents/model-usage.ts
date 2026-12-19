import type { ModelConnectionRow } from "../persistence/model-connection-store.js";
import type { AttemptPriceV1 } from "../persistence/model-prices.js";
import { canonicalJson } from "../canonical-json.js";
import type { ModelUsageV1, ProviderNoEffectEvidenceV1 } from "../../catalogue/model-delivery.js";
import { createIncrementalModelEventParser } from "./model-contract.js";
import { createModelStreamRefusalWatch } from "./model-stream-refusal-watch.js";
import type { ModelConversionFailure } from "./opencode-responses-compat.js";
import { isWireArray, isWireNumber, isWireObject, isWireText, parseWireObject, parseWireValue, type WireObject, type WireValue } from "./wire-value.js";
import { refuses } from "./model-endpoint-primitives.js";
import { providerLimitsFrom } from "./provider-limits.js";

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
        : connection.subscriptionProfile === "codex_subscription" && connection.endpoint === "https://chatgpt.com/backend-api/codex" ? "Codex" : undefined;
    if (certified === undefined) return undefined;
    // OpenAI's retry vocabulary is error.code; Anthropic's is error.type.
    // Keep these provider/dialect pairs exact so a compatible endpoint cannot
    // smuggle an arbitrary field into the retry classifier.
    // Codex names its usage limit in error.type, as {"error":{"type":"usage_limit_reached"}}.
    const code = certified === "Claude" && dialect === "anthropic_messages" ? error?.type : certified === "OpenAI" ? error?.code : certified === "Codex" ? error?.code ?? error?.type : undefined;
    if (!isWireText(code) || code.length === 0 || code.length > 64 || !/^[\x21-\x7e]+$/.test(code)) return undefined;
    return { schema: "ProviderNoEffectEvidenceV1", provider: certified === "Codex" ? "OpenAI" : certified, dialect, code, source: "structured_error_code" };
  } catch { return undefined; }
};

/** Limits the providers name for the whole account, project or plan, not for one model: OpenAI's
 *  quota and spend codes, Codex's plan limit and Anthropic's spend limit. Their other 429s are
 *  per model, as their rate limit pages say. */
const accountLimits = new Set(["insufficient_quota", "credit_balance_exhausted", "organization_spend_limit_exceeded", "project_spend_limit_exceeded", "api_key_spend_limit_exceeded", "organization_usage_limit_exceeded", "usage_limit_reached", "enforced_spend_limit_reached"]);

/** Text an agent may read: no keys, tokens, account or organization ids, mail or network addresses, and at most 600 characters. */
const withoutSecrets = (text: string): string => {
  const plain = text
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)]+/gi, "[address]")
    .replace(/\b[\w.+-]+@[\w-]+(\.[\w-]+)+\b/g, "[address]")
    .replace(/\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b/g, "[address]")
    .replace(/\[?\b(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}\b\]?|\[?\b(?:[0-9a-f]{1,4}:)+:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)?\]?/gi, "[address]")
    .replace(/\b(?:localhost|[\w-]+(?:\.[\w-]+)*\.(?:internal|local|lan|corp|home))(?::\d+)?\b/gi, "[address]")
    .replace(/\bBearer\s+[\w.~+/=-]{8,}/g, "Bearer [hidden]")
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]*|\bAIza[\w-]{20,}|\bya29\.[\w-]+/g, "[hidden]")
    .replace(/\b(?:sk|pk|rk|key|sess|org|proj|acct|user|cus|sub)[-_](?=[\w-]*\d)[\w-]{12,}/gi, "[hidden]")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "[hidden]")
    .replace(/\b(?=[\w+/=]*\d)(?=[\w+/=]*[A-Za-z])[\w+/=]{24,}/g, "[hidden]")
    .replace(/\b\d{10,}\b/g, "[hidden]")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length <= 600 ? plain : `${plain.slice(0, 600).replace(/\s+\S*$/, "")}...`;
};

/**
 * What a provider said when it refused a call, read from the error shape of OpenAI, Anthropic or
 * Gemini, and whether its limit covers the whole account rather than the one model. A plan sold
 * as a subscription is limited as one. The words go to an agent only through withoutSecrets.
 */
const providerRefusal = (connection: ModelConnectionRow, body: string): { readonly said?: ModelConversionFailure; readonly accountLimited: boolean } => {
  let value: WireValue | undefined;
  try { value = parseWireValue(JSON.parse(body)); } catch { value = undefined; }
  const top = Array.isArray(value) ? value[0] : value;
  const error = isWireObject(top) ? isWireObject(top.error) ? top.error : top : undefined;
  const details = error !== undefined && isWireObject(error.details) ? error.details : undefined;
  const word = (field: WireValue | undefined): string | undefined => isWireText(field) && /^[\w.-]{1,64}$/.test(field) && withoutSecrets(field) === field ? field : undefined;
  const code = word(details?.error_code) ?? word(error?.code);
  const type = word(error?.type) ?? word(error?.status);
  const message = error !== undefined && isWireText(error.message) ? error.message.trim() : "";
  return {
    ...(message.length === 0 ? {} : { said: { type: type ?? "provider_error", ...(code === undefined ? {} : { code }), message } }),
    accountLimited: limitsAccount(connection, [code, type]),
  };
};

/** A connection that names a cheaper model for running out of quota holds models one at a time, so that model is tried before the connection is left. */
const limitsAccount = (connection: ModelConnectionRow, names: readonly (string | undefined)[]): boolean =>
  connection.rules?.quotaFallbackModel === undefined && (connection.subscriptionProfile === "codex_subscription" || connection.subscriptionProfile === "claude_subscription"
  || names.some((name) => name !== undefined && accountLimits.has(name)));

const providerRequestId = (headers: Readonly<Record<string, string>>): string | undefined => {
  const value = headers["x-request-id"] ?? headers["request-id"];
  return value !== undefined && value.length > 0 && value.length <= 256 && /^[\x21-\x7e]+$/.test(value) ? value : undefined;
};

/**
 * How long the provider asked Connect to wait: Retry-After in seconds or as a date, else, on a
 * rate limit, the reset its error names (Muse Code's error.resets_at, in Unix seconds) or the latest
 * reset of a limit its headers say is used up. Held at most an hour, so a longer limit is asked
 * again hourly.
 */
/** A Go duration as Google writes one ("3.5s", "1h2m", "250ms"), in milliseconds. */
const durationMs = (text: string): number | undefined => {
  const parts = [...text.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)];
  if (parts.length === 0 || parts.map((part) => part[0]).join("") !== text) return undefined;
  return parts.reduce((total, [, amount, unit]) => total + Number(amount) * (unit === "h" ? 3_600_000 : unit === "m" ? 60_000 : unit === "s" ? 1000 : 1), 0);
};

/** Google's stated wait, as Cloud Code gives it: RetryInfo's retryDelay, else ErrorInfo's quotaResetDelay, else "after 30s" in the message. */
const googleRetryMs = (error: WireObject): number | undefined => {
  const details = isWireArray(error.details) ? error.details.filter(isWireObject) : [];
  const typed = (name: string) => details.find((detail) => detail["@type"] === `type.googleapis.com/google.rpc.${name}`);
  const retryDelay = typed("RetryInfo")?.retryDelay;
  const metadata = typed("ErrorInfo")?.metadata;
  const quotaReset = isWireObject(metadata) ? metadata.quotaResetDelay : undefined;
  const said = typeof error.message === "string" ? /after\s+((?:\d+h)?(?:\d+m)?\d+(?:\.\d+)?s)/.exec(error.message)?.[1] : undefined;
  for (const text of [retryDelay, quotaReset, said]) if (typeof text === "string") { const waited = durationMs(text.trim()); if (waited !== undefined) return waited; }
  return undefined;
};

const retryAfterMs = (headers: Readonly<Record<string, string>>, connection?: ModelConnectionRow, status?: number, body?: string): number | undefined => {
  const value = headers["retry-after"]?.trim();
  const readAt = Date.now();
  let waitMs = value === undefined || value.length === 0 ? undefined : /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - readAt;
  if ((waitMs === undefined || Number.isNaN(waitMs)) && status === 429 && body !== undefined) {
    let error: WireValue | undefined;
    try { error = parseWireObject(JSON.parse(body))?.error; } catch { /* not a JSON error */ }
    const resets = isWireObject(error) && isWireNumber(error.resets_at) ? error.resets_at * 1000 - readAt : isWireObject(error) ? googleRetryMs(error) : undefined;
    if (resets !== undefined) waitMs = resets;
  }
  if ((waitMs === undefined || Number.isNaN(waitMs)) && status === 429 && connection !== undefined) {
    const resets = providerLimitsFrom(connection, headers, readAt).filter((window) => window.usedShare >= 1 && window.resetAt !== undefined).map((window) => Date.parse(window.resetAt!) - readAt);
    waitMs = resets.length === 0 ? undefined : Math.max(...resets);
  }
  return waitMs === undefined || !Number.isFinite(waitMs) || waitMs <= 0 ? undefined : Math.min(Math.ceil(waitMs), 3_600_000);
};

/** The figures each dialect reports. Input counts every prompt token, cached or
 *  not, as OpenAI style input does; Anthropic style input leaves out the cache
 *  reads and writes, so they are added back. Gemini counts thinking apart from
 *  the answer. */
const usageFromValue = (value: WireObject | undefined): ModelUsageV1 | undefined => {
  const usage = value === undefined ? undefined : isWireObject(value.usage) ? value.usage : isWireObject(value.usageMetadata) ? value.usageMetadata : undefined;
  if (usage === undefined) return undefined;
  type MutableUsage = { -readonly [Key in keyof ModelUsageV1]: ModelUsageV1[Key] };
  const result: MutableUsage = {};
  const copy = (source: WireValue | undefined, target: keyof ModelUsageV1): void => { if (isWireNumber(source) && Number.isFinite(source) && source >= 0) result[target] = source; };
  const detail = (key: string, field: string): WireValue | undefined => { const held = usage[key]; return isWireObject(held) ? held[field] : undefined; };
  const cacheRead = usage.cache_read_input_tokens, cacheWrite = usage.cache_creation_input_tokens;
  const anthropic = isWireNumber(usage.input_tokens) && (isWireNumber(cacheRead) || isWireNumber(cacheWrite));
  copy(anthropic ? Number(usage.input_tokens) + (isWireNumber(cacheRead) ? cacheRead : 0) + (isWireNumber(cacheWrite) ? cacheWrite : 0) : usage.input_tokens ?? usage.prompt_tokens ?? usage.promptTokenCount ?? usage.total_input_tokens, "inputTokens");
  copy(usage.output_tokens ?? usage.completion_tokens ?? usage.candidatesTokenCount ?? usage.total_output_tokens, "outputTokens");
  copy(usage.total_tokens ?? usage.totalTokenCount, "totalTokens");
  // DeepSeek names its cache reads prompt_cache_hit_tokens and Kimi a top level cached_tokens.
  copy(cacheRead ?? detail("prompt_tokens_details", "cached_tokens") ?? detail("input_tokens_details", "cached_tokens") ?? usage.prompt_cache_hit_tokens ?? usage.cached_tokens ?? usage.cachedContentTokenCount ?? usage.total_cached_tokens, "cacheReadTokens");
  copy(cacheWrite ?? detail("prompt_tokens_details", "cache_write_tokens") ?? detail("input_tokens_details", "cache_write_tokens"), "cacheWriteTokens");
  // The part of the writes held longer, which costs more: Anthropic's 1 hour and OpenAI's 12 hour cache.
  const writes = detail("input_tokens_details", "cache_write_tokens_details");
  copy(detail("cache_creation", "ephemeral_1h_input_tokens") ?? (isWireObject(writes) ? writes.ttl_12h_tokens : undefined), "cacheWriteLongTokens");
  copy(detail("output_tokens_details", "reasoning_tokens") ?? detail("completion_tokens_details", "reasoning_tokens") ?? usage.thoughtsTokenCount ?? usage.total_thought_tokens, "reasoningTokens");
  // OpenRouter and OpenCode report dollars as cost; xAI reports ticks, 10^10 to the dollar, or nano dollars.
  const scaled = (source: WireValue | undefined, perDollar: number): number | undefined => isWireNumber(source) ? source / perDollar : undefined;
  copy(usage.cost_usd ?? usage.cost ?? scaled(usage.cost_in_usd_ticks, 1e10) ?? scaled(usage.cost_in_nano_usd, 1e9), "costUsd");
  // OpenAI's transcription reports the audio's length when it bills by the minute.
  if (usage.type === "duration") copy(usage.seconds, "audioSeconds");
  return Object.keys(result).length === 0 ? undefined : result;
};

const usageFromEventValue = (value: WireObject | undefined): ModelUsageV1 | undefined => {
  if (value === undefined) return undefined;
  let usage = usageFromValue(value);
  if (isWireObject(value.response)) usage = mergeUsage(usage, usageFromEventValue(value.response));
  if (isWireObject(value.message)) usage = mergeUsage(usage, usageFromEventValue(value.message));
  if (isWireObject(value.interaction)) usage = mergeUsage(usage, usageFromEventValue(value.interaction));
  return usage;
};

const mergeUsage = (prior: ModelUsageV1 | undefined, next: ModelUsageV1 | undefined): ModelUsageV1 | undefined => {
  if (prior === undefined) return next;
  if (next === undefined) return prior;
  return { ...prior, ...Object.fromEntries(Object.entries(next).filter(([, figure]) => figure !== undefined)) };
};

const usageFromBody = (body: string): ModelUsageV1 | undefined => {
  let latest: ModelUsageV1 | undefined;
  const inspect = (value: WireValue | undefined): void => {
    if (!isWireObject(value)) return;
    latest = mergeUsage(latest, usageFromEventValue(value));
    inspect(isWireObject(value.response) ? value.response : undefined);
    inspect(isWireObject(value.message) ? value.message : undefined);
  };
  // A whole JSON answer is not a stream; read as one, an answer over the event bound would fail the call.
  try { inspect(parseWireValue(JSON.parse(body))); return latest; } catch { /* SSE or an incomplete JSON body; inspect data records below. */ }
  const parser = createIncrementalModelEventParser((event) => { if ((event.kind === "data" || event.kind === "terminal") && event.payload !== undefined) inspect(parseWireValue(event.payload)); });
  parser.push(Buffer.from(body, "utf8"));
  parser.finish();
  return latest;
};

const codexFailureStatus = (failure: ModelConversionFailure | undefined): number => {
  const code = failure?.code?.toLowerCase();
  const type = failure?.type.toLowerCase();
  if (code === "rate_limit_exceeded" || code === "insufficient_quota" || code === "usage_limit_reached" || type === "rate_limit_error" || type === "usage_limit_reached") return 429;
  if (code === "authentication_error" || code === "invalid_api_key" || type === "authentication_error") return 401;
  if (code === "permission_denied" || type === "permission_error") return 403;
  if (code === "invalid_request_error" || type === "invalid_request_error") return 400;
  if (code === "server_error" || code === "overloaded_error" || type === "server_error" || type === "overloaded_error") return 503;
  return 502;
};

const codexFailureEvidence = (connection: ModelConnectionRow, failure: ModelConversionFailure | undefined): ProviderNoEffectEvidenceV1 | undefined => {
  const code = failure?.code ?? (failure?.type === "usage_limit_reached" ? failure.type : undefined);
  if (
    connection.subscriptionProfile !== "codex_subscription"
    || connection.endpoint !== "https://chatgpt.com/backend-api/codex"
    || code === undefined
    || code.length === 0
    || code.length > 64
    || !/^[\x21-\x7e]+$/.test(code)
  ) return undefined;
  return { schema: "ProviderNoEffectEvidenceV1", provider: "OpenAI", dialect: "openai_responses", code, source: "structured_error_code" };
};

/**
 * What Connect charges for one answer, as the answer's usage.enclavis says it: the cost the provider
 * reported, else Connect's estimate from priceAttempt, the price the ledger records the attempt at and
 * spend counts. An answer with no known price says null and why, never 0.
 */
/** What Connect charges for an answer, from the one price its attempt settles with. */
const answerCost = (usage: ModelUsageV1 | undefined, price: AttemptPriceV1 | undefined): WireObject => {
  const cost = usage?.costUsd ?? price?.estimatedCostUsd;
  if (cost === undefined) return { cost_usd: null, priced_by: "connect", reason: usage === undefined ? "no_usage" : "no_price" };
  return { cost_usd: cost, priced_by: "connect", price_source: usage?.costUsd !== undefined ? "provider" : price!.source, ...(price === undefined ? {} : { price_revision: price.revision }) };
};

/** The payload with the cost in the usage its protocol ends on: Chat, Responses and Messages whole, a Chat chunk, Messages' message_delta,
 *  Responses' completed event, or Gemini's usageMetadata, whole or on each stream chunk that reports it, the last holding the whole count. */
const withCost = (payload: WireObject, cost: WireObject): WireObject | undefined => {
  const type = payload.type;
  if ((type === undefined || type === "message" || type === "message_delta") && isWireObject(payload.usage)) return { ...payload, usage: { ...payload.usage, enclavis: cost } };
  if (type === undefined && isWireObject(payload.usageMetadata)) return { ...payload, usageMetadata: { ...payload.usageMetadata, enclavis: cost } };
  const response = payload.response;
  if ((type === "response.completed" || type === "response.incomplete") && isWireObject(response) && isWireObject(response.usage)) return { ...payload, response: { ...response, usage: { ...response.usage, enclavis: cost } } };
  return undefined;
};

/** A whole answer's canonical JSON with its cost added, or as it was when its shape has no usage. */
const pricedJson = (json: string, cost: WireObject): string => {
  const value = parseWireObject(JSON.parse(json));
  const priced = value === undefined ? undefined : withCost(value, cost);
  return (priced === undefined ? undefined : canonicalJson(priced)) ?? json;
};

/** Whole stream events, ended by a blank line in LF or CRLF, with the cost added to each one that ends on usage. `cost` is read only for those. */
const pricedFrames = (bytes: Buffer, cost: () => WireObject): Buffer => {
  if (!bytes.includes('"usage')) return bytes;
  return Buffer.from(bytes.toString("utf8").split(/(\r?\n\r?\n)/).map((frame) => {
    const lines = frame.split("\n");
    const data = lines.findIndex((line) => line.startsWith("data:"));
    if (data < 0 || lines.filter((line) => line.startsWith("data:")).length !== 1) return frame;
    let payload: WireObject | undefined;
    try { payload = parseWireObject(JSON.parse(lines[data]!.slice(5))); } catch { return frame; }
    const priced = payload === undefined ? undefined : withCost(payload, cost());
    if (priced === undefined) return frame;
    lines[data] = `data: ${JSON.stringify(priced)}`;
    return lines.join("\n");
  }).join(""), "utf8");
};

export {
  answerCost,
  pricedJson,
  pricedFrames,
  bodyRefuses,
  providerErrorCode,
  providerRequestId,
  retryAfterMs,
  usageFromEventValue,
  mergeUsage,
  usageFromBody,
  codexFailureStatus,
  codexFailureEvidence,
  providerRefusal,
  limitsAccount,
  withoutSecrets,
};
