import { count, money, tokens } from "../../data/say";
import { ESTIMATED } from "./words";

/* The share card painter. It takes only numbers and draws every word itself, so no
   connection, account, folder, prompt, tool or id can reach a card: there is no field to carry one. */
export type CardKind = "plan" | "month" | "streak";
export type CardTheme = "light" | "dark";
export interface CardFigures {
  /** The period the card covers, as epoch milliseconds from its first instant to just past its last. */
  readonly from: number;
  readonly to: number;
  /** Input and output tokens, apart, as they are priced apart. Input counts every prompt token, cached or not. */
  readonly input: number;
  readonly output: number;
  readonly calls: number;
  readonly spent: number;
  readonly estimated: number;
  /** Plan use at API prices, and the plan fee for the same days when the person named one. */
  readonly apiValue: number;
  readonly planFee?: number;
  readonly planInput: number;
  readonly planOutput: number;
  readonly activeDays: number;
  /** Tokens a day across the period, oldest first. */
  readonly days: readonly number[];
  /** The last year a day at a time from a Monday, each 0 for no calls up to 4 for the busiest. */
  readonly year: readonly number[];
  readonly current: number;
  readonly longest: number;
  readonly yearInput: number;
  readonly yearOutput: number;
  readonly yearSpent: number;
  readonly yearEstimated: number;
}
export const CARD_WIDTH = 1200;
export const CARD_HEIGHT = 675;
export const CARD_NAMES: Record<CardKind, string> = { plan: "Plan value", month: "My month in Connect", streak: "Streak" };
export const REPO = "github.com/JulianMason/enclavis-connect";

const PALETTE = {
  light: { bg: "#f2f2ef", panel: "#ffffff", ink: "#101110", ink2: "#4b504b", ink3: "#5e635e", line: "rgba(16,17,16,0.1)", accent: "#14713f" },
  dark: { bg: "#0a0b0a", panel: "#171917", ink: "#eaeee9", ink2: "#a0a6a0", ink3: "#888e88", line: "rgba(234,238,233,0.12)", accent: "#74d9a0" },
} as const;
type Palette = (typeof PALETTE)[CardTheme];
const FACE = '-apple-system, BlinkMacSystemFont, "SF Pro Text", ui-sans-serif, system-ui, sans-serif';
const MARK = "M12 2.4 L20.6 6.7 V17.3 L12 21.6 L3.4 17.3 V6.7 Z";
const PAD = 72;
const font = (size: number, weight = 400): string => `${weight} ${size}px ${FACE}`;
const mix = (hex: string, over: string, part: number): string => {
  const rgb = (value: string) => [1, 3, 5].map((at) => parseInt(value.slice(at, at + 2), 16));
  const [a, b] = [rgb(hex), rgb(over)];
  return `rgb(${a.map((channel, index) => Math.round(channel * part + b[index]! * (1 - part))).join(",")})`;
};
const dates = (from: number, to: number): string => {
  const last = new Date(to - 1);
  const say = (at: Date, year: boolean) => at.toLocaleDateString("en-GB", { day: "numeric", month: "short", ...(year ? { year: "numeric" } : {}) });
  return `${say(new Date(from), new Date(from).getFullYear() !== last.getFullYear())} to ${say(last, true)}`;
};

function text(ctx: CanvasRenderingContext2D, said: string, x: number, y: number, size: number, color: string, weight = 400, align: CanvasTextAlign = "left"): number {
  ctx.font = font(size, weight);
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.fillText(said, x, y);
  return ctx.measureText(said).width;
}

/** The dashed pill every estimate wears, as on the screen. */
function estimate(ctx: CanvasRenderingContext2D, x: number, y: number, tone: Palette): void {
  ctx.font = font(19);
  const width = ctx.measureText(ESTIMATED).width + 28;
  ctx.setLineDash([5, 4]);
  ctx.strokeStyle = tone.ink3;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.roundRect(x, y - 24, width, 34, 17);
  ctx.stroke();
  ctx.setLineDash([]);
  text(ctx, ESTIMATED, x + 14, y, 19, tone.ink2);
}

/** A figure with its name under it, side by side along one line. */
function figures(ctx: CanvasRenderingContext2D, items: readonly (readonly [string, string])[], y: number, tone: Palette): void {
  let x = PAD;
  for (const [value, name] of items) {
    const wide = text(ctx, value, x, y, 40, tone.ink, 300);
    text(ctx, name, x, y + 32, 19, tone.ink3);
    ctx.font = font(19);
    x += Math.max(wide, ctx.measureText(name).width) + 64;
  }
}

function frame(ctx: CanvasRenderingContext2D, kind: CardKind, period: string, tone: Palette): void {
  ctx.fillStyle = tone.bg;
  ctx.fillRect(0, 0, CARD_WIDTH, CARD_HEIGHT);
  ctx.save();
  ctx.translate(PAD, PAD - 30);
  ctx.scale(1.5, 1.5);
  ctx.strokeStyle = tone.ink;
  ctx.lineWidth = 1.6;
  ctx.lineJoin = "round";
  ctx.stroke(new Path2D(MARK));
  ctx.beginPath(); ctx.arc(12, 12, 2.9, 0, Math.PI * 2); ctx.stroke();
  ctx.fillStyle = tone.ink;
  ctx.beginPath(); ctx.arc(12, 12, 1.2, 0, Math.PI * 2); ctx.fill();
  ctx.restore();
  text(ctx, CARD_NAMES[kind], PAD + 50, PAD, 24, tone.ink, 500);
  text(ctx, period, CARD_WIDTH - PAD, PAD, 22, tone.ink3, 400, "right");
  ctx.fillStyle = tone.line;
  ctx.fillRect(PAD, CARD_HEIGHT - PAD - 34, CARD_WIDTH - PAD * 2, 1);
  text(ctx, "Made with Enclavis Connect", PAD, CARD_HEIGHT - PAD + 4, 20, tone.ink2, 500);
  text(ctx, REPO, CARD_WIDTH - PAD, CARD_HEIGHT - PAD + 4, 20, tone.ink3, 400, "right");
}

/** Input and output said apart, never summed into one blended count. */
export const inOut = (input: number, output: number): string => `${tokens(input)} in · ${tokens(output)} out`;
const spend = (spent: number, estimated: number): string => [spent ? `${money(spent)} spent` : "", estimated ? `${money(estimated)} estimated` : ""].filter(Boolean).join(" and ") || "No spend";

/** The period's days stand at the right as rounded columns, the tallest the busiest day, as on the screen. */
function columns(ctx: CanvasRenderingContext2D, days: readonly number[], tone: Palette): void {
  const left = 660;
  const right = CARD_WIDTH - PAD;
  const base = 520;
  const high = 300;
  const top = Math.max(...days, 1);
  const step = (right - left) / Math.max(days.length, 1);
  days.forEach((day, index) => {
    const height = day ? Math.max(10, day / top * high) : 6;
    ctx.fillStyle = day ? tone.accent : mix(tone.accent, tone.bg, 0.18);
    ctx.beginPath();
    ctx.roundRect(left + index * step + step * 0.16, base - height, step * 0.68, height, Math.min(6, step * 0.34));
    ctx.fill();
  });
}

function planCard(ctx: CanvasRenderingContext2D, card: CardFigures, tone: Palette): void {
  text(ctx, "API value of my plan use", PAD, 196, 26, tone.ink2);
  text(ctx, money(card.apiValue), PAD - 6, 330, 148, tone.accent, 300);
  const times: readonly (readonly [string, string])[] = card.planFee ? [[`${(card.apiValue / card.planFee).toLocaleString("en-GB", { maximumFractionDigits: 1 })}×`, `the ${money(card.planFee)} plan fee`]] : [];
  figures(ctx, [...times, [inOut(card.planInput, card.planOutput), "plan tokens"]], 432, tone);
  estimate(ctx, PAD, 532, tone);
  columns(ctx, card.days, tone);
}

function monthCard(ctx: CanvasRenderingContext2D, card: CardFigures, tone: Palette): void {
  text(ctx, "Tokens through Connect", PAD, 196, 26, tone.ink2);
  /* The two counts share the big line, set as large as fits the left half. */
  const said = inOut(card.input, card.output);
  ctx.font = font(100, 300);
  text(ctx, said, PAD - 4, 310, Math.min(100, Math.floor(100 * 540 / ctx.measureText(said).width)), tone.accent, 300);
  figures(ctx, [[card.calls.toLocaleString("en-GB"), card.calls === 1 ? "call" : "calls"], [String(card.activeDays), card.activeDays === 1 ? "active day" : "active days"]], 400, tone);
  text(ctx, spend(card.spent, card.estimated), PAD, 506, 26, tone.ink);
  if (card.estimated) estimate(ctx, PAD, 556, tone);
  columns(ctx, card.days, tone);
}

function streakCard(ctx: CanvasRenderingContext2D, card: CardFigures, tone: Palette): void {
  text(ctx, "Days in a row with Connect", PAD, 196, 26, tone.ink2);
  const wide = text(ctx, String(card.current), PAD - 6, 330, 148, tone.accent, 300);
  text(ctx, card.current === 1 ? "day" : "days", PAD + wide + 14, 330, 40, tone.ink, 300);
  figures(ctx, [[count(card.longest, "day"), "longest run"]], 396, tone);
  /* The year's tokens take a line of their own, so the left half stays clear of the weeks. */
  text(ctx, `${inOut(card.yearInput, card.yearOutput)} tokens this year`, PAD, 478, 26, tone.ink);
  text(ctx, spend(card.yearSpent, card.yearEstimated), PAD, 514, 26, tone.ink);
  if (card.yearEstimated) estimate(ctx, PAD, 556, tone);
  /* The year as a map of weeks, a column a week from Monday, like the screen, set in the middle of the right half. */
  const cell = 10;
  const gap = 2;
  const left = CARD_WIDTH - PAD - 52 * (cell + gap) + gap;
  const top = 316;
  text(ctx, "The last 52 weeks", left, top - 18, 19, tone.ink3);
  const levels = [0.1, 0.32, 0.55, 0.78, 1];
  card.year.forEach((level, index) => {
    ctx.fillStyle = mix(tone.accent, tone.bg, levels[Math.min(Math.max(level, 0), 4)]!);
    ctx.beginPath();
    ctx.roundRect(left + Math.floor(index / 7) * (cell + gap), top + (index % 7) * (cell + gap), cell, cell, 2);
    ctx.fill();
  });
}

/** Paints one card onto a 1200 by 675 canvas. */
export function paintCard(canvas: HTMLCanvasElement, kind: CardKind, theme: CardTheme, card: CardFigures): void {
  canvas.width = CARD_WIDTH;
  canvas.height = CARD_HEIGHT;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const tone = PALETTE[theme];
  ctx.textBaseline = "alphabetic";
  frame(ctx, kind, dates(card.from, card.to), tone);
  if (kind === "plan") planCard(ctx, card, tone);
  else if (kind === "month") monthCard(ctx, card, tone);
  else streakCard(ctx, card, tone);
}
