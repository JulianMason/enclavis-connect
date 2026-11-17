/* Five field cron in an IANA time zone: minute, hour, day of month, month, day of week. */
type Field = { readonly values: readonly number[]; readonly any: boolean };
export type Cron = { readonly minute: Field; readonly hour: Field; readonly day: Field; readonly month: Field; readonly weekday: Field };

const monthNames = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const dayNames = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const monthWords = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const dayWords = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const formats = new Map<string, Intl.DateTimeFormat>();

const field = (text: string, low: number, high: number, names: readonly string[] = [], nameBase = 0): Field | undefined => {
  const values = new Set<number>();
  const number = (part: string): number | undefined => {
    const named = names.indexOf(part.toLowerCase());
    const value = named >= 0 ? named + nameBase : /^\d{1,2}$/.test(part) ? Number(part) : Number.NaN;
    return value >= low && value <= high ? value : undefined;
  };
  for (const item of text.split(",")) {
    const [range, stepText, extra] = item.split("/");
    const step = stepText === undefined ? 1 : /^\d{1,2}$/.test(stepText) ? Number(stepText) : 0;
    if (extra !== undefined || range === undefined || step < 1) return undefined;
    let from: number | undefined;
    let to: number | undefined;
    if (range === "*") { from = low; to = high; }
    else if (range.includes("-")) { const [a, b] = range.split("-"); from = number(a ?? ""); to = number(b ?? ""); }
    else { from = number(range); to = stepText === undefined ? from : high; }
    if (from === undefined || to === undefined || from > to) return undefined;
    for (let value = from; value <= to; value += step) values.add(value);
  }
  return { values: [...values].sort((a, b) => a - b), any: text === "*" };
};

export const zoneValid = (zone: string): boolean => { try { new Intl.DateTimeFormat("en-US", { timeZone: zone }); return zone.length <= 64; } catch { return false; } };
export const macZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

export const parseCron = (text: string): Cron | undefined => {
  const parts = text.trim().split(/\s+/);
  if (parts.length !== 5 || text.length > 200) return undefined;
  const [minute, hour, day, month, weekdayRaw] = [field(parts[0]!, 0, 59), field(parts[1]!, 0, 23), field(parts[2]!, 1, 31), field(parts[3]!, 1, 12, monthNames, 1), field(parts[4]!, 0, 7, dayNames)];
  if (minute === undefined || hour === undefined || day === undefined || month === undefined || weekdayRaw === undefined) return undefined;
  const weekday = { values: [...new Set(weekdayRaw.values.map((value) => value % 7))].sort((a, b) => a - b), any: weekdayRaw.any };
  return { minute, hour, day, month, weekday };
};

/** The wall clock of a moment in a zone, as if that wall clock were UTC. */
const wall = (at: number, zone: string): number => {
  const format = formats.get(zone) ?? new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
  formats.set(zone, format);
  const parts = Object.fromEntries(format.formatToParts(at).map((part) => [part.type, Number(part.value)]));
  return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!);
};

/** The first moment after `from` that the cron names in its zone. A wall time a clock change skips does not run. */
export const nextCron = (cron: Cron, zone: string, from: number): number | undefined => {
  const start = new Date(wall(from, zone));
  const dayMatches = (date: Date): boolean => {
    const byDay = cron.day.values.includes(date.getUTCDate());
    const byWeekday = cron.weekday.values.includes(date.getUTCDay());
    return cron.day.any ? byWeekday : cron.weekday.any ? byDay : byDay || byWeekday;
  };
  for (let offset = 0; offset <= 366 * 5; offset += 1) {
    const date = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate() + offset));
    if (!cron.month.values.includes(date.getUTCMonth() + 1) || !dayMatches(date)) continue;
    for (const hour of cron.hour.values) for (const minute of cron.minute.values) {
      const local = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), hour, minute);
      const guess = local - (wall(local, zone) - local);
      const at = local - (wall(guess, zone) - guess);
      if (at > from && wall(at, zone) === local) return at;
    }
  }
  return undefined;
};

const list = (values: readonly number[], words: (value: number) => string): string => {
  const runs: string[] = [];
  for (let index = 0; index < values.length;) {
    let end = index;
    while (end + 1 < values.length && values[end + 1] === values[end]! + 1) end += 1;
    runs.push(end - index >= 2 ? `${words(values[index]!)} to ${words(values[end]!)}` : values.slice(index, end + 1).map(words).join(", "));
    index = end + 1;
  }
  return runs.join(", ").replace(/, ([^,]*)$/, " and $1");
};
const pad = (value: number): string => String(value).padStart(2, "0");
const everyStep = (values: readonly number[], high: number): number | undefined => {
  const step = values.length > 1 ? values[1]! - values[0]! : 0;
  return step > 1 && values[0] === 0 && values.every((value, index) => value === index * step) && values.at(-1)! + step > high ? step : undefined;
};

/** A cron in plain words for the person, such as "At 09:30, Monday to Friday, Europe/London time". */
export const cronWords = (cron: Cron, zone: string): string => {
  const { minute, hour } = cron;
  const minuteStep = everyStep(minute.values, 59);
  const time = hour.any && minute.any ? "Every minute"
    : hour.any && minuteStep !== undefined ? `Every ${minuteStep} minutes`
    : hour.any ? `At minute ${list(minute.values, String)} of every hour`
    : minute.values.length * hour.values.length <= 6 ? `At ${hour.values.flatMap((h) => minute.values.map((m) => `${pad(h)}:${pad(m)}`)).join(", ").replace(/, ([^,]*)$/, " and $1")}`
    : `At minute ${list(minute.values, String)} of ${list(hour.values, (value) => `${pad(value)}:00`)}`;
  const days = cron.day.any && cron.weekday.any ? "every day"
    : cron.day.any ? list(cron.weekday.values, (value) => dayWords[value]!)
    : cron.weekday.any ? `on day ${list(cron.day.values, String)} of the month`
    : `on day ${list(cron.day.values, String)} of the month or on ${list(cron.weekday.values, (value) => dayWords[value]!)}`;
  const months = cron.month.any ? "" : `, in ${list(cron.month.values, (value) => monthWords[value - 1]!)}`;
  return `${time}, ${days}${months}, ${zone} time`;
};
