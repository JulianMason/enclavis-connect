import { useEffect, useRef, useState } from "react";

import { money } from "../../data/say";
import { WarnNote } from "../Note";
import { Sheet } from "../Sheet";
import { useResolvedTheme } from "../theme";
import type { UsageShare } from "../../product-control/types";
import type { UsageReportV1 } from "../../../../../packages/connect/src/contracts/usage-types";
import { CARD_NAMES, paintCard, REPO, type CardFigures, type CardKind, type CardTheme } from "./card";
import { useUsageReport, presetSpan, type UsageQuery } from "./report";
import { inOut } from "./words";
import { levelOf, streaks } from "./Year";

const KINDS: readonly CardKind[] = ["plan", "month", "streak"];
const REPO_URL = `https://${REPO}`;
/** What plan use was worth, its input and output tokens apart, and the plan fee for the same days when known. */
export interface PlanFigures { readonly value: number; readonly input: number; readonly output: number; readonly fee?: number | undefined }
/** Just the numbers of a report a card draws; never a label, a key or an id. */
const figuresOf = (report: UsageReportV1, year: UsageReportV1, plan: PlanFigures): CardFigures => {
  const days = report.series?.buckets ?? [];
  const yearDays = year.series?.buckets ?? [];
  const top = Math.max(...yearDays.map((day) => day.inputTokens + day.outputTokens), 1);
  const { current, longest } = streaks(yearDays);
  return {
    from: Date.parse(report.from), to: Date.parse(report.to),
    input: report.totals.inputTokens.value ?? 0, output: report.totals.outputTokens.value ?? 0, calls: report.totals.modelCalls + report.totals.toolCalls,
    spent: report.totals.costUsd.value ?? 0, estimated: report.totals.estimatedCostUsd.value ?? 0,
    apiValue: plan.value, planInput: plan.input, planOutput: plan.output, ...(plan.fee ? { planFee: plan.fee } : {}),
    activeDays: days.filter((day) => day.calls > 0).length, days: days.map((day) => day.inputTokens + day.outputTokens),
    year: yearDays.map((day) => levelOf(day, top)), current, longest,
    yearInput: year.totals.inputTokens.value ?? 0, yearOutput: year.totals.outputTokens.value ?? 0, yearSpent: year.totals.costUsd.value ?? 0, yearEstimated: year.totals.estimatedCostUsd.value ?? 0,
  };
};
/** The words of the post, made from the card's numbers only. */
const postText = (kind: CardKind, card: CardFigures): string => kind === "plan"
  ? `My plan use through Enclavis Connect was worth ${money(card.apiValue)} in API calls${card.planFee ? `, ${(card.apiValue / card.planFee).toLocaleString("en-GB", { maximumFractionDigits: 1 })}x the plan fee` : ""}. Estimated at public API prices.`
  : kind === "month" ? `${inOut(card.input, card.output)} tokens and ${card.calls.toLocaleString("en-GB")} calls through Enclavis Connect in the last 30 days.`
    : `${card.current} days in a row with Enclavis Connect. Longest run ${card.longest} days.`;

/** Paints a usage card and hands it on: copied, saved, or copied for a post on X. */
export function ShareSheet({ range, year, plan, onQuery, onShare, onClose }: {
  readonly range: UsageReportV1;
  readonly year: UsageReportV1;
  readonly plan: PlanFigures;
  readonly onQuery: UsageQuery;
  readonly onShare: (share: UsageShare) => Promise<void>;
  readonly onClose: () => void;
}) {
  const [kind, setKind] = useState<CardKind>(plan.value > 0 ? "plan" : "month");
  const appTheme = useResolvedTheme();
  const [theme, setTheme] = useState<CardTheme>(appTheme === "dark" ? "dark" : "light");
  const [said, setSaid] = useState<{ readonly text: string; readonly warn?: boolean } | null>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [month] = useState(() => { const span = presetSpan("days30"); return { from: span.from, to: span.to, groupBy: "billing" as const, calls: 1, series: { boundaries: span.boundaries } }; });
  const monthReport = useUsageReport(onQuery, month).report;
  const card = monthReport === undefined ? undefined : figuresOf(kind === "plan" ? range : kind === "month" ? monthReport : year, year, plan);
  useEffect(() => { if (canvas.current && card) paintCard(canvas.current, kind, theme, card); });
  const png = (): Promise<Blob> => new Promise((resolve, reject) => {
    const fail = () => reject(new Error("Connect could not draw the card."));
    if (canvas.current) canvas.current.toBlob((blob) => blob ? resolve(blob) : fail(), "image/png"); else fail();
  });
  const act = async (what: "copy" | "save" | "post") => {
    if (!card) return;
    setSaid(null);
    try {
      const image = await png();
      if (what === "save") { await onShare({ action: "save", name: `connect-usage-${kind}-${new Date(card.to - 1).toISOString().slice(0, 10)}.png`, png: image }); setSaid({ text: "Saved to Downloads." }); return; }
      await onShare({ action: "copy", png: image });
      if (what === "copy") { setSaid({ text: "Image copied." }); return; }
      await onShare({ action: "open", url: `https://x.com/intent/tweet?${new URLSearchParams({ text: postText(kind, card), url: REPO_URL }).toString()}` });
      setSaid({ text: "Image copied. Paste it into your post on X." });
    } catch (error) { setSaid({ text: error instanceof Error ? error.message : "Connect could not share that card. Try again.", warn: true }); }
  };
  return <Sheet label="Share usage" onClose={onClose}>
    <div className="panel share-sheet">
      <div className="body-top"><h3>Share usage</h3></div>
      <div className="share-pick">
        <div className="seg small" role="tablist" aria-label="Card">{KINDS.map((item) => <button key={item} type="button" role="tab" aria-selected={kind === item} {...(item === kind ? { "data-first": true } : {})} onClick={() => setKind(item)}>{CARD_NAMES[item]}</button>)}</div>
        <div className="seg small" role="tablist" aria-label="Card look">{(["light", "dark"] as const).map((item) => <button key={item} type="button" role="tab" aria-selected={theme === item} onClick={() => setTheme(item)}>{item === "light" ? "Light" : "Dark"}</button>)}</div>
      </div>
      {card ? <canvas ref={canvas} className="share-card" role="img" aria-label={`${CARD_NAMES[kind]} card`} /> : <p className="a-none share-card wait">Drawing the card…</p>}
      {kind === "plan" && plan.value === 0 ? <p className="a-note">No calls went through a plan in this period, so this card shows no API value.</p> : null}
      <div className="share-acts">
        <button type="button" className="add" disabled={!card} onClick={() => void act("copy")}>Copy image</button>
        <button type="button" className="add quiet" disabled={!card} onClick={() => void act("save")}>Save image</button>
        <button type="button" className="add quiet" disabled={!card} onClick={() => void act("post")}>Post on X</button>
        <button type="button" className="pill share-repo" onClick={() => void onShare({ action: "open", url: REPO_URL }).catch(() => setSaid({ text: "Connect could not open that page.", warn: true }))}>Connect on GitHub</button>
      </div>
      {said === null ? null : said.warn ? <WarnNote role="status">{said.text}</WarnNote> : <p className="a-note" role="status">{said.text}</p>}
      <p className="a-note">A card holds only totals and dates. It never names a connection, account, folder, prompt or tool.</p>
    </div>
  </Sheet>;
}
