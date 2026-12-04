import { useEffect, useState } from "react";

import { clock, dayName, money } from "../../data/say";
import { markIn } from "../icons";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../Select";
import type { UsageFaces } from "../usage-faces";
import type { ProviderLimitV1, ProviderLimitWindowV1, UsageGroupV1, UsageReportV1 } from "../../../../../packages/connect/src/contracts/usage-types";
import { keepPlanFees, PLANS, PRICES_CHECKED, type PlanFee } from "./plans";
import { daysIn } from "./report";
import { ESTIMATED, inOut, number, ratio } from "./words";

/** How often the screen asks again while it is open. Connect asks each provider no more often than this either. */
const REFRESH_MS = 5 * 60_000;

/** A plan's fee for a period: the monthly fee spread over the days, a month counted as 30. */
export const feeFor = (monthly: number, from: string, to: string): number => monthly * daysIn(from, to) / 30;

/** The plan readings in the status, with any newer reading the screen asked for since it opened. */
export function usePlanLimits(stored: readonly ProviderLimitV1[], onPlanLimits?: () => Promise<readonly ProviderLimitV1[]>): readonly ProviderLimitV1[] {
  const [asked, setAsked] = useState<readonly ProviderLimitV1[]>([]);
  useEffect(() => {
    if (!onPlanLimits) return;
    let live = true;
    const ask = () => void onPlanLimits().then((limits) => { if (live) setAsked(limits); }, () => undefined);
    ask();
    const timer = window.setInterval(ask, REFRESH_MS);
    return () => { live = false; window.clearInterval(timer); };
  }, [onPlanLimits]);
  const readAt = (limit: ProviderLimitV1 | undefined) => limit?.reading === undefined ? -Infinity : Date.parse(limit.reading.readAt);
  return stored.map((limit) => { const newer = asked.find((item) => item.connectionId === limit.connectionId); return readAt(newer) > readAt(limit) ? newer! : limit; });
}

/** The time now, moved on each minute, so "resets in" and "as of" stay true while the screen is open. */
function useMinute(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 30_000); return () => window.clearInterval(timer); }, []);
  return now;
}

const PLAN_NAMES: Readonly<Record<string, string>> = { free: "Free", go: "Go", plus: "Plus", pro: "Pro", prolite: "Pro Lite", promax: "Pro Max", team: "Team", business: "Business", enterprise: "Enterprise", edu: "Edu", education: "Education" };
const planName = (plan: string): string => PLAN_NAMES[plan] ?? plan.replace(/_/g, " ").replace(/^./, (first) => first.toUpperCase());
/** A stretch of time the way a person says it: "45 min", "2 h 14 min", "3 days 4 h". */
const lasting = (ms: number): string => {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes % 1440 / 60);
  const rest = minutes % 60;
  return days ? `${days} ${days === 1 ? "day" : "days"}${hours ? ` ${hours} h` : ""}` : hours ? `${hours} h${rest ? ` ${rest} min` : ""}` : `${rest} min`;
};
const at = (time: number, now: number): string => new Date(time).toDateString() === new Date(now).toDateString() ? `at ${clock(time)}` : `on ${dayName(time)} at ${clock(time)}`;
const span = (minutes: number | undefined): string => minutes === undefined ? "Plan limit" : minutes === 10080 ? "Weekly limit" : minutes === 1440 ? "Daily limit"
  : minutes % 1440 === 0 ? `${minutes / 1440} day limit` : minutes % 60 === 0 ? `${minutes / 60} hour limit` : `${minutes} minute limit`;
/** A window by its length, and by the provider's own name when it gave one, such as a limit on one model. */
const windowName = (window: ProviderLimitWindowV1): string => {
  const plain = span(window.windowMinutes);
  return window.name === undefined || window.name.toLowerCase() === plain.toLowerCase() ? plain : `${window.name} · ${plain.toLowerCase()}`;
};

function Meter({ window, now }: { readonly window: ProviderLimitWindowV1; readonly now: number }) {
  const reset = window.resetAt === undefined ? undefined : Date.parse(window.resetAt);
  const name = <span className="m-name">{windowName(window)}</span>;
  if (reset !== undefined && reset <= now) return <li className="m-reset">
    <div className="m-top">{name}<span className="m-sub">Reset since the last reading</span></div>
    <span className="gauge none"></span>
    <p className="m-foot">{`It reset ${at(reset, now)}. The next reading shows the new use.`}</p>
  </li>;
  const used = Math.min(1, window.usedShare);
  const full = window.usedShare >= 1;
  const resets = reset === undefined ? "" : `resets in ${lasting(reset - now)}, ${at(reset, now)}`;
  return <li>
    <div className="m-top">{name}<span className={`m-sub num${used > 0.8 ? " warn" : ""}`}>{`${Math.round(used * 100)}% used · ${Math.round((1 - used) * 100)}% left`}</span></div>
    <span className="gauge"><span className={used > 0.8 ? "hot" : ""} style={{ width: `${used * 100}%` }}></span></span>
    {full ? <p className="m-foot warn">{`Limit reached${resets ? `, ${resets}` : ""}`}</p> : resets ? <p className="m-foot">{resets.replace(/^r/, "R")}</p> : null}
  </li>;
}

/** What a plan block says when it has no reading to show. */
const NO_READING: Readonly<Record<NonNullable<ProviderLimitV1["planReport"]>, string>> = {
  read: "Plan use shows here once Connect has read it from the provider.",
  answers: "Plan use shows here after the next call through Connect.",
  none: "This provider does not report plan use.",
};

/**
 * Each plan sign in: the limits its provider reports, as the provider said them, and what its use
 * would have cost at API prices against the plan's fee. Nothing about the limits is worked out here.
 */
export function Plans({ limits, report, fees, onFees, faces }: {
  readonly limits: readonly ProviderLimitV1[];
  readonly report?: UsageReportV1 | undefined;
  readonly fees: Record<string, PlanFee>;
  readonly onFees: (fees: Record<string, PlanFee>) => void;
  readonly faces?: UsageFaces | undefined;
}) {
  const now = useMinute();
  const valued = report?.groups.filter((group) => group.key !== undefined && group.apiValueUsd.value !== undefined) ?? [];
  const signedIn = limits.filter((limit) => limit.planReport !== undefined);
  const blocks = [
    ...signedIn.map((limit) => ({ id: limit.connectionId, label: limit.label, limit, group: valued.find((group) => group.key === limit.connectionId) })),
    ...valued.filter((group) => !signedIn.some((limit) => limit.connectionId === group.key)).map((group) => ({ id: group.key!, label: group.label ?? "Plan connection", limit: undefined, group })),
  ];
  if (blocks.length === 0) return null;
  const set = (id: string, next: PlanFee) => { const all = { ...fees, [id]: next }; keepPlanFees(all); onFees(all); };
  return <section aria-label="Plans" className="plans">
    <p className="a-head">Plans</p>
    <ul className="plan-list">
      {blocks.map(({ id, label, limit, group }) => {
        const reading = limit?.reading;
        const windows = reading?.windows.filter((window) => window.measure === "plan") ?? [];
        return <li key={id}>
          <div className="plan-top">
            <span className="plan-name"><span className="ava solo">{markIn(faces?.connection(id) ?? { icon: "models" })}</span><h4>{label}</h4>{reading?.plan ? <em className="said">{planName(reading.plan)}</em> : null}</span>
            {reading && windows.length ? <span className="m-sub">{`As of ${now - Date.parse(reading.readAt) < 60_000 ? "just now" : `${lasting(now - Date.parse(reading.readAt))} ago`}, ${reading.source === "read" ? "read from the provider" : "from the last answer through Connect"}`}</span> : null}
          </div>
          {windows.length ? <ul className="meters">{windows.map((window, index) => <Meter key={index} window={window} now={now} />)}</ul>
            : limit?.planReport ? <p className="plan-none">{NO_READING[limit.planReport]}</p> : null}
          {group && report ? <Value group={group} report={report} kept={fees[id]} label={label} onSet={(next) => set(id, next)} /> : null}
        </li>;
      })}
    </ul>
    {valued.length ? <p className="a-note"><em className="said estimate">{ESTIMATED}</em> The plan fee is the monthly fee spread over these {number(daysIn(report!.from, report!.to))} days, a month counted as 30.</p> : null}
  </section>;
}

/** What a plan connection's use would have cost at API prices, the plan it is on, and that plan's fee. */
function Value({ group, report, kept, label, onSet }: { readonly group: UsageGroupV1; readonly report: UsageReportV1; readonly kept?: PlanFee | undefined; readonly label: string; readonly onSet: (next: PlanFee) => void }) {
  const choice = PLANS.find((plan) => plan.id === kept?.plan);
  const value = group.apiValueUsd.value ?? 0;
  const fee = kept?.fee === undefined ? undefined : feeFor(kept.fee, report.from, report.to);
  return <div className="pv-row">
    <div className="named"><span className="s">{inOut(group.inputTokens.value ?? 0, group.outputTokens.value ?? 0)}</span><span className="s">{fee ? `${ratio(value / fee)}× the plan fee for these days` : "Pick the plan to compare"}</span></div>
    <span className="pv-value num">{money(value)}<span className="s">API value</span></span>
    <Select value={kept?.plan ?? ""} onValueChange={(plan) => { const listed = PLANS.find((item) => item.id === plan)?.fee; onSet(listed === undefined ? { plan } : { plan, fee: listed }); }}>
      <SelectTrigger className="pv-plan" aria-label={`Plan for ${label}`}><SelectValue placeholder="Choose plan" /></SelectTrigger>
      <SelectContent>{PLANS.map((plan) => <SelectItem key={plan.id} value={plan.id}>{plan.name}</SelectItem>)}</SelectContent>
    </Select>
    <FeeField fee={kept?.fee} onFee={(next) => onSet({ plan: kept?.plan ?? "other", ...(next === undefined ? {} : { fee: next }) })} label={`Monthly fee for ${label}`} />
    {choice?.source ? <span className="pv-source s">Price from {choice.source}, read {PRICES_CHECKED}</span> : null}
  </div>;
}

/** A monthly fee in dollars the person can type over. An empty field means no fee is known. */
function FeeField({ fee, onFee, label }: { readonly fee?: number | undefined; readonly onFee: (fee: number | undefined) => void; readonly label: string }) {
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? (fee === undefined ? "" : String(fee));
  const commit = () => { if (draft === null) return; const value = Number(draft); onFee(draft.trim() === "" || !Number.isFinite(value) || value <= 0 ? undefined : value); setDraft(null); };
  return <label className="pv-fee"><span>$</span><input inputMode="decimal" aria-label={label} placeholder="Fee" value={shown} onChange={(event) => setDraft(event.target.value)} onBlur={commit} onKeyDown={(event) => { if (event.key === "Enter") commit(); }} /><span>a month</span></label>;
}
