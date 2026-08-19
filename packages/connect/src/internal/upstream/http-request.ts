import { request as insecureRequest } from "node:http";
import { request as secureRequest } from "node:https";
import { StringDecoder } from "node:string_decoder";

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
}

export interface OutboundRequest {
  readonly url: string;
  readonly method: "GET" | "POST";
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs: number;
  readonly maximumBytes: number;
  /**
   * Passes the answer on as it arrives, for a caller that is relaying it.
   *
   * A model answering a token at a time must reach the agent a token at a time,
   * so nothing is held here when this is set: the head goes out as soon as it
   * is known, each piece follows, and the promise resolves with an empty body
   * because the whole answer has already been delivered. The clock becomes an
   * idle clock, because an answer still arriving is not a call that has hung.
   */
  readonly incremental?: {
    head(status: number, headers: Readonly<Record<string, string>>): void;
    chunk(text: string): void;
  };
  /**
   * Ends the read early once the answer is complete.
   *
   * A server that answers over an event stream may hold the connection open
   * after it has said everything the caller asked for. Without this the call
   * would wait for a close that never comes and fail on time instead.
   */
  readonly complete?: (soFar: string) => boolean;
}

export const sendOutbound = ({ url, method, headers = {}, body, timeoutMs, maximumBytes, complete, incremental }: OutboundRequest): Promise<OutboundResponse> =>
  new Promise((resolve, reject) => {
    let target: URL;
    try { target = new URL(url); } catch { reject(new Error("the address is not a URL")); return; }
    if (target.protocol !== "http:" && target.protocol !== "https:") { reject(new Error("only HTTP addresses can be called")); return; }

    // One answer only. Ending a stream early destroys the request, and a
    // destroyed request raises afterwards; that raise must not overturn an
    // answer this call already gave.
    let settled = false;
    const send = target.protocol === "https:" ? secureRequest : insecureRequest;
    const request = send(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method,
        headers: { ...headers, ...(body === undefined ? {} : { "content-length": String(Buffer.byteLength(body)) }) },
      },
      (response) => {
        const received: Record<string, string> = {};
        for (const [name, value] of Object.entries(response.headers)) received[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value ?? "");
        // A character may be split across two network chunks. Decoding each
        // chunk on its own would turn both halves into replacement characters,
        // and a name or a schema would be stored as something the upstream never
        // sent, so the decoder carries the remainder between chunks.
        const decoder = new StringDecoder("utf8");
        let text = "";
        let read = 0;
        const answer = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(deadline);
          resolve({ status: response.statusCode ?? 0, headers: received, body: text + decoder.end() });
        };
        // Nothing may be delivered to the caller before the head, because the
        // caller cannot send a status after it has sent a byte.
        if (incremental !== undefined) incremental.head(response.statusCode ?? 0, received);
        response.on("data", (chunk: Buffer) => {
          read += chunk.byteLength;
          // An upstream that never stops answering must not exhaust memory, so
          // the read stops at the cap and the call fails rather than truncating
          // into something that might still parse.
          if (read > maximumBytes) { response.destroy(); request.destroy(); fail(new Error("the answer was larger than this call accepts")); return; }
          const piece = decoder.write(chunk);
          if (incremental !== undefined) {
            // An answer still arriving is not a call that has hung, so the clock
            // starts again with every piece.
            clearTimeout(deadline);
            deadline = setTimeout(expire, timeoutMs);
            if (piece.length !== 0) incremental.chunk(piece);
            return;
          }
          text += piece;
          if (complete?.(text) === true) { response.destroy(); request.destroy(); answer(); }
        });
        response.on("end", answer);
        response.on("error", fail);
      },
    );

    function fail(error: Error): void {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      reject(error);
    }

    // Two clocks: one for a socket that goes quiet, and one for the whole call,
    // so an upstream that answers one slow byte at a time still ends.
    const expire = (): void => { request.destroy(new Error("the address did not answer in time")); };
    let deadline = setTimeout(expire, timeoutMs);
    request.setTimeout(timeoutMs, expire);
    request.on("error", fail);

    request.end(body ?? undefined);
  });
