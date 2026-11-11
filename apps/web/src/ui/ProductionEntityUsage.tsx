import { useMemo, useState } from "react";

import type { UsageAmountV1, UsageCallV1, UsageSnapshotV1 } from "../../../../packages/connect/src/contracts/types";
import type { Thing } from "../data/types";

const amount = (calls: readonly UsageCallV1[], read: (call: UsageCallV1) => UsageAmountV1): string => {
  const values = calls.map(read).flatMap((item) => item.value === undefined ? [] : [item.value]);
  return values.length === 0 ? "Unavailable" : values.reduce((sum, value) => sum + value, 0).toLocaleString("en-GB", { maximumFractionDigits: 2 });
};

const belongsTo = (thing: Thing, call: UsageCallV1): boolean => {
  const selector = thing.usageControl;
  if (selector === undefined) return false;
  if (selector.kind === "provider") return selector.connectionIds.includes(call.connection.connectionId);
  if (selector.kind === "connection") return selector.connectionId === call.connection.connectionId;
  if (selector.kind === "agent") return selector.attachmentId === call.agent.attachmentId;
  return selector.connectionId === call.connection.connectionId
    && selector.connectionGeneration === call.connection.generation
    && selector.operationKey === call.model.upstreamModelId;
};

/** Entity detail usage derived only from the invocation ledger projection. */
export function ProductionEntityUsage({ thing, usage }: { readonly thing: Thing; readonly usage: UsageSnapshotV1 }) {
  const [windowKey, setWindowKey] = useState<keyof UsageSnapshotV1["windows"]>("days30");
  const calls = useMemo(() => usage.windows[windowKey].calls.filter((call) => belongsTo(thing, call)), [thing, usage, windowKey]);
  if (thing.usageControl === undefined) return <p className="a-none flat">Usage is unavailable for this item because its owner did not project a stable ledger identity.</p>;
  return <section aria-label={`${thing.name} usage`}>
    <div className="tabs" role="tablist" aria-label="Usage window">
      {(["today", "days7", "days30"] as const).map((key) => <button key={key} role="tab" aria-selected={windowKey === key} onClick={() => setWindowKey(key)}>{key === "today" ? "Today" : key === "days7" ? "7 days" : "30 days"}</button>)}
    </div>
    {calls.length === 0 ? <p className="a-none flat">No recorded model calls in this window.</p> : <>
      <div className="reads">
        <div><small>Calls</small><strong>{calls.length.toLocaleString("en-GB")}</strong><span>{calls.filter((call) => call.lifecycle === "failed").length} failed</span></div>
        <div><small>Tokens</small><strong>{amount(calls, (call) => call.tokens.total)}</strong><span>From recorded attempts</span></div>
        <div><small>Cost</small><strong>{amount(calls, (call) => call.costUsd)} USD</strong><span>Provider reported where available</span></div>
      </div>
      <p className="a-sub">Recent calls</p>
      <ul className="rows">{calls.slice(-20).reverse().map((call) => <li key={`${call.invocationId}:${call.attempt}`}><h4>{call.model.upstreamModelId}</h4><span className="note">{call.agent.label} · {call.connection.label} · {call.occurredAt}</span><span className="state">{call.lifecycle} · {call.tokens.total.value?.toLocaleString("en-GB") ?? "Unavailable"} tokens</span></li>)}</ul>
    </>}
  </section>;
}
