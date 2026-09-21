import { useEffect, useMemo, useState } from "react";
import type { UsageBreakdownV1, UsageCallV1, UsageRangeV1, UsageSnapshotV1, UsageWindowV1 } from "../../../../packages/connect/src/contracts/types";

const number = (value: number | undefined): string => value === undefined ? "Unavailable" : value.toLocaleString("en-GB", { maximumFractionDigits: 2 });
interface UsageExportCallV1 {
  readonly occurredAt: string;
  readonly attempt: number;
  readonly agent: string;
  readonly model: string;
  readonly connection: string;
  readonly connectionGeneration: number;
  readonly lifecycle: UsageCallV1["lifecycle"];
  readonly terminalClass: UsageCallV1["terminalClass"];
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly costUsd?: number;
  readonly latencyMs?: number;
  readonly timeToFirstTokenMs?: number;
}
const exportCall = (call: UsageCallV1): UsageExportCallV1 => ({
  occurredAt: call.occurredAt, attempt: call.attempt, agent: call.agent.label, model: call.model.upstreamModelId,
  connection: call.connection.label, connectionGeneration: call.connection.generation, lifecycle: call.lifecycle, terminalClass: call.terminalClass,
  inputTokens: call.tokens.input.value, outputTokens: call.tokens.output.value, totalTokens: call.tokens.total.value, costUsd: call.costUsd.value,
  latencyMs: call.latencyMs.value, timeToFirstTokenMs: call.timeToFirstTokenMs.value,
});
const csv = (window: UsageWindowV1): string => {
  const header = ["window_from", "window_to", "occurred_at", "attempt", "agent", "model", "connection", "connection_generation", "lifecycle", "terminal_class", "input_tokens", "output_tokens", "total_tokens", "cost_usd", "latency_ms", "ttft_ms"];
  const quote = (value: unknown): string => `"${String(value ?? "").replaceAll('"', '""')}"`;
  const calls = window.calls.map(exportCall);
  const rows = calls.length === 0 ? [[window.from, window.to]] : calls.map((call) => [window.from, window.to, call.occurredAt, call.attempt, call.agent, call.model, call.connection, call.connectionGeneration, call.lifecycle, call.terminalClass, call.inputTokens, call.outputTokens, call.totalTokens, call.costUsd, call.latencyMs, call.timeToFirstTokenMs]);
  return [header.join(","), ...rows.map((row) => row.map(quote).join(","))].join("\n");
};
const percentile = (values: readonly number[], position: number): number | undefined => {
  if (values.length === 0) return undefined;
  const ordered = [...values].sort((left, right) => left - right);
  return ordered[Math.min(ordered.length - 1, Math.max(0, Math.ceil(ordered.length * position) - 1))];
};
const durationHours = (window: UsageWindowV1): number => Math.max(1 / 60, (Date.parse(window.to) - Date.parse(window.from)) / 3_600_000);
const matches = (kind: "agent" | "model" | "connection", key: string, call: UsageCallV1): boolean => kind === "agent" ? call.agent.attachmentId === key : kind === "model" ? call.model.upstreamModelId === key : call.connection.connectionId === key;
type BreakdownSelection = { readonly kind: "agent" | "model" | "connection"; readonly item: UsageBreakdownV1 };
type WindowKey = keyof UsageSnapshotV1["windows"] | "custom";

const BreakdownRows = ({ title, kind, items, onSelect }: { readonly title: string; readonly kind: BreakdownSelection["kind"]; readonly items: readonly UsageBreakdownV1[]; readonly onSelect: (selection: BreakdownSelection) => void }) => <>
  <p className="a-sub">{title}</p>
  <ul className="rows">{items.length === 0 ? <li><span className="note">Nothing in this window.</span></li> : items.map((item) => <li key={item.key} className="go"><button type="button" className="row-face" onClick={() => onSelect({ kind, item })}><span><h4>{item.label}</h4><span className="note">{item.calls.toLocaleString("en-GB")} calls · {number(item.totalTokens.value)} tokens · {item.failed} failed</span></span></button><span className="state">{number(item.costUsd.value)} USD</span></li>)}</ul>
</>;

/** Production usage reads the canonical invocation ledger projection. Custom
 * windows are owner queries, so the UI never filters a partial local copy and
 * calls it complete. */
export function ProductionUsage({ usage, stopped, offline, onRange, onExport }: { readonly usage: UsageSnapshotV1; readonly stopped?: boolean; readonly offline?: boolean; readonly onRange?: (from: string, to: string) => Promise<UsageRangeV1>; readonly onExport?: (name: string, body: string, mediaType: "text/csv" | "application/json") => Promise<"saved" | "cancelled"> }) {
  const [key, setKey] = useState<WindowKey>("today");
  const [custom, setCustom] = useState<UsageWindowV1 | null>(null);
  const [from, setFrom] = useState(() => usage.availableFrom?.slice(0, 10) ?? usage.windows.days30.from.slice(0, 10));
  const [to, setTo] = useState(() => usage.windows.today.to.slice(0, 10));
  const [loading, setLoading] = useState(false);
  const [rangeError, setRangeError] = useState<string | null>(null);
  const [selection, setSelection] = useState<BreakdownSelection | null>(null);
  const [exportState, setExportState] = useState<string | null>(null);
  const selected = key === "custom" && custom ? custom : usage.windows[key === "custom" ? "today" : key];
  useEffect(() => setExportState(null), [selected.from, selected.to]);
  const stamp = useMemo(() => `${selected.from.slice(0, 10)}-${selected.to.slice(0, 10)}`, [selected.from, selected.to]);
  const active = useMemo(() => selected.calls.filter((call) => call.lifecycle === "in_flight"), [selected]);
  const activeAgents = new Set(active.map((call) => call.agent.attachmentId)).size;
  const ttft = selected.calls.flatMap((call) => call.timeToFirstTokenMs.value === undefined ? [] : [call.timeToFirstTokenMs.value]);
  const latency = selected.calls.flatMap((call) => call.latencyMs.value === undefined ? [] : [call.latencyMs.value]);
  const failures = selected.totals.failed + selected.totals.effectUnknown;
  const failureRate = selected.totals.calls === 0 ? 0 : failures / selected.totals.calls * 100;
  const burnRate = selected.totals.totalTokens.value === undefined ? undefined : selected.totals.totalTokens.value / durationHours(selected);
  const detailCalls = selection ? selected.calls.filter((call) => matches(selection.kind, selection.item.key, call)) : [];
  const exportWindow = async (format: "csv" | "json") => {
    if (!onExport) return;
    setExportState("Saving…");
    const body = format === "csv" ? csv(selected) : JSON.stringify({ schema: "UsageExportV1", window: { from: selected.from, to: selected.to }, calls: selected.calls.map(exportCall) }, null, 2);
    try {
      const result = await onExport(`connect-usage-${stamp}.${format}`, body, format === "csv" ? "text/csv" : "application/json");
      setExportState(result === "saved" ? "Saved to Downloads." : "Export cancelled.");
    } catch (error) { setExportState(error instanceof Error ? error.message : "Connect could not save that export."); }
  };
  const loadCustom = async () => {
    if (!onRange || !from || !to) return;
    const fromDate = new Date(`${from}T00:00:00`);
    const through = new Date(`${to}T00:00:00`); through.setDate(through.getDate() + 1);
    if (!Number.isFinite(fromDate.getTime()) || !Number.isFinite(through.getTime()) || fromDate >= through) { setRangeError("Choose an end date on or after the start date."); return; }
    setLoading(true); setRangeError(null); setSelection(null);
    try { const result = await onRange(fromDate.toISOString(), through.toISOString()); setCustom(result.window); setKey("custom"); }
    catch (error) { setRangeError(error instanceof Error ? error.message : "Connect could not read that usage window."); }
    finally { setLoading(false); }
  };

  if (usage.status === "empty") return <div className="panel"><div className="body-top"><h3>Usage</h3></div><p className="a-none">Nothing has run yet. Model usage appears here after Connect records a call.</p><p className="a-note">Provider limits are unavailable until a connected provider reports them. Connect does not invent a remaining allowance.</p></div>;
  return <div className="panel"><div className="body-top"><h3>Usage</h3><span className="note">{usage.status === "degraded" ? "Some ledger rows need attention" : "From Connect’s invocation ledger"}</span></div>
    {stopped ? <p className="a-note">Connect is stopped. These are the last recorded calls.</p> : offline ? <p className="a-note">This Mac is offline. Provider limits cannot be checked.</p> : null}
    <div className="tabs" role="tablist" aria-label="Usage window">{(["today", "days7", "days30"] as const).map((item) => <button key={item} role="tab" aria-selected={key === item} onClick={() => { setKey(item); setSelection(null); }}>{item === "today" ? "Today" : item === "days7" ? "7 days" : "30 days"}</button>)}<button role="tab" aria-selected={key === "custom"} onClick={() => { if (custom) setKey("custom"); }}>Custom</button></div>
    <div className="body-top"><p><label>From <input type="date" value={from} onChange={(event) => setFrom(event.target.value)} /></label> <label>To <input type="date" value={to} onChange={(event) => setTo(event.target.value)} /></label></p><button className="add quiet" type="button" disabled={loading || !onRange} onClick={() => void loadCustom()}>{loading ? "Reading…" : "Use range"}</button></div>
    {rangeError ? <p className="acct-note warn">{rangeError}</p> : null}
    <div className="reads"><div><small>Spend</small><strong>{number(selected.totals.costUsd.value)} USD</strong><span>{selected.totals.costUsd.provenance.replaceAll("_", " ")}</span></div><div><small>Tokens</small><strong>{number(selected.totals.totalTokens.value)}</strong><span>{number(burnRate)} per hour</span></div><div><small>Calls</small><strong>{selected.totals.calls.toLocaleString("en-GB")}</strong><span>{failures} failed or uncertain</span></div><div><small>Working now</small><strong>{activeAgents.toLocaleString("en-GB")}</strong><span>{active.length} active calls</span></div></div>
    {active.length ? <><p className="a-sub">Working now</p><ul className="rows">{active.map((call) => <li key={`${call.invocationId}:${call.attempt}`}><h4>{call.agent.label}</h4><span className="note">{call.model.upstreamModelId} · {call.connection.label}</span><span className="state">{number(call.tokens.total.value)} tokens</span></li>)}</ul></> : <p className="a-note">No agents are working right now.</p>}
    <div className="reads"><div><small>Median first token</small><strong>{number(percentile(ttft, 0.5))} ms</strong><span>measured</span></div><div><small>Slow-tail first token</small><strong>{number(percentile(ttft, 0.95))} ms</strong><span>95th percentile</span></div><div><small>Median complete call</small><strong>{number(percentile(latency, 0.5))} ms</strong><span>measured</span></div><div><small>Failure rate</small><strong>{number(failureRate)}%</strong><span>{failures} calls</span></div></div>
    <div className="body-top"><p className="a-sub">Export this window</p><span><button className="add quiet" disabled={!onExport || exportState === "Saving…"} onClick={() => void exportWindow("csv")}>CSV</button><button className="add quiet" disabled={!onExport || exportState === "Saving…"} onClick={() => void exportWindow("json")}>JSON</button></span></div>
    {exportState ? <p className="a-note" role="status">{exportState}</p> : null}
    <p className="a-note">Exports contain usage and performance facts only. They omit prompts, credentials, input digests and provider request IDs.</p>
    <BreakdownRows title="By agent" kind="agent" items={selected.byAgent} onSelect={setSelection} /><BreakdownRows title="By model" kind="model" items={selected.byModel} onSelect={setSelection} /><BreakdownRows title="By connection" kind="connection" items={selected.byConnection} onSelect={setSelection} />
    {selection ? <section><div className="body-top"><p className="a-sub">{selection.item.label}</p><button type="button" className="add quiet" onClick={() => setSelection(null)}>Close detail</button></div><div className="reads"><div><small>Calls</small><strong>{selection.item.calls}</strong><span>{selection.item.succeeded} succeeded</span></div><div><small>Tokens</small><strong>{number(selection.item.totalTokens.value)}</strong><span>{selection.item.totalTokens.provenance.replaceAll("_", " ")}</span></div><div><small>Cost</small><strong>{number(selection.item.costUsd.value)} USD</strong><span>{selection.item.costUsd.provenance.replaceAll("_", " ")}</span></div><div><small>Failures</small><strong>{selection.item.failed + selection.item.effectUnknown}</strong><span>{selection.item.effectUnknown} uncertain</span></div></div><ul className="rows">{detailCalls.slice().reverse().map((call) => <li key={`${call.invocationId}:${call.attempt}`}><h4>{call.model.upstreamModelId}</h4><span className="note">{call.agent.label} · {call.connection.label} · {call.occurredAt}</span><span className="state">{call.lifecycle} · {number(call.latencyMs.value)} ms</span></li>)}</ul></section> : null}
    <p className="a-sub">Provider plans and limits</p>{usage.providerLimits.length === 0 ? <p className="a-note">No connected provider reports an exact allowance or reset window. Connect shows measured calls above and leaves remaining limits unavailable.</p> : <ul className="rows">{usage.providerLimits.map((limit) => <li key={limit.provider}><h4>{limit.provider}</h4><span className="note">Provider-reported plan information</span><span className="state">{number(limit.remaining.value)} remaining · reset {number(limit.resetAt.value)}</span></li>)}</ul>}
    <p className="a-sub">Calls</p><ul className="rows">{selected.calls.slice().reverse().map((call) => <li key={`${call.invocationId}:${call.attempt}`}><h4>{call.model.upstreamModelId}</h4><span className="note">{call.agent.label} · {call.connection.label} · {call.occurredAt}</span><span className="state">{call.lifecycle} · {number(call.tokens.total.value)} tokens</span></li>)}</ul>
  </div>;
}
