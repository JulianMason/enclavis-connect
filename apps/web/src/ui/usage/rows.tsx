import { money, secs, tokens } from "../../data/say";
import { failureForPerson } from "../../product-control/plain";
import { Read } from "../charts";
import { ICONS, markIn } from "../icons";
import type { UsageFaces } from "../usage-faces";
import type { UsageCallV1, UsageDimensionV1, UsageGroupV1 } from "../../../../../packages/connect/src/contracts/usage-types";
import { partsOf } from "./parts";
import { callWords, cost, FOLDED, hitRate, ICON, number, priced, ratio, reportedBy, split, STATE, trouble, UNKEYED, when } from "./words";

/** One model or tool call: what it called, for whom, how it ended and when. */
export const UsageCallRow = ({ call, faces }: { readonly call: UsageCallV1; readonly faces?: UsageFaces | undefined }) => {
  const why = call.failure === undefined ? undefined : call.kind === "tool" ? failureForPerson(call.failure, { agent: call.agent.label, account: call.connection?.label ?? "this connection", tool: call.tool.label }) : call.failure.message.split(/(?<=[.!?])\s/)[0];
  return <li>
    <span className="row-face"><span className="ava solo">{markIn(faces?.call(call) ?? { icon: call.kind === "model" ? "models" : "connections" })}</span>
      <span className="named"><h4>{call.kind === "model" ? call.model.upstreamModelId : call.tool.label}</h4><span className="s"><span className="kind">{ICONS[call.kind === "model" ? "models" : "connections"]}{call.kind === "model" ? "Model call" : "Tool call"}</span> · {call.agent.label}{call.connection ? ` · ${call.connection.label}` : ""}</span>{why === undefined ? null : <span className="s">{why}</span>}</span></span>
    <span className="end"><span className={`state${STATE[call.lifecycle].tone}`}>{STATE[call.lifecycle].word}</span><span className="s num">{when(call.occurredAt)} · {call.kind === "model" ? split(call.tokens.input.value, call.tokens.cacheRead.value, call.tokens.cacheWrite.value, call.tokens.output.value, call.tokens.reasoning.value) : call.latencyMs.value === undefined ? "Still running" : secs(call.latencyMs.value)}</span></span>
  </li>;
};

/** What a group is called on screen: its own face's name, its label, or what its remainder folds. */
export const groupTitle = (group: UsageGroupV1, dimension: UsageDimensionV1, faces?: UsageFaces): string => {
  const { face, own } = faces?.group(dimension, group) ?? { own: false };
  return group.folded !== undefined ? `${number(group.folded)} other ${FOLDED[dimension]}` : own && face ? face.name : group.label ?? UNKEYED[dimension];
};

/** One group of calls. A group with a key narrows the page to it when picked;
 *  the remainder row sums every group past the busiest and names how many. */
export const UsageGroupRow = ({ group, dimension, faces, onPick }: { readonly group: UsageGroupV1; readonly dimension: UsageDimensionV1; readonly faces?: UsageFaces | undefined; readonly onPick?: (group: UsageGroupV1) => void }) => {
  const { face } = faces?.group(dimension, group) ?? {};
  const words = [callWords(group), group.modelCalls ? split(group.inputTokens.value, group.cachedInputTokens.value, group.cacheWriteTokens.value, group.outputTokens.value, group.reasoningTokens.value) : "", trouble(group)].filter(Boolean).join(" · ");
  const body = <>
    <span className="row-face"><span className="ava solo">{markIn(face ?? { icon: ICON[dimension] })}</span><span className="named"><h4>{groupTitle(group, dimension, faces)}</h4><span className="s">{words}</span></span></span>
    {group.costUsd.value === undefined ? null : <span className="end"><span className="s num">{money(group.costUsd.value)}</span></span>}
  </>;
  return onPick === undefined || group.key === undefined ? <li>{body}</li> : <li className="go"><button type="button" className="go-btn" onClick={() => onPick(group)}>{body}</button></li>;
};

/** How many calls, and how many went wrong. */
const CallReads = ({ totals }: { readonly totals: UsageGroupV1 }) => {
  const calls = totals.modelCalls + totals.toolCalls;
  return <div className="reads">
    {totals.modelCalls ? <Read label="Spend" value={cost(totals.costUsd)} under={priced(totals.costUsd, totals.modelCalls)} /> : null}
    <Read label="Calls" value={calls.toLocaleString("en-GB")} under={callWords(totals) || "None"} />
    <Read label="Failed" value={totals.failed.toLocaleString("en-GB")} under={calls === 0 ? "No calls" : `${ratio(totals.failed / calls * 100)}% of calls`} />
    {totals.effectUnknown ? <Read label="Result unknown" value={totals.effectUnknown.toLocaleString("en-GB")} under="Sent, no answer back" /> : null}
  </div>;
};

/** A token count said short, with the whole number on hover. */
export const Count = ({ value }: { readonly value: number | undefined }) => value === undefined ? <>Not reported</> : <span title={`${number(value)} tokens`}>{tokens(value)}</span>;

/** Where the tokens of the model calls went, part by part as each is priced. Reasoning shows when a provider reported it. */
export const TokenReads = ({ totals }: { readonly totals: UsageGroupV1 }) => {
  if (!totals.modelCalls) return null;
  const { inputTokens: input, cachedInputTokens: cached, cacheWriteTokens: writes, outputTokens: output, reasoningTokens: reasoning } = totals;
  return <div className={`reads${reasoning.value ? " five" : ""}`}>
    <Read label="Fresh input" value={<Count value={input.value === undefined ? undefined : partsOf(input.value, cached.value, writes.value).fresh} />} under={input.value === undefined ? reportedBy(input, totals.modelCalls) : "Input not read from or written to cache"} />
    <Read label="Cached input" value={<Count value={cached.value} />} under={cached.value ? `${hitRate(totals)} of input` : reportedBy(cached, totals.modelCalls)} />
    <Read label="Cache writes" value={<Count value={writes.value} />} under={reportedBy(writes, totals.modelCalls)} />
    <Read label="Output" value={<Count value={output.value} />} under={reportedBy(output, totals.modelCalls)} />
    {reasoning.value ? <Read label="Reasoning" value={<Count value={reasoning.value} />} under="Part of output for most providers" /> : null}
  </div>;
};

/** The readings of a report's totals: what its model calls cost and used, how many calls and how many went wrong. */
export const UsageTotals = ({ totals }: { readonly totals: UsageGroupV1 }) => <><CallReads totals={totals} /><TokenReads totals={totals} /></>;
