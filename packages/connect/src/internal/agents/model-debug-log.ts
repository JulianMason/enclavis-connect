/* The owner's raw request log for one model connection. It is off unless the owner turns it on, and
   then only until the time they gave. It keeps the request as Connect sent it upstream and the answer
   as it came back, with credentials and secret shapes taken out, on this Mac only, apart from the
   ledger, and within a fixed size: the oldest records go first, and none outlive a day. */
import type { DatabaseSync } from "node:sqlite";
import type { ModelConnectionRow } from "../persistence/model-connection-store.js";
import { redactValues } from "../upstream/credential-egress.js";
import { redactSecrets } from "./memory-redact.js";

export interface ModelDebugRecordV1 {
  readonly at: string;
  readonly method: string;
  readonly url: string;
  readonly requestHeaders: Readonly<Record<string, string>>;
  readonly requestBody: string;
  readonly requestBytes: number;
  readonly status?: number;
  readonly responseHeaders?: Readonly<Record<string, string>>;
  readonly responseBody?: string;
  readonly responseBytes?: number;
  readonly failure?: string;
}
export interface ModelDebugLogV1 { readonly schema: "ModelDebugLogV1"; readonly connectionId: string; readonly onUntil?: string; readonly records: readonly ModelDebugRecordV1[] }

/** What one call sent and got back, gathered while it runs. */
export interface DebugTrace {
  readonly secrets: string[];
  readonly hidden: ReadonlySet<string>;
  request?: { readonly method: string; readonly url: string; readonly headers: Readonly<Record<string, string>>; readonly body: string };
  status?: number;
  headers?: Readonly<Record<string, string>>;
  body?: string;
  readonly chunks: Buffer[];
  streamed: number;
}

export const longestDebugMinutes = 1440;
const bodyChars = 65_536;
const keptBytes = 8 * 1024 * 1024;
const keptMs = 24 * 60 * 60 * 1000;
const secretName = /auth|key|token|secret|cookie|session|account|signature|password/i;
const shown = "[secret]";

/** When the log for this connection runs until, if it is on now. */
export const debugLogOnUntil = (db: DatabaseSync, connectionId: string, at: string): string | undefined => {
  const row = db.prepare("SELECT until FROM model_debug_windows WHERE connection_id = ? AND until > ?").get(connectionId, at);
  return row === undefined ? undefined : String(row.until);
};

/** Turns the log on until the given time, or off. False when there is no such model connection. */
export const setDebugLog = (db: DatabaseSync, connectionId: string, until: string | undefined): boolean => {
  if (db.prepare("SELECT 1 FROM model_connections WHERE connection_id = ?").get(connectionId) === undefined) return false;
  if (until === undefined) db.prepare("DELETE FROM model_debug_windows WHERE connection_id = ?").run(connectionId);
  else db.prepare("INSERT INTO model_debug_windows (connection_id, until) VALUES (?, ?) ON CONFLICT (connection_id) DO UPDATE SET until = excluded.until").run(connectionId, until);
  return true;
};

export const readDebugLog = (db: DatabaseSync, connectionId: string, at: string): ModelDebugLogV1 => {
  db.prepare("DELETE FROM model_debug_records WHERE at < ?").run(new Date(Date.parse(at) - keptMs).toISOString());
  const until = debugLogOnUntil(db, connectionId, at);
  const rows = db.prepare("SELECT record FROM model_debug_records WHERE connection_id = ? ORDER BY record_id DESC").all(connectionId);
  return { schema: "ModelDebugLogV1", connectionId, ...(until === undefined ? {} : { onUntil: until }), records: rows.map((row) => JSON.parse(String(row.record)) as ModelDebugRecordV1) };
};

/** A trace for this call when the owner has the log on, else undefined. */
export const debugTrace = (db: DatabaseSync, connection: ModelConnectionRow): DebugTrace | undefined => {
  if (debugLogOnUntil(db, connection.connectionId, new Date().toISOString()) === undefined) return undefined;
  const ruled = connection.rules?.headers ?? {};
  return { secrets: Object.values(ruled).filter((value): value is string => typeof value === "string"), hidden: new Set(Object.keys(ruled)), chunks: [], streamed: 0 };
};

/** Keeps the opening part of a streamed answer; the rest is counted, not kept. */
export const traceChunk = (trace: DebugTrace, bytes: Buffer): void => {
  if (trace.streamed < bodyChars * 2) trace.chunks.push(bytes);
  trace.streamed += bytes.length;
};

/** Cleaned before the final cut, so no part of a secret is left standing at the edge. */
const clean = (trace: DebugTrace, text: string): string =>
  redactSecrets(redactValues(text.slice(0, bodyChars * 2),trace.secrets.filter((value) => value.length > 0).map((value) => ({ value, replacement: shown })))).slice(0, bodyChars);
const cleanHeaders = (trace: DebugTrace, headers: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, trace.hidden.has(name.toLowerCase()) || secretName.test(name) ? shown : clean(trace, value)]));
const cleanUrl = (trace: DebugTrace, address: string): string => {
  const url = new URL(address);
  url.username = ""; url.password = "";
  for (const name of [...url.searchParams.keys()]) if (secretName.test(name) || name === "key") url.searchParams.set(name, shown);
  return clean(trace, url.toString());
};

/** Writes the call's record, cleaned and bounded. A record is a side note, so writing one never fails the call. */
export const keepDebugRecord = (db: DatabaseSync, connectionId: string, trace: DebugTrace, failure?: unknown): void => {
  const request = trace.request;
  if (request === undefined) return;
  try {
    const answered = trace.chunks.length > 0 ? Buffer.concat(trace.chunks).toString("utf8") : trace.body;
    const record: ModelDebugRecordV1 = {
      at: new Date().toISOString(),
      method: request.method,
      url: cleanUrl(trace, request.url),
      requestHeaders: cleanHeaders(trace, request.headers),
      requestBody: clean(trace, request.body),
      requestBytes: Buffer.byteLength(request.body),
      ...(trace.status === undefined ? {} : { status: trace.status }),
      ...(trace.headers === undefined ? {} : { responseHeaders: cleanHeaders(trace, trace.headers) }),
      ...(answered === undefined ? {} : { responseBody: clean(trace, answered), responseBytes: trace.streamed > 0 ? trace.streamed : Buffer.byteLength(answered) }),
      ...(failure === undefined ? {} : { failure: clean(trace, failure instanceof Error ? failure.message : "The call failed.") }),
    };
    const text = JSON.stringify(record);
    db.prepare("INSERT INTO model_debug_records (connection_id, at, bytes, record) VALUES (?, ?, ?, ?)").run(connectionId, record.at, Buffer.byteLength(text), text);
    db.prepare("DELETE FROM model_debug_records WHERE at < ? OR record_id IN (SELECT record_id FROM (SELECT record_id, SUM(bytes) OVER (ORDER BY record_id DESC) AS total FROM model_debug_records) WHERE total > ?)")
      .run(new Date(Date.now() - keptMs).toISOString(), keptBytes);
  } catch (error) {
    console.error(JSON.stringify({ event: "model_debug_record_failed", reason: error instanceof Error ? error.name : "unknown" }));
  }
};
