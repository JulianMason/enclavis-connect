import { useEffect, useState } from "react";

import { clock, dayName, money } from "../../data/say";
import { markIn } from "../icons";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../Select";
import type { UsageFaces } from "../usage-faces";
import type { ProviderLimitV1, ProviderLimitWindowV1, UsageGroupV1, UsageReportV1 } from "../../../../../packages/connect/src/contracts/usage-types";
import { keepPlanFees, PLANS, PRICES_CHECKED, type PlanFee } from "./plans";
import { daysIn } from "./report";
import { againstFee, ESTIMATED, inOut, number } from "./words";

/** How often the screen asks again while it is open. Connect asks each provider no more often than this either. */
const REFRESH_MS = 5 * 60_000;
/** A reading older than this says its age on the block, not only on hover. */
const STALE_MS = 60 * 60_000;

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

/** The time now, moved on each minute, so a reset and a reading's age stay true while the screen is open. */
function useMinute(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 30_000); return () => window.clearInterval(timer); }, []);
  return now;
}

const TIERS: Readonly<Record<string, string>> = { free: "Free", go: "Go", plus: "Plus", pro: "Pro", prolite: "Pro Lite", promax: "Pro Max", team: "Team", business: "Business", enterprise: "Enterprise", edu: "Edu", education: "Education" };
const tierName = (plan: string): string => TIERS[plan] ?? plan.replace(/_/g, " ").replace(/^./, (first) => first.toUpperCase());
/** A plan by the name it was bought under, "ChatGPT Pro", or by its connection's label when Connect knows no product.
 *  A tier that already names the product, such as "SuperGrok", is said alone. */
const planTitle = (limit: ProviderLimitV1): string => {
  if (limit.product === undefined) return limit.label;
  const tier = limit.reading?.plan ? tierName(limit.reading.plan) : "";
  return tier.toLowerCase().includes(limit.product.toLowerCase()) ? tier : [limit.product, tier].filter(Boolean).join(" ");
};
/** A stretch of time said short: "47m", "2h", "3d". */
const short = (ms: number): string => {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  return minutes < 60 ? `${minutes}m` : minutes < 1440 ? `${Math.round(minutes / 60)}h` : `${Math.round(minutes / 1440)}d`;
};
const at = (time: number, now: number): string => new Date(time).toDateString() === new Date(now).toDateString() ? clock(time) : `${dayName(time)} at ${clock(time)}`;
const windowShort = (minutes: number | undefined): string => minutes === undefined ? "Plan" : minutes === 43200 ? "Month" : minutes === 10080 ? "Week" : minutes === 1440 ? "Day"
  : minutes % 1440 === 0 ? `${minutes / 1440}d` : minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
const byWindow = (left: ProviderLimitWindowV1, right: ProviderLimitWindowV1): number => (left.windowMinutes ?? Infinity) - (right.windowMinutes ?? Infinity);
/** A named limit with its windows, or one of the plan's own windows on its own. */
type Line = { readonly name?: string | undefined; readonly limitId?: string | undefined; readonly windows: readonly ProviderLimitWindowV1[] };
/** The plan's own limits first, shortest window first, then each limit the provider named, such as one on a single model, in the order it sent them. */
const lines = (windows: readonly ProviderLimitWindowV1[]): readonly Line[] => {
  const names = [...new Set(windows.flatMap((window) => window.name ?? []))];
  return [...windows.filter((window) => window.name === undefined).sort(byWindow).map((window) => ({ windows: [window] })),
    ...names.map((name) => { const own = windows.filter((window) => window.name === name).sort(byWindow); return { name, limitId: own[0]?.limitId, windows: own }; })];
};
/** A named limit's full name, with the provider's own id for it when that differs. */
const fullName = (line: Line): string => line.limitId === undefined ? `${line.name} limit` : `${line.name} limit (${line.limitId})`;
const read = (reading: NonNullable<ProviderLimitV1["reading"]>, now: number): string => `${reading.source === "read" ? "Read from the provider" : "From the last answer through Connect"} ${short(now - Date.parse(reading.readAt))} ago`;

/** One limit on one line: its window, what is left as a bar and a figure, and when it resets. */
function Limit({ window, label, named, reading, now }: { readonly window: ProviderLimitWindowV1; readonly label: string; readonly named?: string | undefined; readonly reading: string; readonly now: number }) {
  const reset = window.resetAt === undefined ? undefined : Date.parse(window.resetAt);
  const said = named === undefined ? label : `${named}, ${windowShort(window.windowMinutes)}`;
  if (reset !== undefined && reset <= now) return <li className="spent" title={`${said} reset at ${at(reset, now)}. The next reading shows the new use. ${reading}.`}>
    <span className="pl-name">{label}</span><span className="gauge none"></span><span className="pl-left">Reset</span><span className="pl-reset"></span>
  </li>;
  const used = Math.min(1, Math.max(0, window.usedShare));
  const left = Math.round((1 - used) * 100);
  const state = used >= 1 ? "full" : used >= 0.85 ? "hot" : "";
  return <li className={state} title={`${said}: ${Math.round(used * 100)}% used, ${left}% left.${reset === undefined ? "" : ` Resets ${at(reset, now)}.`} ${reading}.`}>
    <span className="pl-name">{label}</span>
    <span className="gauge"><span className={state} style={{ width: `${left}%` }}></span></span>
    <span className="pl-left num">{used >= 1 ? "Reached" : `${left}% left`}</span>
    <span className="pl-reset num">{reset === undefined ? null : <><span className="sr">resets in </span>{short(reset - now)}</>}</span>
  </li>;
}

/** What a plan block says when it has no limit to show: a read that answered none, or none read yet. */
const NO_LIMIT = "No limit reported";
const NO_READING: Readonly<Record<NonNullable<ProviderLimitV1["planReport"]>, string>> = { read: "Not read yet", answers: "Shows after the next call", none: NO_LIMIT };

/** Each plan sign in and the limits its provider reports, as the provider said them. Nothing about the limits is worked out here. */
export function Plans({ limits, faces }: { readonly limits: readonly ProviderLimitV1[]; readonly faces?: UsageFaces | undefined }) {
  const now = useMinute();
  const plans = limits.filter((limit) => limit.planReport !== undefined);
  if (plans.length === 0) return null;
  const titles = plans.map(planTitle);
  return <section aria-label="Plans" className="plans">
    <ul className="plan-grid">
      {plans.map((limit, index) => {
        const reading = limit.reading;
        const windows = reading?.windows.filter((window) => window.measure === "plan") ?? [];
        const age = reading === undefined ? 0 : now - Date.parse(reading.readAt);
        const said = reading === undefined ? "" : read(reading, now);
        return <li key={limit.connectionId}>
          <div className="plan-top" title={said || undefined}>
            <span className="ava solo">{markIn(faces?.connection(limit.connectionId) ?? { icon: "models" })}</span>
            <h4>{titles[index]}</h4>
            {titles.filter((title) => title === titles[index]).length > 1 ? <span className="plan-of">{limit.label}</span> : null}
            {windows.length && age > STALE_MS ? <span className="plan-age">{`Read ${short(age)} ago`}</span> : null}
          </div>
          <ul className="plan-limits">
            {windows.length ? lines(windows).map((line, at) => line.name === undefined || line.windows.length === 1
              ? <Limit key={at} window={line.windows[0]!} label={line.name ?? windowShort(line.windows[0]!.windowMinutes)} named={line.name === undefined ? undefined : fullName(line)} reading={said} now={now} />
              : [<li key={at} className="pl-group" title={fullName(line)}>{line.name}</li>,
                ...line.windows.map((window, index) => <Limit key={`${at}:${index}`} window={window} label={windowShort(window.windowMinutes)} named={fullName(line)} reading={said} now={now} />)])
              : <li className="quiet" title={said || undefined}><span className="pl-name">Limits</span><span className="pl-note">{reading === undefined ? NO_READING[limit.planReport!] : NO_LIMIT}</span></li>}
          </ul>
        </li>;
      })}
    </ul>
  </section>;
}

/** What each plan's use would have cost at API prices, against the plan's fee, for the Details. */
export function PlanValue({ limits, report, fees, onFees }: {
  readonly limits: readonly ProviderLimitV1[];
  readonly report: UsageReportV1;
  readonly fees: Record<string, PlanFee>;
  readonly onFees: (fees: Record<string, PlanFee>) => void;
}) {
  const valued = report.groups.filter((group) => group.key !== undefined && group.apiValueUsd.value !== undefined);
  if (valued.length === 0) return null;
  const set = (id: string, next: PlanFee) => { const all = { ...fees, [id]: next }; keepPlanFees(all); onFees(all); };
  return <section aria-label="Plan value">
    <p className="a-head">Plan value</p>
    {valued.map((group) => {
      const limit = limits.find((item) => item.connectionId === group.key);
      const label = limit ? planTitle(limit) : group.label ?? "Plan connection";
      return <Value key={group.key} group={group} report={report} kept={fees[group.key!]} label={label} onSet={(next) => set(group.key!, next)} />;
    })}
    <p className="a-note plan-fee-note"><em className="said estimate">{ESTIMATED}</em> The plan fee is the monthly fee spread over these {number(daysIn(report.from, report.to))} days, a month counted as 30.</p>
  </section>;
}

/** What a plan connection's use would have cost at API prices, the plan it is on, and that plan's fee. */
function Value({ group, report, kept, label, onSet }: { readonly group: UsageGroupV1; readonly report: UsageReportV1; readonly kept?: PlanFee | undefined; readonly label: string; readonly onSet: (next: PlanFee) => void }) {
  const choice = PLANS.find((plan) => plan.id === kept?.plan);
  const value = group.apiValueUsd.value ?? 0;
  const fee = kept?.fee === undefined ? undefined : feeFor(kept.fee, report.from, report.to);
  return <div className="pv-row">
    <div className="named"><h4>{label}</h4><span className="s">{inOut(group.inputTokens.value ?? 0, group.outputTokens.value ?? 0)}{fee ? ` · ${againstFee(value, fee).join(" ")} plan fee` : ""}</span></div>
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
