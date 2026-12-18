/*
 * The browser end of reach: one sealed Noise IK link to the Mac through the relay. Frames are the
 * ones packages/connect/src/internal/reach/link.ts defines, so the Mac cannot tell this page from
 * a paired device, apart from its key.
 */
import { concatBytes } from "@noble/hashes/utils.js";
import { Handshake, type Finished, type KeyPair } from "./noise.js";

type Bytes = Uint8Array;
export type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };
export type JsonRecord = { readonly [key: string]: Json };
export const isRecord = (value: Json | undefined): value is JsonRecord => typeof value === "object" && value !== null && !Array.isArray(value);
export const isText = (value: Json | undefined): value is string => typeof value === "string";
const isNumber = (value: Json | undefined): value is number => typeof value === "number";
export const parseJson = (text: string): Json | undefined => { try { return JSON.parse(text); } catch { return undefined; } };

export const LINK_PROLOGUE = "enclavis-connect-link-v1";
export const Frame = { RequestHead: 1, RequestBody: 2, RequestEnd: 3, ResponseHead: 4, ResponseBody: 5, ResponseEnd: 6, Reset: 7, Ping: 8, Pong: 9, Hello: 10, Removed: 11, Upgrade: 12, Accepted: 13, Message: 14, Close: 15 } as const;
export type Frame = (typeof Frame)[keyof typeof Frame];
export const CHUNK = 60_000;

const utf8 = (text: string): Bytes => new TextEncoder().encode(text);
const fromUtf8 = (bytes: Bytes): string => new TextDecoder().decode(bytes);
export const toBase64url = (bytes: Bytes): string => btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join("")).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const fromBase64url = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(text.replace(/[-_]/g, (letter) => (letter === "-" ? "+" : "/"))), (letter) => letter.charCodeAt(0));

/** The relay on the page's own host. Plain ws only to a loopback relay, for tests on this machine. */
export const relayOf = (host: string): string => `wss://${host}/relay`;
const relayAllowed = (url: string): boolean => url.startsWith("wss://") || /^ws:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\//.test(url);

export class RelayRefused extends Error { constructor(readonly code: number) { super(`The relay closed the link (${code}).`); } }

/** One relay socket that dialled a route and was joined to the Mac. Binary messages queue until something takes them. */
export interface Pipe {
  send(message: Bytes): void;
  next(waitMs?: number): Promise<Bytes>;
  hand(take: (message: Bytes) => void, ended: () => void): void;
  close(): void;
}

export const dial = (url: string, route: string, waitMs = 15_000): Promise<Pipe> => new Promise((resolve, reject) => {
  if (!relayAllowed(url)) { reject(new Error("The relay address must start with wss://.")); return; }
  const socket = new WebSocket(url);
  socket.binaryType = "arraybuffer";
  const queued: Bytes[] = [];
  let waiting: ((message: Bytes | undefined) => void) | undefined;
  let take: ((message: Bytes) => void) | undefined;
  let ended: (() => void) | undefined;
  let connected = false;
  let closed = false;
  const timer = setTimeout(() => { socket.close(); reject(new RelayRefused(4408)); }, waitMs);
  const pipe: Pipe = {
    send: (message) => { if (socket.readyState === WebSocket.OPEN) socket.send(message); },
    next: (within = 10_000) => {
      const ready = queued.shift();
      if (ready !== undefined) return Promise.resolve(ready);
      if (closed) return Promise.reject(new RelayRefused(1006));
      return new Promise((done, fail) => {
        const limit = setTimeout(() => { waiting = undefined; fail(new RelayRefused(4408)); }, within);
        waiting = (message) => { clearTimeout(limit); waiting = undefined; if (message === undefined) fail(new RelayRefused(1006)); else done(message); };
      });
    },
    hand: (taker, onEnd) => { take = taker; ended = onEnd; for (const message of queued.splice(0)) taker(message); if (closed) onEnd(); },
    close: () => socket.close(1000),
  };
  socket.onopen = () => socket.send(JSON.stringify({ type: "dial", route }));
  socket.onmessage = (event: MessageEvent<ArrayBuffer | string>) => {
    if (!(event.data instanceof ArrayBuffer)) {
      const said = parseJson(event.data);
      if (!connected && isRecord(said) && said.type === "connected") { connected = true; clearTimeout(timer); resolve(pipe); } else socket.close();
      return;
    }
    const message = new Uint8Array(event.data);
    if (take !== undefined) take(message);
    else if (waiting !== undefined) waiting(message);
    else queued.push(message);
  };
  socket.onclose = (event) => { closed = true; clearTimeout(timer); if (!connected) reject(new RelayRefused(event.code)); waiting?.(undefined); ended?.(); };
});

/** A finished handshake on a pipe. Any frame that does not open ends the link at once. */
export const sealed = (pipe: Pipe, keys: Finished, onFrame: (type: number, stream: number, payload: Bytes) => void, onEnd: () => void) => {
  let over = false;
  const end = (): void => { if (over) return; over = true; pipe.close(); onEnd(); };
  pipe.hand((message) => {
    if (over) return;
    let frame: Bytes;
    try { frame = keys.receive.open(message); } catch { end(); return; }
    if (frame.length < 5) { end(); return; }
    onFrame(frame[0]!, new DataView(frame.buffer, frame.byteOffset).getUint32(1), frame.subarray(5));
  }, end);
  return {
    send: (type: Frame, stream: number, payload: Bytes = new Uint8Array(0)): boolean => {
      if (over) return false;
      const head = new Uint8Array(5);
      head[0] = type;
      new DataView(head.buffer).setUint32(1, stream);
      pipe.send(keys.send.seal(concatBytes(head, payload)));
      return true;
    },
    end,
    get ended() { return over; },
  };
};
type Sealed = ReturnType<typeof sealed>;
const pingEveryMs = 20_000;

export interface LinkTarget { readonly relay: string; readonly route: string; readonly macKey: Bytes; readonly own: KeyPair }
export type LinkState = "linking" | "linked" | "offline" | "removed";
export interface Answer { readonly status: number; readonly headers: JsonRecord; readonly body: Bytes }
/** What hears one stream: an answer to a request, or a WebSocket, which also takes the frames an answer never has. */
export interface Open { head(status: number, headers: JsonRecord): void; body(chunk: Bytes): void; end(): void; fail(error: Error): void; frame?(type: number, payload: Bytes): void }
/** One open stream: its frames go to the Mac until it is forgotten or reset. */
export interface Stream { send(type: Frame, payload?: Bytes): boolean; forget(): void; reset(): void }

const pongWithinMs = 10_000;
const firstBackoffMs = 250;
const lastBackoffMs = 15_000;
const unreachable = "Your Mac is not reachable. Check that it is awake and that Connect is running on it.";
const removedText = "This phone was removed from Connect on your Mac. Pair it again to use it.";
const visible = (): boolean => globalThis.document?.visibilityState !== "hidden";

/** One sealed link to the Mac that comes back by itself while the page is in view, with requests as streams over it. */
export const createLink = (target: LinkTarget, onState: (state: LinkState) => void = () => undefined) => {
  let link: Sealed | undefined;
  let linking: Promise<Sealed> | undefined;
  let removed = false;
  let stopped = false;
  let waitMs = firstBackoffMs;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let ping: ReturnType<typeof setInterval> | undefined;
  let lastPong = 0;
  let nextStream = 1;
  const streams = new Map<number, Open>();
  const followers = new Set<() => void>();

  const dropped = (): void => {
    link = undefined;
    clearInterval(ping);
    for (const open of streams.values()) open.fail(new Error(removed ? removedText : unreachable));
    streams.clear();
    onState(removed ? "removed" : "offline");
    if (stopped || removed || !visible()) return;
    retry = setTimeout(() => void connect().catch(() => undefined), waitMs);
    waitMs = Math.min(lastBackoffMs, waitMs * 2);
  };
  const onFrame = (type: number, stream: number, payload: Bytes): void => {
    if (type === Frame.Pong) { lastPong = Date.now(); return; }
    if (type === Frame.Removed) { removed = true; link?.end(); return; }
    const open = streams.get(stream);
    if (open === undefined) return;
    if (type === Frame.ResponseHead) {
      const head = parseJson(fromUtf8(payload));
      if (!isRecord(head) || !isNumber(head.status)) { streams.delete(stream); open.fail(new Error("The Mac sent an answer this page cannot read.")); return; }
      open.head(head.status, isRecord(head.headers) ? head.headers : {});
    } else if (type === Frame.ResponseBody) open.body(payload);
    else if (type === Frame.ResponseEnd) { streams.delete(stream); open.end(); }
    else if (type === Frame.Reset) { streams.delete(stream); open.fail(new Error(unreachable)); }
    else open.frame?.(type, payload);
  };

  const handshake = async (): Promise<Sealed> => {
    const pipe = await dial(target.relay, target.route);
    try {
      const noise = new Handshake("IK", true, target.own, utf8(`${LINK_PROLOGUE} ${target.route}`), { remoteStatic: target.macKey });
      pipe.send(noise.write());
      noise.read(await pipe.next());
      const opened = sealed(pipe, noise.finish(), onFrame, dropped);
      link = opened;
      waitMs = firstBackoffMs;
      lastPong = Date.now();
      ping = setInterval(() => {
        if (Date.now() - lastPong > pingEveryMs + pongWithinMs) { opened.end(); return; }
        opened.send(Frame.Ping, 0);
      }, pingEveryMs);
      onState("linked");
      for (const follow of followers) follow();
      return opened;
    } catch (error) { pipe.close(); throw error; }
  };
  /** The live link, or one being made. A failed try schedules the next while the page is in view. */
  const connect = (): Promise<Sealed> => {
    if (removed) return Promise.reject(new Error(removedText));
    if (link !== undefined && !link.ended) return Promise.resolve(link);
    if (linking !== undefined) return linking;
    clearTimeout(retry);
    onState("linking");
    linking = handshake().catch((error: Error) => { dropped(); throw error; }).finally(() => { linking = undefined; });
    return linking;
  };
  const onVisible = (): void => { if (visible() && !stopped && link === undefined) { waitMs = firstBackoffMs; void connect().catch(() => undefined); } };
  globalThis.document?.addEventListener("visibilitychange", onVisible);

  /** Opens a stream with its first frame; what the Mac sends on it arrives through open. */
  const open = async (first: Frame, payload: Bytes, opened: Open): Promise<Stream> => {
    const current = await connect();
    const stream = nextStream;
    nextStream = nextStream >= 0x7fffffff ? 1 : nextStream + 1;
    streams.set(stream, opened);
    current.send(first, stream, payload);
    return {
      send: (type, body) => streams.get(stream) === opened && current.send(type, stream, body),
      forget: () => { if (streams.get(stream) === opened) streams.delete(stream); },
      reset: () => { if (streams.get(stream) === opened && streams.delete(stream)) current.send(Frame.Reset, stream); },
    };
  };

  /** Sends one request on its own stream; the answer arrives through open as the Mac streams it. */
  const send = async (method: string, path: string, body: Bytes | undefined, answer: Open, headers: JsonRecord = body === undefined ? {} : { "content-type": "application/json" }): Promise<() => void> => {
    const stream = await open(Frame.RequestHead, utf8(JSON.stringify({ method, path, headers })), answer);
    for (let at = 0; body !== undefined && at < body.length; at += CHUNK) stream.send(Frame.RequestBody, body.subarray(at, at + CHUNK));
    stream.send(Frame.RequestEnd);
    return stream.reset;
  };

  const request = (method: string, path: string, body?: Json): Promise<Answer> => new Promise((resolve, reject) => {
    let status = 0;
    let headers: JsonRecord = {};
    const parts: Bytes[] = [];
    send(method, path, body === undefined ? undefined : utf8(JSON.stringify(body)), {
      head: (code, said) => { status = code; headers = said; },
      body: (chunk) => parts.push(chunk.slice()),
      end: () => resolve({ status, headers, body: concatBytes(...parts) }),
      fail: reject,
    }).catch(reject);
  });

  /**
   * Reads a server sent event stream at path, one parsed data line per event, and opens it again on
   * every new link until stopped. The caller reloads what it shows when onLinked fires.
   */
  const events = (path: string, onEvent: (event: Json) => void, onLinked: () => void = () => undefined): (() => void) => {
    let cancel: (() => void) | undefined;
    let over = false;
    const follow = (): void => {
      if (over) return;
      cancel?.();
      let pending = "";
      const decoder = new TextDecoder();
      onLinked();
      void send("GET", path, undefined, {
        head: () => undefined,
        body: (chunk) => {
          pending += decoder.decode(chunk, { stream: true });
          const blocks = pending.split(/\r?\n\r?\n/);
          pending = blocks.pop() ?? "";
          for (const block of blocks) {
            const data = block.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
            const event = data === "" ? undefined : parseJson(data);
            if (event !== undefined) onEvent(event);
          }
        },
        end: () => undefined,
        fail: () => undefined,
      }).then((stop) => { cancel = stop; }, () => undefined);
    };
    followers.add(follow);
    if (link !== undefined && !link.ended) follow(); else void connect().catch(() => undefined);
    return () => { over = true; followers.delete(follow); cancel?.(); };
  };

  /**
   * fetch over the link, for the OpenCode app's /api calls. The body streams as the Mac sends it, so
   * an event stream reads as it would from a server. Aborting the request resets its stream. Only the
   * content type and the passkey answer go to the Mac; the phone door ignores every other header.
   */
  const fetchOver = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const asked = new Request(input, init);
    const url = new URL(asked.url);
    const body = asked.method === "GET" || asked.method === "HEAD" ? undefined : new Uint8Array(await asked.arrayBuffer());
    const headers: Record<string, string> = {};
    for (const name of ["content-type", "x-enclavis-presence"]) { const value = asked.headers.get(name); if (value !== null) headers[name] = value; }
    const aborted = (): DOMException => new DOMException("The request was stopped.", "AbortError");
    if (asked.signal.aborted) throw aborted();
    return new Promise<Response>((resolve, reject) => {
      let flow: ReadableStreamDefaultController<Bytes> | undefined;
      let stop: (() => void) | undefined;
      let done = false;
      const fail = (error: Error): void => { if (!done) { done = true; reject(error); } else flow?.error(error); };
      asked.signal.addEventListener("abort", () => { stop?.(); fail(aborted()); }, { once: true });
      const answer = new ReadableStream<Bytes>({ start: (controller) => { flow = controller; }, cancel: () => stop?.() });
      void send(asked.method, url.pathname + url.search, body, {
        head: (status, said) => {
          done = true;
          const empty = status === 101 || status === 204 || status === 205 || status === 304 || asked.method === "HEAD";
          if (empty) flow?.close();
          resolve(new Response(empty ? null : answer, { status, headers: Object.entries(said).flatMap(([name, value]) => isText(value) ? [[name, value] as [string, string]] : []) }));
        },
        body: (chunk) => flow?.enqueue(chunk.slice()),
        end: () => { try { flow?.close(); } catch { /* already closed */ } },
        fail,
      }, headers).then((cancel) => { stop = cancel; if (asked.signal.aborted) cancel(); }, fail);
    });
  };

  return {
    connect,
    open,
    request,
    events,
    fetch: fetchOver,
    get state(): LinkState { return removed ? "removed" : link !== undefined && !link.ended ? "linked" : "offline"; },
    close: (): void => { stopped = true; clearTimeout(retry); clearInterval(ping); globalThis.document?.removeEventListener("visibilitychange", onVisible); link?.end(); },
  };
};
export type SealedLink = ReturnType<typeof createLink>;
