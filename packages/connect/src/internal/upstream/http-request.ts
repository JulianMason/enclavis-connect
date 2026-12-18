import { request as insecureRequest } from "node:http";
import { request as secureRequest } from "node:https";
import { StringDecoder } from "node:string_decoder";
import type { ClientRequest } from "node:http";
import { isIP, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { performance } from "node:perf_hooks";
import { TLSSocket } from "node:tls";
import { upstreamMark } from "./call-trace.js";
import { outboundAgent, outboundProxyName } from "./outbound-proxy.js";
import { literalAddressIsPublic, publicLookup } from "./public-address.js";

export type OutboundDispatchState = "not_sent" | "possibly_sent";
/** The step a call was on when it failed. Before `request_written` no byte of the request had left Connect. */
export type OutboundPhase = "lookup" | "connect" | "secure_connect" | "request_written" | "response_head";
/** Why a call that had to reach a checked address did not go. */
export type OutboundRefusal = "address_not_public" | "proxy_cannot_check";

/** A transport failure carries the point at which the request could have left Connect. */
export class OutboundTransportError extends Error {
  constructor(message: string, readonly dispatch: OutboundDispatchState, readonly cause?: Error, readonly refusal?: OutboundRefusal, readonly phase?: OutboundPhase) {
    super(message, { cause });
  }

  /** The platform's error code, such as ENOTFOUND or ECONNREFUSED, or the name of Connect's own clock. */
  get code(): string | undefined { return (this.cause as NodeJS.ErrnoException | undefined)?.code; }
}

/** A step slower than this is logged with every step's time, so a stall names its step. */
const slowPhaseMs = 2_000;
/** How long a whole answer's last bytes may take to arrive before its socket is cut rather than kept. */
const drainGraceMs = 1_000;
/**
 * The longest the lookup, connect and TLS steps together may take on one try.
 * A path that has not opened by then is taken as dead for that try, and the
 * call is tried once more on a fresh socket, because no request byte has left.
 */
export const openAttemptMs = 5_000;
/** Failures before the request is written that a fresh socket may get past. */
const retriedCodes = new Set(["open_timeout", "quiet_timeout", "socket_timeout", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN"]);
/**
 * Times each step of opening a call, so a slow call names its step. The loop's
 * busy share over the call tells a blocked daemon from a slow network.
 */
export const stepClock = (host: string, silent = false) => {
  const started = Date.now();
  const loopAtStart = performance.eventLoopUtilization();
  const spent: Partial<Record<OutboundPhase, number>> = {};
  let phaseStarted = started;
  const clock = {
    phase: (isIP(host) === 0 ? "lookup" : "connect") as OutboundPhase,
    enter: (next: OutboundPhase): void => { const now = Date.now(); spent[clock.phase] = now - phaseStarted; clock.phase = next; phaseStarted = now; },
    /** One line, only when a step took longer than slowPhaseMs. */
    noteSlow: (outcome: "answered" | "opened" | "failed"): void => {
      if (clock.phase !== "response_head") spent[clock.phase] = Date.now() - phaseStarted;
      if (silent || !Object.values(spent).some((ms) => ms > slowPhaseMs)) return;
      console.error(JSON.stringify({ event: "outbound_slow_phase", host, outcome, phaseMs: spent, loopBusy: Number(performance.eventLoopUtilization(loopAtStart).utilization.toFixed(2)) }));
    },
    /** Follows a socket through lookup, connect and TLS. A kept socket is already open and secure. */
    watch: (socket: Socket): void => {
      if (!socket.connecting) { clock.enter("request_written"); return; }
      socket.once("lookup", (error: Error | null) => { if (error === null) clock.enter("connect"); });
      socket.once("connect", () => { clock.enter(socket instanceof TLSSocket ? "secure_connect" : "request_written"); });
      socket.once("secureConnect", () => { clock.enter("request_written"); });
    },
  };
  return clock;
};
const coded = (message: string, code: string): Error => Object.assign(new Error(message), { code });

/**
 * The one outbound HTTP client.
 *
 * The shipped daemon runs without a JIT, and the platform `fetch` needs
 * WebAssembly to parse a response, so `fetch` cannot answer inside the product.
 * Measured: `fetch` under `--jitless` fails with `WebAssembly is not defined`.
 * The core client has no such dependency, so every outbound call goes through
 * here rather than through `fetch`.
 *
 * Redirects are never followed. The core client does not follow one on its own,
 * which is the behaviour this product wants: a redirect would send the owner's
 * credential to an address they never approved.
 */
export interface OutboundResponse {
  readonly status: number;
  /** Header names lower-cased; repeated headers joined with ", ". */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  /** The bytes of a successful image or audio answer, which is not text; body is empty then. */
  readonly media?: Buffer;
}

export interface OutboundRequest {
  readonly url: string;
  /** HTTP verbs needed by Connect's model, MCP and OpenAPI protocol adapters. */
  readonly method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH" | "HEAD" | "OPTIONS" | "QUERY";
  readonly headers?: Readonly<Record<string, string>>;
  /** Bytes for a multipart body that carries a file; text otherwise. */
  readonly body?: string | Buffer;
  /** The longest quiet time allowed. An answer still arriving resets it. */
  readonly timeoutMs: number;
  /**
   * The longest the whole call may take, whatever arrives.
   *
   * The quiet clock alone cannot end a call: an upstream sending one byte
   * before every timeout would hold the daemon for as long as it liked. This
   * clock is never reset, so every call has an end.
   */
  readonly overallTimeoutMs?: number;
  readonly maximumBytes: number;
  /**
   * Passes the answer on as it arrives, for a caller that is relaying it.
   *
   * A model answering a token at a time must reach the agent a token at a time,
   * so nothing is held here when this is set: the head goes out as soon as it
   * is known, each piece follows as raw bytes, and the promise resolves with an
   * empty body because the whole answer has already been delivered.
   *
   * Bytes are passed on undecoded. Decoding here would turn a character split
   * across two network reads into a character the upstream never sent.
   */
  readonly incremental?: {
    head(status: number, headers: Readonly<Record<string, string>>): void;
    /** False when the receiver cannot take more for now. */
    chunk(bytes: Buffer): boolean;
    /** Resolves when the receiver can take more. Required to honour a false above. */
    drain?(): Promise<void>;
    /** Called once when the upstream response actually ends. */
    end?(): void;
    /**
     * True once the answer is whole.
     *
     * A server may hold a stream open after it has said everything the caller
     * asked for. Without this the read would wait for a close that never comes
     * and end on time instead, turning a complete answer into a failure.
     */
    done?(): boolean;
  };
  /**
   * Ends the read early once the answer is complete.
   *
   * A server that answers over an event stream may hold the connection open
   * after it has said everything the caller asked for. Without this the call
   * would wait for a close that never comes and fail on time instead.
   */
  readonly complete?: (soFar: string) => boolean;
  /** Stops the call from outside, for a caller whose own reader has gone. */
  readonly stop?: AbortSignal;
  /** A withdrawn operation still wants its answer, but may no longer retry. */
  readonly withdrawn?: (() => boolean) | undefined;
  /**
   * Connects only to a public address, for a call that goes on to a host the
   * owner did not name. The name is judged by the same resolution the
   * connection uses, so a second answer from the name server cannot swap it.
   * Behind a proxy the proxy resolves the name, so the call does not go.
   * `when_direct` checks a direct call the same way, and lets a call through
   * the owner's proxy go as the proxy resolves it, for a host the owner named.
   */
  readonly requireCheckedAddress?: true | "when_direct";
  /** A request whose answer decides nothing, such as Connect's own telemetry export or the close of an MCP session: no failure line, and not counted as a call's upstream request. */
  readonly quiet?: true;
  /** The connection's own proxy, or "direct" to skip the owner's. Unset follows the owner's proxy. */
  readonly proxy?: string;
  /**
   * Takes the socket when the upstream switches to a websocket. The call then
   * answers 101 with the upstream's head, and its clocks stop: the socket's
   * owner bounds it from there.
   */
  readonly upgrade?: (socket: Duplex, head: Buffer) => void;
}

/**
 * The check a call with `requireCheckedAddress` makes, asked before any call,
 * by the same resolver. A name that does not resolve is left to the call.
 * Behind a proxy it cannot tell whether the bypass list sends the call direct,
 * so a `when_direct` call is checked then, when it connects.
 */
export const checkedAddressRefusal = (url: URL, mode: true | "when_direct", proxy?: string): Promise<OutboundRefusal | undefined> => {
  const literal = literalAddressIsPublic(url.hostname);
  if (literal !== undefined) return Promise.resolve(literal ? undefined : "address_not_public");
  if (outboundAgent(url.protocol === "https:" ? "https:" : "http:", proxy) !== undefined) return Promise.resolve(mode === true ? "proxy_cannot_check" : undefined);
  return new Promise((resolve) => publicLookup(url.hostname, undefined, (error) => resolve(error?.code === "ENOTPUBLIC" ? "address_not_public" : undefined)));
};

/**
 * One call, tried once more when the first try failed before any byte of the
 * request left Connect. A second try then cannot repeat an effect, so it is
 * safe for any method. The whole-call clock covers both tries.
 */
export const sendOutbound = (request: OutboundRequest): Promise<OutboundResponse> => {
  const started = Date.now();
  return sendOnce(request).catch((error: unknown) => {
    const left = request.overallTimeoutMs === undefined ? undefined : request.overallTimeoutMs - (Date.now() - started);
    const retried = error instanceof OutboundTransportError && error.dispatch === "not_sent" && error.phase !== undefined && retriedCodes.has(error.code ?? "");
    if (!retried || request.stop?.aborted === true || request.withdrawn?.() || (left !== undefined && left <= 0)) throw error;
    return sendOnce({ ...request, overallTimeoutMs: left });
  });
};

const sendOnce = ({ url, method, headers = {}, body, timeoutMs, overallTimeoutMs, maximumBytes, complete, incremental, stop, requireCheckedAddress, quiet, proxy, upgrade }: OutboundRequest): Promise<OutboundResponse> =>
  new Promise((resolve, reject) => {
    let target: URL;
    try { target = new URL(url); } catch { reject(new OutboundTransportError("the address is not a URL", "not_sent")); return; }
    if (target.protocol !== "http:" && target.protocol !== "https:") { reject(new OutboundTransportError("only HTTP addresses can be called", "not_sent")); return; }
    if (stop?.aborted === true) { reject(new OutboundTransportError("the call was stopped before it was sent", "not_sent")); return; }
    if (requireCheckedAddress !== undefined && literalAddressIsPublic(target.hostname) === false) { reject(new OutboundTransportError(`${target.hostname} is not a public address`, "not_sent", undefined, "address_not_public")); return; }

    // One answer only. Ending a stream early destroys the request, and a
    // destroyed request raises afterwards; that raise must not overturn an
    // answer this call already gave.
    let settled = false;
    const started = Date.now();
    const host = target.hostname.replace(/^\[|\]$/g, "");
    const steps = stepClock(host, quiet === true);
    const traced = quiet ? undefined : upstreamMark();
    const send = target.protocol === "https:" ? secureRequest : insecureRequest;
    // Several standards-compliant public APIs (notably GitHub's published
    // OpenAPI 3.1 server) reject an otherwise valid request with no
    // User-Agent.  It is connection-neutral metadata, never owner identity or
    // credential material.  Preserve an explicitly supplied value so a
    // protocol with its own contractual user agent can still use it.
    const requestHeaders = Object.keys(headers).some((name) => name.toLowerCase() === "user-agent")
      ? headers
      : { "user-agent": "Enclavis-Connect/0.1", ...headers };
    const outboundHeaders = { ...requestHeaders };
    if (body !== undefined) outboundHeaders["content-length"] = String(Buffer.byteLength(body));
    const agent = outboundAgent(target.protocol, proxy);
    if (requireCheckedAddress === true && agent !== undefined) { reject(new OutboundTransportError("Connect cannot check this address through your proxy", "not_sent", undefined, "proxy_cannot_check")); return; }
    let request: ClientRequest;
    try {
      request = send(
      {
        protocol: target.protocol,
        // An address written in IPv6 form arrives with its brackets. The core
        // client wants the address without them, and would otherwise look up
        // the brackets as if they were a name.
        hostname: host,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method,
        headers: outboundHeaders,
        // A checked call opens its own connection. A kept socket was opened
        // by an earlier call's lookup, so reusing it would skip this check.
        // The proxy agent asks this lookup only for a host its bypass list
        // sends direct, so that call is checked like any direct call.
        ...(requireCheckedAddress !== undefined ? { agent: agent ?? false, lookup: publicLookup } : { agent }),
      },
      (response) => {
        steps.enter("response_head");
        heard();
        const received: Record<string, string> = {};
        for (const [name, value] of Object.entries(response.headers)) received[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value ?? "");
        // The bytes are kept as they arrived and read as text once, at the end.
        // A character may be split across two network reads, and decoding each
        // read on its own would store a name or a schema the upstream never
        // sent.
        const chunks: Buffer[] = [];
        // Only the early-stop predicate needs the answer as it grows.
        const decoder = complete === undefined ? undefined : new StringDecoder("utf8");
        let text = "";
        let read = 0;
        const answer = (): void => {
          if (settled) return;
          let value = "";
          const ok = (response.statusCode ?? 0) >= 200 && (response.statusCode ?? 0) <= 299;
          const media = ok && incremental === undefined && /^((image|audio)\/[\w.+-]+|application\/octet-stream)$/.test((received["content-type"] ?? "").split(";")[0]!.trim().toLowerCase()) ? Buffer.concat(chunks) : undefined;
          if (media === undefined && (incremental === undefined || !ok)) {
            try { value = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)); }
            catch { fail(new Error("the answer was not valid text")); return; }
          }
          finish();
          steps.noteSlow("answered");
          traced?.({ status: response.statusCode ?? 0 });
          resolve({ status: response.statusCode ?? 0, headers: received, body: value, ...(media === undefined ? {} : { media }) });
        };
        // A whole answer is given now, and the rest of the body drains so the
        // agent keeps the socket for the next call instead of a new handshake.
        // A body that does not end soon is cut, as is any failed answer.
        const answerEarly = (): void => {
          answer();
          const cut = setTimeout(() => { response.destroy(); request.destroy(); }, drainGraceMs);
          cut.unref();
          response.once("close", () => clearTimeout(cut));
          response.resume();
        };
        // Nothing may be delivered to the caller before the head, because the
        // caller cannot send a status after it has sent a byte.
        if (incremental !== undefined) {
          try { incremental.head(response.statusCode ?? 0, received); }
          catch (error) { response.destroy(); request.destroy(); fail(error instanceof Error ? error : new Error("the incremental response callback failed")); return; }
        }
        response.on("data", (chunk: Buffer) => {
          if (settled) return;
          heard();
          read += chunk.byteLength;
          // An upstream that never stops answering must not exhaust memory, so
          // the read stops at the cap and the call fails rather than truncating
          // into something that might still parse.
          if (read > maximumBytes) { fail(coded("the answer was larger than this call accepts", "answer_too_large")); response.destroy(); return; }
          if (incremental !== undefined) {
            if ((response.statusCode ?? 0) < 200 || (response.statusCode ?? 0) > 299) chunks.push(chunk);
            let room: boolean;
            try {
              room = incremental.chunk(chunk);
              // The answer is whole. Nothing more is waited for, and the read is
              // ended here rather than by a clock.
              if (incremental.done?.() === true) { answerEarly(); return; }
            } catch (error) {
              response.destroy();
              request.destroy();
              fail(error instanceof Error ? error : new Error("the incremental response callback failed"));
              return;
            }
            // A receiver that cannot keep up must not have bytes piled up for
            // it. The upstream waits instead.
            if (room === false && incremental.drain !== undefined) {
              response.pause();
              incremental.drain().then(() => { if (!settled) response.resume(); }, () => { request.destroy(new Error("the receiver stopped reading")); });
            }
            return;
          }
          chunks.push(chunk);
          if (decoder !== undefined) {
            text += decoder.write(chunk);
            try { if (complete?.(text) === true) answerEarly(); }
            catch (error) { response.destroy(); request.destroy(); fail(error instanceof Error ? error : new Error("the response completion callback failed")); }
          }
        });
        response.on("end", () => {
          if (settled) return;
          try { incremental?.end?.(); answer(); }
          catch (error) { fail(error instanceof Error ? error : new Error("the incremental response callback failed")); }
        });
        response.on("error", fail);
      },
      );
    } catch (error) {
      rejectTransport(error instanceof Error ? error : new Error("the outbound call failed"));
      return;
    }

    function rejectTransport(error: Error): void {
      // Until the connection is open, and secure where it must be, no byte of
      // the request can have left Connect, so the call is proved not sent.
      const { phase } = steps;
      const sent = phase === "request_written" || phase === "response_head";
      const notPublic = (error as NodeJS.ErrnoException).code === "ENOTPUBLIC";
      // Before the tunnel opens, a failure is the proxy's, so the message names it.
      const via = phase === "lookup" || phase === "connect" ? outboundProxyName(target.protocol === "https:" ? "https:" : "http:", host, Number(target.port || (target.protocol === "https:" ? 443 : 80)), proxy) : undefined;
      const message = via === undefined || error.message.startsWith("the proxy ") ? error.message : `the proxy ${via} could not be used: ${error.message}`;
      const failed = new OutboundTransportError(message, sent ? "possibly_sent" : "not_sent", error, notPublic ? "address_not_public" : undefined, phase);
      traced?.({ code: failed.code ?? "none", phase });
      steps.noteSlow("failed");
      if (!quiet) console.error(JSON.stringify({ event: "outbound_transport_failed", host, phase, code: failed.code ?? "none", dispatch: failed.dispatch, elapsedMs: Date.now() - started }));
      reject(failed);
    }

    // A phone folder scan reuses one signal for many requests. Release each finished
    // request now, rather than retaining its socket and buffers until the scan aborts.
    function finish(): void {
      settled = true;
      clearTimeout(deadline);
      clearTimeout(ceiling);
      clearTimeout(opening);
      stop?.removeEventListener("abort", stopped);
    }
    function fail(error: Error): void {
      if (settled) return;
      finish();
      // A failed call never leaves its socket for another call to reuse.
      request.destroy();
      rejectTransport(error);
    }

    // Four clocks: one for a socket that goes quiet, one for the whole call,
    // the socket's own, and one for opening the connection. The whole-call
    // clock is never reset, so an upstream that answers one slow byte at a
    // time still ends. Each failure names its clock.
    // The socket's own clock is the agent's while the socket connects: five
    // seconds for Node's shared agent.
    // A proxy tunnel still opening may swallow the destroy without an error event, so each clock
    // also settles the call itself.
    const abandon = (error: Error): void => { request.destroy(error); fail(error); };
    const expire = (): void => { abandon(coded("the address did not answer in time", "quiet_timeout")); };
    let deadline = setTimeout(expire, timeoutMs);
    // An answer still arriving is not a call that has hung, so the quiet clock starts again
    // with the head and with every piece, whoever reads them. The whole-call clock does not.
    const heard = (): void => { clearTimeout(deadline); deadline = setTimeout(expire, timeoutMs); };
    const ceiling = overallTimeoutMs === undefined ? undefined : setTimeout(() => { abandon(coded("the call reached the longest time allowed", "call_timeout")); }, overallTimeoutMs);
    request.setTimeout(timeoutMs, () => { abandon(coded("the address did not answer in time", "socket_timeout")); });
    // The quiet clock alone would let one dead TLS handshake hold the call for
    // all of it, which may be a minute; opening gets its own shorter clock.
    const opening = setTimeout(() => { if (steps.phase !== "request_written" && steps.phase !== "response_head") abandon(coded("the address did not open a connection in time", "open_timeout")); }, Math.min(timeoutMs, openAttemptMs)).unref();
    const stopped = (): void => abandon(coded("the call was stopped", "stopped"));
    request.on("error", fail);
    request.once("socket", steps.watch);
    if (upgrade !== undefined) request.once("upgrade", (response, socket: Socket, head: Buffer) => {
      if (settled) { socket.destroy(); return; }
      finish();
      socket.setTimeout(0);
      steps.noteSlow("answered");
      traced?.({ status: 101 });
      const received: Record<string, string> = {};
      for (const [name, value] of Object.entries(response.headers)) received[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value ?? "");
      resolve({ status: 101, headers: received, body: "" });
      upgrade(socket, head);
    });
    stop?.addEventListener("abort", stopped, { once: true });

    try { request.end(body ?? undefined); } catch (error) { fail(error instanceof Error ? error : new Error("the outbound call failed")); }
  });

/**
 * Whether the owner's credential may travel to this address.
 *
 * Plain HTTP puts a credential on the wire for anything on the path to take,
 * and lets anything on the path answer in the upstream's name. The one address
 * where that cannot happen is this machine, and that is also where a local
 * model runs, so loopback is the single exception.
 */
export const mayCarryCredential = (url: string): boolean => {
  let target: URL;
  try { target = new URL(url); } catch { return false; }
  if (target.protocol === "https:") return true;
  if (target.protocol !== "http:") return false;
  const host = target.hostname.replace(/^\[|\]$/g, "");
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
};

/**
 * One POST to an address on this Mac that Connect itself runs: its own tool
 * endpoint or the browser relay. It goes direct, never through the owner's
 * proxy, and like every call here it does not use `fetch`, which cannot read
 * an answer in the shipped daemon. It waits as long as the answer takes,
 * because a tool call may wait for the person.
 */
export const sendLoopback = (url: string, headers: Readonly<Record<string, string>>, body: string, signal?: AbortSignal): Promise<{ readonly status: number; readonly body: string }> => new Promise((resolve, reject) => {
  const target = new URL(url);
  if (target.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(target.hostname)) { reject(new OutboundTransportError("only an address on this Mac can be called here", "not_sent")); return; }
  const request = insecureRequest(target, { method: "POST", agent: false, signal, headers: { ...headers, "content-length": String(Buffer.byteLength(body)) } }, (response) => {
    const decoder = new StringDecoder("utf8");
    let text = "";
    response.on("data", (chunk: Buffer) => { text += decoder.write(chunk); });
    response.on("end", () => resolve({ status: response.statusCode ?? 0, body: text + decoder.end() }));
    response.on("error", reject);
  });
  request.on("error", reject);
  request.end(body);
});
