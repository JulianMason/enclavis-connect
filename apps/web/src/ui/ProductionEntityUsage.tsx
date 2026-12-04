import { useState } from "react";

import type { UsageDimensionV1, UsageFiltersV1, UsageSnapshotV1 } from "../../../../packages/connect/src/contracts/usage-types";
import type { Thing } from "../data/types";
import { WarnNote } from "./Note";
import { ledgerStamp, useUsageReport, type UsageQuery } from "./usage/report";
import { UsageCallRow, UsageGroupRow, UsageTotals } from "./usage/rows";
import type { UsageFaces } from "./usage-faces";

/** Which calls belong to this item, and how its page splits them. */
const scopeOf = (selector: NonNullable<Thing["usageControl"]>): { readonly filters: UsageFiltersV1; readonly groupBy: UsageDimensionV1; readonly title: string } => {
  if (selector.kind === "provider") return { filters: { connection: selector.connectionIds }, groupBy: "model", title: "By model" };
  if (selector.kind === "model") return { filters: { connection: [selector.connectionId], model: [selector.operationKey] }, groupBy: "harness", title: "By harness" };
  if (selector.kind === "agent") return { filters: { harness: [selector.agentId] }, groupBy: "model", title: "By model" };
  return { filters: { connection: [selector.connectionId] }, groupBy: "tool", title: "By tool" };
};

const WHEN = { today: "today", days7: "in the last 7 days", days30: "in the last 30 days" } as const;

/** Entity detail usage, aggregated by the daemon from the invocation ledger. */
export function ProductionEntityUsage({ thing, usage, faces, onQuery }: { readonly thing: Thing; readonly usage: UsageSnapshotV1; readonly faces?: UsageFaces; readonly onQuery: UsageQuery }) {
  const [windowKey, setWindowKey] = useState<keyof UsageSnapshotV1["windows"]>("days30");
  const selector = thing.usageControl;
  const scope = selector === undefined ? undefined : scopeOf(selector);
  const window = usage.windows[windowKey];
  const { report, error } = useUsageReport(onQuery, scope === undefined ? undefined : { from: window.from, to: window.to, groupBy: scope.groupBy, filters: scope.filters }, ledgerStamp(usage));
  /* A connection's page also lists the calls through it that failed, each with its cause and fix. */
  const { report: failed } = useUsageReport(onQuery, scope === undefined || selector?.kind === "agent" ? undefined : { from: window.from, to: window.to, groupBy: "model", filters: scope.filters, calls: 5, failed: true }, ledgerStamp(usage));
  if (selector === undefined || scope === undefined) return <p className="a-none flat">Connect cannot match calls to this item, so it shows no usage here.</p>;
  const calls = report === undefined ? 0 : report.totals.modelCalls + report.totals.toolCalls;
  const none = selector.kind === "agent" ? `${thing.name} made no calls` : selector.kind === "connection" ? `No harness called ${thing.name}` : `No harness used ${thing.name}`;
  return <section aria-label={`${thing.name} usage`}>
    <p className="a-sub">Usage</p>
    <div className="tabs" role="tablist" aria-label="Usage window">
      {(["today", "days7", "days30"] as const).map((key) => <button key={key} type="button" role="tab" aria-selected={windowKey === key} className={`tab${windowKey === key ? " on" : ""}`} onClick={() => setWindowKey(key)}>{key === "today" ? "Today" : key === "days7" ? "7 days" : "30 days"}</button>)}
    </div>
    {error ? <WarnNote role="status">{error}</WarnNote> : report === undefined ? <p className="a-none flat">Reading usage…</p> : calls === 0 ? <p className="a-none flat">{none} {WHEN[windowKey]}.</p> : <>
      <UsageTotals totals={report.totals} />
      <p className="a-sub">{scope.title}</p>
      <ul className="rows activity">{report.groups.map((group) => <UsageGroupRow key={group.folded === undefined ? group.key ?? "" : "other"} group={group} dimension={report.groupBy} faces={faces} />)}</ul>
      {failed?.calls.length ? <><p className="a-sub">Failed calls</p><ul className="rows activity">{failed.calls.map((call) => <UsageCallRow key={`${call.kind}:${call.invocationId}:${call.attempt}`} call={call} faces={faces} />)}</ul></> : null}
      {report.calls.length ? <><p className="a-sub">Latest calls</p><ul className="rows activity">{report.calls.map((call) => <UsageCallRow key={`${call.kind}:${call.invocationId}:${call.attempt}`} call={call} faces={faces} />)}</ul></> : null}
    </>}
  </section>;
}
