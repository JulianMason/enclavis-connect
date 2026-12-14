import { createHash, randomUUID } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { maximumRequestBytes, maximumStreamBytes } from "./model-endpoint-primitives.js";

/**
 * The Responses API over a websocket, as OpenAI's WebSocket mode page describes it
 * (developers.openai.com/api/docs/guides/websocket-mode, read 2026-12-05).
 *
 * Each `response.create` is one POST to this same endpoint with `stream: true`, so it passes the
 * same sign in check, policy, spend limit, ledger and usage path as any HTTP call. The socket only
 * frames events and keeps the answers it carried, so a create that names an earlier response by
 * `previous_response_id` is sent upstream as the whole conversation, the way CLIProxyAPI does.
 */

const websocketPaths = new Set(["/v1/responses", "/responses"]);
const acceptSuffix = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const laneShape = /^[A-Za-z0-9_.-]{1,256}$/;
/** OpenAI's stated limits for one socket. */
const namedLaneLimit = 32;
const inFlightLimit = 16;
const socketLifetimeMs = 60 * 60 * 1000;
/** Earlier conversations kept for `previous_response_id`, bounded by size, oldest dropped first. */
const keptBytesLimit = maximumStreamBytes;
const carriedOver = new Set(["host", "connection", "upgrade", "content-length", "transfer-encoding", "sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions", "sec-websocket-protocol", "keep-alive", "te"]);

type Wire = Record<string, unknown>;

const frame = (opcode: number, payload: Buffer): Buffer => {
  const length = payload.byteLength;
  const head = length < 126 ? Buffer.from([0x80 | opcode, length]) : length < 65536 ? Buffer.from([0x80 | opcode, 126, length >> 8, length & 255]) : Buffer.concat([Buffer.from([0x80 | opcode, 127]), (() => { const size = Buffer.alloc(8); size.writeBigUInt64BE(BigInt(length)); return size; })()]);
  return Buffer.concat([head, payload]);
};

const refuseUpgrade = (socket: Duplex, status: number, reason: string): void => {
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
};

/** Answers an upgrade at the Responses path; anything else is refused before the handshake. */
export const answerResponsesSocket = (request: IncomingMessage, socket: Duplex, head: Buffer, origin: string): void => {
  const asked = new URL(request.url ?? "/", origin);
  const key = request.headers["sec-websocket-key"];
  if (request.headers.host !== new URL(origin).host) { refuseUpgrade(socket, 400, "Bad Request"); return; }
  if (!websocketPaths.has(asked.pathname) || request.method !== "GET" || request.headers.upgrade?.toLowerCase() !== "websocket") { refuseUpgrade(socket, 404, "Not Found"); return; }
  if (request.headers["sec-websocket-version"] !== "13" || typeof key !== "string" || Buffer.from(key, "base64").byteLength !== 16) { refuseUpgrade(socket, 426, "Upgrade Required"); return; }
  const turnState = request.headers["x-codex-turn-state"];
  socket.write([
    "HTTP/1.1 101 Switching Protocols", "upgrade: websocket", "connection: Upgrade",
    `sec-websocket-accept: ${createHash("sha1").update(key + acceptSuffix).digest("base64")}`,
    ...(typeof turnState === "string" ? [`x-codex-turn-state: ${turnState}`] : []), "", "",
  ].join("\r\n"));

  const carried: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) if (typeof value === "string" && !carriedOver.has(name)) carried[name] = value;
  // Normalization below can erase previous_response_id and generate. This
  // internal POST must never authorize a new linked prompt.
  carried["x-enclavis-responses-socket"] = "1";
  const turnPath = asked.pathname + asked.search;
  const lanes = new Map<string, Promise<void>>();
  const kept = new Map<string, { readonly input: unknown[]; readonly bytes: number }>();
  let keptBytes = 0;
  const outgoing = new Set<ReturnType<typeof httpRequest>>();
  const waiting: (() => void)[] = [];
  let inFlight = 0;
  let open = true;

  const write = (opcode: number, payload: Buffer): void => { if (open && !socket.destroyed) socket.write(frame(opcode, payload)); };
  const event = (value: Wire): void => write(1, Buffer.from(JSON.stringify(value)));
  const fail = (status: number, code: string, message: string, lane: string | undefined, param?: string): void =>
    event({ type: "error", status, ...(lane === undefined ? {} : { stream_id: lane }), error: { type: "invalid_request_error", code, message, ...(param === undefined ? {} : { param }) } });
  const close = (code: number): void => {
    if (!open) return;
    const payload = Buffer.alloc(2); payload.writeUInt16BE(code);
    write(8, payload);
    open = false;
    for (const call of outgoing) call.destroy();
    socket.end();
  };
  const keep = (id: string, input: unknown[]): void => {
    const bytes = Buffer.byteLength(JSON.stringify(input));
    kept.set(id, { input, bytes }); keptBytes += bytes;
    for (const [oldest, entry] of kept) { if (keptBytes <= keptBytesLimit || oldest === id) break; kept.delete(oldest); keptBytes -= entry.bytes; }
  };
  const lifetime = setTimeout(() => { fail(400, "websocket_connection_limit_reached", "This connection reached its 60 minute limit. Open a new one.", undefined); close(1000); }, socketLifetimeMs);
  lifetime.unref();

  const slot = async (): Promise<void> => { if (inFlight < inFlightLimit) { inFlight += 1; return; } await new Promise<void>((resolve) => waiting.push(resolve)); };
  const release = (): void => { const next = waiting.shift(); if (next === undefined) inFlight -= 1; else next(); };

  const turn = async (asked: Wire, lane: string | undefined): Promise<void> => {
    const { type: _type, stream_id: _lane, generate, previous_response_id: previous, ...body } = asked;
    const input = Array.isArray(body.input) ? body.input : typeof body.input === "string" ? [{ role: "user", content: body.input }] : [];
    const earlier = typeof previous === "string" ? kept.get(previous) : undefined;
    const whole = earlier === undefined ? input : [...earlier.input, ...input];
    const tag = (value: Wire): Wire => lane === undefined ? value : { ...value, stream_id: lane };
    if (generate === false) {
      // A warm up asks for no answer: it is held here so a later create can build on it.
      const id = `resp_${randomUUID().replaceAll("-", "")}`;
      const response = { id, object: "response", created_at: Math.floor(Date.now() / 1000), status: "completed", model: body.model, output: [], usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } };
      event(tag({ type: "response.created", sequence_number: 0, response: { ...response, status: "in_progress" } }));
      event(tag({ type: "response.completed", sequence_number: 1, response }));
      keep(id, whole);
      return;
    }
    const sent = JSON.stringify({ ...body, ...(earlier === undefined && previous !== undefined ? { previous_response_id: previous } : {}), input: whole, stream: true });
    await slot();
    try {
      await new Promise<void>((resolve) => {
        const call = httpRequest(new URL(turnPath, origin), { method: "POST", headers: { ...carried, host: new URL(origin).host, "content-type": "application/json", accept: "text/event-stream", "content-length": Buffer.byteLength(sent) } }, (answer) => {
          const status = answer.statusCode ?? 502;
          let text = "";
          let read = 0;
          answer.setEncoding("utf8");
          answer.on("data", (chunk: string) => {
            read += chunk.length;
            if (read > maximumStreamBytes) { call.destroy(); return; }
            if (status !== 200) { text += chunk; return; }
            text += chunk;
            let end: number;
            while ((end = text.indexOf("\n\n")) >= 0) {
              const block = text.slice(0, end); text = text.slice(end + 2);
              const data = block.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
              if (data === "" || data === "[DONE]") continue;
              let parsed: Wire;
              try { parsed = JSON.parse(data) as Wire; } catch { continue; }
              const response = parsed.response as { id?: unknown; output?: unknown } | undefined;
              if (parsed.type === "response.completed" && typeof response?.id === "string" && Array.isArray(response.output)) keep(response.id, [...whole, ...response.output]);
              event(tag(parsed));
            }
          });
          answer.on("end", () => {
            if (status !== 200) {
              let said: { error?: { message?: unknown; type?: unknown; code?: unknown } } | undefined;
              try { said = JSON.parse(text) as typeof said; } catch { said = undefined; }
              event(tag({ type: "error", status, error: { type: said?.error?.type ?? "server_error", ...(said?.error?.code === undefined ? {} : { code: said.error.code }), message: typeof said?.error?.message === "string" ? said.error.message : "Connect could not answer that." } }));
            }
            resolve();
          });
          answer.on("error", () => resolve());
        });
        outgoing.add(call);
        call.on("close", () => { outgoing.delete(call); resolve(); });
        call.on("error", () => { if (open) fail(502, "server_error", "Connect could not answer that.", lane); resolve(); });
        call.end(sent);
      });
    } finally { release(); }
  };

  const take = (text: string): void => {
    let asked: Wire;
    try { const parsed: unknown = JSON.parse(text); if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object"); asked = parsed as Wire; }
    catch { fail(400, "invalid_request", "Connect could not read that event.", undefined); return; }
    const lane = asked.stream_id;
    if (lane !== undefined && (typeof lane !== "string" || !laneShape.test(lane))) { fail(400, "invalid_stream_id", "A stream id is 1 to 256 letters, digits, dots, dashes or underscores.", undefined, "stream_id"); return; }
    if (asked.type === "response.steer") { fail(400, "unsupported_event", "Connect does not steer a response in flight. Send a new response.create.", lane); return; }
    if (asked.type !== "response.create") { fail(400, "invalid_request", "Send a response.create event.", lane, "type"); return; }
    const key = lane ?? "";
    if (lane !== undefined && !lanes.has(key) && [...lanes.keys()].filter((name) => name !== "").length >= namedLaneLimit) { fail(400, "websocket_stream_limit_reached", "This connection has 32 stream ids already. Open a new connection.", lane, "stream_id"); return; }
    // Creates on one lane run in the order they came; lanes run side by side.
    const next = (lanes.get(key) ?? Promise.resolve()).then(() => open ? turn(asked, lane) : undefined).catch(() => undefined);
    lanes.set(key, next);
  };

  let pending: Buffer = head.byteLength > 0 ? Buffer.from(head) : Buffer.alloc(0);
  let message: Buffer[] = [];
  let messageBytes = 0;
  const read = (): void => {
    while (pending.byteLength >= 2) {
      const fin = (pending[0]! & 0x80) !== 0;
      const opcode = pending[0]! & 0x0f;
      const masked = (pending[1]! & 0x80) !== 0;
      let length = pending[1]! & 0x7f;
      let offset = 2;
      if (length === 126) { if (pending.byteLength < 4) return; length = pending.readUInt16BE(2); offset = 4; }
      else if (length === 127) { if (pending.byteLength < 10) return; const big = pending.readBigUInt64BE(2); if (big > BigInt(maximumRequestBytes)) { close(1009); return; } length = Number(big); offset = 10; }
      if (!masked) { close(1002); return; }
      if (length > maximumRequestBytes || messageBytes + length > maximumRequestBytes) { close(1009); return; }
      if (pending.byteLength < offset + 4 + length) return;
      const mask = pending.subarray(offset, offset + 4);
      const payload = Buffer.from(pending.subarray(offset + 4, offset + 4 + length));
      for (let index = 0; index < payload.byteLength; index += 1) payload[index]! ^= mask[index & 3]!;
      pending = pending.subarray(offset + 4 + length);
      if (opcode === 8) { close(1000); return; }
      if (opcode === 9) { write(10, payload); continue; }
      if (opcode === 10) continue;
      if (opcode !== 0 && opcode !== 1 && opcode !== 2) { close(1002); return; }
      message.push(payload); messageBytes += length;
      if (!fin) continue;
      const whole = Buffer.concat(message); message = []; messageBytes = 0;
      take(whole.toString("utf8"));
    }
  };
  socket.on("data", (chunk: Buffer) => { pending = pending.byteLength === 0 ? chunk : Buffer.concat([pending, chunk]); read(); });
  socket.on("close", () => { open = false; clearTimeout(lifetime); for (const call of outgoing) call.destroy(); });
  socket.on("error", () => socket.destroy());
  read();
};
