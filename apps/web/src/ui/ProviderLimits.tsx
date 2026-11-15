import type { ProviderLimitV1, ProviderLimitWindowV1 } from "../../../../packages/connect/src/contracts/usage-types";
import { clock, dayName, listed } from "../data/say";
import { markIn } from "./icons";
import type { UsageFaces } from "./usage-faces";

const MEASURE: Record<Exclude<ProviderLimitWindowV1["measure"], "plan">, string> = { requests: "Requests", tokens: "Tokens", input_tokens: "Input tokens", output_tokens: "Output tokens" };
const span = (minutes: number): string => minutes % 1440 === 0 ? (minutes === 10080 ? "Weekly plan use" : `${minutes / 1440} day plan use`) : minutes % 60 === 0 ? `${minutes / 60} hour plan use` : `${minutes} minute plan use`;
const named = (window: ProviderLimitWindowV1): string => window.measure !== "plan" ? MEASURE[window.measure] : window.windowMinutes === undefined ? "Plan use" : span(window.windowMinutes);
const at = (iso: string): string => { const time = Date.parse(iso); return new Date(time).toDateString() === new Date().toDateString() ? clock(time) : `${dayName(time)}, ${clock(time)}`; };

/** The plan use and rate limits each provider last sent on an answer that came
 *  through Connect, as the provider said them. Nothing is worked out here. */
export function ProviderLimits({ limits, faces }: { readonly limits: readonly ProviderLimitV1[]; readonly faces?: UsageFaces | undefined }) {
  if (limits.length === 0) return null;
  const waiting = limits.filter((limit) => limit.reading === undefined).map((limit) => limit.label);
  return <>
    <p className="a-sub">Provider plans and limits</p>
    {limits.some((limit) => limit.reading !== undefined) ? <ul className="meters">
      {limits.flatMap((limit) => limit.reading === undefined ? [] : limit.reading.windows.map((window, index) => <li key={`${limit.connectionId}:${index}`}>
        <div className="m-top">
          <span className="m-name"><span className="ava solo">{markIn(faces?.connection(limit.connectionId) ?? { icon: "models" })}</span>{`${limit.label} · ${named(window)}`}<em className="said provider">{`Reported by the provider at ${at(limit.reading!.readAt)}`}</em></span>
          <span className="m-sub num">{`${Math.round(window.usedShare * 100)}% used`}{window.resetAt === undefined ? "" : ` · resets ${at(window.resetAt)}`}</span>
        </div>
        <span className="gauge"><span className={window.usedShare > 0.8 ? "hot" : ""} style={{ width: `${Math.min(1, window.usedShare) * 100}%` }}></span></span>
      </li>))}
    </ul> : null}
    {waiting.length ? <p className="a-note">{`What ${listed(waiting)} ${waiting.length === 1 ? "reports" : "report"} about plan use and limits shows here after the next call through Connect.`}</p> : null}
  </>;
}
