import type { UsageFaces } from "../usage-faces";
import type { UsageCallV1, UsageFailuresV1, UsageGroupV1 } from "../../../../../packages/connect/src/contracts/usage-types";
import { UsageCallRow } from "./rows";
import { number, ratio } from "./words";

const ENDINGS: readonly (readonly [keyof UsageFailuresV1, string])[] = [["providerRefusal", "Refused by the provider"], ["rateLimited", "Rate limited"], ["signInExpired", "Sign in expired"], ["providerUnavailable", "Provider unavailable"], ["requestRefused", "Request refused"], ["localFailure", "Failed in Connect"], ["partialStream", "Reply cut off"], ["effectUnknown", "Result unknown"]];

/** How the calls that went wrong ended, and the latest of them. */
export function Failures({ totals, calls, faces }: { readonly totals: UsageGroupV1; readonly calls: readonly UsageCallV1[]; readonly faces?: UsageFaces | undefined }) {
  const endings = ENDINGS.filter(([key]) => totals.failures[key] > 0);
  const all = totals.modelCalls;
  const top = Math.max(...endings.map(([key]) => totals.failures[key]), 1);
  const heading = totals.effectUnknown ? "Failures and unknown results" : "Failures";
  return <section aria-label={heading}>
    <p className="a-head">{heading}</p>
    {totals.effectUnknown > 0 && <p>Unknown results: {number(totals.effectUnknown)}. This count covers model and tool calls and may include interrupted replies. Check the destination before retrying. An action may already have completed.</p>}
    {totals.failed === 0 && totals.effectUnknown === 0 && endings.length === 0 && calls.length === 0 ? <p className="a-none">No call failed in this period.</p> : <>
      {totals.failed > 0 && <p>Confirmed failures: {number(totals.failed)}</p>}
      {endings.length > 0 && <p className="a-sub">Model attempts, including retries</p>}
      {endings.length ? <ul className="rows bars">{endings.map(([key, label]) => <li key={key}>
        <div className="row-face"><div className="named"><h4>{label}</h4></div></div>
        <span className="gauge"><span className="hot" style={{ width: `${totals.failures[key] / top * 100}%` }} /></span>
        <span className="val num">{number(totals.failures[key])}<span className="s">{all ? `${ratio(totals.failures[key] / all * 100)}% of model attempts` : ""}</span></span>
      </li>)}</ul> : null}
      {calls.length ? <><p className="a-sub">Recent failures or unknown results</p><ul className="rows activity">{calls.map((call) => <UsageCallRow key={`${call.kind}:${call.invocationId}:${call.attempt}`} call={call} faces={faces} />)}</ul></> : null}
    </>}
  </section>;
}
