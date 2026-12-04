import { useEffect, useState } from "react";

import type { UsageDimensionV1, UsageFiltersV1, UsageQueryV1, UsageReportV1, UsageSnapshotV1 } from "../../../../../packages/connect/src/contracts/usage-types";
import { DIMENSIONS } from "./words";

export type UsageQuery = (query: UsageQueryV1) => Promise<UsageReportV1>;
export type Filter = { readonly dimension: UsageDimensionV1; readonly key: string; readonly label: string };
export const filtersOf = (filters: readonly Filter[]): UsageFiltersV1 => Object.fromEntries(DIMENSIONS.flatMap(([dimension]) => { const keys = filters.filter((item) => item.dimension === dimension).map((item) => item.key); return keys.length === 0 ? [] : [[dimension, keys]]; }));

/** What changes when the ledger does: a new call, a call that settles, tokens that arrive. */
export const ledgerStamp = (usage: UsageSnapshotV1): string => { const totals = usage.windows.days30.totals; return [totals.modelCalls, totals.toolCalls, totals.running, totals.succeeded, totals.failed, totals.effectUnknown, totals.totalTokens.value ?? ""].join(":"); };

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

/* Every window starts and ends at a local midnight, so a column is a day as the person lived it. */
export const midnight = (day: Date, add = 0): Date => new Date(day.getFullYear(), day.getMonth(), day.getDate() + add);
export const localDay = (time: Date): string => `${time.getFullYear()}-${String(time.getMonth() + 1).padStart(2, "0")}-${String(time.getDate()).padStart(2, "0")}`;
const DAY = 86_400_000;
export type Step = "day" | "month";
/** A stretch of days, cut into the columns its chart draws. */
export interface Span { readonly from: string; readonly to: string; readonly step: Step; readonly boundaries: readonly string[] }
/** Day columns from the first day to the end, or a column a month when the stretch is longer than a quarter. */
export const spanOf = (first: Date, end: Date): Span => {
  const step: Step = end.getTime() - first.getTime() > 92 * DAY ? "month" : "day";
  const cuts = [first];
  for (let at = step === "day" ? midnight(first, 1) : new Date(first.getFullYear(), first.getMonth() + 1, 1); at < end; at = step === "day" ? midnight(at, 1) : new Date(at.getFullYear(), at.getMonth() + 1, 1)) cuts.push(at);
  cuts.push(end);
  return { from: first.toISOString(), to: end.toISOString(), step, boundaries: cuts.map((at) => at.toISOString()) };
};
export type RangeKey = "days7" | "days30" | "months12" | "custom";
export const RANGES: readonly (readonly [Exclude<RangeKey, "custom">, string])[] = [["days7", "7 days"], ["days30", "30 days"], ["months12", "12 months"]];
/** The last 7 or 30 days through today, or this month and the eleven before it. */
export const presetSpan = (key: Exclude<RangeKey, "custom">, now = new Date()): Span => {
  const end = midnight(now, 1);
  return key === "months12" ? spanOf(new Date(now.getFullYear(), now.getMonth() - 11, 1), end) : spanOf(midnight(now, key === "days7" ? -6 : -29), end);
};
/** The year the activity map draws: 52 whole weeks from a Monday, through today. */
export const yearSpan = (now = new Date()): Span => {
  const monday = midnight(now, -((now.getDay() + 6) % 7) - 51 * 7);
  const end = midnight(now, 1);
  const cuts: Date[] = [];
  for (let at = monday; at < end; at = midnight(at, 1)) cuts.push(at);
  cuts.push(end);
  return { from: monday.toISOString(), to: end.toISOString(), step: "day", boundaries: cuts.map((at) => at.toISOString()) };
};
/** How many days a window holds, counted in local days. */
export const daysIn = (from: string, to: string): number => Math.max(1, Math.round((Date.parse(to) - Date.parse(from)) / DAY));
