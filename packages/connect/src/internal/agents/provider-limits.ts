import type { ProviderLimitWindowV1 } from "../../contracts/usage-types.js";
import type { ModelConnectionRow } from "../persistence/model-connection-store.js";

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
const limitWindow = (measure: ProviderLimitWindowV1["measure"], usedShare: number | undefined, reset: string | undefined, windowMinutes?: number): readonly ProviderLimitWindowV1[] =>
  usedShare === undefined ? [] : [{ measure, usedShare, ...(windowMinutes === undefined ? {} : { windowMinutes }), ...(reset === undefined ? {} : { resetAt: reset }) }];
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
  return limitWindow("plan", share(percent === undefined ? undefined : percent / 100), reset, minutes !== undefined && Number.isSafeInteger(minutes) && minutes > 0 && minutes <= longestLimitWindowMinutes ? minutes : undefined);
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
