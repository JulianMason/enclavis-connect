import { count, listed, money } from "../../data/say";
import { Read } from "../charts";
import type { UsageGroupV1 } from "../../../../../packages/connect/src/contracts/usage-types";
import { Count, TokenReads } from "./rows";
import { ESTIMATED, number } from "./words";

/** The period in figures: what was spent, what plan use was worth, the calls and what the cache saved, then the tokens
 *  part by part as each is priced, with their sum only as a quiet line under them.
 *  A reported figure and an estimated one are never added together; an estimate always says it is one. */
export function Headline({ totals }: { readonly totals: UsageGroupV1 }) {
  const reported = totals.costUsd.value;
  const estimated = totals.estimatedCostUsd.value;
  const value = totals.apiValueUsd.value;
  const calls = totals.modelCalls + totals.toolCalls;
  const parts = [estimated ? `${money(estimated)} of the spend` : "", value !== undefined ? "the API value" : "", totals.cacheSavingsUsd.value !== undefined ? "the cache savings" : ""].filter(Boolean);
  return <>
    <div className="reads">
      <Read label="Spend" value={reported !== undefined ? money(reported) : estimated !== undefined ? money(estimated) : "None reported"}
        under={reported !== undefined ? estimated ? `Reported, plus ${money(estimated)} estimated` : "Reported by providers" : estimated !== undefined ? ESTIMATED : "No provider sent a price"} />
      <Read label="API value" value={value === undefined ? "No plan use" : money(value)} under={value === undefined ? "Calls on a plan show here" : "Plan use at API prices"} />
      <Read label="Calls" value={calls.toLocaleString("en-GB")} under={totals.failed ? `${number(totals.failed)} failed` : "None failed"} />
      <Read label="Cache savings" value={totals.cacheSavingsUsd.value === undefined ? "None" : money(totals.cacheSavingsUsd.value)} under={totals.cachedInputTokens.value ? "Cached input at its lower price" : "Nothing read from cache"} />
    </div>
    <TokenReads totals={totals} />
    {totals.totalTokens.value ? <p className="a-note token-sum"><Count value={totals.totalTokens.value} /> tokens in all</p> : null}
    {parts.length || totals.unpricedCalls ? <p className="a-note estimate-note">
      {parts.length ? <><em className="said estimate">{ESTIMATED}</em> {`Covers ${listed(parts)}.`} </> : null}
      {totals.unpricedCalls ? `${count(totals.unpricedCalls, "call has", "calls have")} no known price. ${totals.unpricedCalls === 1 ? "It is" : "They are"} not in these figures.` : null}
    </p> : null}
  </>;
}
