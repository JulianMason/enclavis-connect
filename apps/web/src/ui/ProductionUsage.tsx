import { useMemo, useState } from "react";
import type { UsageCallV1, UsageSnapshotV1, UsageWindowV1 } from "../../../../packages/connect/src/contracts/types";

const number = (value: number | undefined): string => value === undefined ? "Unavailable" : value.toLocaleString("en-GB", { maximumFractionDigits: 2 });
const csv = (calls: readonly UsageCallV1[]): string => {
  const header = ["occurred_at", "invocation_id", "attempt", "agent", "model", "connection", "connection_generation", "lifecycle", "terminal_class", "input_tokens", "output_tokens", "total_tokens", "cost_usd", "latency_ms", "ttft_ms"];
  const quote = (value: unknown): string => `"${String(value ?? "").replaceAll('"', '""')}"`;
  return [header.join(","), ...calls.map((call) => [call.occurredAt, call.invocationId, call.attempt, call.agent.label, call.model.upstreamModelId, call.connection.label, call.connection.generation, call.lifecycle, call.terminalClass, call.tokens.input.value, call.tokens.output.value, call.tokens.total.value, call.costUsd.value, call.latencyMs.value, call.timeToFirstTokenMs.value].map(quote).join(","))].join("\n");
};
const download = (name: string, body: string, type: string): void => { const href = URL.createObjectURL(new Blob([body], { type })); const anchor = document.createElement("a"); anchor.href = href; anchor.download = name; anchor.click(); URL.revokeObjectURL(href); };
const rows = (title: string, items: readonly { readonly label: string; readonly calls: number; readonly totalTokens: { readonly value?: number }; readonly costUsd: { readonly value?: number } }[]) => <><p className="a-sub">{title}</p><ul className="rows">{items.length === 0 ? <li><span className="note">Nothing in this window.</span></li> : items.map((item) => <li key={item.label}><h4>{item.label}</h4><span className="note">{item.calls.toLocaleString("en-GB")} calls · {number(item.totalTokens.value)} tokens</span><span className="state">{number(item.costUsd.value)} USD</span></li>)}</ul></>;

/** Production usage reads only the redacted ProductControl projection. */
export function ProductionUsage({ usage, stopped, offline }: { readonly usage: UsageSnapshotV1; readonly stopped?: boolean; readonly offline?: boolean }) {
  const [key, setKey] = useState<keyof UsageSnapshotV1["windows"]>("today");
  const selected = usage.windows[key] as UsageWindowV1;
  const stamp = useMemo(() => selected.to.slice(0, 10), [selected.to]);
  if (usage.status === "empty") return <div className="panel"><div className="body-top"><h3>Usage</h3></div><p className="a-none">Nothing has run yet. Model usage appears here after Connect records a call.</p></div>;
  return <div className="panel"><div className="body-top"><h3>Usage</h3><span className="note">{usage.status === "degraded" ? "Some ledger rows need attention" : "From Connect’s invocation ledger"}</span></div>
    {stopped ? <p className="a-note">Connect is stopped. These are the last recorded calls.</p> : offline ? <p className="a-note">This Mac is offline. Provider limits cannot be checked.</p> : null}
    <div className="tabs" role="tablist" aria-label="Usage window">{(["today", "days7", "days30"] as const).map((item) => <button key={item} role="tab" aria-selected={key === item} onClick={() => setKey(item)}>{item === "today" ? "Today" : item === "days7" ? "7 days" : "30 days"}</button>)}</div>
    <div className="reads"><div><small>Calls</small><strong>{selected.totals.calls.toLocaleString("en-GB")}</strong><span>{selected.totals.failed} failed · {selected.totals.effectUnknown} uncertain</span></div><div><small>Tokens</small><strong>{number(selected.totals.totalTokens.value)}</strong><span>{selected.totals.totalTokens.provenance.replaceAll("_", " ")}</span></div><div><small>Cost</small><strong>{number(selected.totals.costUsd.value)} USD</strong><span>{selected.totals.costUsd.provenance.replaceAll("_", " ")}</span></div></div>
    <div className="body-top"><p className="a-sub">Export</p><span><button className="add quiet" onClick={() => download(`connect-usage-${stamp}.csv`, csv(selected.calls), "text/csv")}>CSV</button><button className="add quiet" onClick={() => download(`connect-usage-${stamp}.json`, JSON.stringify(selected.calls, null, 2), "application/json")}>JSON</button></span></div>
    <p className="a-note">Exports contain usage and performance facts only. They omit prompts, credentials, input digests and provider request IDs.</p>{rows("By agent", selected.byAgent)}{rows("By model", selected.byModel)}{rows("By connection", selected.byConnection)}
    <p className="a-sub">Calls</p><ul className="rows">{selected.calls.slice().reverse().map((call) => <li key={`${call.invocationId}:${call.attempt}`}><h4>{call.model.upstreamModelId}</h4><span className="note">{call.agent.label} · {call.connection.label} · {call.occurredAt}</span><span className="state">{call.lifecycle} · {number(call.tokens.total.value)} tokens</span></li>)}</ul>
  </div>;
}
