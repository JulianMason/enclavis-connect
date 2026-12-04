import { count, dayName, money, tokens } from "../../data/say";
import type { Bucket } from "../../data/types";
import { Ridge } from "../charts";
import type { UsageBucketV1, UsageSeriesV1 } from "../../../../../packages/connect/src/contracts/usage-types";
import type { Step } from "./report";

export type SplitBy = "none" | "model" | "harness";
const SPLIT_TABS: readonly (readonly [SplitBy, string])[] = [["none", "All"], ["model", "By model"], ["harness", "By harness"]];
/* The busiest split wears the accent itself; each one after it a lighter wash of it, and the remainder a wash of ink. */
const TONES = [100, 72, 50, 32, 18].map((part) => part === 100 ? "var(--accent)" : `color-mix(in srgb, var(--accent) ${part}%, var(--liquid))`);
const OTHER = "color-mix(in srgb, var(--ink) 20%, var(--liquid))";
const OTHER_KEY = "other";
const tokensOf = (figures: { readonly inputTokens: number; readonly outputTokens: number }): number => figures.inputTokens + figures.outputTokens;
const monthName = (at: number): string => new Date(at).toLocaleDateString("en-GB", { month: "short", year: "numeric" });

/** Tokens over the period, a column of goo a day or a month, optionally layered by the five busiest models or harnesses. */
export function OverTime({ series, step, split, onSplit, shadow, onPick }: {
  readonly series: UsageSeriesV1;
  readonly step: Step;
  readonly split: SplitBy;
  readonly onSplit: (split: SplitBy) => void;
  readonly shadow: string;
  readonly onPick: (bucket: UsageBucketV1) => void;
}) {
  const byStart = new Map(series.buckets.map((bucket) => [Date.parse(bucket.from), bucket]));
  const days: Bucket[] = series.buckets.map((bucket) => ({ at: Date.parse(bucket.from), calls: bucket.calls, tokens: tokensOf(bucket), list: bucket.costUsd + bucket.estimatedCostUsd }));
  const sums = new Map<string, { readonly label: string; tokens: number }>();
  for (const bucket of series.buckets) for (const part of bucket.splits ?? []) {
    const key = part.key ?? OTHER_KEY;
    const sum = sums.get(key) ?? { label: part.label, tokens: 0 };
    sum.tokens += tokensOf(part);
    sums.set(key, sum);
  }
  const order = [...sums.entries()].sort(([leftKey, left], [rightKey, right]) => Number(leftKey === OTHER_KEY) - Number(rightKey === OTHER_KEY) || right.tokens - left.tokens);
  const tone = new Map(order.map(([key], index) => [key, key === OTHER_KEY ? OTHER : TONES[Math.min(index, TONES.length - 1)]!]));
  const layered = split !== "none" && series.splitBy !== undefined;
  const name = step === "day" ? dayName : monthName;
  const say = (day: Bucket) => {
    const bucket = byStart.get(day.at);
    const estimated = bucket?.estimatedCostUsd ?? 0;
    return [`${tokens(day.tokens)} tokens`, count(day.calls, "call"), bucket?.costUsd ? `${money(bucket.costUsd)} spent` : "", estimated ? `${money(estimated)} estimated` : ""].filter(Boolean).join(" · ");
  };
  const strata = (day: Bucket) => {
    const parts = byStart.get(day.at)?.splits ?? [];
    return day.tokens === 0 ? [] : parts.map((part) => ({ key: part.key ?? OTHER_KEY, part: tokensOf(part) / day.tokens, tone: tone.get(part.key ?? OTHER_KEY) ?? OTHER }))
      .sort((left, right) => order.findIndex(([key]) => key === left.key) - order.findIndex(([key]) => key === right.key));
  };
  return <section className="over-time" aria-label="Tokens over time">
    <div className="a-head row"><span>Tokens over time</span>
      <div className="seg small" role="tablist" aria-label="Split the columns">{SPLIT_TABS.map(([key, label]) => <button key={key} type="button" role="tab" aria-selected={split === key} onClick={() => onSplit(key)}>{label}</button>)}</div>
    </div>
    <Ridge days={days} name={name} shadow={shadow} onPick={(day) => { const bucket = byStart.get(day.at); if (bucket) onPick(bucket); }} say={say} {...(layered ? { strata } : {})} />
    {layered && order.length ? <ul className="legend" aria-label={split === "model" ? "Models" : "Harnesses"}>
      {order.map(([key, sum]) => <li key={key}><i style={{ background: tone.get(key) }} />{sum.label}<span className="num">{tokens(sum.tokens)}</span></li>)}
    </ul> : null}
    <p className="a-note">{step === "day" ? "A column a day, in your time zone." : "A column a month, in your time zone."} Pick a column to read just that {step}.</p>
  </section>;
}
