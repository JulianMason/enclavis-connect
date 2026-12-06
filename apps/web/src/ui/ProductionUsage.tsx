import { useState } from "react";
import { toast } from "sonner";

import { Read } from "./charts";
import { ICONS } from "./icons";
import { Menu, MenuContent, MenuItem, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "./Menu";
import { WarnNote } from "./Note";
import { RateLimits } from "./ProviderLimits";
import type { UsageFaces } from "./usage-faces";
import type { UsageShare } from "../product-control/types";
import type { ProviderLimitV1, UsageBucketV1, UsageDimensionV1, UsageGroupV1, UsageQueryV1, UsageSnapshotV1 } from "../../../../packages/connect/src/contracts/usage-types";
import { Breakdown } from "./usage/Breakdown";
import { exportFile, exportLimit } from "./usage/export";
import { Failures } from "./usage/Failures";
import { Headline } from "./usage/Headline";
import { OverTime, type SplitBy } from "./usage/OverTime";
import { readPlanFees, type PlanFee } from "./usage/plans";
import { feeFor, Plans, PlanValue, usePlanLimits } from "./usage/PlansSection";
import { daysIn, filtersOf, ledgerStamp, localDay, midnight, presetSpan, RANGES, spanOf, useUsageReport, yearSpan, type Filter, type RangeKey, type Span, type UsageQuery } from "./usage/report";
import { UsageCallRow } from "./usage/rows";
import { ShareSheet } from "./usage/ShareSheet";
import { DIMENSIONS, SPLITS, took } from "./usage/words";
import { Year } from "./usage/Year";
import { THIS_MAC_UP } from "../data/platform";

const PERIODS: readonly RangeKey[] = [...RANGES.map(([item]) => item), "custom"];

/** Production usage is aggregated by the daemon from the canonical invocation
 * ledger. The page only asks: which days, grouped how, narrowed to what. */
export function ProductionUsage({ usage, faces, has, stopped, offline, shadow, onQuery, onPlanLimits, onExport, onShare }: {
  readonly usage: UsageSnapshotV1;
  readonly faces?: UsageFaces;
  readonly has?: { readonly models: boolean; readonly agents: boolean };
  readonly stopped?: boolean;
  readonly offline?: boolean;
  readonly shadow: string;
  readonly onQuery?: UsageQuery;
  readonly onPlanLimits?: (() => Promise<readonly ProviderLimitV1[]>) | undefined;
  readonly onExport?: (name: string, body: string, mediaType: "text/csv" | "application/json") => Promise<"saved">;
  readonly onShare?: (share: UsageShare) => Promise<void>;
}) {
  const [key, setKey] = useState<RangeKey>("days30");
  const [from, setFrom] = useState(() => localDay(new Date(usage.availableFrom ?? usage.windows.days30.from)));
  const [to, setTo] = useState(() => localDay(new Date()));
  const [custom, setCustom] = useState<Span | null>(null);
  const [rangeError, setRangeError] = useState<string | null>(null);
  const [split, setSplit] = useState<SplitBy>("none");
  const [groupBy, setGroupBy] = useState<UsageDimensionV1>("model");
  const [filters, setFilters] = useState<readonly Filter[]>([]);
  const [fees, setFees] = useState<Record<string, PlanFee>>(readPlanFees);
  const [sharing, setSharing] = useState(false);
  const [details, setDetails] = useState(false);
  const [saving, setSaving] = useState(false);
  const span = key === "custom" ? custom : presetSpan(key);
  const narrowing = filtersOf(filters);
  const narrowed = filters.length === 0 ? {} : { filters: narrowing };
  const stamp = ledgerStamp(usage);
  const ask = (query: Omit<UsageQueryV1, "from" | "to"> | undefined) => span === null || query === undefined ? undefined : { from: span.from, to: span.to, ...query };
  const asked = useUsageReport(onQuery, ask({ groupBy, ...narrowed, series: { boundaries: span?.boundaries ?? [], ...(split === "none" ? {} : { splitBy: split }) } }), stamp);
  const plan = useUsageReport(onQuery, ask({ groupBy: "connection", filters: { ...narrowing, billing: ["plan"] } }), stamp).report;
  const failed = useUsageReport(onQuery, ask({ groupBy: "billing", ...narrowed, failed: true, calls: 5 }), stamp).report;
  const [year] = useState(yearSpan);
  const yearReport = useUsageReport(onQuery, { from: year.from, to: year.to, groupBy: "billing", calls: 1, series: { boundaries: year.boundaries } }, stamp).report;
  const report = asked.report;
  const limits = usePlanLimits(usage.providerLimits, onPlanLimits);
  const narrow = (group: UsageGroupV1) => {
    if (group.key === undefined) return;
    const next = [...filters, { dimension: groupBy, key: group.key, label: group.label ?? group.key }];
    setFilters(next);
    setGroupBy([SPLITS[groupBy], ...DIMENSIONS.map(([dimension]) => dimension)].find((dimension) => !next.some((item) => item.dimension === dimension)) ?? groupBy);
  };
  const show = (first: Date, end: Date) => { setCustom(spanOf(first, end)); setFrom(localDay(first)); setTo(localDay(midnight(end, -1))); setKey("custom"); };
  const pickColumn = (bucket: UsageBucketV1) => show(new Date(bucket.from), new Date(bucket.to));
  const loadCustom = () => {
    const first = new Date(`${from}T00:00:00`);
    const end = midnight(new Date(`${to}T00:00:00`), 1);
    if (!Number.isFinite(first.getTime()) || !Number.isFinite(end.getTime()) || first >= end) { setRangeError("Choose an end date on or after the start date."); return; }
    if (daysIn(first.toISOString(), end.toISOString()) > 366) { setRangeError("Choose 366 days or fewer."); return; }
    setRangeError(null); show(first, end);
  };
  const exportReport = async (format: "csv" | "json") => {
    if (!onExport || !onQuery || span === null) return;
    setSaving(true);
    try {
      const file = exportFile(await onQuery({ from: span.from, to: span.to, groupBy, ...narrowed, calls: exportLimit }), format);
      await onExport(file.name, file.body, file.mediaType);
      toast(file.said);
    } catch (error) { toast(error instanceof Error ? error.message : "Connect could not save the export. Try again. If it happens again, restart Connect."); }
    finally { setSaving(false); }
  };

  if (usage.status === "empty") return <div className="panel" key="usage"><div className="body-top"><h3>Usage</h3></div><div className="scroll"><p className="a-none">No model or tool calls yet.</p><p className="a-note">{!has?.models ? "Add a model, then attach a harness to it. " : !has.agents ? "Attach a harness to one of your models. " : ""}Every call a harness makes through Connect shows here, with its tokens, time and any price the provider sends.</p></div></div>;
  const totals = report?.totals;
  const valued = plan?.groups.filter((group) => group.key !== undefined && group.apiValueUsd.value !== undefined) ?? [];
  const planFees = valued.map((group) => fees[group.key!]?.fee);
  const planCard = {
    value: valued.reduce((sum, group) => sum + (group.apiValueUsd.value ?? 0), 0),
    input: valued.reduce((sum, group) => sum + (group.inputTokens.value ?? 0), 0),
    output: valued.reduce((sum, group) => sum + (group.outputTokens.value ?? 0), 0),
    fee: plan && valued.length && planFees.every((fee) => fee !== undefined) ? planFees.reduce<number>((sum, fee) => sum + feeFor(fee!, plan.from, plan.to), 0) : undefined,
  };
  return <div className="panel" key="usage">
    <div className="body-top"><h3>Usage</h3></div>
    <div className="usage-bar">
      <Menu>
        <MenuTrigger asChild><button className="add" type="button" title="Period">{ICONS.calendar}{key === "custom" ? "Custom" : RANGES.find(([item]) => item === key)?.[1]}</button></MenuTrigger>
        <MenuContent align="start">
          <MenuRadioGroup value={key} onValueChange={(value) => { const picked = PERIODS.find((item) => item === value); if (picked) setKey(picked); }}>
            {RANGES.map(([item, label]) => <MenuRadioItem key={item} value={item}>{label}</MenuRadioItem>)}
            <MenuRadioItem value="custom">Custom</MenuRadioItem>
          </MenuRadioGroup>
        </MenuContent>
      </Menu>
      <span className="usage-acts">
        {onShare && onQuery && report && yearReport ? <button className="dot" type="button" aria-label="Share usage" title="Share" onClick={() => setSharing(true)}>{ICONS.share}</button> : null}
        {span !== null && onExport && onQuery ? <Menu>
          <MenuTrigger asChild><button className="dot" type="button" aria-label="Export" title="Export" disabled={saving}>{ICONS.fresh}</button></MenuTrigger>
          <MenuContent align="end">
            <MenuItem onSelect={() => void exportReport("csv")}>CSV file</MenuItem>
            <MenuItem onSelect={() => void exportReport("json")}>JSON file</MenuItem>
          </MenuContent>
        </Menu> : null}
      </span>
    </div>
    {key === "custom" ? <div className="hunt days"><input type="date" aria-label="From" value={from} onChange={(event) => setFrom(event.target.value)} /><span className="days-to">to</span><input type="date" aria-label="To" value={to} onChange={(event) => setTo(event.target.value)} /><button className="add" type="button" disabled={!onQuery} onClick={loadCustom}>Show these days</button></div> : null}
    {rangeError ? <WarnNote role="status">{rangeError}</WarnNote> : null}
    {asked.error ? <WarnNote role="status">{asked.error}</WarnNote> : null}
    <div className="scroll">
      {stopped ? <p className="a-note">Connect is stopped. These are the last recorded calls.</p> : offline ? <p className="a-note">{THIS_MAC_UP} is offline. Provider limits cannot be checked.</p> : usage.status === "degraded" ? <p className="a-note">Connect could not read some calls, so these totals may be low.</p> : null}
      {filters.length ? <div className="whom" aria-label="Narrowed to">{filters.map((item, index) => <button key={`${item.dimension}:${item.key}`} type="button" className="chip on" aria-label={`Stop narrowing to ${item.label}`} onClick={() => setFilters(filters.filter((_, at) => at !== index))}>{item.label}</button>)}<button type="button" className="pill" onClick={() => { setFilters([]); setGroupBy("model"); }}>Show all</button></div> : null}
      <Plans limits={limits} faces={faces} />
      {span === null ? <p className="a-none">Choose the first and last day, then show them.</p> : report === undefined || totals === undefined ? <p className="a-none">{asked.error ? "Usage is not available for this choice." : onQuery ? "Reading usage…" : "Usage is not available here."}</p> : <>
        <Headline totals={totals} />
        {report.series ? <OverTime series={report.series} step={span.step} split={split} onSplit={setSplit} shadow={shadow} onPick={pickColumn} /> : null}
        <Breakdown report={report} groupBy={groupBy} onGroupBy={setGroupBy} faces={faces} onPick={narrow} />
        <button type="button" className="a-more usage-more" aria-expanded={details} aria-controls="usage-details" onClick={() => setDetails(!details)}>{details ? "Hide details" : "Details"}</button>
        {details ? <div id="usage-details">
          {totals.failed + totals.effectUnknown ? <Failures totals={totals} calls={failed?.calls ?? []} faces={faces} /> : null}
          {plan ? <PlanValue limits={limits} report={plan} fees={fees} onFees={setFees} /> : null}
          {yearReport?.series ? <Year days={yearReport.series.buckets} /> : null}
          {totals.modelCalls + totals.toolCalls ? <><p className="a-head">Speed</p>
          <div className="reads">
            {totals.modelCalls ? <>
              <Read label="First reply, typical" value={took(totals.firstReplyMs.typical)} under="Half the model calls are faster" />
              <Read label="First reply, slowest" value={took(totals.firstReplyMs.slowest)} under="1 model call in 20 is slower" />
              <Read label="Full reply, typical" value={took(totals.replyMs.typical)} under="Half the model calls are faster" />
            </> : null}
            {totals.toolCalls ? <Read label="Tool call, typical" value={took(totals.toolMs.typical)} under="Half the tool calls are faster" /> : null}
          </div></> : null}
          <RateLimits limits={limits} faces={faces} />
          {report.running.length ? <><p className="a-sub">Running now</p><ul className="rows activity">{report.running.map((call) => <UsageCallRow key={`${call.kind}:${call.invocationId}:${call.attempt}`} call={call} faces={faces} />)}</ul></> : null}
          <p className="a-sub">Latest calls</p>
          {report.calls.length === 0 ? <p className="a-none">No calls in this window.</p> : <ul className="rows activity">{report.calls.map((call) => <UsageCallRow key={`${call.kind}:${call.invocationId}:${call.attempt}`} call={call} faces={faces} />)}</ul>}
          <p className="a-note foot">Connect counts only calls that go through Connect. Exports hold counts, times and costs. They never hold prompts or keys.</p>
        </div> : null}
      </>}
    </div>
    {sharing && onShare && onQuery && report && yearReport ? <ShareSheet range={report} year={yearReport} plan={planCard} onQuery={onQuery} onShare={onShare} onClose={() => setSharing(false)} /> : null}
  </div>;
}
