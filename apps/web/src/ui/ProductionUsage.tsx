import { useEffect, useMemo, useState } from "react";

import { clock, count, dayName, money, secs } from "../data/say";
import { Read } from "./charts";
import { WarnNote } from "./Note";
import type { UsageAmountV1, UsageBreakdownV1, UsageCallV1, UsageRangeV1, UsageSnapshotV1, UsageWindowV1 } from "../../../../packages/connect/src/contracts/usage-types";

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
const SOURCE: Record<UsageAmountV1["provenance"], string> = { provider_reported: "Reported by the provider", measured: "Measured", estimate: "Estimated", unavailable: "Not reported" };
const STATE: Record<UsageCallV1["lifecycle"], { word: string; tone: string }> = { in_flight: { word: "Running", tone: " idle" }, succeeded: { word: "Done", tone: "" }, failed: { word: "Failed", tone: " warn" }, effect_unknown: { word: "Result unknown", tone: " warn" } };
const WINDOWS = [["today", "Today"], ["days7", "7 days"], ["days30", "30 days"]] as const;
const cost = (amount: UsageAmountV1): string => amount.value === undefined ? "Not reported" : money(amount.value);
const priced = (amount: UsageAmountV1): string => amount.value === undefined ? "No provider sent a price" : SOURCE[amount.provenance];
const tokens = (value: number | undefined): string => value === undefined ? "Tokens not reported" : `${number(value)} tokens`;
const took = (value: number | undefined): string => value === undefined ? "None yet" : secs(value);
const when = (iso: string): string => {
  const at = Date.parse(iso);
  return new Date(at).toDateString() === new Date().toDateString() ? clock(at) : `${dayName(at)}, ${clock(at)}`;
};
const matches = (kind: "agent" | "model" | "connection", key: string, call: UsageCallV1): boolean => kind === "agent" ? call.agent.label === key : kind === "model" ? call.model.upstreamModelId === key : call.connection.connectionId === key;
type BreakdownSelection = { readonly kind: "agent" | "model" | "connection"; readonly item: UsageBreakdownV1 };
type WindowKey = keyof UsageSnapshotV1["windows"] | "custom";

/** One model call: which model, for whom, how it ended and when. */
export const UsageCallRow = ({ call }: { readonly call: UsageCallV1 }) => <li>
  <span className="row-face"><span className="named"><h4>{call.model.upstreamModelId}</h4><span className="s">{call.agent.label} · {call.connection.label}</span></span></span>
  <span className="end"><span className={`state${STATE[call.lifecycle].tone}`}>{STATE[call.lifecycle].word}</span><span className="s num">{when(call.occurredAt)} · {tokens(call.tokens.total.value)}</span></span>
</li>;

const BreakdownRows = ({ title, kind, items, onSelect }: { readonly title: string; readonly kind: BreakdownSelection["kind"]; readonly items: readonly UsageBreakdownV1[]; readonly onSelect: (selection: BreakdownSelection) => void }) => <>
  <p className="a-sub">{title}</p>
  {items.length === 0 ? <p className="a-none">Nothing in this window.</p> : <ul className="rows activity">{items.map((item) => <li key={item.key} className="go"><button type="button" className="go-btn" onClick={() => onSelect({ kind, item })}>
    <span className="row-face"><span className="named"><h4>{item.label}</h4><span className="s">{count(item.calls, "call")} · {tokens(item.totalTokens.value)}{item.failed ? ` · ${item.failed} failed` : ""}</span></span></span>
    {item.costUsd.value === undefined ? null : <span className="end"><span className="s num">{money(item.costUsd.value)}</span></span>}
  </button></li>)}</ul>}
</>;

/** Production usage reads the canonical invocation ledger projection. Custom
 * windows are owner queries, so the UI never filters a partial local copy and
 * calls it complete. */
export function ProductionUsage({ usage, has, stopped, offline, onRange, onExport }: { readonly usage: UsageSnapshotV1; readonly has?: { readonly models: boolean; readonly agents: boolean }; readonly stopped?: boolean; readonly offline?: boolean; readonly onRange?: (from: string, to: string) => Promise<UsageRangeV1>; readonly onExport?: (name: string, body: string, mediaType: "text/csv" | "application/json") => Promise<"saved" | "cancelled"> }) {
  const [key, setKey] = useState<WindowKey>("today");
  const [custom, setCustom] = useState<UsageWindowV1 | null>(null);
  const [from, setFrom] = useState(() => usage.availableFrom?.slice(0, 10) ?? usage.windows.days30.from.slice(0, 10));
  const [to, setTo] = useState(() => usage.windows.today.to.slice(0, 10));
  const [loading, setLoading] = useState(false);
  const [rangeError, setRangeError] = useState<string | null>(null);
  const [selection, setSelection] = useState<BreakdownSelection | null>(null);
  const [exportState, setExportState] = useState<string | null>(null);
  const selected = key === "custom" ? custom : usage.windows[key];
  useEffect(() => setExportState(null), [selected?.from, selected?.to]);
  const active = useMemo(() => selected?.calls.filter((call) => call.lifecycle === "in_flight") ?? [], [selected]);
  const pick = (next: WindowKey) => { setKey(next); setSelection(null); };
  const exportWindow = async (window: UsageWindowV1, format: "csv" | "json") => {
    if (!onExport) return;
    setExportState("Saving…");
    const body = format === "csv" ? csv(window) : JSON.stringify({ schema: "UsageExportV1", window: { from: window.from, to: window.to }, calls: window.calls.map(exportCall) }, null, 2);
    try {
      const result = await onExport(`connect-usage-${window.from.slice(0, 10)}-${window.to.slice(0, 10)}.${format}`, body, format === "csv" ? "text/csv" : "application/json");
      setExportState(result === "saved" ? "Saved to Downloads." : "Export cancelled.");
    } catch (error) { setExportState(error instanceof Error ? error.message : "Connect could not save that export."); }
  };
  const loadCustom = async () => {
    if (!onRange || !from || !to) return;
    const fromDate = new Date(`${from}T00:00:00`);
    const through = new Date(`${to}T00:00:00`); through.setDate(through.getDate() + 1);
    if (!Number.isFinite(fromDate.getTime()) || !Number.isFinite(through.getTime()) || fromDate >= through) { setRangeError("Choose an end date on or after the start date."); return; }
    setLoading(true); setRangeError(null); setSelection(null);
    try { const result = await onRange(fromDate.toISOString(), through.toISOString()); setCustom(result.window); }
    catch (error) { setRangeError(error instanceof Error ? error.message : "Connect could not read that usage window."); }
    finally { setLoading(false); }
  };

  if (usage.status === "empty") return <div className="panel" key="usage"><div className="body-top"><h3>Usage</h3></div><div className="scroll"><p className="a-none">No model calls yet.</p><p className="a-note">{!has?.models ? "Add a model, then attach a harness to it. " : !has.agents ? "Attach a harness to one of your models. " : ""}Every call a harness makes through Connect shows here, with its tokens, time and cost.</p></div></div>;
  const ttft = selected?.calls.flatMap((call) => call.timeToFirstTokenMs.value === undefined ? [] : [call.timeToFirstTokenMs.value]) ?? [];
  const latency = selected?.calls.flatMap((call) => call.latencyMs.value === undefined ? [] : [call.latencyMs.value]) ?? [];
  const failures = selected ? selected.totals.failed + selected.totals.effectUnknown : 0;
  const burnRate = selected?.totals.totalTokens.value === undefined ? undefined : selected.totals.totalTokens.value / durationHours(selected);
  const detailCalls = selection && selected ? selected.calls.filter((call) => matches(selection.kind, selection.item.key, call)) : [];
  return <div className="panel" key="usage">
    <div className="body-top"><h3>Usage</h3>{selected && onExport ? <span><button className="add quiet" type="button" disabled={exportState === "Saving…"} onClick={() => void exportWindow(selected, "csv")}>Export CSV</button><button className="add quiet" type="button" disabled={exportState === "Saving…"} onClick={() => void exportWindow(selected, "json")}>Export JSON</button></span> : null}</div>
    <div className="tabs" role="tablist" aria-label="Usage window">
      {WINDOWS.map(([item, label]) => <button key={item} type="button" role="tab" aria-selected={key === item} className={`tab${key === item ? " on" : ""}`} onClick={() => pick(item)}>{label}</button>)}
      <button type="button" role="tab" aria-selected={key === "custom"} className={`tab${key === "custom" ? " on" : ""}`} onClick={() => pick("custom")}>Custom</button>
    </div>
    {key === "custom" ? <div className="hunt"><input type="date" aria-label="From" value={from} onChange={(event) => setFrom(event.target.value)} /><input type="date" aria-label="To" value={to} onChange={(event) => setTo(event.target.value)} /><button className="add quiet" type="button" disabled={loading || !onRange} onClick={() => void loadCustom()}>{loading ? "Reading…" : "Show these days"}</button></div> : null}
    {rangeError ? <WarnNote role="status">{rangeError}</WarnNote> : null}
    {exportState ? <p className="a-note" role="status">{exportState}</p> : null}
    <div className="scroll">
      {stopped ? <p className="a-note">Connect is stopped. These are the last recorded calls.</p> : offline ? <p className="a-note">This Mac is offline. Provider limits cannot be checked.</p> : usage.status === "degraded" ? <p className="a-note">Connect could not read some calls, so these totals may be low.</p> : null}
      {!selected ? <p className="a-none">Choose the first and last day, then show them.</p> : <>
        <div className="reads">
          <Read label="Spend" value={cost(selected.totals.costUsd)} under={priced(selected.totals.costUsd)} />
          <Read label="Tokens" value={number(selected.totals.totalTokens.value)} under={burnRate === undefined ? "Not reported" : `${number(Math.round(burnRate))} an hour`} />
          <Read label="Calls" value={selected.totals.calls.toLocaleString("en-GB")} under={failures ? `${failures} failed or unclear` : "None failed"} />
          <Read label="Running now" value={active.length.toLocaleString("en-GB")} under={active.length ? `${count(new Set(active.map((call) => call.agent.label)).size, "harness", "harnesses")} working` : "No harness is working"} />
        </div>
        {active.length ? <><p className="a-sub">Running now</p><ul className="rows activity">{active.map((call) => <UsageCallRow key={`${call.invocationId}:${call.attempt}`} call={call} />)}</ul></> : null}
        <p className="a-sub">Speed and failures</p>
        <div className="reads">
          <Read label="First reply, typical" value={took(percentile(ttft, 0.5))} under="Half the calls are faster" />
          <Read label="First reply, slowest" value={took(percentile(ttft, 0.95))} under="1 call in 20 is slower" />
          <Read label="Full reply, typical" value={took(percentile(latency, 0.5))} under="Half the calls are faster" />
          <Read label="Failure rate" value={`${number(selected.totals.calls === 0 ? 0 : failures / selected.totals.calls * 100)}%`} under={`${failures} of ${count(selected.totals.calls, "call")}`} />
        </div>
        <BreakdownRows title="By harness" kind="agent" items={selected.byAgent} onSelect={setSelection} />
        <BreakdownRows title="By model" kind="model" items={selected.byModel} onSelect={setSelection} />
        <BreakdownRows title="By connection" kind="connection" items={selected.byConnection} onSelect={setSelection} />
        {selection ? <section aria-label={`${selection.item.label} calls`}>
          <p className="a-note row"><span className="a-sub">{selection.item.label}</span><button type="button" onClick={() => setSelection(null)}>Close</button></p>
          <div className="reads">
            <Read label="Calls" value={selection.item.calls.toLocaleString("en-GB")} under={`${selection.item.succeeded} done`} />
            <Read label="Tokens" value={number(selection.item.totalTokens.value)} under={SOURCE[selection.item.totalTokens.provenance]} />
            <Read label="Spend" value={cost(selection.item.costUsd)} under={priced(selection.item.costUsd)} />
            <Read label="Failed" value={(selection.item.failed + selection.item.effectUnknown).toLocaleString("en-GB")} under={`${selection.item.effectUnknown} unclear`} />
          </div>
          <ul className="rows activity">{detailCalls.slice().reverse().map((call) => <UsageCallRow key={`${call.invocationId}:${call.attempt}`} call={call} />)}</ul>
        </section> : null}
        <p className="a-sub">Provider plans and limits</p>
        {usage.providerLimits.length === 0 ? <p className="a-none">No provider reports its limits yet.</p> : <ul className="rows activity">{usage.providerLimits.map((limit) => <li key={limit.provider}><span className="row-face"><span className="named"><h4>{limit.provider}</h4><span className="s">Reported by the provider</span></span></span><span className="end"><span className="s num">{number(limit.remaining.value)} left</span></span></li>)}</ul>}
        <p className="a-sub">Calls</p>
        {selected.calls.length === 0 ? <p className="a-none">No model calls in this window.</p> : <ul className="rows activity">{selected.calls.slice().reverse().map((call) => <UsageCallRow key={`${call.invocationId}:${call.attempt}`} call={call} />)}</ul>}
        <p className="a-note">Exports hold counts, times and costs. They never hold prompts or keys.</p>
      </>}
    </div>
  </div>;
}
