import { bucket, middle, nineIn10, splitBy, sum, totalsOf, allTokens } from "../data/stats";
import { clock, count, dayName, money, secs, tokens } from "../data/say";
import { burnWord, callsOf, liveNow, PLANS, SAID_NOTE, seatOf, shared, type Plan } from "../data/plans";
import { DAY, HOUR, NOW, WATCHING_FROM, inWindow, recordFor, since, stepsIn, TODAY, type Range } from "../data/usage";
import { faceOf, LENSES, lensOf, waysFor, type Lens } from "../data/ways";
import { exportFlow, planFlow } from "../flows/usage";
import type { Flow } from "../flows/types";
import type { SectionKey, Spot, UsageMood } from "../data/types";
import { ICONS } from "./icons";
import { Face } from "./Cluster";
import { Bars, Meter, Read, Ridge, Windows } from "./charts";
import { Ways } from "./Ways";
import { SpotPanel } from "./SpotPanel";
import { CallList } from "./CallList";
import { THIS_MAC, THIS_MAC_UP } from "../data/platform";

/* The usage page read down one column. Each lens is a way to read the page,
   so it lives on the page, beside the reading it replaces. */
function Lenses({ at, onSpot }: { at?: string; onSpot: (spot: Spot) => void }) {
  return (
    <div className="seg group-by" role="group" aria-label="Read usage by">
      {LENSES.map((l) => (
        <button key={l.key} type="button" aria-pressed={at === l.key} onClick={() => onSpot({ kind: "lens", key: l.key, name: l.key })}>{l.title}</button>
      ))}
    </div>
  );
}

/* One section of the canvas, weighed. The same four numbers, then the section
   split down its own column, then the same list read down the others. */
function LensPanel({ lens, range, setRange, mood, onOut, onSpot }: {
  lens: Lens;
  range: Range;
  setRange: (r: Range) => void;
  mood?: UsageMood | undefined;
  onOut: () => void;
  onSpot: (spot: Spot) => void;
}) {
  const list = inWindow(range, recordFor(mood));
  const rows = splitBy(list, (c) => c[lens.of] as string | null);
  const seen = rows.reduce(
    (a, r) => ({ calls: a.calls + r.calls, tokens: a.tokens + r.tokens, paid: a.paid + r.paid, list: a.list + r.list }),
    { calls: 0, tokens: 0, paid: 0, list: 0 },
  );
  const busiest = rows[0];
  /* The second reading is about the same calls the lens is about. A call that
     reached for no connection is not part of what the connections did, so it is
     not counted against them either. */
  const mine = list.filter((c) => c[lens.of]);
  return (
    <div className="panel" key={`lens:${lens.key}`}>
      <div className="body-top">
        <h3 className="thing">{ICONS[lens.icon]}{lens.title}</h3>
        <button className="add quiet" onClick={onOut}>All usage</button>
      </div>
      <div className="a-head row under">
        <span>{rows.length} did work</span>
        <Windows range={range} setRange={setRange} mood={mood} />
      </div>
      <Lenses at={lens.key} onSpot={onSpot} />
      {!busiest ? (
        <p className="a-none">Nothing in this window.</p>
      ) : (
        <div className="scroll">
          <div className="reads">
            <Read
              label="Busiest" name value={busiest.name}
              under={`${Math.round((busiest.tokens / Math.max(1, seen.tokens)) * 100)}% of the tokens`}
            />
            <Read label="Tokens" value={tokens(seen.tokens)} under={`over ${count(seen.calls, "call")}`} />
            <Read label="Cost" value={money(seen.paid)} under={`${money(seen.list)} of work`} />
            <Read
              label="First token" value={secs(middle(list, (c) => c.ttft))}
              under={`${secs(nineIn10(list, (c) => c.ttft))} at the tail`}
            />
          </div>
          <Bars rows={rows} icon={lens.icon} onPick={(row) => onSpot({ kind: lens.kind, name: row.name })} />
          <Ways key={lens.key} list={mine} ways={waysFor(lens.also, mine)} onSpot={onSpot} memo={`l:${lens.key}`} />
        </div>
      )}
    </div>
  );
}

/* What is happening this second, then where the work went, then what it cost.
   The page reads from now outwards, because that is the order you ask in. */
export function Usage({
  spot, setSpot, range, setRange, shadow, mood, stopped, offline, failExport, onSettings, start,
}: {
  spot: Spot | null;
  setSpot: (spot: Spot | null) => void;
  range: Range;
  setRange: (r: Range) => void;
  shadow: string;
  /** What the record of usage looks like on this machine. */
  mood?: UsageMood;
  /** Connect is not running, so nothing new is being recorded. */
  stopped?: boolean;
  offline?: boolean;
  /** The next export cannot be written. */
  failExport?: boolean;
  onSettings: (section: SectionKey, name: string) => void;
  start: (flow: Flow | Promise<Flow>) => void;
}) {
  const lens = spot && spot.kind === "lens" ? lensOf(spot.key!) : null;
  if (lens) {
    return (
      <LensPanel
        lens={lens} range={range} setRange={setRange} mood={mood}
        onOut={() => setSpot(null)} onSpot={setSpot}
      />
    );
  }

  if (spot && (spot.kind === "fails" || spot.kind === "slow")) {
    return <CallList spot={spot} range={range} mood={mood} onOut={() => setSpot(null)} onSpot={setSpot} />;
  }

  if (spot) {
    return (
      <SpotPanel
        spot={spot} range={range} mood={mood}
        onOut={() => setSpot(null)}
        onSpot={setSpot}
        onSettings={onSettings}
        onPlan={(plan: Plan) => start(planFlow(plan))}
      />
    );
  }

  const today = since(TODAY, mood);
  const now = totalsOf(today);
  const perMin = sum(since(NOW - HOUR, mood), allTokens) / 60;

  const inRange = inWindow(range, recordFor(mood));
  const sums = totalsOf(inRange);
  const days = bucket(inRange, range.from, range.step, stepsIn(range));
  const live = liveNow(mood, stopped);
  /* Whether anything on this machine costs money at all. A Mac that only ever
     ran models locally should not be shown a currency figure of nothing. */
  const paidAny = since(0, mood).some((c) => c.list > 0);

  /* One line at the top when the record itself is not the ordinary one. It is
     said once, over everything it applies to, rather than repeated as a
     footnote under each number it would qualify. */
  const caveat = mood === "partial"
    ? `Connect started keeping this record on ${dayName(WATCHING_FROM)}. Work before that day happened and was not seen.`
    : stopped
      ? "Connect is stopped. These are the last figures it recorded, and nothing is being added to them."
      : offline
        ? `${THIS_MAC_UP} is offline. Models on ${THIS_MAC} still run and are still counted. Nothing can be checked with a provider until it is back.`
        : mood === "local"
          ? `Everything on ${THIS_MAC} ran on ${THIS_MAC}. There is nothing to pay and no provider to ask.`
          : null;

  /* A machine that has not done anything yet is not a broken page. */
  if (!since(0, mood).length) {
    return (
      <div className="panel" key="usage">
        <div className="body-top"><h3>Usage</h3></div>
        <p className="a-none">
          Nothing has run yet. When a harness calls a model, what it used and what it
          cost will be here.
        </p>
      </div>
    );
  }

  return (
    <div className="panel" key="usage">
      <div className="body-top">
        <h3>Usage</h3>
        <button className="add" onClick={() => start(exportFlow(failExport, mood))}>Export</button>
      </div>

      <div className="scroll">
        {caveat ? <p className="a-note">{caveat}</p> : null}
        <p className="a-head">Right now</p>
        <div className="reads">
          <Read
            label="Spent today"
            value={paidAny ? money(now.paid) : "Nothing"}
            under={paidAny
              ? `${money(now.list - now.paid)} came off your plans`
              : `it all ran on ${THIS_MAC}`}
          />
          <Read
            label="Tokens today" value={tokens(now.tokens)}
            under={`${Math.round((now.cached / Math.max(1, now.input)) * 100)}% read from cache`}
          />
          <Read label="Burn" value={`${tokens(perMin)}/min`} under={`${burnWord(perMin)} · last hour`} />
          <Read
            label="Calls today" value={now.calls.toLocaleString("en-GB")}
            under={now.failed ? `${now.failed} failed` : "none failed"}
          />
        </div>

        {mood === "local" ? (
          /* No paid plan was touched, so no provider has reported anything about
             one. Drawing six meters at nothing would put the words "Anthropic
             reported" against a number Anthropic never gave. */
          <p className="a-note">
            Nothing ran against a paid plan, so there is nothing for a provider
            to report about one.
          </p>
        ) : PLANS.some((p) => p.limits) ? (
          <>
            <ul className="meters">
              {PLANS.filter((p) => p.limits).map((p) => (
                p.limits!.map((l) => <Meter key={`${p.name}:${l.label}`} plan={p} limit={l} mood={mood} />)
              ))}
            </ul>
            <p className="a-note">{SAID_NOTE}</p>
          </>
        ) : null}

        {live.length ? (
          <ul className="rows live">
            {live.map((w) => (
              <li key={w.agent}>
                <div className="row-face">
                  <Face item={faceOf(w.agent, "agents")} />
                  <h4>{w.agent}</h4>
                </div>
                <span className="note">{w.model} · {w.doing}</span>
                <span className="state"><span className="beat"></span>{w.ran} · {tokens(w.tokens)}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="a-none">
            {stopped
              ? "Nothing can be running. Connect is stopped."
              : "Nothing is running right now."}
          </p>
        )}

        <div className="a-head row">
          <span>Where it went</span>
          <Windows range={range} setRange={setRange} mood={mood} />
        </div>

        {!inRange.length ? <p className="a-none">Nothing ran in this window.</p> : null}

        <Ridge
          days={days}
          name={range.step === HOUR ? clock : dayName}
          shadow={shadow}
          onPick={(day) => setSpot({
            kind: "day", at: day.at, step: range.step,
            name: range.step === HOUR ? `${clock(day.at)} today` : dayName(day.at),
          })}
        />

        <div className="reads">
          <Read label="Tokens in" value={tokens(sums.input)} under={`${tokens(sums.cached)} of it cached`} />
          <Read label="Tokens out" value={tokens(sums.output + sums.think)} under={`${tokens(sums.think)} of it thinking`} />
          <Read label="What it cost" value={money(sums.paid)} under={`${money(sums.list)} at list price`} />
          <Read
            label="Calls" value={sums.calls.toLocaleString("en-GB")}
            under={`${((sums.failed / Math.max(1, sums.calls)) * 100).toFixed(1)}% failed`}
          />
        </div>

        <Lenses onSpot={setSpot} />
        <p className="a-sub">By harness</p>
        <Bars rows={splitBy(inRange, (c) => c.agent)} icon="agents" onPick={(row) => setSpot({ kind: "agent", name: row.name })} />

        <p className="a-sub">By model</p>
        <Bars rows={splitBy(inRange, (c) => c.model)} icon="models" onPick={(row) => setSpot({ kind: "model", name: row.name })} />

        <p className="a-sub">By connection</p>
        <Bars rows={splitBy(inRange, (c) => c.conn)} icon="connections" onPick={(row) => setSpot({ kind: "conn", name: row.name })} />

        <p className="a-sub">Speed and failures</p>
        <div className="reads">
          <Read
            label="First token" value={secs(middle(inRange, (c) => c.ttft))}
            under={`${secs(nineIn10(inRange, (c) => c.ttft))} at the tail`}
          />
          <Read
            label="A whole call" value={secs(middle(inRange, (c) => c.took))}
            under={`${secs(nineIn10(inRange, (c) => c.took))} at the tail`}
          />
          <Read
            label="Failed" value={String(sums.failed)}
            under={sums.failed ? "see every one of them" : `of ${count(sums.calls, "call")}`}
            onPick={sums.failed ? () => setSpot({ kind: "fails", name: "Failed calls" }) : undefined}
          />
          <Read
            label="Slowest call" value={secs(Math.max(...inRange.map((c) => c.took), 0))}
            under={`across ${range.label.toLowerCase()}`}
            onPick={sums.calls ? () => setSpot({ kind: "slow", name: "Slowest calls" }) : undefined}
          />
        </div>

        <p className="a-head">Plans and limits</p>
        <ul className="rows">
          {PLANS.map((p) => {
            const spend = totalsOf(callsOf(p).filter((c) => c.at >= TODAY - 29 * DAY));
            const pick = () => setSpot({ kind: "plan", name: p.name });
            return (
              <li key={p.name} className="go">
                <button type="button" className="go-btn" onClick={pick} onKeyDown={(e) => { if (e.key === " ") e.preventDefault(); }}>
                  <div className="row-face">
                    <Face item={p} />
                    <div className="named">
                      <h4>{p.name}</h4>
                      {/* Two plans at one provider are only told apart by the
                          account, so the account is said wherever there are two
                          and left off where saying it would add nothing. */}
                      {shared(p) ? <span className="s">{seatOf(p)}</span> : null}
                    </div>
                  </div>
                  <span className="note">
                    {p.price} · {p.fee || p.from !== "Ollama"
                      ? `${money(spend.list)} of work in 30 days`
                      : `${tokens(spend.tokens)} tokens in 30 days`}
                  </span>
                  <span className={`state${p.renews ? "" : " idle"}`}>
                    {p.renews ? `Renews ${p.left}` : p.from === "Ollama" ? "Nothing to pay" : `${money(spend.paid)} this month`}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
