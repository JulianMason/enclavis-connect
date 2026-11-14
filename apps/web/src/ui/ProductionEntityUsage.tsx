import { useMemo, useState } from "react";

import type { UsageAmountV1, UsageCallV1, UsageSnapshotV1 } from "../../../../packages/connect/src/contracts/usage-types";
import { money } from "../data/say";
import type { Thing } from "../data/types";
import { Read } from "./charts";
import { UsageCallRow } from "./ProductionUsage";

const amount = (calls: readonly UsageCallV1[], read: (call: UsageCallV1) => UsageAmountV1, asMoney = false): string => {
  const values = calls.map(read).flatMap((item) => item.value === undefined ? [] : [item.value]);
  const sum = values.reduce((total, value) => total + value, 0);
  return values.length === 0 ? "Not reported" : asMoney ? money(sum) : sum.toLocaleString("en-GB", { maximumFractionDigits: 2 });
};

const belongsTo = (thing: Thing, call: UsageCallV1): boolean => {
  const selector = thing.usageControl;
  if (selector === undefined || selector.kind === "connection") return false;
  if (selector.kind === "provider") return selector.connectionIds.includes(call.connection.connectionId);
  if (selector.kind === "agent") return selector.label === call.agent.label;
  return selector.connectionId === call.connection.connectionId
    && selector.connectionGeneration === call.connection.generation
    && selector.operationKey === call.model.upstreamModelId;
};

const WHEN = { today: "today", days7: "in the last 7 days", days30: "in the last 30 days" } as const;

/** Entity detail usage derived only from the invocation ledger projection. */
export function ProductionEntityUsage({ thing, usage }: { readonly thing: Thing; readonly usage: UsageSnapshotV1 }) {
  const [windowKey, setWindowKey] = useState<keyof UsageSnapshotV1["windows"]>("days30");
  const calls = useMemo(() => usage.windows[windowKey].calls.filter((call) => belongsTo(thing, call)), [thing, usage, windowKey]);
  const spend = amount(calls, (call) => call.costUsd, true);
  if (thing.usageControl === undefined) return <p className="a-none flat">Connect cannot match calls to this item, so it shows no usage here.</p>;
  if (thing.usageControl.kind === "connection") return <p className="a-none flat">This connection makes no model calls. Activity lists each call a harness made to it.</p>;
  return <section aria-label={`${thing.name} usage`}>
    <p className="a-sub">Usage</p>
    <div className="tabs" role="tablist" aria-label="Usage window">
      {(["today", "days7", "days30"] as const).map((key) => <button key={key} type="button" role="tab" aria-selected={windowKey === key} className={`tab${windowKey === key ? " on" : ""}`} onClick={() => setWindowKey(key)}>{key === "today" ? "Today" : key === "days7" ? "7 days" : "30 days"}</button>)}
    </div>
    {calls.length === 0 ? <p className="a-none flat">{thing.usageControl.kind === "agent" ? `${thing.name} made no model calls` : `No harness used ${thing.name}`} {WHEN[windowKey]}.</p> : <>
      <div className="reads">
        <Read label="Calls" value={calls.length.toLocaleString("en-GB")} under={`${calls.filter((call) => call.lifecycle === "failed" || call.lifecycle === "effect_unknown").length} failed or unclear`} />
        <Read label="Tokens" value={amount(calls, (call) => call.tokens.total)} under="Counted for each call" />
        <Read label="Spend" value={spend} under={spend === "Not reported" ? "No provider sent a price" : "As the provider reports it"} />
      </div>
      <p className="a-sub">Recent calls</p>
      <ul className="rows activity">{calls.slice(-20).reverse().map((call) => <UsageCallRow key={`${call.invocationId}:${call.attempt}`} call={call} />)}</ul>
    </>}
  </section>;
}
