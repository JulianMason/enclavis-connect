import type { Bucket, Call, Split, ToolCall, Totals } from "./types";

export const sum = <T>(list: T[], f: (x: T) => number): number => list.reduce((a, x) => a + f(x), 0);

export const allTokens = (c: Call): number => c.input + c.output + c.think;

export const totalsOf = (list: Call[]): Totals => ({
  calls: list.length,
  input: sum(list, (c) => c.input),
  cached: sum(list, (c) => c.cached),
  output: sum(list, (c) => c.output),
  think: sum(list, (c) => c.think),
  tokens: sum(list, allTokens),
  paid: sum(list, (c) => c.paid),
  list: sum(list, (c) => c.list),
  failed: list.filter((c) => c.failed).length,
});

/** One dimension, sorted by size, so a bar chart is a sorted list. A row can be
 *  stamped with more than its own name, for when the row is called create_issue
 *  and the mark it wears belongs to Linear. */
export const splitBy = <T extends Call>(
  list: T[],
  of: (c: T) => string | null | undefined,
  mark?: (c: T) => Partial<Split>,
): Split[] => {
  const seen = new Map<string, Split>();
  for (const c of list) {
    const key = of(c);
    if (!key) continue;
    const row = seen.get(key)
      ?? { name: key, calls: 0, tokens: 0, read: 0, paid: 0, list: 0, ...(mark ? mark(c) : null) };
    row.calls += 1;
    row.tokens += allTokens(c);
    row.read += (c as Call & { read?: number }).read ?? 0;
    row.paid += c.paid;
    row.list += c.list;
    seen.set(key, row);
  }
  return [...seen.values()].sort((a, b) => b.tokens - a.tokens);
};

/** Calls laid on a time line, one bucket per hour or per day, so an empty
 *  stretch keeps its place instead of closing up. */
export const bucket = (list: Call[], from: number, step: number, steps: number): Bucket[] => {
  const out: Bucket[] = Array.from({ length: steps }, (_, i) => (
    { at: from + i * step, calls: 0, tokens: 0, list: 0 }
  ));
  for (const c of list) {
    const i = Math.floor((c.at - from) / step);
    const slot = out[i];
    if (slot) {
      slot.calls += 1;
      slot.tokens += allTokens(c);
      slot.list += c.list;
    }
  }
  return out;
};

/** The number nine calls in ten come in under. One slow call in a hundred
 *  is the one you go looking for, so the tail is said out loud. */
export const nineIn10 = <T>(list: T[], of: (x: T) => number): number => {
  if (!list.length) return 0;
  const sorted = list.map(of).sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))] as number;
};

export const middle = <T>(list: T[], of: (x: T) => number): number => {
  if (!list.length) return 0;
  const sorted = list.map(of).sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] as number;
};

export type { ToolCall };
