import * as Dialog from "@radix-ui/react-dialog";

import { count, money, tokens } from "../../data/say";
import { ICONS } from "../icons";
import type { UsageAmountV1, UsageGroupV1 } from "../../../../../packages/connect/src/contracts/usage-types";
import { partsOf, partsWords } from "./parts";
import { ESTIMATED, number } from "./words";

/** How many calls carried a part of the tokens, said only when some did not. */
const coverage = (name: string, amount: UsageAmountV1, calls: number): string => amount.reportedCalls !== undefined && amount.reportedCalls < calls ? `${name} reported for ${number(amount.reportedCalls)} of ${count(calls, "call")}` : "";

/**
 * The period in three figures: what it was worth, its tokens and its calls. What each figure
 * holds and how much of it the providers reported waits behind one info control, so the page
 * carries no sentence of its own. A figure made only of reported prices is called Spend.
 */
export function Headline({ totals }: { readonly totals: UsageGroupV1 }) {
  const reported = totals.costUsd.value;
  const estimated = totals.estimatedCostUsd.value;
  const plan = totals.apiValueUsd.value;
  const priced = [reported, estimated, plan].filter((value) => value !== undefined);
  const spend = reported !== undefined && estimated === undefined && plan === undefined;
  const calls = totals.modelCalls + totals.toolCalls;
  const all = totals.totalTokens.value;
  const parts = partsOf(totals.inputTokens.value, totals.cachedInputTokens.value, totals.cacheWriteTokens.value, totals.outputTokens.value);
  const sums: readonly (readonly [string, number | undefined])[] = [["Reported by providers", reported], [ESTIMATED, estimated], ["Plan use at API prices", plan], ["Saved by the cache", totals.cacheSavingsUsd.value]];
  const notes = [
    totals.unpricedCalls ? `${count(totals.unpricedCalls, "call has", "calls have")} no known price and ${totals.unpricedCalls === 1 ? "is" : "are"} left out.` : "",
    ...([["Input", totals.inputTokens], ["Cached input", totals.cachedInputTokens], ["Cache writes", totals.cacheWriteTokens], ["Output", totals.outputTokens]] as const).map(([name, amount]) => coverage(name, amount, totals.modelCalls)),
    totals.reasoningTokens.value ? "Reasoning is part of output for most providers." : "",
    `Calls: ${count(totals.modelCalls, "model call")} and ${count(totals.toolCalls, "tool call")}.`,
    "Only calls through Connect are counted.",
    "Each model retry counts as a separate call.",
  ].filter(Boolean);
  return <div className="reads three">
    <div className="read">
      <span className="k">{spend ? "Spend" : "Value"}
        <Dialog.Root modal={false}>
          <span className="about">
            <Dialog.Trigger className="about-btn" aria-label="What these figures hold">{ICONS.info}</Dialog.Trigger>
            <Dialog.Portal><Dialog.Content className="about-card" aria-describedby={undefined}>
              <Dialog.Title className="about-title">What these figures hold</Dialog.Title>
              {priced.length || totals.cacheSavingsUsd.value !== undefined ? <dl>{sums.filter(([, value]) => value !== undefined).map(([name, value]) => <div key={name}><dt>{name}</dt><dd className="num">{money(value!)}</dd></div>)}</dl> : null}
              <ul>{notes.map((note) => <li key={note}>{note}</li>)}</ul>
            </Dialog.Content></Dialog.Portal>
          </span>
        </Dialog.Root>
      </span>
      <b className="v num">{priced.length ? money(priced.reduce<number>((sum, value) => sum + value!, 0)) : calls ? "No price" : money(0)}</b>
    </div>
    <div className="read">
      <span className="k">Tokens</span>
      <b className="v num"
        role={all === undefined ? undefined : "group"}
        aria-label={all === undefined ? undefined : count(all, "token")}
        title={all === undefined ? undefined : `${number(all)} tokens: ${partsWords(parts)}${totals.reasoningTokens.value ? `, ${tokens(totals.reasoningTokens.value)} reasoning` : ""}`}>
        {all === undefined ? "None" : <span aria-hidden="true">{tokens(all)}</span>}
      </b>
    </div>
    <div className="read">
      <span className="k">Calls</span>
      <b className="v num">
        {number(calls)}
        {totals.failed ? <>{" "}<span className="read-flag" title={`${count(totals.failed, "call")} failed. Details lists them.`}>{ICONS.warn}{number(totals.failed)} failed</span></> : null}
        {totals.unpricedCalls > 0 ? <>{" "}<span className="read-flag">{number(totals.unpricedCalls)} unpriced</span></> : null}
      </b>
    </div>
  </div>;
}
