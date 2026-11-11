import { splitBy } from "../data/stats";
import { clock, dayName, secs, tokens } from "../data/say";
import { paidBy } from "../data/plans";
import { inWindow, recordFor, type Range, type UsageMood } from "../data/usage";
import { whyOf } from "../data/tool-log";
import { faceOf } from "../data/ways";
import type { Spot } from "../data/types";
import { Bars } from "./charts";
import { Face } from "./Cluster";

/** The calls behind a count. A number of failures is not an answer on its own:
 *  the question under it is always which ones, when, and what was involved.
 *
 *  What a call was asked to do, and what it answered, are not here and are not
 *  kept. A record that would let somebody read the work back is a record worth
 *  stealing, so this holds when it ran, who ran it, through what, and how it
 *  ended. No prompt text, no answer, no key. */
export function CallList({ spot, range, mood, onOut, onSpot }: {
  spot: Spot;
  range: Range;
  mood?: UsageMood | undefined;
  onOut: () => void;
  onSpot: (spot: Spot) => void;
}) {
  const bad = spot.kind === "fails";
  const all = inWindow(range, recordFor(mood));
  const list = bad
    ? all.filter((c) => c.failed).sort((a, b) => b.at - a.at)
    : [...all].sort((a, b) => b.took - a.took).slice(0, 40);
  const why = splitBy(all.filter((c) => c.failed), whyOf).sort((a, b) => b.calls - a.calls);
  return (
    <div className="panel" key={`c:${spot.kind}`}>
      <div className="body-top">
        <h3>{bad ? "Failed calls" : "Slowest calls"}</h3>
        <button className="add quiet" onClick={onOut}>All usage</button>
      </div>
      <p className="thing-line under">
        <span className="thing-meta">
          {range.label} · {bad
            ? `${list.length.toLocaleString("en-GB")} of ${all.length.toLocaleString("en-GB")} calls failed`
            : `the 40 longest of ${all.length.toLocaleString("en-GB")} calls`}
        </span>
      </p>
      <div className="scroll">
        {bad && why.length ? (
          <>
            <p className="a-sub">How they ended</p>
            <Bars rows={why} icon="warn" by="calls" denom={all.length} />
          </>
        ) : null}
        <p className="a-sub">Every one of them</p>
        {!list.length ? (
          <p className="a-none">{bad ? "Nothing failed in this window." : "Nothing ran in this window."}</p>
        ) : (
          <ul className="rows fails">
            {list.map((c) => {
              const go = () => onSpot({ kind: "agent", name: c.agent });
              return (
                <li key={c.at} className="go">
                  <button type="button" className="go-btn" onClick={go} onKeyDown={(e) => { if (e.key === " ") e.preventDefault(); }}>
                    <div className="row-face">
                      <Face item={faceOf(c.agent, "agents")} />
                      <div className="named">
                        <h4>{c.agent}</h4>
                        <span className="s">{dayName(c.at)} · {clock(c.at)}</span>
                      </div>
                    </div>
                    <span className="note">
                      {c.model} · {c.conn ? `through ${c.conn}` : "no connection"} · {paidBy(c)}
                    </span>
                    <span className={`state${bad ? " warn" : ""}`}>
                      {bad ? whyOf(c) : secs(c.took)}
                      <span className="s">{bad ? secs(c.took) : `${tokens(c.input + c.output + c.think)} tokens`}</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        <p className="a-note">
          Connect keeps when a call ran, what ran it and how it ended. It does not
          keep what was asked, what came back, or any key.
        </p>
      </div>
    </div>
  );
}
