import { createHash, randomBytes } from "node:crypto";
import { STATUS_CODES, request as httpRequest, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { carriesSecret } from "./egress-guard.js";
import { maximumAnswerBytes, maximumRequestBytes, type RealtimeBridgeV1 } from "./model-endpoint-primitives.js";

/**
 * OpenAI's Realtime API over a websocket, as its Realtime WebSocket page describes it
 * (developers.openai.com/api/docs/guides/realtime-websocket, read 2026-12-05).
 *
 * The upgrade is admitted as one POST to this same endpoint, so it passes the same pass, project,
 * switched off, hold, rule and ledger checks as any model call. That call opens the upstream
 * websocket with the owner's key and hands it here; the harness gets its 101 only then, and a
 * refusal comes back as the HTTP answer to its upgrade. Each frame is carried as it is, within a
 * size bound, and the usage the documented events report is summed into the call's record.
 */

const acceptSuffix = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
/** OpenAI ends a Realtime session at 60 minutes. */
const sessionLifetimeMs = 60 * 60 * 1000;
/** A session with no frame either way for this long is closed. */
const idleMs = 10 * 60 * 1000;
const bridgeHeader = "x-enclavis-realtime";
const carriedOver = new Set(["host", "connection", "upgrade", "content-length", "transfer-encoding", "sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions", "sec-websocket-protocol", "keep-alive", "te", bridgeHeader]);

/** The sockets waiting for their upstream, each named by a random id only its own admission call carries. */
const waiting = new Map<string, RealtimeBridgeV1>();

/** The bridge an admission call names, if it is one this process opened. */
export const realtimeBridge = (request: IncomingMessage): RealtimeBridgeV1 | undefined => {
  const id = request.headers[bridgeHeader];
  return typeof id === "string" ? waiting.get(id) : undefined;
};

const frame = (opcode: number, payload: Buffer, fin = true, masked = false): Buffer => {
  const length = payload.byteLength;
  const first = (fin ? 0x80 : 0) | opcode;
  const flag = masked ? 0x80 : 0;
  const head = length < 126 ? Buffer.from([first, flag | length]) : length < 65536 ? Buffer.from([first, flag | 126, length >> 8, length & 255]) : (() => { const size = Buffer.alloc(10); size[0] = first; size[1] = flag | 127; size.writeBigUInt64BE(BigInt(length), 2); return size; })();
  if (!masked) return Buffer.concat([head, payload]);
  const mask = randomBytes(4);
  const body = Buffer.from(payload);
  for (let index = 0; index < body.byteLength; index += 1) body[index]! ^= mask[index & 3]!;
  return Buffer.concat([head, mask, body]);
};

const refuse = (socket: Duplex, status: number, body: string, retryAfter?: string): void => {
  const wait = retryAfter !== undefined && /^\d{1,9}$/.test(retryAfter) ? `retry-after: ${retryAfter}\r\n` : "";
  socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status] ?? "Error"}\r\ncontent-type: application/json\r\n${wait}connection: close\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
};
const plainFailure = (message: string, type: string): string => JSON.stringify({ error: { message, type } });

/**
 * Reads whole messages from one side. A client's frames must be masked and a server's must not,
 * as RFC 6455 says; a frame or message over the bound ends the session with 1009.
 */
const frameReader = (masked: boolean, limit: number, take: (opcode: number, payload: Buffer) => void, broken: (code: number) => void) => {
  let pending: Buffer = Buffer.alloc(0);
  let parts: Buffer[] = [];
  let partsBytes = 0;
  let partsOpcode = 0;
  return (chunk: Buffer): void => {
    pending = pending.byteLength === 0 ? chunk : Buffer.concat([pending, chunk]);
    while (pending.byteLength >= 2) {
      const fin = (pending[0]! & 0x80) !== 0;
      const opcode = pending[0]! & 0x0f;
      if (((pending[1]! & 0x80) !== 0) !== masked) { broken(1002); return; }
      let length = pending[1]! & 0x7f;
      let offset = 2;
      if (length === 126) { if (pending.byteLength < 4) return; length = pending.readUInt16BE(2); offset = 4; }
      else if (length === 127) { if (pending.byteLength < 10) return; const big = pending.readBigUInt64BE(2); if (big > BigInt(limit)) { broken(1009); return; } length = Number(big); offset = 10; }
      if (length > limit || (opcode < 8 && partsBytes + length > limit)) { broken(1009); return; }
      const start = offset + (masked ? 4 : 0);
      if (pending.byteLength < start + length) return;
      const payload = Buffer.from(pending.subarray(start, start + length));
      if (masked) { const mask = pending.subarray(offset, offset + 4); for (let index = 0; index < length; index += 1) payload[index]! ^= mask[index & 3]!; }
      pending = pending.subarray(start + length);
      if (opcode >= 8) { take(opcode, payload); continue; }
      if (opcode !== 0 && opcode !== 1 && opcode !== 2) { broken(1002); return; }
      if (opcode !== 0) partsOpcode = opcode;
      parts.push(payload); partsBytes += length;
      if (!fin) continue;
      const whole = Buffer.concat(parts); parts = []; partsBytes = 0;
      take(partsOpcode, whole);
    }
  };
};

type Usage = { input: number; output: number; total: number; cached: number; seen: boolean };
const figure = (value: unknown): number => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;

/** Adds what a server event says the session used: response.done for each answer, and the token count of an input transcription. */
const countUsage = (usage: Usage, text: string): void => {
  if (!text.includes("\"usage\"")) return;
  let event: { type?: unknown; response?: { usage?: Record<string, unknown> }; usage?: Record<string, unknown> };
  try { event = JSON.parse(text) as typeof event; } catch { return; }
  const said = event.type === "response.done" ? event.response?.usage
    : event.type === "conversation.item.input_audio_transcription.completed" && event.usage?.type === "tokens" ? event.usage : undefined;
  if (said === undefined || said === null || typeof said !== "object") return;
  const details = said.input_token_details as Record<string, unknown> | undefined;
  usage.input += figure(said.input_tokens);
  usage.output += figure(said.output_tokens);
  usage.total += figure(said.total_tokens);
  usage.cached += figure(details?.cached_tokens);
  usage.seen = true;
};

/** Answers an upgrade at /v1/realtime once the upstream session is open, or refuses it with the admission's own answer. */
export const answerRealtimeSocket = (request: IncomingMessage, socket: Duplex, head: Buffer, origin: string): void => {
  const asked = new URL(request.url ?? "/", origin);
  const key = request.headers["sec-websocket-key"];
  if (request.headers.host !== new URL(origin).host) { refuse(socket, 400, plainFailure("This is not the address Connect serves.", "invalid_host")); return; }
  if (request.method !== "GET" || request.headers.upgrade?.toLowerCase() !== "websocket") { refuse(socket, 400, plainFailure("Open a websocket here.", "invalid_request")); return; }
  if (request.headers["sec-websocket-version"] !== "13" || typeof key !== "string" || Buffer.from(key, "base64").byteLength !== 16) { refuse(socket, 426, plainFailure("Open a version 13 websocket here.", "invalid_request")); return; }
  const model = asked.searchParams.get("model");
  if (model === null || model.length === 0 || model.length > 256) { refuse(socket, 400, plainFailure("Name the model in the address, as /v1/realtime?model=.", "invalid_request")); return; }

  const id = randomBytes(32).toString("base64url");
  let started = false;
  let gone = false;
  const bridge: RealtimeBridgeV1 = {
    open: (upstream, upstreamHead, secret, stop) => new Promise<string>((resolve) => {
      const usage: Usage = { input: 0, output: 0, total: 0, cached: 0, seen: false };
      let open = true;
      const summary = (): string => JSON.stringify(usage.seen ? { object: "realtime.session.summary", usage: { input_tokens: usage.input, output_tokens: usage.output, total_tokens: usage.total, input_tokens_details: { cached_tokens: usage.cached } } } : { object: "realtime.session.summary" });
      const end = (code: number): void => {
        if (!open) return;
        open = false;
        clearTimeout(lifetime); clearTimeout(idle);
        const payload = Buffer.alloc(2); payload.writeUInt16BE(code);
        if (!socket.destroyed) socket.end(frame(8, payload));
        if (!upstream.destroyed) upstream.end(frame(8, payload, true, true));
        setTimeout(() => { socket.destroy(); upstream.destroy(); }, 1000).unref();
        stop.removeEventListener("abort", stopped);
        resolve(summary());
      };
      const stopped = (): void => end(1001);
      if (gone || started) { upstream.destroy(); resolve(summary()); return; }
      started = true;
      waiting.delete(id);
      socket.write(["HTTP/1.1 101 Switching Protocols", "upgrade: websocket", "connection: Upgrade", `sec-websocket-accept: ${createHash("sha1").update(key + acceptSuffix).digest("base64")}`, "", ""].join("\r\n"));
      const lifetime = setTimeout(() => end(1000), sessionLifetimeMs);
      let idle = setTimeout(() => end(1000), idleMs);
      const heard = (): void => { clearTimeout(idle); idle = setTimeout(() => end(1000), idleMs); };
      stop.addEventListener("abort", stopped, { once: true });
      // A side that cannot keep up pauses the other, so nothing piles up in between.
      const pass = (to: Duplex, from: Duplex, bytes: Buffer): void => { if (!to.write(bytes)) { from.pause(); to.once("drain", () => from.resume()); } };
      const fromHarness = frameReader(true, maximumRequestBytes, (opcode, payload) => {
        if (!open) return;
        heard();
        if (opcode === 8) { end(1000); return; }
        if (opcode === 9) { socket.write(frame(10, payload)); return; }
        if (opcode === 10) return;
        pass(upstream, socket, frame(opcode, payload, true, true));
      }, end);
      const fromModel = frameReader(false, maximumAnswerBytes, (opcode, payload) => {
        if (!open) return;
        heard();
        if (opcode === 8) { end(1000); return; }
        if (opcode === 9) { upstream.write(frame(10, payload, true, true)); return; }
        if (opcode === 10) return;
        const text = opcode === 1 ? payload.toString("utf8") : undefined;
        // Nothing the upstream says reaches the harness unread, the owner's key least of all.
        if (text !== undefined && carriesSecret(text, secret)) { end(1011); return; }
        if (text !== undefined) countUsage(usage, text);
        pass(socket, upstream, frame(opcode, payload));
      }, end);
      socket.on("data", fromHarness);
      upstream.on("data", fromModel);
      socket.once("close", () => end(1001));
      upstream.once("close", () => end(1011));
      upstream.on("error", () => upstream.destroy());
      if (upstreamHead.byteLength > 0) fromModel(upstreamHead);
      if (head.byteLength > 0) fromHarness(head);
      if (stop.aborted) stopped();
    }),
  };
  waiting.set(id, bridge);

  // The admission call carries the harness's own headers, so it is admitted as the harness.
  const carried: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) if (typeof value === "string" && !carriedOver.has(name)) carried[name] = value;
  const body = JSON.stringify({ model });
  const admission = httpRequest(new URL("/v1/realtime", origin), { method: "POST", headers: { ...carried, host: new URL(origin).host, "content-type": "application/json", "content-length": Buffer.byteLength(body), [bridgeHeader]: id } }, (answer) => {
    const chunks: Buffer[] = [];
    let read = 0;
    answer.on("data", (chunk: Buffer) => { read += chunk.byteLength; if (read <= maximumAnswerBytes) chunks.push(chunk); });
    answer.on("end", () => {
      waiting.delete(id);
      if (started) return;
      gone = true;
      const status = answer.statusCode ?? 502;
      refuse(socket, status >= 200 && status <= 299 ? 502 : status, status >= 200 && status <= 299 ? plainFailure("The model did not open a realtime session.", "upstream_unavailable") : Buffer.concat(chunks).toString("utf8"), typeof answer.headers["retry-after"] === "string" ? answer.headers["retry-after"] : undefined);
    });
  });
  admission.on("error", () => { waiting.delete(id); if (!started) { gone = true; refuse(socket, 502, plainFailure("Connect could not open this realtime session.", "upstream_unavailable")); } });
  socket.once("close", () => { gone = true; waiting.delete(id); if (!started) admission.destroy(); });
  socket.on("error", () => socket.destroy());
  admission.end(body);
};
