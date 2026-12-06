import { middle, nineIn10, splitBy, totalsOf } from "../data/stats";
import { money, secs, tokens } from "../data/say";
import { callsOf, paidBy, planOf, SAID_NOTE, seatOf, shared, type Plan } from "../data/plans";
import { DAY, inWindow, recordFor, TODAY, type Range } from "../data/usage";
import { faceOf, SPLIT, waysFor } from "../data/ways";
import type { Call, SectionKey, Spot, UsageMood } from "../data/types";
import { Face } from "./Cluster";
import { Bars, Calls, Meter, Read } from "./charts";
import { ICONS } from "./icons";
import { Ways } from "./Ways";
import { THIS_MAC } from "../data/platform";

/* A plan is not a column of the call log. It is the arrangement behind one,
   so it answers what you pay and what is left rather than what did the work. */
function PlanSpot({ plan, mood, onOut, onPlan }: {
  plan: Plan;
  mood?: UsageMood;
  onOut: () => void;
  onPlan: (p: Plan) => void;
}) {
  const month = callsOf(plan, mood).filter((c) => c.at >= TODAY - 29 * DAY);
  const sums = totalsOf(month);
  return (
    <div className="panel" key={`p:${plan.name}`}>
      <div className="body-top">
        <h3 className="thing"><Face item={plan} />{plan.name}</h3>
        <button className="add quiet" onClick={onOut}>All usage</button>
      </div>
      <p className="thing-line under">
        <span className="thing-meta">
          {plan.local ? `On ${THIS_MAC}` : `${plan.from} · ${seatOf(plan)}`}
          {" · "}{plan.renews ? "Subscription" : plan.local ? "No plan to hold" : "Pay as you go"}
        </span>
      </p>
      <div className="scroll">
        <div className="reads">
          <Read
            label="You pay" value={plan.local ? "Nothing" : money(plan.fee ?? sums.paid)}
            under={plan.local ? `it runs on ${THIS_MAC}` : plan.renews ? `a month · renews ${plan.left}` : "for what you used, 30 days"}
          />
          <Read
            label="It did" value={plan.local ? tokens(sums.tokens) : money(sums.list)}
            under={plan.local ? "tokens in 30 days" : "of work in 30 days"}
          />
          <Read
            label="Calls" value={sums.calls.toLocaleString("en-GB")}
            under={plan.local ? "in 30 days" : `${tokens(sums.tokens)} tokens`}
          />
          <Read
            label="First token" value={secs(middle(month, (c) => c.ttft))}
            under={`${secs(nineIn10(month, (c) => c.ttft))} at the tail`}
          />
        </div>
        {plan.limits ? (
          <>
            <p className="a-sub">Rate limits</p>
            <ul className="meters">
              {plan.limits.map((l) => <Meter key={l.label} plan={plan} limit={l} mood={mood} bare />)}
            </ul>
            <p className="a-note">{SAID_NOTE}</p>
          </>
        ) : null}
        <dl className="fields">
          {plan.local ? (
            <>
              <div><dt>Where it runs</dt><dd>On {THIS_MAC}. Nothing leaves it</dd><span></span></div>
              <div><dt>Rate limit</dt><dd>{plan.tier}</dd><span></span></div>
            </>
          ) : (
            <>
              <div><dt>Renews</dt><dd>{plan.renews || "Nothing to renew"}</dd><span></span></div>
              <div><dt>Signed in as</dt><dd>{seatOf(plan)}</dd><span></span></div>
              {shared(plan) ? (
                <div>
                  <dt>Other accounts</dt>
                  <dd>You hold more than one plan at {plan.from}. This page counts only this one</dd>
                  <span></span>
                </div>
              ) : null}
              {plan.tier ? <div><dt>Rate limit</dt><dd>{plan.tier}</dd><span></span></div> : null}
              <div>
                <dt>Change the plan</dt>
                <dd>
                  Connect cannot change what you pay {plan.from} or what the plan
                  allows. This opens {plan.from}&rsquo;s own site in your browser
                </dd>
                <button className="field-act" onClick={() => onPlan(plan)}>Open {plan.from}</button>
              </div>
            </>
          )}
        </dl>
        <p className="a-sub">Last calls</p>
        <Calls list={month} other={(c) => `${c.agent} · ${c.model}`} />
      </div>
    </div>
  );
}

/* Going into one agent, one model, one connection or one day asks the same four
   questions of a smaller list of calls. */
export function SpotPanel({ spot, range, mood, onOut, onSpot, onSettings, onPlan }: {
  spot: Spot;
  range: Range;
  mood?: UsageMood;
  onOut: () => void;
  onSpot: (spot: Spot) => void;
  onSettings: (section: SectionKey, name: string) => void;
  onPlan: (plan: Plan) => void;
}) {
  if (spot.kind === "plan") {
    const plan = planOf(spot.name);
    /* A plan spot is only ever reached by picking a plan off the list, so a
       name with no plan behind it is a fault. Say so plainly and leave the way
       back open, rather than showing an empty page or falling over. */
    return plan
      ? <PlanSpot plan={plan} mood={mood} onOut={onOut} onPlan={onPlan} />
      : (
        <div className="panel">
          <div className="body-top">
            <h3>{spot.name}</h3>
            <button className="add quiet" onClick={onOut}>All usage</button>
          </div>
          <p className="a-none">That plan is no longer here.</p>
        </div>
      );
  }

  /* A day is a slice of the same list. Everything else is a name in one of its
     columns, held across whichever range is on. */
  const day = spot.kind === "day";
  const key = ({ agent: "agent", model: "model", conn: "conn", provider: "from" } as Record<string, keyof Call>)[spot.kind];
  const list: Call[] = day
    ? recordFor(mood).filter((c) => c.at >= spot.at! && c.at < spot.at! + spot.step!)
    : inWindow(range, recordFor(mood)).filter((c) => c[key!] === spot.name);
  const sums = totalsOf(list);
  const split = spot.kind === "agent" || spot.kind === "provider" ? "model" : "agent";
  const goes = ({ agent: "agents", model: "models", conn: "connections", provider: "models" } as Record<string, SectionKey>)[spot.kind];
  const icon = ({ agent: "agents", model: "models", conn: "connections", provider: "models", day: "usage" } as Record<string, string>)[spot.kind];
  return (
    <div className="panel" key={`s:${spot.kind}:${spot.name}`}>
      <div className="body-top">
        <h3 className="thing"><Face item={faceOf(spot.name, icon)} />{spot.name}</h3>
        <button className="add quiet" onClick={onOut}>All usage</button>
      </div>
      <p className="thing-line under">
        <span className="thing-meta">
          {day ? "One day" : range.label} · {sums.calls.toLocaleString("en-GB")} calls
        </span>
        {goes ? <button
            className="field-act trim" title={`${spot.name} settings`}
            aria-label={`Open ${spot.name} settings`}
            onClick={() => onSettings(goes, spot.name)}
          >{ICONS["gear"]}</button> : null}
      </p>
      <div className="scroll">
        <div className="reads">
          <Read
            label="Tokens" value={tokens(sums.tokens)}
            under={`${tokens(sums.input)} in · ${tokens(sums.output + sums.think)} out`}
          />
          <Read
            label="From cache" value={`${Math.round((sums.cached / Math.max(1, sums.input)) * 100)}%`}
            under="of everything it read"
          />
          <Read
            label="Cost"
            value={sums.paid > 0.005 ? money(sums.paid) : sums.list > 0.005 ? "On a plan" : "Free"}
            under={sums.list > 0.005 ? `${money(sums.list)} of work` : `it ran on ${THIS_MAC}`}
          />
          <Read
            label="First token" value={secs(middle(list, (c) => c.ttft))}
            under={`${secs(nineIn10(list, (c) => c.ttft))} at the tail`}
          />
        </div>
        <p className="a-sub">Who paid for it</p>
        <Bars
          rows={splitBy(list, (c) => paidBy(c))} icon="models"
          onPick={(row) => onSpot({ kind: "plan", name: row.name.split(" · ")[0] as string })}
        />
        <Ways
          list={list} ways={waysFor(SPLIT[spot.kind] ?? [], list)}
          onSpot={onSpot} memo={`s:${spot.kind}:${spot.name}`}
        />
        <p className="a-sub">Last calls</p>
        <Calls list={list} other={(c) => (split === "agent" ? c.agent : c.model)} />
      </div>
    </div>
  );
}
