import { useState } from "react";

import { DAY, firstDay, NOW, type UsageMood } from "../data/usage";
import { ICONS } from "./icons";

const DAYS = ["M", "T", "W", "T", "F", "S", "S"];

const midnight = (t: number): number => new Date(t).setHours(0, 0, 0, 0);
const monthOf = (t: number): number => new Date(t).setDate(1);

/* Monday first, because the week people count their work in starts there.
   JavaScript starts it on Sunday, so the number is turned round once here
   rather than everywhere it is used. */
const weekday = (t: number): number => (new Date(t).getDay() + 6) % 7;

/** Two presses: the first day, then the last. Days with nothing behind them
 *  are dead, so the calendar can only draw a window that has something in it.
 *  A second press before the first is read as a new first press, because
 *  ordering two dates is the calendar's job and not yours. */
export function Calendar({ from, to, mood, onPick }: {
  from?: number | undefined;
  to?: number | undefined;
  mood?: UsageMood | undefined;
  onPick: (from: number, last: number) => void;
}) {
  const first = midnight(firstDay(mood));
  const last = midnight(NOW);
  const [month, setMonth] = useState(() => monthOf(from ?? last));
  const [half, setHalf] = useState<number | null>(null);

  const start = new Date(month);
  const lead = weekday(month);
  const held = new Date(start.getFullYear(), start.getMonth() + 1, 0).getDate();
  const cells: Array<number | null> = [
    ...Array.from({ length: lead }, () => null),
    ...Array.from({ length: held }, (_, i) => new Date(start.getFullYear(), start.getMonth(), i + 1).getTime()),
  ];

  const back = monthOf(month - DAY) >= monthOf(first);
  const on = monthOf(month + 32 * DAY) <= monthOf(last);

  /* What is shaded: the window you drew, or the day you have drawn half of.
     A named window shades nothing, because "30 days" is already said in words
     on the switch and saying it twice in two shapes is not saying it better. */
  const edges = half !== null ? [half, half] : to !== undefined && from !== undefined ? [from, to - DAY] : null;
  const within = (d: number) => edges !== null && d >= edges[0]! && d <= edges[1]!;

  const press = (d: number) => {
    if (half === null) { setHalf(d); return; }
    setHalf(null);
    onPick(Math.min(half, d), Math.max(half, d));
  };

  return (
    <div className="cal">
      <div className="cal-top">
        <button
          type="button" className="cal-step" title="Earlier" aria-label="Earlier"
          disabled={!back} onClick={() => setMonth(monthOf(month - DAY))}
        >{ICONS.back}</button>
        <b>{start.toLocaleDateString("en-GB", { month: "long", year: "numeric" })}</b>
        <button
          type="button" className="cal-step on" title="Later" aria-label="Later"
          disabled={!on} onClick={() => setMonth(new Date(start.getFullYear(), start.getMonth() + 1, 1).getTime())}
        >{ICONS.back}</button>
      </div>
      <div className="cal-week">{DAYS.map((d, i) => <span key={i}>{d}</span>)}</div>
      <div className="cal-grid">
        {cells.map((d, i) => d === null ? <span key={i} /> : (
          <button
            key={i} type="button"
            className={within(d) ? "on" : undefined}
            aria-pressed={within(d)}
            disabled={d < first || d > last}
            onClick={() => press(d)}
          >{new Date(d).getDate()}</button>
        ))}
      </div>
      <p className="cal-say">{half === null ? "Pick the first day" : "Now the last one"}</p>
    </div>
  );
}
