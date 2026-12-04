import { count, dayName, money, tokens } from "../../data/say";
import type { Bucket } from "../../data/types";
import { Ridge } from "../charts";
import { ICONS } from "../icons";
import { Menu, MenuContent, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../Menu";
import type { UsageBucketV1, UsageSeriesV1 } from "../../../../../packages/connect/src/contracts/usage-types";
import { PARTS, partsOf, partsSum, type Parts } from "./parts";
import type { Step } from "./report";

export type SplitBy = "none" | "model" | "harness";
const SPLIT_TABS: readonly (readonly [SplitBy, string])[] = [["none", "All"], ["model", "By model"], ["harness", "By harness"]];
/* The busiest split wears the accent itself. The ones after it step away from it, lighter and darker by turns,
   so two layers that touch never share a shade in either theme. The remainder is grey. */
const TONES = ["var(--accent)", ...[["liquid", 58], ["ink", 62], ["liquid", 30], ["ink", 34]].map(([toward, part]) => `color-mix(in srgb, var(--accent) ${part}%, var(--${toward}))`)];
const OTHER = "color-mix(in srgb, var(--ink) 32%, var(--liquid))";
const OTHER_KEY = "other";
const tokensOf = (figures: { readonly inputTokens: number; readonly outputTokens: number }): number => figures.inputTokens + figures.outputTokens;
const kindsOf = (figures: UsageBucketV1): Parts => partsOf(figures.inputTokens, figures.cachedInputTokens, figures.cacheWriteTokens, figures.outputTokens);
const monthName = (at: number): string => new Date(at).toLocaleDateString("en-GB", { month: "short", year: "numeric" });

/** Tokens over the period, a column of goo a day or a month, layered by kind of token, or by the five busiest models or harnesses. */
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
  const peak = Math.max(...days.map((day) => day.tokens), 0);
  const layered = split !== "none" && series.splitBy !== undefined;
  const chosen = SPLIT_TABS.find(([key]) => key === split)?.[1] ?? "All";
  const name = step === "day" ? dayName : monthName;
  const kinds = PARTS.map((kind) => ({ ...kind, tokens: series.buckets.reduce((sum, bucket) => sum + kindsOf(bucket)[kind.key], 0) }));
  const reasoning = series.buckets.reduce((sum, bucket) => sum + bucket.reasoningTokens, 0);
  /* A column says its parts, each with its count, then its calls and its cost. The daemon keeps one cost per call, not one per part. */
  const say = (day: Bucket) => {
    const bucket = byStart.get(day.at);
    if (!bucket) return null;
    const estimated = bucket.estimatedCostUsd;
    const cost = [bucket.costUsd ? `${money(bucket.costUsd)} spent` : "", estimated ? `${money(estimated)} estimated` : ""].filter(Boolean).join(" · ") || "No cost reported";
    const parts = kindsOf(bucket);
    return <>{count(day.calls, "call")} · {cost}
      {day.tokens ? <span className="tip-parts">{PARTS.filter((kind) => parts[kind.key]).map((kind) => <span key={kind.key}><i style={{ background: kind.tone }} />{kind.label} <b className="num">{tokens(parts[kind.key])}</b></span>)}
        {bucket.reasoningTokens ? <span><i />Reasoning <b className="num">{tokens(bucket.reasoningTokens)}</b></span> : null}</span> : null}
    </>;
  };
  const strata = (day: Bucket) => {
    const bucket = byStart.get(day.at);
    if (!bucket || day.tokens === 0) return [];
    if (!layered) {
      const parts = kindsOf(bucket), whole = partsSum(parts) || 1;
      return PARTS.map((kind) => ({ key: kind.key, part: parts[kind.key] / whole, tone: kind.tone }));
    }
    return (bucket.splits ?? []).map((part) => ({ key: part.key ?? OTHER_KEY, part: tokensOf(part) / day.tokens, tone: tone.get(part.key ?? OTHER_KEY) ?? OTHER }))
      .sort((left, right) => order.findIndex(([key]) => key === left.key) - order.findIndex(([key]) => key === right.key));
  };
  return <section className="over-time" aria-label="Tokens over time">
    <Ridge days={days} name={name} shadow={shadow} fill="var(--accent)" apart {...(peak ? { peak: `${tokens(peak)} tokens` } : {})} onPick={(day) => { const bucket = byStart.get(day.at); if (bucket) onPick(bucket); }} say={say} strata={strata} />
    {peak ? <div className="chart-foot">
      {layered ? <ul className="legend" aria-label={split === "model" ? "Models" : "Harnesses"}>
        {order.map(([key, sum]) => <li key={key}><i style={{ background: tone.get(key) }} />{sum.label}<span className="num">{tokens(sum.tokens)}</span></li>)}
      </ul> : <ul className="legend" aria-label="Kinds of token">
        {kinds.filter((kind) => kind.tokens).map((kind) => <li key={kind.key}><i style={{ background: kind.tone }} />{kind.label}<span className="num">{tokens(kind.tokens)}</span></li>)}
        {reasoning ? <li title="Part of output for most providers">Reasoning<span className="num">{tokens(reasoning)}</span></li> : null}
      </ul>}
      <Menu>
        <MenuTrigger asChild><button type="button" className="dot" aria-label={`Split the columns: ${chosen}`} title={`Split: ${chosen}`}>{ICONS.layers}</button></MenuTrigger>
        <MenuContent align="end">
          <MenuRadioGroup value={split} onValueChange={(value) => { const picked = SPLIT_TABS.find(([key]) => key === value); if (picked) onSplit(picked[0]); }}>
            {SPLIT_TABS.map(([key, label]) => <MenuRadioItem key={key} value={key}>{label}</MenuRadioItem>)}
          </MenuRadioGroup>
        </MenuContent>
      </Menu>
    </div> : null}
  </section>;
}
