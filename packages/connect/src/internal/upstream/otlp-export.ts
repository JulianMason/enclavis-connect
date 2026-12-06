import { createHash } from "node:crypto";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { BackgroundClock } from "../background-clock.js";
import { credentialLocator, type CredentialStore } from "../credentials/os-credential-store.js";
import { connectVersion } from "../host/runtime-identity.js";
import { dataDirectory } from "../persistence/owner-database.js";
import { writePrivateFile } from "../persistence/private-file.js";
import { forgetCall, traceCalls, tracedCalls, type CallMarks, type UpstreamMark } from "./call-trace.js";
import { OutboundTransportError, sendOutbound } from "./http-request.js";
import { connectEnvironment } from "../lifecycle/connect-environment.js";

/**
 * Sends traces and logs to the person's own OpenTelemetry collector, as OTLP
 * over HTTP with JSON. The address is set in the Connect window, or read from
 * OTEL_EXPORTER_OTLP_ENDPOINT and OTEL_EXPORTER_OTLP_HEADERS; the window wins.
 * Spans are read back from the invocation ledger when a call settles, with the
 * moments it does not keep noted by call-trace. Logs are the daemon's own
 * stderr lines. Nothing here can hold up or fail a call: the queues are
 * bounded, the oldest goes first, and a collector that does not answer earns
 * one quiet line.
 */
export interface TelemetrySettingV1 { readonly endpoint: string; readonly headers?: string }
export interface TelemetryStatusV1 { readonly schema: "TelemetryStatusV1"; readonly source: "setting" | "environment" | "none"; readonly endpoint?: string; readonly headersSaved: boolean }

const LIMIT = 512;
const TRY_MS = 5_000;
const headersLocator = credentialLocator("otlp-export", "telemetry_headers", 0);
const settingPath = (): string => join(dataDirectory(), "telemetry.json");

/** An http or https address with no sign in, query or fragment. */
export const parseTelemetryEndpoint = (value: unknown): string | undefined => {
  if (typeof value !== "string" || value.length > 2048) return undefined;
  let address: URL;
  try { address = new URL(value.trim()); } catch { return undefined; }
  if ((address.protocol !== "http:" && address.protocol !== "https:") || address.username !== "" || address.password !== "" || address.search !== "" || address.hash !== "") return undefined;
  return address.href.replace(/\/+$/, "");
};
/** `name=value,name=value`, each part URL-encoded as the OpenTelemetry variable has it. */
export const parseTelemetryHeaders = (value: string): Readonly<Record<string, string>> | undefined => {
  const headers: Record<string, string> = {};
  for (const part of value.split(",").map((item) => item.trim()).filter(Boolean)) {
    const at = part.indexOf("=");
    if (at < 1) return undefined;
    let name: string; let text: string;
    try { name = decodeURIComponent(part.slice(0, at).trim()); text = decodeURIComponent(part.slice(at + 1).trim()); } catch { return undefined; }
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || /[\r\n\0]/.test(text)) return undefined;
    headers[name.toLowerCase()] = text;
  }
  return headers;
};

let saved: string | undefined;
let savedHeaders: Readonly<Record<string, string>> | undefined;
let headersSaved = false;
let credentialStore: CredentialStore | undefined;

const environment = (): { endpoint: string; headers: Readonly<Record<string, string>> } | undefined => {
  const endpoint = parseTelemetryEndpoint(connectEnvironment.telemetryEndpoint() ?? "");
  return endpoint === undefined ? undefined : { endpoint, headers: parseTelemetryHeaders(connectEnvironment.telemetryHeaders() ?? "") ?? {} };
};
const target = (): { endpoint: string; headers: Readonly<Record<string, string>> } | undefined => saved !== undefined ? { endpoint: saved, headers: savedHeaders ?? {} } : environment();

export const telemetryStatus = (): TelemetryStatusV1 => {
  const now = target();
  return { schema: "TelemetryStatusV1", source: saved !== undefined ? "setting" : now !== undefined ? "environment" : "none", ...(now === undefined ? {} : { endpoint: now.endpoint }), headersSaved: saved !== undefined ? headersSaved : Object.keys(now?.headers ?? {}).length > 0 };
};

/** Saves or clears the window's address. Headers go to the keychain; leaving them out keeps the saved ones for the same site only. */
export const setTelemetrySetting = async (value: TelemetrySettingV1 | undefined): Promise<TelemetryStatusV1> => {
  if (credentialStore === undefined) throw new Error("telemetry export has not started");
  if (value === undefined) {
    if (existsSync(settingPath())) unlinkSync(settingPath());
    await credentialStore.remove(headersLocator);
    saved = undefined; savedHeaders = undefined; headersSaved = false;
  } else {
    const endpoint = parseTelemetryEndpoint(value.endpoint);
    const headers = value.headers === undefined ? undefined : parseTelemetryHeaders(value.headers);
    if (endpoint === undefined) throw new Error("Use an http or https address with no query.");
    if (value.headers !== undefined && headers === undefined) throw new Error("Write headers as name=value, separated by commas.");
    writePrivateFile(dataDirectory(), "telemetry.json", `${JSON.stringify({ endpoint })}\n`, 0o600);
    if (headers !== undefined) {
      if (Object.keys(headers).length === 0) await credentialStore.remove(headersLocator); else await credentialStore.put(headersLocator, value.headers!.trim());
      savedHeaders = headers; headersSaved = Object.keys(headers).length > 0;
    } else if (saved === undefined || new URL(saved).origin !== new URL(endpoint).origin) {
      // Saved headers often carry a key for the old collector, so a new site never receives them unasked.
      await credentialStore.remove(headersLocator);
      savedHeaders = undefined; headersSaved = false;
    }
    saved = endpoint;
  }
  traceCalls(target() !== undefined);
  return telemetryStatus();
};

const nano = (ms: number): string => `${Math.round(ms)}000000`;
const hex = (text: string, length: number): string => createHash("sha256").update(text).digest("hex").slice(0, length);
type Value = string | number | boolean;
const attributes = (values: Readonly<Record<string, Value | undefined>>) => Object.entries(values).flatMap(([key, value]) => value === undefined ? [] : [{ key, value: typeof value === "string" ? { stringValue: value } : typeof value === "boolean" ? { boolValue: value } : Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value } }]);
const resource = { attributes: attributes({ "service.name": "enclavis-connect", "service.version": connectVersion() }) };
const scope = { name: "enclavis-connect" };

const SECRETISH = /secret|token|authori[sz]ation|password|passphrase|cookie|credential|header|body|input|output|result|argument|prompt|private|^key$|api_?key/i;
/** Keeps a line's shape and drops what could be private: emails, URL queries, bearer values and anything that reads as a token. */
export const scrubText = (text: string): string => text
  .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "[email]")
  .replace(/(https?:\/\/[^\s?#"']+)[?#][^\s"']*/gi, "$1")
  .replace(/\b(bearer|basic|token)\s+[^\s"',]+/gi, "$1 [redacted]")
  .replace(/[A-Za-z0-9_\-+/=.~]{32,}/g, (run) => /\d/.test(run) && /[A-Za-z]/.test(run) ? "[redacted]" : run)
  .slice(0, 1000);
const statusClass = (mark: UpstreamMark | undefined): string | undefined => mark === undefined ? undefined : mark.status !== undefined ? `${Math.floor(mark.status / 100)}xx` : mark.code !== undefined ? "transport_error" : undefined;

type Row = { invocation_id: string; parent_invocation_id: string | null; resource_address: string; lifecycle_state: string; created_at: string; updated_at: string; upstream_ms: number | null; failure_reason: string | null; effect_reason: string | null; model_attempt_format: string; model_attempts_json: string; selected_connection_id: string | null; selected_upstream_model_id: string | null };
type Attempt = { admittedAt?: string; settledAt?: string; providerStatus?: number };

/** The spans of one settled call, read from its ledger row and its noted moments. */
const spansOf = (database: DatabaseSync, row: Row, marks: CallMarks): object[] | undefined => {
  let address: { schema?: unknown; connectionId?: unknown; operationKey?: unknown } = {};
  try { address = JSON.parse(row.resource_address) as typeof address; } catch { /* a model row may hold no address */ }
  if (address.schema === "ConductorCallbackAddressV1") return undefined;
  const model = row.model_attempt_format === "lease_v1";
  const code = address.schema === "ConductorAddressV1";
  const connectionId = model ? row.selected_connection_id : typeof address.connectionId === "string" ? address.connectionId : null;
  const connection = connectionId === null ? undefined : (model
    ? database.prepare("SELECT label, provider AS protocol FROM model_connections WHERE connection_id = ?").get(connectionId)
    : database.prepare("SELECT label, protocol FROM tool_connections WHERE connection_id = ?").get(connectionId)) as { label: string; protocol: string } | undefined;
  let attempts: Attempt[] = [];
  try { attempts = model ? JSON.parse(row.model_attempts_json) as Attempt[] : []; } catch { attempts = []; }
  const start = Date.parse(row.created_at);
  const end = Math.max(Date.parse(row.updated_at), start);
  const traceId = hex(row.parent_invocation_id ?? row.invocation_id, 32);
  const rootId = hex(`${row.invocation_id}:root`, 16);
  const dispatched = marks.dispatchedMs ?? (attempts[0]?.admittedAt === undefined ? undefined : Date.parse(attempts[0].admittedAt));
  const upstream: UpstreamMark[] = marks.upstream.length > 0 ? marks.upstream
    : model ? attempts.filter((item) => item.admittedAt !== undefined).map((item) => ({ startMs: Date.parse(item.admittedAt!), endMs: item.settledAt === undefined ? end : Date.parse(item.settledAt), ...(item.providerStatus === undefined ? {} : { status: item.providerStatus }) }))
    : dispatched !== undefined && row.upstream_ms !== null ? [{ startMs: dispatched, endMs: dispatched + row.upstream_ms }] : [];
  const last = upstream.at(-1);
  const failedMark = [...upstream].reverse().find((item) => item.code !== undefined);
  const failed = row.lifecycle_state !== "succeeded";
  const span = (name: string, from: number, to: number, values: Readonly<Record<string, Value | undefined>> = {}, kind = 1, parent: string | null = rootId, id = hex(`${row.invocation_id}:${name}:${from}`, 16)) => ({
    traceId, spanId: id, ...(parent === null ? {} : { parentSpanId: parent }), name, kind,
    startTimeUnixNano: nano(Math.min(from, to)), endTimeUnixNano: nano(to), attributes: attributes(values),
  });
  const root = span(model ? "model call" : code ? "code run" : "tool call", start, end, {
    "connect.outcome": row.lifecycle_state,
    "connect.duration_ms": end - start,
    "connect.connection": connection === undefined ? undefined : scrubText(connection.label),
    "connect.protocol": connection?.protocol,
    "connect.operation": model ? undefined : code ? "execute" : typeof address.operationKey === "string" ? address.operationKey : undefined,
    "connect.model": model ? row.selected_upstream_model_id ?? undefined : undefined,
    "connect.failure_reason": row.failure_reason ?? row.effect_reason ?? undefined,
    "connect.status_class": statusClass(last),
    "connect.transport_code": failedMark?.code,
    "connect.transport_phase": failedMark?.phase,
  }, model ? 3 : 2, row.parent_invocation_id === null ? null : hex(`${row.parent_invocation_id}:root`, 16), rootId);
  const lastEnd = Math.max(...upstream.map((item) => item.endMs ?? end), dispatched ?? start);
  return [
    { ...root, status: { code: failed ? 2 : 1 } },
    span("admit", marks.begunMs, marks.askedMs ?? dispatched ?? end),
    ...(marks.askedMs === undefined ? [] : [span("approval wait", marks.askedMs, marks.answeredMs ?? end)]),
    ...(dispatched === undefined ? [] : [span("dispatch", dispatched, end)]),
    ...upstream.map((item, index) => span(`upstream call ${index + 1}`, item.startMs, item.endMs ?? end, { "connect.status_class": statusClass(item), "connect.transport_code": item.code, "connect.transport_phase": item.phase }, 3)),
    ...(dispatched === undefined ? [] : [span("settle", lastEnd, end)]),
  ];
};

const spans: object[] = [];
const logs: object[] = [];
const keep = (queue: object[], items: readonly object[]): void => { queue.push(...items); if (queue.length > LIMIT) queue.splice(0, queue.length - LIMIT); };
let quietWrite: ((line: string) => void) | undefined;

/** One stderr line as an OTLP log record, with every field that might be private left out. */
const logOf = (line: string): object => {
  let body = scrubText(line);
  let values: Record<string, Value> = {};
  try {
    const parsed = JSON.parse(line) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) && typeof (parsed as { event?: unknown }).event === "string") {
      const fields = parsed as Record<string, unknown>;
      body = scrubText(String(fields.event));
      values = Object.fromEntries(Object.entries(fields).flatMap(([key, value]): [string, Value][] => key === "event" || SECRETISH.test(key) ? [] : typeof value === "number" || typeof value === "boolean" ? [[`connect.${key}`, value]] : typeof value === "string" ? [[`connect.${key}`, scrubText(value)]] : []));
    }
  } catch { /* a plain line stays as scrubbed text */ }
  return { timeUnixNano: nano(Date.now()), severityNumber: /fail|error|refus/i.test(body) ? 17 : 9, severityText: /fail|error|refus/i.test(body) ? "ERROR" : "INFO", body: { stringValue: body }, attributes: attributes(values) };
};

const post = async (path: "traces" | "logs", payload: object): Promise<string | undefined> => {
  const now = target();
  if (now === undefined) return "No address is set.";
  try {
    const answer = await sendOutbound({ url: `${now.endpoint}/v1/${path}`, method: "POST", headers: { ...now.headers, "content-type": "application/json" }, body: JSON.stringify(payload), timeoutMs: TRY_MS, overallTimeoutMs: TRY_MS, maximumBytes: 65_536, quiet: true });
    return answer.status >= 200 && answer.status <= 299 ? undefined : `The collector answered ${answer.status}.`;
  } catch (error) {
    return error instanceof OutboundTransportError && /timeout/.test(error.code ?? "") ? "The collector did not answer within 5 seconds." : "Connect could not reach the collector.";
  }
};

/** Sends one empty batch so the person can see the collector answers. */
export const sendTelemetryTest = async (): Promise<{ readonly sent: boolean; readonly message: string }> => {
  const refused = await post("traces", { resourceSpans: [] });
  return refused === undefined ? { sent: true, message: "The collector answered." } : { sent: false, message: refused };
};

/** Starts reading settled calls and stderr into the queues and sending them each second while an address is set. */
export const startTelemetryExport = async (clock: BackgroundClock, database: DatabaseSync, credentials: CredentialStore): Promise<void> => {
  credentialStore = credentials;
  try { saved = existsSync(settingPath()) ? parseTelemetryEndpoint((JSON.parse(readFileSync(settingPath(), "utf8")) as { endpoint?: unknown }).endpoint) : undefined; } catch { saved = undefined; }
  if (saved !== undefined) {
    const held = await credentials.read(headersLocator).catch(() => undefined);
    savedHeaders = held === undefined ? undefined : parseTelemetryHeaders(held);
    headersSaved = Object.keys(savedHeaders ?? {}).length > 0;
  }
  traceCalls(target() !== undefined);
  const write = process.stderr.write.bind(process.stderr);
  quietWrite = (line) => { write(`${line}\n`); };
  let partial = "";
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    if (target() !== undefined) {
      const lines = (partial + (typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"))).split("\n");
      partial = lines.pop()!.slice(0, 4096);
      keep(logs, lines.filter((line) => line.trim().length > 0).map(logOf));
    }
    return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
  const read = database.prepare("SELECT invocation_id, parent_invocation_id, resource_address, lifecycle_state, created_at, updated_at, upstream_ms, failure_reason, effect_reason, model_attempt_format, model_attempts_json, selected_connection_id, selected_upstream_model_id FROM invocations WHERE invocation_id = ?");
  let answering = true;
  const tick = async (): Promise<void> => {
    // A failure is written around the stderr reader, so it does not queue itself for export.
    try {
      for (const [id, marks] of [...tracedCalls()]) {
        const row = read.get(id) as Row | undefined;
        if (row !== undefined && !["succeeded", "failed", "effect_unknown"].includes(row.lifecycle_state)) continue;
        forgetCall(id);
        const made = row === undefined ? undefined : spansOf(database, row, marks);
        if (made !== undefined) keep(spans, made);
      }
      if (target() === undefined) { spans.length = 0; logs.length = 0; return; }
      for (const [path, queue] of [["traces", spans], ["logs", logs]] as const) {
        if (queue.length === 0) continue;
        const batch = queue.splice(0);
        const refused = await post(path, path === "traces" ? { resourceSpans: [{ resource, scopeSpans: [{ scope, spans: batch }] }] } : { resourceLogs: [{ resource, scopeLogs: [{ scope, logRecords: batch }] }] });
        if (refused === undefined) { answering = true; continue; }
        queue.unshift(...batch);
        keep(queue, []);
        if (answering) { answering = false; quietWrite?.(JSON.stringify({ event: "otlp_export_unreachable", message: refused })); }
        break;
      }
    } catch (error) {
      quietWrite?.(JSON.stringify({ event: "otlp_export_failed", message: error instanceof Error ? error.message.slice(0, 200) : "unknown" }));
    }
  };
  clock.every({ name: "otlp_export_failed", everyMs: 1_000, run: tick, stop: () => { process.stderr.write = write as typeof process.stderr.write; } });
};
