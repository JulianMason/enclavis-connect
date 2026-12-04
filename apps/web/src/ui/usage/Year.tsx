import { count, dayName, tokens } from "../../data/say";
import type { UsageBucketV1 } from "../../../../../packages/connect/src/contracts/usage-types";

const tokensOf = (bucket: UsageBucketV1): number => bucket.inputTokens + bucket.outputTokens;
/** How dark a day is drawn: nothing, or one of four steps of the busiest day's tokens. */
export const levelOf = (bucket: UsageBucketV1, top: number): number => bucket.calls === 0 ? 0 : Math.max(1, Math.ceil(Math.sqrt(tokensOf(bucket) / Math.max(top, 1)) * 4));

/** Days in a row with at least one call: the run that reaches today or yesterday, and the longest. */
export const streaks = (days: readonly UsageBucketV1[]): { readonly current: number; readonly longest: number; readonly active: number } => {
  let run = 0;
  let longest = 0;
  for (const day of days) { run = day.calls ? run + 1 : 0; longest = Math.max(longest, run); }
  const trail = (list: readonly UsageBucketV1[]): number => { const gap = list.findLastIndex((day) => day.calls === 0); return list.length - 1 - gap; };
  return { current: days.at(-1)?.calls === 0 ? trail(days.slice(0, -1)) : run, longest, active: days.filter((day) => day.calls > 0).length };
};

/** A year of days as a map of weeks, one column a week from Monday, darker for more tokens. */
export function Year({ days }: { readonly days: readonly UsageBucketV1[] }) {
  const top = Math.max(...days.map(tokensOf), 1);
  const { current, longest, active } = streaks(days);
  const first = days[0];
  const last = days.at(-1);
  return <section className="year" aria-label="The last year">
    <p className="a-head">The last year</p>
    <div className="heat" role="img" aria-label={`${count(active, "active day")} in the last year. Longest run ${count(longest, "day")}.`}>
      {days.map((day) => <span key={day.from} data-level={levelOf(day, top)} title={`${dayName(Date.parse(day.from))}: ${day.calls ? `${tokens(tokensOf(day))} tokens, ${count(day.calls, "call")}` : "no calls"}`} />)}
    </div>
    <p className="ridge-axis"><span>{first ? dayName(Date.parse(first.from)) : ""}</span><span>{last ? "Today" : ""}</span></p>
    <p className="a-note">{count(active, "active day")} · current run {count(current, "day")} · longest run {count(longest, "day")}</p>
  </section>;
}
