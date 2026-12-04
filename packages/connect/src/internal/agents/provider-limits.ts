import { OAUTH_SUBSCRIPTIONS } from "../../contracts/oauth-subscriptions.js";
import type { PlanReportV1, ProviderLimitWindowV1 } from "../../contracts/usage-types.js";
import { isClientCredentialsAccountLabel, isOAuthAccountLabel } from "../credentials/oauth-audience.js";
import type { ModelConnectionRow } from "../persistence/model-connection-store.js";
import { isWireArray, isWireNumber, isWireObject, isWireText, parseWireValue, type WireValue } from "./wire-value.js";

type Headers = Readonly<Record<string, string>>;
type Reader = (headers: Headers, readAt: number) => readonly ProviderLimitWindowV1[];

const second = 1000;
const latestReset = 400 * 86_400_000;
/** The longest window a provider plan can name: 366 days. A longer one is a bad reading, not a plan. */
export const longestLimitWindowMinutes = 366 * 24 * 60;
const figure = (text: string | undefined): number | undefined => text !== undefined && /^\d+(\.\d+)?$/.test(text.trim()) ? Number(text) : undefined;
const share = (value: number | undefined): number | undefined => value !== undefined && Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined;
/** A reset the provider names, kept only when it falls between a day ago and about a year ahead. */
const resetAt = (at: number | undefined, readAt: number): string | undefined => at !== undefined && Number.isFinite(at) && at > readAt - 86_400_000 && at < readAt + latestReset ? new Date(at).toISOString() : undefined;
const epochSeconds = (text: string | undefined): number | undefined => { const value = figure(text); return value === undefined ? undefined : value * second; };
/** OpenAI writes a reset as a span such as "6m0s", "1.5s" or "20ms". */
const span = (text: string | undefined): number | undefined => {
  const parts = text?.trim().match(/^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m(?!s))?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/);
  if (parts === undefined || parts === null || parts.slice(1).every((part) => part === undefined)) return undefined;
  const [hours, minutes, seconds, millis] = parts.slice(1).map((part) => Number(part ?? 0)) as [number, number, number, number];
  return ((hours * 60 + minutes) * 60 + seconds) * second + millis;
};
const limitWindow = (measure: ProviderLimitWindowV1["measure"], usedShare: number | undefined, reset: string | undefined, windowMinutes?: number, name?: string): readonly ProviderLimitWindowV1[] =>
  usedShare === undefined ? [] : [{ measure, usedShare, ...(windowMinutes === undefined ? {} : { windowMinutes }), ...(reset === undefined ? {} : { resetAt: reset }), ...(name === undefined ? {} : { name }) }];
const planMinutes = (minutes: number | undefined): number | undefined => minutes !== undefined && Number.isSafeInteger(minutes) && minutes > 0 && minutes <= longestLimitWindowMinutes ? minutes : undefined;
/** Used share from a limit and what remains of it; a limit of nothing is no reading. */
const usedOf = (limit: number | undefined, remaining: number | undefined): number | undefined => limit === undefined || remaining === undefined || limit <= 0 || remaining > limit ? undefined : share((limit - remaining) / limit);
const measures = [["requests", "requests"], ["tokens", "tokens"], ["input-tokens", "input_tokens"], ["output-tokens", "output_tokens"]] as const;

/* One table per provider family, read only from headers the provider documents or sends today. */
const claudePlan: Reader = (headers, readAt) => ([["5h", 300], ["7d", 10_080]] as const).flatMap(([name, minutes]) =>
  limitWindow("plan", share(figure(headers[`anthropic-ratelimit-unified-${name}-utilization`])), resetAt(epochSeconds(headers[`anthropic-ratelimit-unified-${name}-reset`]), readAt), minutes));
const codexPlan: Reader = (headers, readAt) => (["primary", "secondary"] as const).flatMap((slot) => {
  const percent = figure(headers[`x-codex-${slot}-used-percent`]);
  const minutes = figure(headers[`x-codex-${slot}-window-minutes`]);
  const after = figure(headers[`x-codex-${slot}-reset-after-seconds`]);
  const reset = resetAt(epochSeconds(headers[`x-codex-${slot}-reset-at`]) ?? (after === undefined ? undefined : readAt + after * second), readAt);
  return limitWindow("plan", share(percent === undefined ? undefined : percent / 100), reset, planMinutes(minutes));
});
const anthropicKey: Reader = (headers, readAt) => measures.flatMap(([name, measure]) =>
  limitWindow(measure, usedOf(figure(headers[`anthropic-ratelimit-${name}-limit`]), figure(headers[`anthropic-ratelimit-${name}-remaining`])), resetAt(Date.parse(headers[`anthropic-ratelimit-${name}-reset`] ?? ""), readAt)));
const openAiKey: Reader = (headers, readAt) => (["requests", "tokens"] as const).flatMap((measure) => {
  const after = span(headers[`x-ratelimit-reset-${measure}`]);
  return limitWindow(measure, usedOf(figure(headers[`x-ratelimit-limit-${measure}`]), figure(headers[`x-ratelimit-remaining-${measure}`])), resetAt(after === undefined ? undefined : readAt + after, readAt));
});

/** Which tables a connection's answers are read with. */
const readersFor = (connection: ModelConnectionRow): readonly Reader[] =>
  connection.subscriptionProfile === "claude_subscription" ? [claudePlan, anthropicKey]
    : connection.subscriptionProfile === "codex_subscription" ? [codexPlan]
      : connection.wireProfile === "anthropic_api" ? [anthropicKey]
        : [openAiKey];

/**
 * The plan use and rate limits one answer reported, read from its headers.
 * A value that is missing, malformed or out of range is dropped, never guessed.
 */
export const providerLimitsFrom = (connection: ModelConnectionRow, headers: Headers, readAt: number): readonly ProviderLimitWindowV1[] =>
  readersFor(connection).flatMap((read) => read(headers, readAt));

/* Plan use read without a model call, as each provider's own client reads it with the same sign in. */

/** Where Codex reads plan use: the ChatGPT backend's usage route beside its Codex route (openai/codex, backend-client). */
const codexUsageUrl = (endpoint: string): string | undefined => /\/codex\/?$/.test(endpoint) ? endpoint.replace(/\/codex\/?$/, "/wham/usage") : undefined;
const kimiCodePath = new URL(OAUTH_SUBSCRIPTIONS.kimi_code.modelEndpoint).pathname;
/** Where Kimi Code reads plan use: the usages route under its coding address (MoonshotAI/kimi-cli, /usage). */
const kimiUsageUrl = (endpoint: string): string | undefined => { try { return new URL(endpoint).pathname.replace(/\/+$/, "") === kimiCodePath ? `${endpoint.replace(/\/+$/, "")}/usages` : undefined; } catch { return undefined; } };
type PlanConnection = Pick<ModelConnectionRow, "accountLabel" | "subscriptionProfile" | "endpoint">;
const signedIn = (connection: PlanConnection): boolean => isOAuthAccountLabel(connection.accountLabel) && !isClientCredentialsAccountLabel(connection.accountLabel);

/** Where a plan connection's use can be read without a model call, if its provider offers that. */
export const planUsageUrl = (connection: PlanConnection): string | undefined =>
  connection.subscriptionProfile === "codex_subscription" ? codexUsageUrl(connection.endpoint)
    : connection.subscriptionProfile === "generic_oauth" && signedIn(connection) ? kimiUsageUrl(connection.endpoint) : undefined;

/** How a plan connection's provider reports plan use; nothing for a key, which has rate limits and no plan. */
export const planReportOf = (connection: PlanConnection): PlanReportV1 | undefined =>
  planUsageUrl(connection) !== undefined ? "read"
    : connection.subscriptionProfile === "codex_subscription" || connection.subscriptionProfile === "claude_subscription" ? "answers"
      : signedIn(connection) ? "none" : undefined;

export interface PlanUsageReading { readonly plan?: string; readonly windows: readonly ProviderLimitWindowV1[] }
const field = (value: WireValue | undefined): number | undefined => isWireNumber(value) ? value : isWireText(value) ? figure(value) : undefined;
const label = (value: WireValue | undefined): string | undefined => isWireText(value) && value.trim().length > 0 ? value.trim().slice(0, 128) : undefined;
const clamped = (used: number, limit: number): number => Math.min(1, Math.max(0, used / limit));

/** One Codex window: RateLimitWindowSnapshot, with used_percent, limit_window_seconds, reset_at and reset_after_seconds. */
const codexReadWindow = (value: WireValue | undefined, readAt: number, name?: string): readonly ProviderLimitWindowV1[] => {
  if (!isWireObject(value)) return [];
  const percent = field(value.used_percent);
  const seconds = field(value.limit_window_seconds);
  const at = field(value.reset_at);
  const after = field(value.reset_after_seconds);
  const reset = resetAt(at !== undefined ? at * second : after === undefined ? undefined : readAt + after * second, readAt);
  return limitWindow("plan", percent === undefined ? undefined : clamped(percent, 100), reset, planMinutes(seconds === undefined || seconds % 60 !== 0 ? undefined : seconds / 60), name);
};
const codexReadDetails = (value: WireValue | undefined, readAt: number, name?: string): readonly ProviderLimitWindowV1[] =>
  isWireObject(value) ? [...codexReadWindow(value.primary_window, readAt, name), ...codexReadWindow(value.secondary_window, readAt, name)] : [];

/** Codex's RateLimitStatusPayload: plan_type, rate_limit, and additional_rate_limits each named by limit_name. */
const codexUsageRead = (body: WireValue, readAt: number): PlanUsageReading | undefined => {
  if (!isWireObject(body)) return undefined;
  const extra = isWireArray(body.additional_rate_limits) ? body.additional_rate_limits.flatMap((item) => isWireObject(item) ? codexReadDetails(item.rate_limit, readAt, label(item.limit_name) ?? label(item.metered_feature)) : []) : [];
  const plan = label(body.plan_type);
  return { ...(plan === undefined || plan === "unknown" ? {} : { plan }), windows: [...codexReadDetails(body.rate_limit, readAt), ...extra] };
};

const kimiUnits: Readonly<Record<string, number>> = { MINUTE: 1, HOUR: 60, DAY: 1440 };
/** One Kimi Code row: limit with used or remaining, and a reset as a time or as seconds from now. */
const kimiRow = (detail: WireValue | undefined, readAt: number, windowMinutes: number | undefined, name: string | undefined): readonly ProviderLimitWindowV1[] => {
  if (!isWireObject(detail)) return [];
  const limit = field(detail.limit);
  const remaining = field(detail.remaining);
  const used = field(detail.used) ?? (limit === undefined || remaining === undefined ? undefined : limit - remaining);
  const at = ["reset_at", "resetAt", "reset_time", "resetTime"].map((key) => detail[key]).find(isWireText);
  const after = ["reset_in", "resetIn", "ttl"].map((key) => field(detail[key])).find((value) => value !== undefined);
  const reset = resetAt(at !== undefined ? Date.parse(at) : after === undefined ? undefined : readAt + after * second, readAt);
  return limitWindow("plan", limit === undefined || used === undefined || limit <= 0 ? undefined : clamped(used, limit), reset, windowMinutes, label(detail.name) ?? label(detail.title) ?? name);
};

/** Kimi Code's usages answer: a summary its client calls the weekly limit, and limits that each name a window. */
const kimiUsageRead = (body: WireValue, readAt: number): PlanUsageReading | undefined => {
  if (!isWireObject(body)) return undefined;
  const limits = isWireArray(body.limits) ? body.limits.flatMap((item) => {
    if (!isWireObject(item)) return [];
    const window = isWireObject(item.window) ? item.window : item;
    const duration = field(window.duration);
    const unit = isWireText(window.timeUnit) ? Object.entries(kimiUnits).find(([name]) => (window.timeUnit as string).includes(name))?.[1] : undefined;
    return kimiRow(isWireObject(item.detail) ? item.detail : item, readAt, planMinutes(duration === undefined || unit === undefined ? undefined : duration * unit), label(item.name) ?? label(item.title) ?? label(item.scope));
  }) : [];
  return { windows: [...kimiRow(body.usage, readAt, 10_080, undefined), ...limits] };
};

/** What a plan use read answered, or nothing for a body that is not the provider's documented shape. */
export const planUsageFrom = (connection: PlanConnection, body: string, readAt: number): PlanUsageReading | undefined => {
  let value: WireValue | undefined;
  try { value = parseWireValue(JSON.parse(body)); } catch { return undefined; }
  if (value === undefined) return undefined;
  return connection.subscriptionProfile === "codex_subscription" ? codexUsageRead(value, readAt) : kimiUsageRead(value, readAt);
};
