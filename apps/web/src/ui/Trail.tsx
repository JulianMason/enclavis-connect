import { useState } from "react";

import { middle, nineIn10, totalsOf } from "../data/stats";
import { dayName, clock, money, secs, tokens } from "../data/say";
import { HOUR, RANGES, inWindow, stepsIn, type Range } from "../data/usage";
import { bucket } from "../data/stats";
import { waysFor, type Reading } from "../data/ways";
import type { Call, Spot } from "../data/types";
import { Read, Ridge, Windows } from "./charts";
import { Ways } from "./Ways";
import { THIS_MAC } from "../data/platform";

/* What one thing has done, under its own settings. The same numbers the usage
   page uses, cut to this thing and to the window you pick, so a setting and its
   effect are read in one place. The window is the same switch the usage page
   carries, because a person who learned it there has already learned it. */
export function Trail({ list, ways, shadow, onOpen, onSpot, memo }: {
  /** Everything this thing has done. The window cuts it, not the caller. */
  list: Call[];
  ways: Reading[];
  shadow: string;
  onOpen: () => void;
  onSpot: (spot: Spot) => void;
  memo?: string;
}) {
  const [range, setRange] = useState<Range>(RANGES[2]!);
  const seen = inWindow(range, list);
  const sums = totalsOf(seen);
  return (
    <>
      <div className="a-head row">
        <span>History</span>
        <Windows range={range} setRange={setRange} />
      </div>
      {!seen.length ? (
        <p className="a-none">Nothing in this window.</p>
      ) : (
        <>
          <div className="reads">
            <Read label="Calls" value={sums.calls.toLocaleString("en-GB")} under={`${sums.failed} failed`} />
            <Read
              label="Tokens" value={tokens(sums.tokens)}
              under={`${Math.round((sums.cached / Math.max(1, sums.input)) * 100)}% read from cache`}
            />
            <Read
              label="Cost"
              value={sums.paid > 0.005 ? money(sums.paid) : sums.list > 0.005 ? "On a plan" : "Free"}
              under={sums.list > 0.005 ? `${money(sums.list)} of work` : `on ${THIS_MAC}`}
            />
            <Read
              label="First token" value={secs(middle(seen, (c) => c.ttft))}
              under={`${secs(nineIn10(seen, (c) => c.ttft))} at the tail`}
            />
          </div>
          <Ridge
            days={bucket(seen, range.from, range.step, stepsIn(range))}
            name={range.step === HOUR ? clock : dayName} shadow={shadow} onPick={() => onOpen()}
          />
          <Ways list={seen} ways={waysFor(ways, seen)} cap={5} onSpot={onSpot} memo={memo} />
        </>
      )}
    </>
  );
}
