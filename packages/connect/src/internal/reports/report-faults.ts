import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { isSea } from "node:sea";
import { connectEnvironment, defaultDataDirectory } from "../lifecycle/connect-environment.js";
import { appFrames, redactText } from "./report-redact.js";

/** What made a report. Each one comes through noteFault. */
export type ReportTriggerV1 = "crash" | "startup" | "health" | "migration" | "update" | "harness" | "route_shape" | "feedback" | "by_hand";

/** One fault, already scrubbed of anything that reads as private. Known secrets are checked again where the store can read them. */
export interface FaultV1 {
  readonly trigger: ReportTriggerV1;
  readonly component: string;
  readonly errorClass: string;
  readonly message: string;
  readonly frames: readonly string[];
  readonly reproduce: readonly string[];
  /** For a route failure: the dialects and the answer's shape, with each string as its length. */
  readonly route?: { readonly provider: string; readonly askedIn: string; readonly upstream: string; readonly answeredIn: string; readonly shape: unknown };
  /** Extra text that is part of the fingerprint, for reports with no stack: the owner's own words, or a feedback note's id. */
  readonly key?: string;
  readonly at: string;
}

/** The reports clock. A scratch build may move it through ENCLAVIS_CONNECT_SCRATCH_REPORTS_CLOCK_MS; a shipped one never. */
export const reportsNow = (): number => Date.now() + (isSea() ? 0 : Number(process.env.ENCLAVIS_CONNECT_SCRATCH_REPORTS_CLOCK_MS ?? 0) || 0);

const spoolPath = (): string => join(connectEnvironment.dataDirectory() ?? defaultDataDirectory(), "runtime", "reports-spool.jsonl");
let sink: ((fault: FaultV1) => void) | undefined;
const noted = new WeakSet<object>();

/** Where faults go while the store is open; with none, they wait in a spool file for the next start. */
export const setFaultSink = (next: ((fault: FaultV1) => void) | undefined): void => { sink = next; };

const spool = (fault: FaultV1): void => {
  try {
    mkdirSync(join(spoolPath(), ".."), { recursive: true, mode: 0o700 });
    appendFileSync(spoolPath(), `${JSON.stringify(fault)}\n`, { mode: 0o600 });
  } catch { /* a report is never worth a second failure */ }
};

/** The faults left by a crash or a failed start, taken once. */
export const takeSpooledFaults = (): readonly FaultV1[] => {
  const taken = `${spoolPath()}.taking`;
  try { renameSync(spoolPath(), taken); } catch { return []; }
  try { return readFileSync(taken, "utf8").split("\n").flatMap((line) => { try { return line === "" ? [] : [JSON.parse(line) as FaultV1]; } catch { return []; } }); }
  finally { rmSync(taken, { force: true }); }
};

const faultOf = (trigger: ReportTriggerV1, component: string, error: unknown, extra: Partial<Pick<FaultV1, "reproduce" | "route" | "key">>): FaultV1 => {
  const thrown = error instanceof Error ? error : undefined;
  const errorClass = (thrown?.name ?? (typeof error === "string" ? "Message" : typeof error)).replace(/[^\w.:-]/g, "").slice(0, 120) || "Error";
  return {
    trigger, component, errorClass,
    message: redactText(thrown?.message ?? String(error)).slice(0, 600),
    frames: appFrames(thrown?.stack),
    reproduce: (extra.reproduce ?? []).map((step) => redactText(step).slice(0, 300)),
    ...(extra.route === undefined ? {} : { route: extra.route }),
    ...(extra.key === undefined ? {} : { key: extra.key }),
    at: new Date(reportsNow()).toISOString(),
  };
};

/** Notes a fault Connect found in itself. The same error object is noted once, however many seams it passes. */
export const noteFault = (trigger: ReportTriggerV1, component: string, error: unknown, extra: Partial<Pick<FaultV1, "reproduce" | "route" | "key">> = {}): void => {
  try {
    if (typeof error === "object" && error !== null) { if (noted.has(error)) return; noted.add(error); }
    const fault = faultOf(trigger, component, error, extra);
    if (sink === undefined) spool(fault); else sink(fault);
  } catch { /* a report is never worth a second failure */ }
};

/**
 * A crash is written down before the process ends, ahead of the daemon's own
 * handler that exits, and becomes a report at the next start.
 */
let watching = false;
export const watchForCrashes = (): void => {
  if (watching) return;
  watching = true;
  process.prependListener("uncaughtException", (error) => {
    try {
      if (typeof error === "object" && error !== null) { if (noted.has(error)) return; noted.add(error); }
      spool(faultOf("crash", "daemon", error, {}));
    } catch { /* the daemon's own handler still runs */ }
  });
};

/* Shape failures on a route are reported when they repeat within an hour, never on the first one. */
const shapeSeen = new Map<string, number>();
const shapeOf = (value: unknown, depth = 0): unknown => {
  if (typeof value === "string") return value.length;
  if (typeof value !== "object" || value === null) return value === null ? null : typeof value;
  if (depth > 6) return "[deeper]";
  if (Array.isArray(value)) return value.slice(0, 8).map((item) => shapeOf(item, depth + 1));
  return Object.fromEntries(Object.entries(value).slice(0, 40).map(([key, item]) => [/^[A-Za-z_][A-Za-z0-9_]{0,40}$/.test(key) ? key : `[key ${key.length}]`, shapeOf(item, depth + 1)]));
};

/** The answer's shape: each string becomes its length, and a body that is not JSON becomes its length alone. */
export const bodyShape = (body: string | Buffer | undefined): unknown => {
  const text = body === undefined ? "" : body.toString();
  try { return shapeOf(JSON.parse(text)); } catch { return { notJson: text.length }; }
};

/** A 2xx answer Connect could not read on a route between two dialects. Outages, 401 and 429 never come here. */
export const noteAnswerShape = (route: { readonly provider: string; readonly askedIn: string; readonly upstream: string; readonly answeredIn: string }, body: string | Buffer | undefined): void => {
  const key = `${route.provider} ${route.askedIn} ${route.upstream} ${route.answeredIn}`;
  const now = reportsNow();
  const last = shapeSeen.get(key);
  shapeSeen.set(key, now);
  if (last === undefined || now - last > 60 * 60_000) return;
  const error = new Error(`The ${route.provider} answer could not be read as ${route.upstream} for a ${route.askedIn} ask, twice within an hour.`);
  error.name = "UnreadableAnswer";
  noteFault("route_shape", `model_route:${route.provider}`, error, {
    route: { ...route, shape: bodyShape(body) },
    reproduce: [`Connect a ${route.provider} model connection.`, `Ask it through the ${route.askedIn} door so Connect carries it as ${route.upstream}.`, "The upstream answers 2xx with the shape in route.shape."],
    key: `${route.askedIn}>${route.upstream}>${route.answeredIn}`,
  });
};
