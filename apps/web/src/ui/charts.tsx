import { useEffect, useRef, useState, type ReactNode } from "react";
import { Liquid } from "liquid-gooey";

import { clock, money, secs, tokens } from "../data/say";
import { RANGES, windowOf, type Range } from "../data/usage";
import { limitState, SAID_WORD, type Limit, type Plan } from "../data/plans";
import { faceOf } from "../data/ways";
import type { Bucket, Call, Split, UsageMood } from "../data/types";
import { Calendar } from "./Calendar";
import { Face } from "./Cluster";
import { ICONS, Logo } from "./icons";
import { MORPH } from "./geometry";

/** The window switch, repeated wherever a page is cut to a stretch of time.
 *  It lives here rather than on one page because two pages now read the same
 *  calls over the same windows, and a second copy would be a second answer.
 *
 *  Three windows cover most of what anybody asks, and the calendar covers the
 *  rest. A window you drew yourself stands in the switch beside them, wearing
 *  its own dates, so what you are reading is always named. */
export function Windows({ range, setRange, mood }: { range: Range; setRange: (r: Range) => void; mood?: UsageMood | undefined }) {
  const [cal, setCal] = useState(false);
  /* Which way the calendar unfolds. The switch sits near the top of one page
     and near the bottom of another, so the answer is measured when it opens
     rather than guessed once here. */
  const [up, setUp] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  /* The control that opened the calendar. Closing puts the focus back on it,
     because a keyboard that has to start again from the top of the page has
     not been given the window back. */
  const trigger = useRef<HTMLButtonElement>(null);
  const own = range.to !== undefined;

  const show = (want: boolean) => {
    if (want && box.current) {
      const seat = box.current.getBoundingClientRect();
      setUp(seat.bottom + 290 > window.innerHeight);
    }
    setCal(want);
  };

  /* Closing by hand, as against the calendar closing itself on a pick. The
     focus goes back to the control that opened the calendar, because the place
     you were is where you should be returned to. */
  const close = () => { setCal(false); trigger.current?.focus(); };

  /* A click outside also closes it, but that click may itself be on something
     that wants the focus, and taking it back would be worse than never
     returning it. So the focus goes back only once the click has settled and
     only if nothing else claimed it. */
  const closeAway = () => {
    setCal(false);
    requestAnimationFrame(() => {
      if (document.activeElement === document.body || document.activeElement === null) trigger.current?.focus();
    });
  };

  useEffect(() => {
    if (!cal) return;
    const away = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) closeAway(); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", key, true);
    };
  }, [cal]);

  return (
    <span className="windows" ref={box}>
      <div className="seg small">
        {RANGES.map((r) => (
          <button key={r.key} aria-pressed={r.key === range.key} onClick={() => setRange(r)}>{r.label}</button>
        ))}
        {own ? <button aria-pressed={true} onClick={() => show(true)}>{range.label}</button> : null}
      </div>
      {/* The trigger says what it does in words as well as in a picture. An
          icon nineteen pixels wide at the end of a row is the first thing a
          narrow window cuts in half, and a control that is half off the screen
          is a control nobody can open. Space and Enter are handled here rather
          than left to the browser, so activation never depends on a click the
          key press has to be turned into first. */}
      <button
        ref={trigger} type="button" className={`field-act days${cal ? " on" : ""}`}
        aria-label="Pick the days" aria-expanded={cal} aria-haspopup="dialog"
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") { e.preventDefault(); show(!cal); }
        }}
        onClick={() => show(!cal)}
      >{ICONS.calendar}<span>Pick the days</span></button>
      {cal ? (
        <div className={`cal-drop${up ? " up" : ""}`} role="dialog" aria-label="Pick the days">
          <Calendar
            from={range.from} to={range.to} mood={mood}
            onPick={(from, last) => { setRange(windowOf(from, last)); close(); }}
          />
        </div>
      ) : null}
    </span>
  );
}

/** One number with its name over it and its context under it. A count of
 *  something that went wrong leads to the things themselves, because the count
 *  alone never answers the question somebody had when they read it. */
export const Read = ({ label, value, under, name, onPick }: {
  label: string;
  value: ReactNode;
  under?: ReactNode;
  /** A name is set in the reading face, not the figure face. */
  name?: boolean;
  onPick?: () => void;
}) => (
  <div
    className={`read${onPick ? " go" : ""}`}
    role={onPick ? "button" : undefined} tabIndex={onPick ? 0 : undefined}
    onClick={onPick}
    onKeyDown={onPick
      ? (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onPick(); } }
      : undefined}
  >
    <span className="k">{label}</span>
    <b className={name ? "v as-name" : "v num"}>{value}</b>
    <span className="s">{under}</span>
  </div>
);

/* A day is a column of goo. Neighbours fuse at the base into one ridge, so
   a month of work reads as a landscape before it reads as a chart. The
   column under the pointer says its own numbers, over its own head. */
export function Ridge({ days, name, shadow, onPick, say, strata, fill = "var(--liquid)", apart, peak }: {
  days: Bucket[];
  name: (at: number) => string;
  shadow: string;
  onPick: (day: Bucket) => void;
  /** What the column under the pointer says after its name, when tokens, calls and work are not the words. */
  say?: (day: Bucket) => ReactNode;
  /** Tinted layers inside a column, bottom up, each a share of its height. */
  strata?: (day: Bucket) => readonly { readonly key: string; readonly part: number; readonly tone: string }[];
  /** The colour the goo is poured in. */
  fill?: string;
  /** Columns that stand apart at every count instead of fusing at the base, with the reading over the scale. */
  apart?: boolean;
  /** The figure the top of the scale stands for, said over it. */
  peak?: string;
}) {
  const [on, setOn] = useState<number | null>(null);
  const top = Math.max(...days.map((d) => d.tokens), 1);
  const it = on === null ? null : days[on];
  /* Apart, the scale stays linear, but a day with any tokens stands at least a short column tall, so one huge day cannot
     flatten the rest into the same stub an empty day shows. An empty day pours no goo; its column wears a faint tick. */
  const high = (d: Bucket) => apart && d.tokens === 0 ? 0 : Math.max(apart ? 12 : 5, Math.round((d.tokens / top) * 104));
  /* Fewer, fatter columns need a wider gap to stay countable, and a stronger
     blur so they still fuse at the base instead of standing apart. */
  const gap = days.length < 10 ? 15 : days.length < 22 ? 11 : 7;
  /* Apart, a light blur keeps every gap open and an empty day's stub visible, so columns stay countable at any count. */
  const blur = apart ? 3 : gap - 2;
  /* The reading rides over the column it belongs to, so it is never off the
     top of the page when you are pointing at the bottom of the chart. At
     either end it leans inwards instead of hanging off the edge. */
  const at = on === null ? 0 : (on + 0.5) / days.length;
  const lean = at < 0.24 ? "translateX(0)" : at > 0.62 ? "translateX(-100%)" : "translateX(-50%)";
  const first = days[0];
  const last = days[days.length - 1];
  return (
    <div className="ridge">
      <div className="ridge-plot">
        {peak ? <p className="ridge-peak">{peak}</p> : null}
        {it && (
          <p className="ridge-tip" style={{ left: `${at * 100}%`, bottom: apart ? 112 : high(it) + 12, transform: lean }}>
            <b>{name(it.at)}</b> {say ? say(it) : `${tokens(it.tokens)} tokens · ${it.calls} calls · ${money(it.list)} of work`}
          </p>
        )}
        <Liquid
          style={{ display: "flex", alignItems: "flex-end", gap, height: 104, ...(apart ? { justifyContent: "space-between" } : {}) }}
          blur={blur} contrast={24} fill={fill} shadow={shadow} filterPadding={28}
        >
          {days.map((day, i) => (
            <Liquid.Item key={day.at} morph={MORPH}>
              <button
                type="button"
                className={`col${on === i ? " on" : ""}${high(day) === 0 ? " empty" : ""}`}
                style={{ height: high(day) }}
                onMouseEnter={() => setOn(i)}
                onMouseLeave={() => setOn(null)}
                onFocus={() => setOn(i)}
                onBlur={() => setOn(null)}
                onClick={() => onPick(day)}
                onKeyDown={(e) => { if (e.key === " ") e.preventDefault(); }}
                title={name(day.at)}
              >{strata ? <span className="strata">{strata(day).map((layer) => <span key={layer.key} style={{ height: `${layer.part * 100}%`, background: layer.tone }} />)}</span> : null}</button>
            </Liquid.Item>
          ))}
        </Liquid>
      </div>
      <p className="ridge-axis">
        <span>{first ? name(first.at) : ""}</span>
        <span>{last ? name(last.at) : ""}</span>
      </p>
    </div>
  );
}

/** How a bar chart measures and says one row. */
interface Size {
  of: (r: Split) => number;
  say: (r: Split) => string;
  under: (r: Split, denom: number) => string;
  /** A count of failures is poured in the warning colour, not the plain one. */
  hot?: boolean;
}

/* Three ways to measure a row. Work is said in tokens, a fault is counted, and
   a tool is weighed by what its answer costs you to read back. */
export const SIZES = {
  tokens: {
    of: (r) => r.tokens,
    say: (r) => tokens(r.tokens),
    under: (r) => (r.paid > 0.01 ? money(r.paid) : r.list > 0.01 ? "on a plan" : "free"),
  },
  calls: {
    of: (r) => r.calls,
    say: (r) => r.calls.toLocaleString("en-GB"),
    under: (r, denom) => `${((r.calls / Math.max(1, denom)) * 100).toFixed(1)}% of calls`,
    hot: true,
  },
  read: {
    of: (r) => r.read,
    say: (r) => tokens(r.read),
    under: (r) => `${r.calls.toLocaleString("en-GB")} calls`,
  },
} satisfies Record<string, Size>;

export type SizeKey = keyof typeof SIZES;

/* A sorted list with a bar behind the number is the whole chart. The row is
   the same row the rest of the app uses, so it leads somewhere too. Some rows
   are measured in tokens and some are counted in calls; a reason for a failure
   leads nowhere, so it stays still under the hand. */
export const Bars = ({ rows, icon, onPick, by, denom }: {
  rows: Split[];
  icon?: string;
  onPick?: ((row: Split) => void) | null;
  by?: SizeKey;
  denom?: number;
}) => {
  const m: Size = SIZES[by || "tokens"];
  const top = Math.max(...rows.map(m.of), 1);
  return (
    <ul className="rows bars">
      {rows.map((row) => (
        // Two owners can name a tool the same word, so a row is told apart by
        // the pair and never by the word alone.
        <li
          key={`${row.mark || ""}·${row.name}`} className={onPick ? "go" : ""}
          role={onPick ? "button" : undefined} tabIndex={onPick ? 0 : undefined}
          onClick={onPick ? () => onPick(row) : undefined}
          onKeyDown={onPick
            ? (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onPick(row); } }
            : undefined}
        >
          <div className="row-face">
            <Face item={faceOf(row.mark || row.name, icon)} />
            <div className="named">
              <h4>{row.name}</h4>
              {row.sub ? <span className="s">{row.sub}</span> : null}
            </div>
          </div>
          <span className="gauge">
            <span className={m.hot ? "hot" : ""} style={{ width: `${(m.of(row) / top) * 100}%` }}></span>
          </span>
          <span className="val num">
            {m.say(row)}
            <span className="s">{m.under(row, denom ?? 0)}</span>
          </span>
        </li>
      ))}
    </ul>
  );
};

/** How much of one allowance is spent, said as a bar, with the source of the
 *  figure beside its name. A count Connect made itself is not the same claim
 *  as a figure the provider stated, so the two never wear one word. A bar with
 *  no ceiling behind it is not drawn at all. */
export const Meter = ({ plan, limit, bare, mood }: {
  plan: Plan;
  limit: Limit;
  bare?: boolean;
  mood?: UsageMood;
}) => {
  const it = limitState(plan, limit, mood);
  return (
    <li className={it.known ? "" : "unsure"}>
      <div className="m-top">
        <span className="m-name">
          {bare ? null : <Logo file={plan.logo} />}
          {bare ? it.label : `${plan.name} · ${it.label}`}
          <em className={`said ${it.said}`}>{SAID_WORD[it.said]}</em>
        </span>
        <span className="m-sub">{it.note}</span>
      </div>
      {it.known ? (
        <span className="gauge">
          <span className={it.spent || it.part > 0.8 ? "hot" : ""} style={{ width: `${it.part * 100}%` }}></span>
        </span>
      ) : (
        <span className="gauge none"></span>
      )}
    </li>
  );
};

/* The last calls, oldest at the bottom, so a slow one or a failed one can
   be found by eye without reading a single label. */
export const Calls = ({ list, other }: { list: Call[]; other: (c: Call) => string }) => (
  <ul className="calls">
    {[...list].reverse().slice(0, 8).map((c) => (
      <li key={c.at}>
        <span className="t num">{clock(c.at)}</span>
        <span className="w">{other(c)}</span>
        <span className="tk num">{tokens(c.input)} in · {tokens(c.output + c.think)} out</span>
        <span className="tk num">{secs(c.ttft)} to first token</span>
        <span className={`state${c.failed ? " warn" : ""}`}>{c.failed ? "Failed" : secs(c.took)}</span>
      </li>
    ))}
  </ul>
);
