import { OAUTH_SUBSCRIPTIONS } from "../../contracts/oauth-subscriptions.js";
import type { PlanReportV1, ProviderLimitWindowV1 } from "../../contracts/usage-types.js";
import { isGoKey, isPlan, planOf } from "../credentials/oauth-profile.js";
import type { ModelConnectionRow } from "../persistence/model-connection-store.js";
import { claudeOAuthIdentity, codexUserAgent } from "../upstream/model-probe.js";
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
type Named = Pick<ProviderLimitWindowV1, "name" | "limitId">;
const limitWindow = (measure: ProviderLimitWindowV1["measure"], usedShare: number | undefined, reset: string | undefined, windowMinutes?: number, named: Named = {}): readonly ProviderLimitWindowV1[] =>
  usedShare === undefined ? [] : [{ measure, usedShare, ...(windowMinutes === undefined ? {} : { windowMinutes }), ...(reset === undefined ? {} : { resetAt: reset }), ...named }];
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

type PlanConnection = Parameters<typeof planOf>[0];

/** The least time between two plan use reads of one connection, however often the Usage screen asks. */
export const planReadGapMs = 5 * 60_000;

export interface PlanUsageReading { readonly plan?: string; readonly windows: readonly ProviderLimitWindowV1[] }

/**
 * How one plan's use is read: the address and the headers its provider's own client sends there beside the bearer
 * sign in, the header that names the sign in's own account, an account the read must name that is read first from
 * another route, and how the answer reads.
 */
export interface PlanRead {
  readonly url: string;
  readonly headers: Headers;
  readonly signInAccount?: string;
  readonly account?: { readonly url: string; readonly field: string; readonly header: string };
  /** The read takes the signed in token, which a plan that mints its model key keeps as the refresh token, and not the model key. */
  readonly signedIn?: true;
  /** The read is a POST naming the sign in's Cloud Code project, kept as its account. */
  readonly project?: true;
  readonly answer: (body: WireValue, readAt: number) => PlanUsageReading | undefined;
}

const field = (value: WireValue | undefined): number | undefined => isWireNumber(value) ? value : isWireText(value) ? figure(value) : undefined;
const label = (value: WireValue | undefined): string | undefined => isWireText(value) && value.trim().length > 0 ? value.trim().slice(0, 128) : undefined;
const clamped = (used: number, limit: number): number => Math.min(1, Math.max(0, used / limit));
const isoReset = (value: WireValue | undefined, readAt: number): string | undefined => isWireText(value) ? resetAt(Date.parse(value), readAt) : undefined;
/** A share said as a percent, 0 to 100. */
const percentShare = (value: WireValue | undefined): number | undefined => { const percent = field(value); return percent === undefined ? undefined : clamped(percent, 100); };
const week = 10_080;
/** A month, as the screen names it; each provider's month ends on its own reset. */
const month = 30 * 1440;

/** One Codex window: RateLimitWindowSnapshot, with used_percent, limit_window_seconds, reset_at and reset_after_seconds. */
const codexReadWindow = (value: WireValue | undefined, readAt: number, named?: Named): readonly ProviderLimitWindowV1[] => {
  if (!isWireObject(value)) return [];
  const seconds = field(value.limit_window_seconds);
  const at = field(value.reset_at);
  const after = field(value.reset_after_seconds);
  const reset = resetAt(at !== undefined ? at * second : after === undefined ? undefined : readAt + after * second, readAt);
  return limitWindow("plan", percentShare(value.used_percent), reset, planMinutes(seconds === undefined || seconds % 60 !== 0 ? undefined : seconds / 60), named);
};
const codexReadDetails = (value: WireValue | undefined, readAt: number, named?: Named): readonly ProviderLimitWindowV1[] =>
  isWireObject(value) ? [...codexReadWindow(value.primary_window, readAt, named), ...codexReadWindow(value.secondary_window, readAt, named)] : [];
/** The names Codex shows for a limit it names by model (openai/codex, tui model_catalog model_display_name); any other shows as sent. */
const codexLimitNames: Readonly<Record<string, string>> = { "gpt-reserve": "Luna Reserve" };
const codexNamed = (limitId: string | undefined): Named | undefined => {
  if (limitId === undefined) return undefined;
  const name = codexLimitNames[limitId.toLowerCase()];
  return name === undefined ? { name: limitId } : { name, limitId };
};

/** Codex's RateLimitStatusPayload: plan_type, rate_limit, and additional_rate_limits each named by limit_name. */
const codexUsageRead = (body: WireValue, readAt: number): PlanUsageReading | undefined => {
  if (!isWireObject(body)) return undefined;
  const extra = isWireArray(body.additional_rate_limits) ? body.additional_rate_limits.flatMap((item) => isWireObject(item) ? codexReadDetails(item.rate_limit, readAt, codexNamed(label(item.limit_name) ?? label(item.metered_feature))) : []) : [];
  const plan = label(body.plan_type);
  return { ...(plan === undefined || plan === "unknown" ? {} : { plan }), windows: [...codexReadDetails(body.rate_limit, readAt), ...extra] };
};

/**
 * Claude's oauth usage answer, as Claude Code's /usage reads it: five_hour and seven_day, seven_day_sonnet, and the
 * limits rows of kind weekly_scoped each named for one model. Utilization is a percent; a null one is not shown.
 */
const claudeUsageRead = (body: WireValue, readAt: number): PlanUsageReading | undefined => {
  if (!isWireObject(body) || !["five_hour", "seven_day", "limits"].some((key) => key in body)) return undefined;
  const window = (value: WireValue | undefined, minutes: number, named?: Named) => isWireObject(value) ? limitWindow("plan", percentShare(value.utilization), isoReset(value.resets_at, readAt), minutes, named) : [];
  const scoped = isWireArray(body.limits) ? body.limits.flatMap((item) => {
    if (!isWireObject(item) || item.kind !== "weekly_scoped" || !isWireObject(item.scope) || !isWireObject(item.scope.model)) return [];
    const name = label(item.scope.model.display_name);
    return name === undefined ? [] : limitWindow("plan", percentShare(item.percent), isoReset(item.resets_at, readAt), week, { name });
  }) : [];
  const sonnet = scoped.some((item) => item.name?.toLowerCase() === "sonnet") ? [] : window(body.seven_day_sonnet, week, { name: "Sonnet" });
  return { windows: [...window(body.five_hour, 300), ...window(body.seven_day, week), ...sonnet, ...scoped] };
};

/** Kimi Code's usages answer (MoonshotAI/kimi-code, managed-usage): limit_5h, limit_7d and limit_month_total, each a used_ratio from 0 to 1 and a reset_time. */
const kimiUsageRead = (body: WireValue, readAt: number): PlanUsageReading | undefined => {
  if (!isWireObject(body) || !isWireObject(body.usages)) return undefined;
  const usages = body.usages;
  return { windows: ([["limit_5h", 300], ["limit_7d", week], ["limit_month_total", month]] as const).flatMap(([key, minutes]) => {
    const entry = usages[key];
    const ratio = isWireObject(entry) ? field(entry.used_ratio) : undefined;
    return isWireObject(entry) ? limitWindow("plan", ratio === undefined ? undefined : clamped(ratio, 1), isoReset(entry.reset_time, readAt), minutes) : [];
  }) };
};

/** OpenCode Go's usage answer (opencode.ai docs, Go, Usage): rolling for the five hour limit, weekly and monthly, each a percent and resetsAt. */
const goUsageRead = (body: WireValue, readAt: number): PlanUsageReading | undefined => {
  if (!isWireObject(body) || !isWireObject(body.usage)) return undefined;
  const usage = body.usage;
  return { windows: ([["rolling", 300], ["weekly", week], ["monthly", month]] as const).flatMap(([key, minutes]) => {
    const meter = usage[key];
    return isWireObject(meter) ? limitWindow("plan", percentShare(meter.percent), isoReset(meter.resetsAt, readAt), minutes) : [];
  }) };
};

/**
 * Grok's billing answer (xai-org/grok-build, shell billing): config.creditUsagePercent over config.currentPeriod, a week or
 * a month, or the older used over monthlyLimit to billingPeriodEnd; subscription_tier names the plan.
 */
const grokUsageRead = (body: WireValue, readAt: number): PlanUsageReading | undefined => {
  if (!isWireObject(body) || !isWireObject(body.config)) return undefined;
  const config = body.config;
  const period = isWireObject(config.currentPeriod) ? config.currentPeriod : {};
  const cents = (value: WireValue | undefined) => isWireObject(value) ? field(value.val) ?? 0 : undefined;
  const limit = cents(config.monthlyLimit);
  const used = cents(config.used);
  const share = percentShare(config.creditUsagePercent) ?? (limit === undefined || used === undefined || limit <= 0 ? undefined : clamped(used, limit));
  const kind = isWireText(period.type) ? period.type : "";
  const minutes = kind.includes("WEEKLY") ? week : kind.includes("MONTHLY") || config.creditUsagePercent === undefined ? month : undefined;
  const plan = label(body.subscription_tier);
  return { ...(plan === undefined ? {} : { plan }), windows: limitWindow("plan", share, isoReset(period.end ?? config.billingPeriodEnd, readAt), minutes) };
};

/**
 * Copilot's user answer, as CLIProxyAPI's Management Center reads it (copilot quota): quota_snapshots.premium_interactions with
 * percent_remaining, none when unlimited. Premium requests reset on the 1st of each month at 00:00 UTC (docs.github.com, Copilot requests).
 */
const copilotUsageRead = (body: WireValue, readAt: number): PlanUsageReading | undefined => {
  if (!isWireObject(body) || !isWireObject(body.quota_snapshots)) return undefined;
  const premium = body.quota_snapshots.premium_interactions;
  if (!isWireObject(premium) || premium.unlimited === true) return { windows: [] };
  const left = field(premium.percent_remaining);
  const now = new Date(readAt);
  const reset = resetAt(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1), readAt);
  return { windows: limitWindow("plan", left === undefined || left < 0 || left > 100 ? undefined : clamped(100 - left, 100), reset, month, { name: "Premium requests" }) };
};

/** The windows Antigravity names a bucket by (CLIProxyAPI Management Center, antigravityPeriodHours). */
const antigravityWindows: Readonly<Record<string, number>> = { "5h": 300, "five-hour": 300, five_hour: 300, weekly: week, week };
/** A remaining fraction, 0 to 1, or said as a percent such as "40%". */
const remaining = (value: WireValue | undefined): number | undefined => {
  if (!isWireText(value) || !value.trim().endsWith("%")) return share(field(value));
  const percent = figure(value.trim().slice(0, -1));
  return percent === undefined ? undefined : share(percent / 100);
};
/**
 * Antigravity's quota summary, as CLIProxyAPI's Management Center reads it (antigravity quota): groups, each named and
 * holding buckets with a remainingFraction, a window of five hours or a week, and a resetTime.
 */
const antigravityUsageRead = (body: WireValue, readAt: number): PlanUsageReading | undefined => {
  if (!isWireObject(body) || !isWireArray(body.groups)) return undefined;
  return { windows: body.groups.flatMap((group) => !isWireObject(group) || !isWireArray(group.buckets) ? [] : group.buckets.flatMap((bucket) => {
    if (!isWireObject(bucket)) return [];
    const left = remaining(bucket.remainingFraction ?? bucket.remaining_fraction);
    const name = [label(group.displayName ?? group.display_name), label(bucket.displayName ?? bucket.display_name) ?? label(bucket.description)].filter((part) => part !== undefined).join(", ").slice(0, 128);
    return limitWindow("plan", left === undefined ? undefined : 1 - left, isoReset(bucket.resetTime ?? bucket.reset_time, readAt), isWireText(bucket.window) ? antigravityWindows[bucket.window.trim().toLowerCase()] : undefined, name === "" ? {} : { name });
  })) };
};

/** Where Codex reads plan use: the ChatGPT backend's usage route beside its Codex route (openai/codex, backend-client). */
const codexUsageUrl = (endpoint: string): string | undefined => /\/codex\/?$/.test(endpoint) ? endpoint.replace(/\/codex\/?$/, "/wham/usage") : undefined;
/** Where Claude Code reads plan use for /usage, with the headers it sends there. */
const claudeUsageUrl = new URL("/api/oauth/usage", OAUTH_SUBSCRIPTIONS.claude_subscription.modelEndpoint).href;
/** Grok's own client reads billing through its CLI proxy, naming the account it reads first from the proxy's user route. */
const grokProxy = "https://cli-chat-proxy.grok.com/v1";
/** The Grok client version the read names itself as (xai-org/grok-build, xai-grok-version). */
const grokClient = { "x-xai-token-auth": "xai-grok-cli", "x-grok-client-version": "1.0.45", "x-grok-client-mode": "interactive" } as const;

/** How a plan connection's use is read without a model call, if its provider offers that. */
export const planReadOf = (connection: PlanConnection): PlanRead | undefined => {
  const plan = planOf(connection);
  if (plan === undefined) return isGoKey(connection) ? { url: `${connection.endpoint.replace(/\/+$/, "")}/usage`, headers: {}, answer: goUsageRead } : undefined;
  if (plan === OAUTH_SUBSCRIPTIONS.codex_subscription) { const url = codexUsageUrl(connection.endpoint); return url === undefined ? undefined : { url, headers: { "user-agent": codexUserAgent() }, signInAccount: "chatgpt-account-id", answer: codexUsageRead }; }
  if (plan === OAUTH_SUBSCRIPTIONS.claude_subscription) return { url: claudeUsageUrl, answer: claudeUsageRead, headers: { "anthropic-beta": "oauth-2025-04-20", "content-type": "application/json", "user-agent": claudeOAuthIdentity["user-agent"] } };
  if (plan === OAUTH_SUBSCRIPTIONS.kimi_code) return { url: `${plan.modelEndpoint}/usages`, headers: {}, answer: kimiUsageRead };
  if (plan === OAUTH_SUBSCRIPTIONS.github_copilot) return { url: "https://api.github.com/copilot_internal/user", headers: plan.signInAgent === undefined ? {} : { "user-agent": plan.signInAgent }, signedIn: true, answer: copilotUsageRead };
  if (plan === OAUTH_SUBSCRIPTIONS.antigravity) return { url: `${plan.modelEndpoint}/v1internal:retrieveUserQuotaSummary`, headers: { ...plan.headers, "content-type": "application/json" }, project: true, answer: antigravityUsageRead };
  if (plan === OAUTH_SUBSCRIPTIONS.xai_grok) return { url: `${grokProxy}/billing?format=credits`, headers: grokClient, account: { url: `${grokProxy}/user`, field: "userId", header: "x-userid" }, answer: grokUsageRead };
  return undefined;
};

/** How a plan connection's provider reports plan use; nothing for a key, which has rate limits and no plan. */
export const planReportOf = (connection: PlanConnection): PlanReportV1 | undefined =>
  !isPlan(connection) ? undefined : planReadOf(connection) !== undefined ? "read" : connection.subscriptionProfile === "generic_oauth" ? "none" : "answers";

/** What a plan use read answered, or nothing for a body that is not the provider's documented shape. */
export const planUsageFrom = (read: PlanRead, body: string, readAt: number): PlanUsageReading | undefined => {
  let value: WireValue | undefined;
  try { value = parseWireValue(JSON.parse(body)); } catch { return undefined; }
  return value === undefined ? undefined : read.answer(value, readAt);
};
