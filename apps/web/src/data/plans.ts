import { sum, allTokens } from "./stats";
import type { Call } from "./types";
import { tokens, soon } from "./say";
import { HOME_SEAT, NOW, TODAY, HOUR, DAY, recordFor, type UsageMood } from "./usage";
import { THIS_MAC } from "./platform";

/** Where a figure came from. Connect knows three kinds of number and says
 *  which is which, because a count it made itself is not the same claim as a
 *  figure the provider stated, and neither is a working out. */
export type Said = "provider" | "measured" | "estimate";

export const SAID_WORD: Record<Said, string> = {
  provider: "Provider-reported",
  measured: "Measured by Connect",
  estimate: "Estimate",
};

export const SAID_NOTE =
  "Provider-reported is what the provider itself stated. Measured by Connect is "
  + `what went through ${THIS_MAC}. An estimate is worked out from those. Connect `
  + "never states an exact figure for what is left.";

export interface Limit {
  label: string;
  cap: number;
  unit: "prompts" | "tokens";
  window: number;
  resets?: string;
  /** Read as the busiest window of the day, not as a running total. */
  peak?: boolean;
  /** Where the reading comes from. Every limit has one. */
  said: Said;
}

export interface Plan {
  name: string;
  logo: string;
  from: string;
  price: string;
  fee?: number;
  renews?: string;
  left?: string;
  seat?: string;
  tier?: string;
  local?: boolean;
  limits?: Limit[];
}

/** Two plans at one provider are told apart by the account, never by the
 *  provider name alone. */
export const seatOf = (plan: Plan): string => plan.seat ?? HOME_SEAT;

/** The calls one plan paid for. A provider with two accounts on this Mac
 *  splits its calls between them here and nowhere else. */
export const callsOf = (plan: Plan, mood?: UsageMood): Call[] =>
  recordFor(mood).filter((c) => c.from === plan.from && (plan.local || c.seat === seatOf(plan)));

/** The plan one call was carried by. The plan is not stored on the call: it is
 *  read from the provider and the account the call was routed through, so a
 *  plan renamed or swapped stays one fact in one place. Two accounts at one
 *  provider therefore stay two answers, and the answer is named here once for
 *  every list that has to say it. */
export const planFor = (c: Call): Plan | undefined =>
  PLANS.find((p) => p.from === c.from && (p.local || seatOf(p) === c.seat));

/** How to say the plan on a row: the account is added only where the provider
 *  holds more than one, because a name that is already unique needs nothing. */
export const paidBy = (c: Call): string => {
  const plan = planFor(c);
  if (!plan) return c.from;
  return shared(plan) ? `${plan.name} \u00b7 ${c.seat}` : plan.name;
};

/** Whether more than one account is held at this provider, which is the only
 *  time the account has to be said out loud on a list. */
export const shared = (plan: Plan): boolean =>
  PLANS.filter((p) => p.from === plan.from).length > 1;

export interface LimitState extends Limit {
  used: number;
  part: number;
  note: string;
  /** False when the provider was asked and did not answer. Connect then says
   *  what it counted and stops there, rather than filling the gap. */
  known: boolean;
  /** The provider says this window has nothing left in it. */
  spent?: boolean;
}

export const PLANS: Plan[] = [
  {
    name: "Claude Max 5x", logo: "anthropic.svg", from: "Anthropic",
    price: "$100 a month", fee: 100, renews: "3 September 2026", left: "in 19 days",
    seat: "jay@enclavis.ai",
    limits: [
      { label: "5 hour window", cap: 225, unit: "prompts", window: 5 * HOUR, said: "provider" },
      { label: "Weekly cap", cap: 140e6, unit: "tokens", window: 7 * DAY, resets: "Monday 09:00 · in 2 days", said: "measured" },
    ],
  },
  {
    name: "ChatGPT Pro", logo: "openai.svg", from: "OpenAI",
    price: "$200 a month", fee: 200, renews: "28 August 2026", left: "in 13 days",
    seat: "jay@enclavis.ai",
    limits: [{ label: "3 hour window", cap: 300, unit: "prompts", window: 3 * HOUR, said: "provider" }],
  },
  /* The second subscription at the same provider. It exists so that a total
     which cannot name the account is visibly wrong rather than quietly so. */
  {
    name: "ChatGPT Plus", logo: "openai.svg", from: "OpenAI",
    price: "$20 a month", fee: 20, renews: "9 September 2026", left: "in 25 days",
    seat: "jay@bason.dev",
    limits: [{ label: "3 hour window", cap: 80, unit: "prompts", window: 3 * HOUR, said: "provider" }],
  },
  {
    name: "Google Gemini key", logo: "gemini.svg", from: "Google Gemini",
    price: "Pay as you go", tier: "Tier 2 · 4,000 requests a minute · 4M tokens a minute",
    limits: [{ label: "Tokens a minute", cap: 4e6, unit: "tokens", window: 60000, peak: true, said: "estimate" }],
  },
  {
    name: "Mistral key", logo: "mistral.svg", from: "Mistral",
    price: "Pay as you go", tier: "Tier 1 · 500 requests a minute · 2M tokens a minute",
    limits: [{ label: "Tokens a minute", cap: 2e6, unit: "tokens", window: 60000, peak: true, said: "estimate" }],
  },
  {
    name: "Ollama", logo: "ollama.svg", from: "Ollama", local: true,
    price: `Free. It runs on ${THIS_MAC}`, tier: "No limit but this machine",
  },
];

/* Nearing a limit and running out of one cannot be produced on a working
   machine by waiting. Neither is reached by inventing calls: the work stays
   exactly what it was, and the scenario stands the same work against the
   smaller plan it would have overrun. */
const capFor = (limit: Limit, used: number, mood?: UsageMood): number => (
  mood === "near" ? Math.max(1, Math.ceil(used / 0.92))
    : mood === "spent" ? Math.max(1, used)
      : limit.cap
);

/* A limit is not a setting, it is a measurement: what this plan has used
   inside its own window, worked out from the same list of calls.
   A window opens at the first call after the last one closed, so the clock
   is the one the provider actually runs, not the last five hours.
   A ceiling by the minute is never read that way. What you want to know is
   how close the busiest minute of the day came to it. */
export const limitState = (plan: Plan, limit: Limit, mood?: UsageMood): LimitState => {
  const mine = callsOf(plan, mood);
  const said = mood === "unknown" && limit.said === "provider" ? "measured" : limit.said;

  /* A provider that will not say what it holds is a state Connect has to be
     able to be in. It says what it counted here, names the gap, and does not
     work out a figure for what is left from a ceiling it cannot see. */
  if (mood === "unknown" && limit.said === "provider") {
    const seen = limit.unit === "prompts"
      ? mine.filter((c) => c.at >= NOW - limit.window).length
      : sum(mine.filter((c) => c.at >= NOW - limit.window), allTokens);
    return {
      ...limit, said, used: seen, part: 0, known: false,
      note: `${plan.from} did not say. Connect counted `
        + `${limit.unit === "prompts" ? `${seen} ${seen === 1 ? "prompt" : "prompts"}` : `${tokens(seen)} tokens`} here`,
    };
  }

  if (limit.peak) {
    const bucket = new Map<number, number>();
    for (const c of mine.filter((x) => x.at >= TODAY)) {
      const k = Math.floor(c.at / limit.window);
      bucket.set(k, (bucket.get(k) || 0) + allTokens(c));
    }
    const used = Math.max(0, ...bucket.values());
    const cap = capFor(limit, used, mood);
    return {
      ...limit, said, cap, used, part: Math.min(1, used / cap), known: true,
      note: `busiest minute today about ${tokens(used)} of ${tokens(cap)}`,
    };
  }

  let opened = NOW;
  for (const c of mine) {
    if (opened === NOW || c.at >= opened + limit.window) opened = c.at;
    if (opened + limit.window > NOW) break;
  }
  /* A window that closed before now is not the window you are in. The one you
     are in has had nothing put in it yet, and saying it resets in 0m would be
     a countdown to a moment that has already passed. */
  const open = opened + limit.window > NOW;
  const list = open ? mine.filter((c) => c.at >= opened) : [];
  const used = limit.unit === "prompts" ? list.length : sum(list, allTokens);
  /* A window with nothing in it cannot be near its ceiling and cannot be used
     up. Standing an empty window against a smaller plan would invent both the
     ceiling and the exhaustion. */
  const scale = open && used > 0;
  const cap = scale ? capFor(limit, used, mood) : limit.cap;
  const resets = limit.resets
    ? `resets ${limit.resets}`
    : open
      ? `resets in ${soon(opened + limit.window - NOW)}`
      : "the window is empty, so nothing is counting down";
  if (mood === "spent" && scale) {
    /* Who says it is gone matters as much as that it is gone. Connect must not
       put its own measurement in the provider's mouth. */
    const who = said === "provider"
      ? `${plan.from} says this window has nothing left`
      : "Connect counted enough here to fill this window";
    return {
      ...limit, said, cap, used, part: 1, known: true, spent: true,
      note: `${who} · ${resets}`,
    };
  }
  const reads = limit.unit === "prompts"
    ? `${used} of ${cap} prompts`
    : `${tokens(used)} of ${tokens(cap)} tokens`;
  return {
    ...limit, said, cap, used, part: Math.min(1, used / cap), known: true,
    note: `${said === "provider" ? `${plan.from} reported ` : "Connect counted "}${reads} · ${resets}`,
  };
};

export const planOf = (name: string): Plan | undefined => PLANS.find((p) => p.name === name);

/* Two things Connect is holding open at this second. A number in the past
   is a fact; this is the only part of the page that is a live wire. */
const RUNNING = [
  { agent: "Claude Code", model: "claude-opus-5", from: "Anthropic", doing: "Editing three files in enclavis-connect", ran: "41s", tokens: 18400 },
  { agent: "Pi", model: "claude-opus-5", from: "Anthropic", doing: "Reading a Linear issue", ran: "1m 12s", tokens: 46200 },
  { agent: "Codex", model: "qwen3-coder", from: "Ollama", doing: "Naming the files in a folder", ran: "8s", tokens: 2100 },
];

/* Nothing running is an ordinary minute, not a fault, so it is a state the
   page has to be able to show. A machine with no record at all and a stopped
   Connect are both holding nothing open either.

   What is running is narrowed the same way the record is. A machine whose whole
   record is local work cannot be shown a row calling a paid model: the live
   rows and the totals have to be the same world. */
export const liveNow = (mood?: UsageMood, stopped?: boolean): typeof RUNNING =>
  (stopped || mood === "quiet" || mood === "none" ? []
    : mood === "local" ? RUNNING.filter((r) => r.from === "Ollama")
      : RUNNING);

export const burnWord = (perMin: number): string =>
  perMin > 60000 ? "Heavy" : perMin > 24000 ? "Active" : perMin > 4000 ? "Normal" : "Idle";
