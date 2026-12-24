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
/** The largest file a runner byte route takes, and the largest answer it gives: 25 MB. Refuse a bigger file before it uploads. */
export const RUNNER_BYTES_CAP = 25 * 1024 * 1024;

const utf8 = (text: string): Bytes => new TextEncoder().encode(text);
const fromUtf8 = (bytes: Bytes): string => new TextDecoder().decode(bytes);
export const toBase64url = (bytes: Bytes): string => btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join("")).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const fromBase64url = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(text.replace(/[-_]/g, (letter) => (letter === "-" ? "+" : "/"))), (letter) => letter.charCodeAt(0));

/** The relay on the page's own host. Plain ws only to a loopback relay, for tests on this machine. */
export const relayOf = (host: string): string => `wss://${host}/relay`;
const relayAllowed = (url: string): boolean => url.startsWith("wss://") || /^ws:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\//.test(url);

export class RelayRefused extends Error { constructor(readonly code: number) { super(`The relay closed the link (${code}).`); } }
/** The Mac stopped an answer it had begun and said why, such as too_large for an answer over RUNNER_BYTES_CAP. */
export class AnswerStopped extends Error { constructor(readonly code: string, message: string) { super(message); } }
/** The Mac ended the link and said why, such as phone_remote_off. Requests on it, and until the next link, fail with this. */
export class LinkEnded extends Error { constructor(readonly code: string) { super(code === "phone_remote_off" ? "The phone remote is off on this Mac." : `Connect on your Mac ended the link (${code}).`); } }

/** One relay socket that dialled a route and was joined to the Mac. Binary messages queue until something takes them. */
export interface Pipe {
  readonly buffered: number;
  send(message: Bytes): void;
  next(waitMs?: number): Promise<Bytes>;
  hand(take: (message: Bytes) => void, ended: () => void): void;
  close(): void;
}

/** Waits past the relay's 20 s wait for the Mac to accept, so the relay, not the page, decides a slow Mac is gone. */
export const dial = (url: string, route: string, waitMs = 25_000): Promise<Pipe> => new Promise((resolve, reject) => {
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
    get buffered() { return socket.bufferedAmount; },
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
    get buffered() { return pipe.buffered; },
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
const maxReads = 4;
const firstBackoffMs = 250;
const lastBackoffMs = 15_000;
const unreachable = "Your Mac is not reachable. Check that it is awake and that Connect is running on it.";
const removedText = "This device was removed from Connect on your Mac. Pair it again to use it.";
/** A Reset from the Mac may carry the JSON error an answer would: { error: { code, message } }. */
const stoppedBy = (payload: Bytes): AnswerStopped => {
  const said = parseJson(fromUtf8(payload));
  const error = isRecord(said) && isRecord(said.error) ? said.error : {};
  return new AnswerStopped(isText(error.code) ? error.code : "stopped", isText(error.message) ? error.message : unreachable);
};
const visible = (): boolean => globalThis.document?.visibilityState !== "hidden";

/** One sealed link to the Mac that comes back by itself while the page is in view, with requests as streams over it. */
export const createLink = (target: LinkTarget, onState: (state: LinkState) => void = () => undefined) => {
  let link: Sealed | undefined;
  /** No link has opened yet, so a write may open the first one. */
  let fresh = true;
  let linking: Promise<Sealed> | undefined;
  let removed = false;
  let endedFor: string | undefined;
  let stopped = false;
  let offline = globalThis.navigator?.onLine === false;
  let waitMs = firstBackoffMs;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let ping: ReturnType<typeof setInterval> | undefined;
  let lastPong = 0;
  let nextStream = 1;
  const streams = new Map<number, Open>();
  const followers = new Set<() => void>();
  const reads = new Set<number>();
  const decisions = new Map<() => void, Open>();
  const ordinary = new Map<() => void, Open>();

  // The relay counts both directions on one route. Pace large bodies before sealing,
  // keeping decisions and pings immediate. Never carry a partial upload to a new link.
  const uploads = new Map<number, () => void>();
  let wake: ReturnType<typeof setTimeout> | undefined;
  let blockedSince: number | undefined;
  const pump = (): void => {
    if (wake || !uploads.size || !link) return;
    const [id, sendChunk] = uploads.entries().next().value!;
    if (link.buffered > 512 * 1024) {
      blockedSince ??= performance.now();
      if (performance.now() - blockedSince > 10_000) { link.end(); return; }
    } else {
      blockedSince = undefined;
      uploads.delete(id);
      sendChunk();
    }
    // One chunk per 70 ms, shared by every upload from this page.
    if (uploads.size) wake = setTimeout(() => { wake = undefined; pump(); }, 70);
  };

  // A read owns its slot through the last frame, not just until fetch resolves.
  const finish = (stream: number): void => {
    uploads.delete(stream);
    if (!uploads.size) blockedSince = undefined;
    streams.delete(stream);
    if (!reads.delete(stream)) return;
    while (reads.size < maxReads) {
      const queue = decisions.size ? decisions : ordinary;
      const next = queue.keys().next().value;
      if (!next) break;
      queue.delete(next);
      next();
    }
  };

  const lost = (): Error => removed ? new Error(removedText) : endedFor === undefined ? new Error(unreachable) : new LinkEnded(endedFor);
  const dropped = (): void => {
    link = undefined;
    clearTimeout(wake);
    wake = undefined;
    blockedSince = undefined;
    uploads.clear();
    clearInterval(ping);
    reads.clear();
    for (const pending of [decisions, ordinary, streams]) {
      for (const open of pending.values()) open.fail(lost());
      pending.clear();
    }
    onState(removed ? "removed" : "offline");
    if (stopped || removed || offline || !visible()) return;
    retry = setTimeout(() => void connect().catch(() => undefined), waitMs);
    waitMs = Math.min(lastBackoffMs, waitMs * 2);
  };
  const onFrame = (type: number, stream: number, payload: Bytes): void => {
    if (type === Frame.Pong) { lastPong = Date.now(); return; }
    if (type === Frame.Removed) { removed = true; link?.end(); return; }
    if (type === Frame.Close && stream === 0) { endedFor = fromUtf8(payload); link?.end(); return; }
    const open = streams.get(stream);
    if (open === undefined) return;
    if (type === Frame.ResponseHead) {
      const head = parseJson(fromUtf8(payload));
      if (!isRecord(head) || !isNumber(head.status)) { finish(stream); open.fail(new Error("The Mac sent an answer this page cannot read.")); return; }
      open.head(head.status, isRecord(head.headers) ? head.headers : {});
    } else if (type === Frame.ResponseBody) open.body(payload);
    else if (type === Frame.ResponseEnd) { finish(stream); open.end(); }
    else if (type === Frame.Reset) { finish(stream); open.fail(payload.length ? stoppedBy(payload) : new Error(unreachable)); }
    else open.frame?.(type, payload);
  };

  const handshake = async (): Promise<Sealed> => {
    const pipe = await dial(target.relay, target.route);
    try {
      const noise = new Handshake("IK", true, target.own, utf8(`${LINK_PROLOGUE} ${target.route}`), { remoteStatic: target.macKey });
      pipe.send(noise.write());
      noise.read(await pipe.next());
      if (stopped || offline) throw new Error(unreachable);
      endedFor = undefined;
      const opened = sealed(pipe, noise.finish(), onFrame, dropped);
      // hand() may have drained a sealed removal or a close with its reason before link was assigned.
      if (removed) { opened.end(); throw new Error(removedText); }
      if (endedFor !== undefined) { opened.end(); throw new LinkEnded(endedFor); }
      if (opened.ended) throw new Error(unreachable);
      link = opened;
      fresh = false;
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
    if (stopped || offline) return Promise.reject(stopped ? lost() : new Error(unreachable));
    if (link !== undefined && !link.ended) return Promise.resolve(link);
    if (linking !== undefined) return linking;
    clearTimeout(retry);
    onState("linking");
    linking = handshake().catch((error: Error) => { dropped(); throw error; }).finally(() => { linking = undefined; });
    return linking;
  };
  const onVisible = (): void => {
    if (!visible() || stopped || removed) return;
    // Safari may suspend the page between offline and online. Refresh on each foreground return.
    offline = globalThis.navigator?.onLine === false;
    if (offline) { link?.end(); return; }
    if (Date.now() - lastPong > pingEveryMs + pongWithinMs) link?.end();
    if (!link) { waitMs = firstBackoffMs; void connect().catch(() => undefined); }
  };
  const onOffline = (): void => { offline = true; clearTimeout(retry); link?.end(); };
  const onOnline = (): void => { offline = false; onVisible(); };
  globalThis.window?.addEventListener("offline", onOffline);
  globalThis.window?.addEventListener("online", onOnline);
  globalThis.window?.addEventListener("pageshow", onVisible);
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
  const send = async (method: string, path: string, body: Bytes | undefined, answer: Open, headers: JsonRecord = body === undefined ? {} : { "content-type": "application/json" }, signal?: AbortSignal): Promise<() => void> => {
    // A read opens the link. A write opens only a fresh one; once a link opened, a write goes on the live link or fails.
    const read = method === "GET" || method === "HEAD";
    const current = read || fresh ? await connect() : link;
    signal?.throwIfAborted();
    if (!current || current.ended || current !== link) throw lost();
    const limited = read && !/^\/api\/event(?:\?|$)/.test(path);
    const queue = /^\/api\/(?:session\/[^/]+\/)?(?:permission|form)(?:[/?]|$)/.test(path) ? decisions : ordinary;
    let stream: number | undefined;
    const start = (): void => {
      if (signal?.aborted) return;
      stream = nextStream;
      nextStream = nextStream >= 0x7fffffff ? 1 : nextStream + 1;
      streams.set(stream, answer);
      if (limited) reads.add(stream);
      try {
        current.send(Frame.RequestHead, stream, utf8(JSON.stringify({ method, path, headers })));
        if (body && body.length > 128 * 1024) {
          const id = stream;
          let at = 0;
          const sendChunk = (): void => {
            if (current !== link || current.ended || streams.get(id) !== answer || signal?.aborted) return;
            try {
              current.send(Frame.RequestBody, id, body.subarray(at, at + CHUNK));
              at += CHUNK;
              if (at < body.length) uploads.set(id, sendChunk);
              else current.send(Frame.RequestEnd, id);
            } catch { current.end(); }
          };
          uploads.set(id, sendChunk);
          pump();
          return;
        }
        for (let at = 0; body !== undefined && at < body.length; at += CHUNK) current.send(Frame.RequestBody, stream, body.subarray(at, at + CHUNK));
        current.send(Frame.RequestEnd, stream);
      } catch { current.end(); }
    };
    if (limited && reads.size >= maxReads) queue.set(start, answer);
    else start();
    return () => {
      if (stream === undefined) { queue.delete(start); return; }
      if (current !== link || streams.get(stream) !== answer) return;
      try { current.send(Frame.Reset, stream); } catch { current.end(); return; }
      finish(stream);
    };
  };

  /**
   * One request, answered whole with its status, headers and bytes. A JSON body goes as JSON. A
   * Uint8Array body goes as bytes, with contentType (application/octet-stream if none) and its
   * Content-Length; the runner's byte routes take at most RUNNER_BYTES_CAP. headers adds request
   * headers, such as Range or If-None-Match; the Mac passes on only the ones each route allows.
   */
  const request = (method: string, path: string, body?: Json | Uint8Array, options: { readonly contentType?: string; readonly headers?: Readonly<Record<string, string>> } = {}): Promise<Answer> => new Promise((resolve, reject) => {
    let status = 0;
    let headers: JsonRecord = {};
    const parts: Bytes[] = [];
    const bytes = body instanceof Uint8Array;
    const sent = body === undefined ? undefined : bytes ? body : utf8(JSON.stringify(body));
    const asked: Record<string, string> = sent === undefined ? {} : bytes ? { "content-type": options.contentType ?? "application/octet-stream", "content-length": String(sent.length) } : { "content-type": "application/json" };
    send(method, path, sent, {
      head: (code, said) => { status = code; headers = said; },
      body: (chunk) => parts.push(chunk.slice()),
      end: () => resolve({ status, headers, body: concatBytes(...parts) }),
      fail: reject,
    }, { ...asked, ...options.headers }).catch(reject);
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
      }).then((stop) => { if (over) stop(); else cancel = stop; }, () => undefined);
    };
    followers.add(follow);
    if (link !== undefined && !link.ended) follow(); else void connect().catch(() => undefined);
    return () => { over = true; followers.delete(follow); cancel?.(); };
  };

  /** A link the Mac ended for a reason answers as the phone door would: 409 with that code. Any other loss throws. */
  const refusal = async (error: Error): Promise<Response> => {
    if (!(error instanceof LinkEnded)) throw error;
    return Response.json({ error: { code: error.code, message: error.message }, message: error.message }, { status: 409 });
  };
  /**
   * fetch over the link, for the OpenCode app's /api calls. A 2xx body streams as the Mac sends it, so
   * an event stream reads as it would from a server. Any other answer arrives whole, so a link that
   * ends during it gives a refusal, not a body that breaks. Aborting the request resets its stream.
   * Only the content type and the passkey answer go to the Mac; the phone door ignores every other header.
   */
  const fetchOver = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const asked = new Request(input, init);
    const url = new URL(asked.url);
    // Older Macs ignore this flag and still return numeric offsets.
    if (asked.method === "GET" && /^\/api\/session\/[^/]+\/message$/.test(url.pathname) && !url.searchParams.has("cursor")) url.searchParams.set("paging", "native");
    const read = asked.method === "GET" || asked.method === "HEAD";
    const started = link;
    const body = read ? undefined : new Uint8Array(await asked.arrayBuffer());
    // A write belongs to the link on which the person acted. Never queue it behind a reconnect.
    if (!read && !fresh && (!started || started.ended || started !== link)) return refusal(lost());
    const headers: Record<string, string> = {};
    for (const name of ["content-type", "x-enclavis-presence"]) { const value = asked.headers.get(name); if (value !== null) headers[name] = value; }
    const aborted = (): DOMException => new DOMException("The request was stopped.", "AbortError");
    if (asked.signal.aborted) throw aborted();
    if (body && body.length > 128 * 1024 && uploads.size >= 2) return Response.json({ error: { code: "phone_busy" }, message: "Wait for a screenshot upload to finish, then send again." }, { status: 409 });
    return new Promise<Response>((resolve, reject) => {
      let flow: ReadableStreamDefaultController<Bytes> | undefined;
      let stop: (() => void) | undefined;
      let done = false;
      let whole: { readonly status: number; readonly headers: [string, string][]; readonly parts: Bytes[] } | undefined;
      const fail = (error: Error): void => {
        asked.signal.removeEventListener("abort", abort);
        if (!done) { done = true; refusal(error).then(resolve, reject); } else flow?.error(error);
      };
      const abort = (): void => { stop?.(); fail(aborted()); };
      asked.signal.addEventListener("abort", abort, { once: true });
      const answer = new ReadableStream<Bytes>({
        start: (controller) => { flow = controller; },
        cancel: () => { asked.signal.removeEventListener("abort", abort); stop?.(); },
      });
      void send(asked.method, url.pathname + url.search, body, {
        head: (status, said) => {
          const headers = Object.entries(said).flatMap(([name, value]) => isText(value) ? [[name, value] as [string, string]] : []);
          const empty = status === 101 || status === 204 || status === 205 || status === 304 || asked.method === "HEAD";
          if (!empty && (status < 200 || status > 299)) { whole = { status, headers, parts: [] }; return; }
          done = true;
          if (empty) flow?.close();
          resolve(new Response(empty ? null : answer, { status, headers }));
        },
        body: (chunk) => { if (whole) whole.parts.push(chunk.slice()); else flow?.enqueue(chunk.slice()); },
        end: () => {
          asked.signal.removeEventListener("abort", abort);
          if (whole && !done) { done = true; resolve(new Response(concatBytes(...whole.parts), { status: whole.status, headers: whole.headers })); return; }
          try { flow?.close(); } catch { /* already closed */ }
        },
        fail,
      }, headers, asked.signal).then((cancel) => { stop = cancel; if (asked.signal.aborted) cancel(); }, fail);
    });
  };

  return {
    connect,
    open,
    request,
    events,
    fetch: fetchOver,
    get state(): LinkState { return removed ? "removed" : link !== undefined && !link.ended ? "linked" : "offline"; },
    isCurrent: (): (() => boolean) => {
      const started = link;
      return () => started !== undefined && !started.ended && started === link;
    },
    /** Ends the link for good. A reason makes requests still in flight answer 409 with that code. */
    close: (reason?: string): void => {
      stopped = true;
      if (reason !== undefined) endedFor = reason;
      clearTimeout(retry);
      clearInterval(ping);
      globalThis.window?.removeEventListener("offline", onOffline);
      globalThis.window?.removeEventListener("online", onOnline);
      globalThis.window?.removeEventListener("pageshow", onVisible);
      globalThis.document?.removeEventListener("visibilitychange", onVisible);
      link?.end();
    },
  };
};
export type SealedLink = ReturnType<typeof createLink>;

/**
 * Runs one Connect control action over the link: POST /phone/control with a connect.control.v1
 * envelope. The body is the answer's JSON, or undefined when it is not JSON. It throws only when the
 * link fails: with LinkEnded and its code when the Mac said why, as phone_remote_off when the phone
 * remote turns off. A settings change answers {state:"waiting",askId} and is read with remote_change.read.
 */
export const controlAction = async (link: SealedLink, action: { readonly actionId: string; readonly operation: string; readonly input: Json }): Promise<{ readonly status: number; readonly body: Json | undefined }> => {
  const answer = await link.request("POST", "/phone/control", { schema: "connect.control.v1", ...action });
  return { status: answer.status, body: parseJson(fromUtf8(answer.body)) };
};
