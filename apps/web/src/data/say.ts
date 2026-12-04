/* Saying a number out loud. Every one of these exists because the plain
   number was unreadable at a glance, and a usage page is nothing but numbers
   read at a glance. */

/** A count of tokens to three figures in the largest unit it fills, with no
 *  trailing zero: "408k", "33.9M", "96k", "135M". */
export const tokens = (n: number): string => {
  let value = Math.round(n);
  if (value < 1000) return `${value}`;
  for (const unit of ["k", "M"]) {
    value /= 1000;
    const shown = Number(value.toPrecision(3));
    if (shown < 1000) return `${shown}${unit}`;
  }
  return `${Number((value / 1000).toPrecision(3))}B`;
};

export const money = (n: number): string =>
  n >= 100 ? `$${Math.round(n).toLocaleString("en-GB")}` : n >= 0.01 ? `$${n.toFixed(2)}` : "$0";

export const secs = (ms: number): string => {
  if (ms >= 3_600_000) return soon(ms);
  const whole = Math.round(ms / 1000);
  if (whole >= 60) return `${Math.floor(whole / 60)}m ${String(whole % 60).padStart(2, "0")}s`;
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
};

export const clock = (t: number): string =>
  new Date(t).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

export const dayName = (t: number): string =>
  new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short" });

export const soon = (ms: number): string => {
  const m = Math.max(0, Math.round(ms / 60000));
  return m >= 60 ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m` : `${m}m`;
};

export const commas = (n: number): string => String(n).replace(/\B(?=(\d{3})+$)/g, ",");

/** A list said the way somebody would say it. Two are joined with "and";
 *  three or more take the commas as well. Written once here because three
 *  files were each carrying their own, and two of them disagreed about the
 *  serial comma. */
export const listed = (list: string[]): string =>
  list.length < 2 ? (list[0] ?? "") : `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;

/** The same words, starting a clause rather than a sentence. Lowering the whole
 *  phrase was what this replaced, and it spelled every name in it wrong:
 *  "Codex on this Mac" came back as "codex on this mac". */
export const unCap = (said: string): string =>
  (said ? said.charAt(0).toLowerCase() + said.slice(1) : said);

/** A count with its noun, in the singular when there is one: "1 call",
 *  "2 calls". The plural is the noun with an s unless one is given. */
export const count = (n: number, one: string, many = `${one}s`): string =>
  `${n.toLocaleString("en-GB")} ${n === 1 ? one : many}`;
