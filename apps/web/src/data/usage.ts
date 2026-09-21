import { dayName } from "./say";
import type { Call } from "./types";

/* ========================== what has happened ====================== *
 * Every number on the usage page is worked out from one list of calls. *
 * It is the shape the usage trackers on this Mac already keep: when,   *
 * which agent, which model, how many tokens of each kind, how long the *
 * first token took, and whether it failed. Nothing is written down     *
 * twice, so a total and its parts can never disagree.                  *
 * The list is grown from a seed, so the page reads the same on every   *
 * reload and two screenshots can be compared.                          *
 * ------------------------------------------------------------------- */

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const NOW = new Date(2026, 7, 15, 16, 20).getTime();
export const TODAY = new Date(2026, 7, 15).getTime();

/** Dollars for a million tokens: fresh input, output, cached input. A model
 *  that runs on this Mac is not in the table, because it costs nothing. */
const PRICE: Record<string, [fresh: number, output: number, cached: number]> = {
  "claude-opus-5": [5, 15, 0.5],
  "claude-sonnet-5": [1, 3, 0.1],
  "claude-haiku-4.5": [0.3, 1, 0.03],
  "gpt-5.4": [2.5, 10, 0.25],
  "gpt-5.4-mini": [0.5, 2, 0.05],
  "gemini-3-pro": [2, 8, 0.2],
  "gemini-3-flash": [0.25, 1, 0.03],
  "mistral-large": [2, 6, 0.2],
  "codestral-2": [1, 3, 0.1],
};

const FROM: Record<string, string> = {
  "claude-opus-5": "Anthropic", "claude-sonnet-5": "Anthropic", "claude-haiku-4.5": "Anthropic",
  "gpt-5.4": "OpenAI", "gpt-5.4-mini": "OpenAI",
  "gemini-3-pro": "Google Gemini", "gemini-3-flash": "Google Gemini",
  "mistral-large": "Mistral", "codestral-2": "Mistral",
  "qwen3-coder:30b": "Ollama", "llama3.1:70b": "Ollama",
};

/** A call to a place you pay a flat fee for costs nothing more at the time.
 *  It still counts against the plan, and the page says what it would have
 *  cost, so a plan can show what it is worth. */
export const COVERED: Record<string, string> = { Anthropic: "Claude Max 5x", OpenAI: "ChatGPT Pro" };

/** Which account at a provider an agent signs in as. One provider can hold
 *  two subscriptions, so the account is part of the call and not a label put
 *  on the total afterwards. Anything unnamed here signs in as the first. */
export const HOME_SEAT = "jay@enclavis.ai";

interface Weighted { name: string; weight: number }
interface Worker extends Weighted { model: string; also: string[] }

const WORKERS: Worker[] = [
  { name: "Claude Code", weight: 26, model: "claude-opus-5", also: ["claude-sonnet-5", "claude-haiku-4.5"] },
  { name: "Pi", weight: 21, model: "claude-opus-5", also: ["claude-sonnet-5", "qwen3-coder:30b"] },
  { name: "Codex", weight: 16, model: "gpt-5.4", also: ["gpt-5.4-mini"] },
  { name: "Hermes", weight: 12, model: "claude-sonnet-5", also: ["gemini-3-pro", "llama3.1:70b"] },
  { name: "OpenCode", weight: 10, model: "mistral-large", also: ["codestral-2"] },
  { name: "Kimi Code", weight: 9, model: "claude-haiku-4.5", also: ["gemini-3-flash"] },
  { name: "Grok Build", weight: 6, model: "gpt-5.4-mini", also: ["gpt-5.4"] },
];

/** Which account at a provider each call was routed through. It is chosen per
 *  call and not per agent, because one agent can be signed in to two accounts
 *  at one provider and the plan that paid follows the route, not the name of
 *  the thing that made the call. Anything absent here has one account. */
const ROUTES: Record<string, Weighted[]> = {
  OpenAI: [{ name: HOME_SEAT, weight: 72 }, { name: "jay@bason.dev", weight: 28 }],
};

/** The Connections work was asked through, named exactly the way the
 *  Connections list names them. Two GitHub accounts are two entries here, so a
 *  breakdown that merged them would be visibly wrong rather than quietly so.
 *  A call that reached for nothing outside the agent has no entry at all. */
const CONNS: Weighted[] = [
  { name: "Filesystem", weight: 34 },
  { name: "GitHub · jay@enclavis.ai", weight: 16 },
  { name: "GitHub · jay@personal.dev", weight: 6 },
  { name: "Linear · jay@enclavis.ai", weight: 12 },
  { name: "Notion · jay@enclavis.ai", weight: 10 },
  { name: "Jira", weight: 9 },
  { name: "PostgreSQL", weight: 7 },
  { name: "Google Drive · jay@enclavis.ai", weight: 6 },
];

/** The service a Connection is at, read off its identity. The identity is the
 *  thing the page navigates to; the service is only how it is grouped and what
 *  operations it offers. Splitting one out of the other never merges two
 *  accounts, because the identity is what is kept. */
export const serviceIn = (conn: string): string => conn.split(" \u00b7 ")[0] as string;

const seeded = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};

const weighted = <T extends Weighted>(r: number, list: T[]): T => {
  let n = r * list.reduce((a, x) => a + x.weight, 0);
  for (const x of list) { n -= x.weight; if (n <= 0) return x; }
  return list[list.length - 1] as T;
};

const pick = <T>(list: T[], r: number): T => list[Math.floor(r * list.length)] as T;

const ALL: Call[] = (() => {
  const r = seeded(824613);
  const out: Call[] = [];
  for (let back = 29; back >= 0; back--) {
    const start = TODAY - back * DAY;
    /* Some days are a push and some are a Sunday. */
    const count = Math.round((back < 3 ? 470 : 300) * (0.4 + r() * 0.9));
    for (let i = 0; i < count; i++) {
      const at = start + (8.5 + r() * 10.5) * HOUR;
      if (at > NOW) continue;
      const w = weighted(r(), WORKERS);
      const model = r() < 0.78 ? w.model : pick(w.also, r());
      const cached = Math.round(2000 + r() * 34000);
      const fresh = Math.round(400 + r() * 5200);
      const output = Math.round(160 + r() * r() * 3200);
      const think = r() < 0.42 ? Math.round(200 + r() * 2400) : 0;
      const price = PRICE[model] ?? [0, 0, 0];
      const from = FROM[model] ?? "Ollama";
      const list = (fresh * price[0] + cached * price[2] + (output + think) * price[1]) / 1e6;
      out.push({
        at, agent: w.name, model, from,
        conn: r() < 0.62 ? weighted(r(), CONNS).name : null,
        input: cached + fresh, cached, output, think,
        list, paid: COVERED[from] ? 0 : list,
        ttft: Math.round(280 + r() * r() * 4200),
        took: Math.round(900 + output * 1.6 + r() * 3400),
        failed: r() < 0.021,
        seat: weighted(r(), ROUTES[from] ?? [{ name: HOME_SEAT, weight: 1 }]).name,
      });
    }
  }
  return out.sort((a, b) => a.at - b.at);
})();

/* ---------------- the states the record itself can be in ---------------- *
 * A machine with nothing on it yet, a machine that only ever ran models     *
 * locally, and a machine Connect started watching partway through are three *
 * different readings of usage, and none of them can be produced to order.   *
 * Each one is a narrower view of the same record rather than a second       *
 * record: the page still has one list, so a total and a chart still cannot  *
 * disagree. Nothing here invents a call that did not happen.                */
export type UsageMood = "none" | "quiet" | "local" | "unknown" | "partial" | "near" | "spent";

/** The day Connect began keeping the record, when it did not begin at the
 *  start. Anything before it happened and was not seen. */
export const WATCHING_FROM = TODAY - 2 * DAY;

const narrow = (mood?: UsageMood): Call[] => (
  mood === "none" ? []
    : mood === "local" ? ALL.filter((c) => c.from === "Ollama")
      : mood === "partial" ? ALL.filter((c) => c.at >= WATCHING_FROM)
        : ALL
);

/* Each narrowing is worked out once and kept, because the answer for a given
   reading never changes and the pages ask for it many times over. */
const KEPT = new Map<string, Call[]>();

/** The one record every number on every page is worked out from. Nothing here
 *  is written: a reading is asked for by name and the same list comes back,
 *  so two pages holding the same reading are holding the same array. The
 *  reading travels down as an argument rather than being set on this module
 *  and read back, so a render that is interrupted or replayed cannot leave a
 *  chart and a total looking at two different machines. */
export const recordFor = (mood?: UsageMood): Call[] => {
  const key = mood ?? "all";
  const had = KEPT.get(key);
  if (had) return had;
  const made = narrow(mood);
  KEPT.set(key, made);
  return made;
};

export const since = (t: number, mood?: UsageMood): Call[] =>
  recordFor(mood).filter((c) => c.at >= t);

/* ---------------- the windows you can run out of ---------------- */

export interface Range {
  key: string;
  label: string;
  from: number;
  /** Where the window stops. Unset runs it up to now, which is what the three
   *  named windows do and what a window you draw yourself usually does not. */
  to?: number;
  step: number;
}

export const RANGES: Range[] = [
  { key: "today", label: "Today", from: TODAY, step: HOUR },
  { key: "week", label: "7 days", from: TODAY - 6 * DAY, step: DAY },
  { key: "month", label: "30 days", from: TODAY - 29 * DAY, step: DAY },
];

/** The calls inside a window. Every page that draws one reads it through here,
 *  so no two of them can disagree about where the window ends. */
export const inWindow = (r: Range, list: Call[] = recordFor()): Call[] =>
  list.filter((c) => c.at >= r.from && (r.to === undefined || c.at < r.to));

/** How many columns a window is drawn in. */
export const stepsIn = (r: Range): number => Math.ceil(((r.to ?? NOW) - r.from) / r.step);

/** The first day the numbers go back to. A calendar that lets you walk into
 *  years nobody has any calls for is a calendar that mostly says nothing. */
export const firstDay = (mood?: UsageMood): number => {
  const seen = recordFor(mood);
  return seen.length ? new Date(seen[0]!.at).setHours(0, 0, 0, 0) : TODAY;
};

/** A window somebody drew on a calendar, from the start of one day to the end
 *  of another. One day is read hour by hour and anything longer day by day,
 *  which is the rule the three named windows already follow. */
export const windowOf = (from: number, last: number): Range => {
  const to = last + DAY;
  const one = to - from <= DAY;
  return {
    key: `own:${from}:${to}`,
    label: one ? dayName(from) : `${dayName(from)} to ${dayName(last)}`,
    from, to, step: one ? HOUR : DAY,
  };
};
