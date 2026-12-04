import type { ProviderLimitV1, ProviderLimitWindowV1 } from "../../../../packages/connect/src/contracts/usage-types";
import { clock, dayName, listed } from "../data/say";
import { markIn } from "./icons";
import type { UsageFaces } from "./usage-faces";

const MEASURE: Record<Exclude<ProviderLimitWindowV1["measure"], "plan">, string> = { requests: "Requests", tokens: "Tokens", input_tokens: "Input tokens", output_tokens: "Output tokens" };
const at = (iso: string): string => { const time = Date.parse(iso); return new Date(time).toDateString() === new Date().toDateString() ? clock(time) : `${dayName(time)}, ${clock(time)}`; };

/** The rate limits each key's provider last sent on an answer that came through
 *  Connect, as the provider said them. A plan's limits are on the Plans section. */
export function RateLimits({ limits, faces }: { readonly limits: readonly ProviderLimitV1[]; readonly faces?: UsageFaces | undefined }) {
  const keys = limits.filter((limit) => limit.planReport === undefined);
  if (keys.length === 0) return null;
  const rows = keys.flatMap((limit) => (limit.reading?.windows ?? []).flatMap((window, index) => window.measure === "plan" ? [] : [{ limit, window: { ...window, measure: window.measure }, index }]));
  const waiting = keys.filter((limit) => limit.reading === undefined).map((limit) => limit.label);
  return <>
    <p className="a-sub">Rate limits</p>
    {rows.length ? <ul className="meters">
      {rows.map(({ limit, window, index }) => {
        const reset = window.resetAt !== undefined && Date.parse(window.resetAt) <= Date.now();
        return <li key={`${limit.connectionId}:${index}`}>
          <div className="m-top">
            <span className="m-name"><span className="ava solo">{markIn(faces?.connection(limit.connectionId) ?? { icon: "models" })}</span>{`${limit.label} · ${MEASURE[window.measure]}`}<em className="said provider">{`Reported by the provider at ${at(limit.reading!.readAt)}`}</em></span>
            <span className="m-sub num">{reset ? `Reset at ${at(window.resetAt!)}, since the last reading` : `${Math.round(window.usedShare * 100)}% used${window.resetAt === undefined ? "" : ` · resets ${at(window.resetAt)}`}`}</span>
          </div>
          <span className="gauge"><span className={!reset && window.usedShare > 0.8 ? "hot" : ""} style={{ width: `${reset ? 0 : Math.min(1, window.usedShare) * 100}%` }}></span></span>
        </li>;
      })}
    </ul> : null}
    {waiting.length ? <p className="a-note">{`What ${listed(waiting)} ${waiting.length === 1 ? "reports" : "report"} about rate limits shows here after the next call through Connect.`}</p> : null}
  </>;
}
