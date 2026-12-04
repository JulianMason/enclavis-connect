import { useState } from "react";

import { money } from "../../data/say";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../Select";
import type { UsageReportV1 } from "../../../../../packages/connect/src/contracts/usage-types";
import { keepPlanFees, PLANS, PRICES_CHECKED, type PlanFee } from "./plans";
import { daysIn } from "./report";
import { ESTIMATED, number, ratio, split } from "./words";

/** A plan's fee for a period: the monthly fee spread over the days, a month counted as 30. */
export const feeFor = (monthly: number, from: string, to: string): number => monthly * daysIn(from, to) / 30;

/** What each plan connection's use would have cost at API prices, against what the plan costs for the same days. */
export function PlanValue({ report, fees, onFees }: { readonly report: UsageReportV1; readonly fees: Record<string, PlanFee>; readonly onFees: (fees: Record<string, PlanFee>) => void }) {
  const rows = report.groups.filter((group) => group.key !== undefined && group.apiValueUsd.value !== undefined);
  if (rows.length === 0) return null;
  const set = (id: string, next: PlanFee) => { const all = { ...fees, [id]: next }; keepPlanFees(all); onFees(all); };
  return <section aria-label="Plan value">
    <p className="a-head">Plan value</p>
    <ul className="rows plan-value">
      {rows.map((group) => {
        const id = group.key!;
        const kept = fees[id];
        const choice = PLANS.find((plan) => plan.id === kept?.plan);
        const value = group.apiValueUsd.value ?? 0;
        const fee = kept?.fee === undefined ? undefined : feeFor(kept.fee, report.from, report.to);
        return <li key={id}>
          <div className="named"><h4>{group.label ?? "Plan connection"}</h4><span className="s">{split(group.inputTokens.value, group.cachedInputTokens.value, group.cacheWriteTokens.value, group.outputTokens.value, group.reasoningTokens.value)}</span><span className="s">{fee ? `${ratio(value / fee)}× the plan fee for these days` : "Pick the plan to compare"}</span></div>
          <span className="pv-value num">{money(value)}<span className="s">API value</span></span>
          <Select value={kept?.plan ?? ""} onValueChange={(plan) => { const listed = PLANS.find((item) => item.id === plan)?.fee; set(id, listed === undefined ? { plan } : { plan, fee: listed }); }}>
            <SelectTrigger className="pv-plan" aria-label={`Plan for ${group.label ?? "this connection"}`}><SelectValue placeholder="Choose plan" /></SelectTrigger>
            <SelectContent>{PLANS.map((plan) => <SelectItem key={plan.id} value={plan.id}>{plan.name}</SelectItem>)}</SelectContent>
          </Select>
          <FeeField fee={kept?.fee} onFee={(next) => set(id, { plan: kept?.plan ?? "other", ...(next === undefined ? {} : { fee: next }) })} label={`Monthly fee for ${group.label ?? "this connection"}`} />
          {choice?.source ? <span className="pv-source s">Price from {choice.source}, read {PRICES_CHECKED}</span> : null}
        </li>;
      })}
    </ul>
    <p className="a-note"><em className="said estimate">{ESTIMATED}</em> The plan fee is the monthly fee spread over these {number(daysIn(report.from, report.to))} days, a month counted as 30.</p>
  </section>;
}

/** A monthly fee in dollars the person can type over. An empty field means no fee is known. */
function FeeField({ fee, onFee, label }: { readonly fee?: number | undefined; readonly onFee: (fee: number | undefined) => void; readonly label: string }) {
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? (fee === undefined ? "" : String(fee));
  const commit = () => { if (draft === null) return; const value = Number(draft); onFee(draft.trim() === "" || !Number.isFinite(value) || value <= 0 ? undefined : value); setDraft(null); };
  return <label className="pv-fee"><span>$</span><input inputMode="decimal" aria-label={label} placeholder="Fee" value={shown} onChange={(event) => setDraft(event.target.value)} onBlur={commit} onKeyDown={(event) => { if (event.key === "Enter") commit(); }} /><span>a month</span></label>;
}
