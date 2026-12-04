import { useEffect, useState } from "react";

import { clock, count, dayName, money, secs } from "../data/say";
import { Read } from "./charts";
import { ICONS, markIn } from "./icons";
import { failureForPerson } from "../product-control/plain";
import { WarnNote } from "./Note";
import { ProviderLimits } from "./ProviderLimits";
import type { UsageFaces } from "./usage-faces";
import type { UsageAmountV1, UsageCallV1, UsageDimensionV1, UsageFiltersV1, UsageGroupV1, UsageQueryV1, UsageReportV1, UsageSnapshotV1 } from "../../../../packages/connect/src/contracts/usage-types";

export type UsageQuery = (query: UsageQueryV1) => Promise<UsageReportV1>;
const number = (value: number | undefined): string => value === undefined ? "Not reported" : value.toLocaleString("en-GB", { maximumFractionDigits: 2 });
interface UsageExportCallV1 {
  readonly kind: UsageCallV1["kind"];
  readonly occurredAt: string;
  readonly attempt: number;
  readonly agent: string;
  readonly model?: string;
  readonly tool?: string;
  readonly connection?: string;
  readonly connectionGeneration?: number;
  readonly lifecycle: UsageCallV1["lifecycle"];
  readonly terminalClass?: string;
  readonly inputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly outputTokens?: number;
  readonly reasoningTokens?: number;
  readonly totalTokens?: number;
  readonly costUsd?: number;
  readonly latencyMs?: number;
  readonly timeToFirstTokenMs?: number;
}
const exportCall = (call: UsageCallV1): UsageExportCallV1 => {
  const shared = { kind: call.kind, occurredAt: call.occurredAt, attempt: call.attempt, agent: call.agent.label, connection: call.connection?.label, connectionGeneration: call.connection?.generation, lifecycle: call.lifecycle, latencyMs: call.latencyMs.value };
  if (call.kind === "tool") return { ...shared, tool: call.tool.label };
  return {
    ...shared, model: call.model.upstreamModelId, terminalClass: call.terminalClass,
    inputTokens: call.tokens.input.value, cachedInputTokens: call.tokens.cacheRead.value, outputTokens: call.tokens.output.value, reasoningTokens: call.tokens.reasoning.value, totalTokens: call.tokens.total.value,
    costUsd: call.costUsd.value, timeToFirstTokenMs: call.timeToFirstTokenMs.value,
  };
};
const csv = (report: UsageReportV1): string => {
  const header = ["window_from", "window_to", "kind", "occurred_at", "attempt", "agent", "model", "tool", "connection", "connection_generation", "lifecycle", "terminal_class", "input_tokens", "cached_input_tokens", "output_tokens", "reasoning_tokens", "total_tokens", "cost_usd", "latency_ms", "ttft_ms"];
  const quote = (value: unknown): string => `"${String(value ?? "").replaceAll('"', '""')}"`;
  const calls = report.calls.map(exportCall);
  const rows = calls.length === 0 ? [[report.from, report.to]] : calls.map((call) => [report.from, report.to, call.kind, call.occurredAt, call.attempt, call.agent, call.model, call.tool, call.connection, call.connectionGeneration, call.lifecycle, call.terminalClass, call.inputTokens, call.cachedInputTokens, call.outputTokens, call.reasoningTokens, call.totalTokens, call.costUsd, call.latencyMs, call.timeToFirstTokenMs]);
  return [header.join(","), ...rows.map((row) => row.map(quote).join(","))].join("\n");
};
const SOURCE: Record<UsageAmountV1["provenance"], string> = { provider_reported: "Reported by the provider", derived_sum: "Sum of figures the provider reported", measured: "Measured by Connect", estimate: "Estimated by Connect", unavailable: "Not reported" };
const STATE: Record<UsageCallV1["lifecycle"], { word: string; tone: string }> = { in_flight: { word: "Running", tone: " idle" }, succeeded: { word: "Done", tone: "" }, failed: { word: "Failed", tone: " warn" }, effect_unknown: { word: "Result unknown", tone: " warn" } };
const WINDOWS = [["today", "Today"], ["days7", "7 days"], ["days30", "30 days"]] as const;
/** Each way to read the calls, in the order the tabs show them. */
const DIMENSIONS: readonly (readonly [UsageDimensionV1, string])[] = [["harness", "Harness"], ["model", "Model"], ["provider", "Provider"], ["connection", "Connection"], ["skill", "Skill"], ["tool", "Tool"]];
/** What a picked group splits into next: a provider into its models, a connection into its tools. */
const SPLITS: Record<UsageDimensionV1, UsageDimensionV1> = { provider: "model", model: "harness", harness: "model", connection: "tool", skill: "tool", tool: "harness", billing: "model" };
/** What a group with no key holds: calls that carry no key for the dimension. */
const UNKEYED: Record<UsageDimensionV1, string> = { harness: "Unknown harness", model: "Unknown model", provider: "Unknown provider", connection: "No connection", skill: "Not from a skill", tool: "Unknown tool", billing: "Unknown billing" };
/** What the remainder row folds, in the plural. */
const FOLDED: Record<UsageDimensionV1, string> = { harness: "harnesses", model: "models", provider: "providers", connection: "connections", skill: "skills", tool: "tools", billing: "billings" };
/** The section icon a row wears when its thing has no mark of its own. */
const ICON: Record<UsageDimensionV1, string> = { harness: "agents", model: "models", provider: "models", connection: "connections", skill: "skills", tool: "connections", billing: "models" };
const exportLimit = 10_000;
/** How many calls carried a figure, said when only some of them did. */
const reportedBy = (amount: UsageAmountV1, calls: number): string => amount.value === undefined ? "No provider sent it" : amount.provenance === "derived_sum" && amount.reportedCalls !== undefined ? amount.reportedCalls < calls ? `Reported for ${amount.reportedCalls} of ${count(calls, "call")}` : "Sum of provider figures" : amount.reportedCalls !== undefined && amount.reportedCalls < calls ? `${SOURCE[amount.provenance]} for ${amount.reportedCalls} of ${count(calls, "call")}` : SOURCE[amount.provenance];
const cost = (amount: UsageAmountV1): string => amount.value === undefined ? "Not reported" : money(amount.value);
const priced = (amount: UsageAmountV1, calls: number): string => amount.value === undefined ? "No provider sent a price" : reportedBy(amount, calls);
const tokens = (value: number | undefined): string => value === undefined ? "Tokens not reported" : count(value, "token");
/** Tokens split the way the provider reported them; a part nobody reported is left out. */
const split = (input?: number, cached?: number, output?: number, reasoning?: number): string => input === undefined && output === undefined ? tokens(undefined)
  : [input === undefined ? "" : `${number(input)} in`, cached ? `${number(cached)} cached` : "", output === undefined ? "" : `${number(output)} out`, reasoning ? `${number(reasoning)} reasoning` : ""].filter(Boolean).join(" · ");
/** How much of the input the provider read from its cache. */
const hitRate = (group: UsageGroupV1): string => group.cachedInputTokens.value === undefined || !group.inputTokens.value ? "Not reported" : `${number(group.cachedInputTokens.value / group.inputTokens.value * 100)}%`;
const took = (amount: UsageAmountV1): string => amount.value === undefined ? "None yet" : secs(amount.value);
const when = (iso: string): string => {
  const at = Date.parse(iso);
  return new Date(at).toDateString() === new Date().toDateString() ? clock(at) : `${dayName(at)}, ${clock(at)}`;
};
/** Calls that failed and calls whose result is unknown, said apart. */
const trouble = (group: UsageGroupV1): string => [group.failed ? `${number(group.failed)} failed` : "", group.effectUnknown ? `${number(group.effectUnknown)} result unknown` : ""].filter(Boolean).join(" · ");
const callWords = (group: UsageGroupV1): string => [group.modelCalls ? count(group.modelCalls, "model call") : "", group.toolCalls ? count(group.toolCalls, "tool call") : ""].filter(Boolean).join(" · ");
type WindowKey = keyof UsageSnapshotV1["windows"] | "custom";
type Filter = { readonly dimension: UsageDimensionV1; readonly key: string; readonly label: string };
const localDay = (time: Date): string => `${time.getFullYear()}-${String(time.getMonth() + 1).padStart(2, "0")}-${String(time.getDate()).padStart(2, "0")}`;
/** What changes when the ledger does: a new call, a call that settles, tokens that arrive. */
export const ledgerStamp = (usage: UsageSnapshotV1): string => { const totals = usage.windows.days30.totals; return [totals.modelCalls, totals.toolCalls, totals.running, totals.succeeded, totals.failed, totals.effectUnknown, totals.totalTokens.value ?? ""].join(":"); };
const filtersOf = (filters: readonly Filter[]): UsageFiltersV1 => Object.fromEntries(DIMENSIONS.flatMap(([dimension]) => { const keys = filters.filter((item) => item.dimension === dimension).map((item) => item.key); return keys.length === 0 ? [] : [[dimension, keys]]; }));

/** Asks the daemon for one usage report, and reads it again when the query
 *  or the ledger stamp changes. The last report stays on screen until the next one arrives. */
export const useUsageReport = (onQuery: UsageQuery | undefined, query: UsageQueryV1 | undefined, stamp = ""): { readonly report?: UsageReportV1; readonly error?: string } => {
  const [answer, setAnswer] = useState<{ readonly asked: string; readonly report?: UsageReportV1; readonly error?: string } | null>(null);
  const asked = query === undefined ? undefined : JSON.stringify([query, stamp]);
  useEffect(() => {
    if (onQuery === undefined || asked === undefined) return;
    let current = true;
    onQuery((JSON.parse(asked) as [UsageQueryV1, string])[0]).then(
      (report) => { if (current) setAnswer({ asked, report }); },
      (error: unknown) => { if (current) setAnswer({ asked, error: error instanceof Error ? error.message : "Connect could not read that usage." }); },
    );
    return () => { current = false; };
  }, [onQuery, asked]);
  return answer === null || asked === undefined ? {} : answer.asked === asked ? answer : answer.report === undefined ? {} : { report: answer.report };
};

/** One model or tool call: what it called, for whom, how it ended and when. */
export const UsageCallRow = ({ call, faces }: { readonly call: UsageCallV1; readonly faces?: UsageFaces | undefined }) => {
  const why = call.failure === undefined ? undefined : call.kind === "tool" ? failureForPerson(call.failure, { agent: call.agent.label, account: call.connection?.label ?? "this connection", tool: call.tool.label }) : call.failure.message.split(/(?<=[.!?])\s/)[0];
  return <li>
    <span className="row-face"><span className="ava solo">{markIn(faces?.call(call) ?? { icon: call.kind === "model" ? "models" : "connections" })}</span>
      <span className="named"><h4>{call.kind === "model" ? call.model.upstreamModelId : call.tool.label}</h4><span className="s"><span className="kind">{ICONS[call.kind === "model" ? "models" : "connections"]}{call.kind === "model" ? "Model call" : "Tool call"}</span> · {call.agent.label}{call.connection ? ` · ${call.connection.label}` : ""}</span>{why === undefined ? null : <span className="s">{why}</span>}</span></span>
    <span className="end"><span className={`state${STATE[call.lifecycle].tone}`}>{STATE[call.lifecycle].word}</span><span className="s num">{when(call.occurredAt)} · {call.kind === "model" ? split(call.tokens.input.value, call.tokens.cacheRead.value, call.tokens.output.value, call.tokens.reasoning.value) : call.latencyMs.value === undefined ? "Still running" : secs(call.latencyMs.value)}</span></span>
  </li>;
};

/** One group of calls. A group with a key narrows the page to it when picked;
 *  the remainder row sums every group past the busiest and names how many. */
export const UsageGroupRow = ({ group, dimension, faces, onPick }: { readonly group: UsageGroupV1; readonly dimension: UsageDimensionV1; readonly faces?: UsageFaces | undefined; readonly onPick?: (group: UsageGroupV1) => void }) => {
  const { face, own } = faces?.group(dimension, group) ?? { own: false };
  const title = group.folded !== undefined ? `${number(group.folded)} other ${FOLDED[dimension]}` : own && face ? face.name : group.label ?? UNKEYED[dimension];
  const words = [callWords(group), group.modelCalls ? split(group.inputTokens.value, group.cachedInputTokens.value, group.outputTokens.value, group.reasoningTokens.value) : "", trouble(group)].filter(Boolean).join(" · ");
  const body = <>
    <span className="row-face"><span className="ava solo">{markIn(face ?? { icon: ICON[dimension] })}</span><span className="named"><h4>{title}</h4><span className="s">{words}</span></span></span>
    {group.costUsd.value === undefined ? null : <span className="end"><span className="s num">{money(group.costUsd.value)}</span></span>}
  </>;
  return onPick === undefined || group.key === undefined ? <li>{body}</li> : <li className="go"><button type="button" className="go-btn" onClick={() => onPick(group)}>{body}</button></li>;
};

/** The readings of a report's totals: what its model calls cost and used, how many calls and how many went wrong. */
export const UsageTotals = ({ totals }: { readonly totals: UsageGroupV1 }) => {
  const calls = totals.modelCalls + totals.toolCalls;
  return <>
    <div className="reads">
      {totals.modelCalls ? <>
        <Read label="Spend" value={cost(totals.costUsd)} under={priced(totals.costUsd, totals.modelCalls)} />
        <Read label="Tokens" value={number(totals.totalTokens.value)} under={reportedBy(totals.totalTokens, totals.modelCalls)} />
      </> : null}
      <Read label="Calls" value={calls.toLocaleString("en-GB")} under={callWords(totals) || "None"} />
      <Read label="Failed" value={totals.failed.toLocaleString("en-GB")} under={calls === 0 ? "No calls" : `${number(totals.failed / calls * 100)}% of calls`} />
      {totals.effectUnknown ? <Read label="Result unknown" value={totals.effectUnknown.toLocaleString("en-GB")} under="Sent, no answer back" /> : null}
    </div>
    {totals.modelCalls ? <div className="reads">
      <Read label="Input" value={number(totals.inputTokens.value)} under={reportedBy(totals.inputTokens, totals.modelCalls)} />
      <Read label="Cached input" value={number(totals.cachedInputTokens.value)} under={reportedBy(totals.cachedInputTokens, totals.modelCalls)} />
      <Read label="Cache hit rate" value={hitRate(totals)} under="Share of input read from cache" />
      <Read label="Cache writes" value={number(totals.cacheWriteTokens.value)} under={reportedBy(totals.cacheWriteTokens, totals.modelCalls)} />
      <Read label="Output" value={number(totals.outputTokens.value)} under={reportedBy(totals.outputTokens, totals.modelCalls)} />
      <Read label="Reasoning" value={number(totals.reasoningTokens.value)} under={reportedBy(totals.reasoningTokens, totals.modelCalls)} />
    </div> : null}
  </>;
};

/** Production usage is aggregated by the daemon from the canonical invocation
 * ledger. The page only asks: which days, grouped how, narrowed to what. */
export function ProductionUsage({ usage, faces, has, stopped, offline, onQuery, onExport }: { readonly usage: UsageSnapshotV1; readonly faces?: UsageFaces; readonly has?: { readonly models: boolean; readonly agents: boolean }; readonly stopped?: boolean; readonly offline?: boolean; readonly onQuery?: UsageQuery; readonly onExport?: (name: string, body: string, mediaType: "text/csv" | "application/json") => Promise<"saved"> }) {
  const [key, setKey] = useState<WindowKey>("today");
  const [from, setFrom] = useState(() => localDay(new Date(usage.availableFrom ?? usage.windows.days30.from)));
  const [to, setTo] = useState(() => localDay(new Date()));
  const [custom, setCustom] = useState<{ readonly from: string; readonly to: string } | null>(null);
  const [rangeError, setRangeError] = useState<string | null>(null);
  const [groupBy, setGroupBy] = useState<UsageDimensionV1>("harness");
  const [filters, setFilters] = useState<readonly Filter[]>([]);
  const [exportState, setExportState] = useState<string | null>(null);
  const range = key === "custom" ? custom : { from: usage.windows[key].from, to: usage.windows[key].to };
  /* The snapshot already holds each preset window grouped by harness; any other reading is one owner query. */
  const snapshot = key !== "custom" && groupBy === "harness" && filters.length === 0 ? usage.windows[key] : undefined;
  const asked = useUsageReport(onQuery, range === null || snapshot !== undefined ? undefined : { from: range.from, to: range.to, groupBy, ...(filters.length === 0 ? {} : { filters: filtersOf(filters) }) }, ledgerStamp(usage));
  const report = snapshot ?? asked.report;
  useEffect(() => setExportState(null), [report?.from, report?.to, groupBy, filters]);
  const narrow = (group: UsageGroupV1) => {
    if (group.key === undefined) return;
    const next = [...filters, { dimension: groupBy, key: group.key, label: group.label ?? group.key }];
    setFilters(next);
    setGroupBy([SPLITS[groupBy], ...DIMENSIONS.map(([dimension]) => dimension)].find((dimension) => !next.some((item) => item.dimension === dimension)) ?? groupBy);
  };
  const exportReport = async (format: "csv" | "json") => {
    if (!onExport || !onQuery || range === null) return;
    setExportState("Saving…");
    try {
      const full = await onQuery({ from: range.from, to: range.to, groupBy, ...(filters.length === 0 ? {} : { filters: filtersOf(filters) }), calls: exportLimit });
      const body = format === "csv" ? csv(full) : JSON.stringify({ schema: "UsageExportV1", window: { from: full.from, to: full.to }, filters: full.filters, calls: full.calls.map(exportCall) }, null, 2);
      await onExport(`connect-usage-${full.from.slice(0, 10)}-${full.to.slice(0, 10)}.${format}`, body, format === "csv" ? "text/csv" : "application/json");
      const all = full.totals.modelCalls + full.totals.toolCalls;
      const saved = full.calls.length < all ? ` It holds the latest ${number(full.calls.length)} of ${count(all, "call")}.` : "";
      setExportState(`Saved to Downloads.${saved}`);
    } catch (error) { setExportState(error instanceof Error ? error.message : "Connect could not save the export. Try again. If it happens again, restart Connect."); }
  };
  const loadCustom = () => {
    if (!from || !to) return;
    const fromDate = new Date(`${from}T00:00:00`);
    const through = new Date(`${to}T00:00:00`); through.setDate(through.getDate() + 1);
    if (!Number.isFinite(fromDate.getTime()) || !Number.isFinite(through.getTime()) || fromDate >= through) { setRangeError("Choose an end date on or after the start date."); return; }
    setRangeError(null); setCustom({ from: fromDate.toISOString(), to: through.toISOString() });
  };

  if (usage.status === "empty") return <div className="panel" key="usage"><div className="body-top"><h3>Usage</h3></div><div className="scroll"><p className="a-none">No model or tool calls yet.</p><p className="a-note">{!has?.models ? "Add a model, then attach a harness to it. " : !has.agents ? "Attach a harness to one of your models. " : ""}Every call a harness makes through Connect shows here, with its tokens, time and any price the provider sends.</p></div></div>;
  const totals = report?.totals;
  return <div className="panel" key="usage">
    <div className="body-top"><h3>Usage</h3>{range !== null && onExport && onQuery ? <span><button className="add quiet" type="button" disabled={exportState === "Saving…"} onClick={() => void exportReport("csv")}>Export CSV</button><button className="add quiet" type="button" disabled={exportState === "Saving…"} onClick={() => void exportReport("json")}>Export JSON</button></span> : null}</div>
    <div className="tabs window" role="tablist" aria-label="Usage window">
      {WINDOWS.map(([item, label]) => <button key={item} type="button" role="tab" aria-selected={key === item} className={`tab${key === item ? " on" : ""}`} onClick={() => setKey(item)}>{label}</button>)}
      <button type="button" role="tab" aria-selected={key === "custom"} className={`tab${key === "custom" ? " on" : ""}`} onClick={() => setKey("custom")}>Custom</button>
    </div>
    {key === "custom" ? <div className="hunt days"><input type="date" aria-label="From" value={from} onChange={(event) => setFrom(event.target.value)} /><span className="days-to">to</span><input type="date" aria-label="To" value={to} onChange={(event) => setTo(event.target.value)} /><button className="add" type="button" disabled={!onQuery} onClick={loadCustom}>Show these days</button></div> : null}
    {rangeError ? <WarnNote role="status">{rangeError}</WarnNote> : null}
    {asked.error ? <WarnNote role="status">{asked.error}</WarnNote> : null}
    {exportState ? <p className="a-note" role="status">{exportState}</p> : null}
    <div className="scroll">
      {stopped ? <p className="a-note">Connect is stopped. These are the last recorded calls.</p> : offline ? <p className="a-note">This Mac is offline. Provider limits cannot be checked.</p> : usage.status === "degraded" ? <p className="a-note">Connect could not read some calls, so these totals may be low.</p> : null}
      {filters.length ? <div className="whom" aria-label="Narrowed to">{filters.map((item, index) => <button key={`${item.dimension}:${item.key}`} type="button" className="chip on" aria-label={`Stop narrowing to ${item.label}`} onClick={() => setFilters(filters.filter((_, at) => at !== index))}>{item.label}</button>)}<button type="button" className="pill" onClick={() => { setFilters([]); setGroupBy("harness"); }}>Show all</button></div> : null}
      {range === null ? <p className="a-none">Choose the first and last day, then show them.</p> : report === undefined || totals === undefined ? <p className="a-none">{asked.error ? "Usage is not available for this choice." : "Reading usage…"}</p> : <>
        <UsageTotals totals={totals} />
        <p className="a-note">Connect counts only calls that go through Connect.</p>
        {report.running.length ? <><p className="a-sub">Running now</p><ul className="rows activity">{report.running.map((call) => <UsageCallRow key={`${call.kind}:${call.invocationId}:${call.attempt}`} call={call} faces={faces} />)}</ul></> : null}
        {totals.modelCalls + totals.toolCalls ? <><p className="a-sub">Speed</p>
        <div className="reads">
          {totals.modelCalls ? <>
            <Read label="First reply, typical" value={took(totals.firstReplyMs.typical)} under="Half the model calls are faster" />
            <Read label="First reply, slowest" value={took(totals.firstReplyMs.slowest)} under="1 model call in 20 is slower" />
            <Read label="Full reply, typical" value={took(totals.replyMs.typical)} under="Half the model calls are faster" />
          </> : null}
          {totals.toolCalls ? <Read label="Tool call, typical" value={took(totals.toolMs.typical)} under="Half the tool calls are faster" /> : null}
        </div></> : null}
        <div className="seg group-by" role="tablist" aria-label="Group calls by">{DIMENSIONS.map(([dimension, label]) => <button key={dimension} type="button" role="tab" aria-selected={groupBy === dimension} onClick={() => setGroupBy(dimension)}>{`By ${label.toLowerCase()}`}</button>)}</div>
        {report.groups.length === 0 ? <p className="a-none">Nothing in this window.</p> : <ul className="rows activity">{report.groups.map((group) => <UsageGroupRow key={group.folded === undefined ? group.key ?? "" : "other"} group={group} dimension={report.groupBy} faces={faces} onPick={narrow} />)}</ul>}
        {report.groupBy === "skill" ? <p className="a-note">These are tool calls through connections a skill brought. Connect cannot yet see when a harness reads a skill on its own.</p> : null}
        <ProviderLimits limits={usage.providerLimits} faces={faces} />
        <p className="a-sub">Latest calls</p>
        {report.calls.length === 0 ? <p className="a-none">No calls in this window.</p> : <ul className="rows activity">{report.calls.map((call) => <UsageCallRow key={`${call.kind}:${call.invocationId}:${call.attempt}`} call={call} faces={faces} />)}</ul>}
        <p className="a-note foot">Exports hold counts, times and costs. They never hold prompts or keys.</p>
      </>}
    </div>
  </div>;
}
