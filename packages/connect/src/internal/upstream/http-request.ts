import { request as insecureRequest } from "node:http";
import { request as secureRequest } from "node:https";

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
  readonly contentType: string;
  readonly body: string;
}

export interface OutboundRequest {
  readonly url: string;
  readonly method: "GET" | "POST";
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs: number;
  readonly maximumBytes: number;
}

export const sendOutbound = ({ url, method, headers = {}, body, timeoutMs, maximumBytes }: OutboundRequest): Promise<OutboundResponse> =>
  new Promise((resolve, reject) => {
    let target: URL;
    try { target = new URL(url); } catch { reject(new Error("the address is not a URL")); return; }
    if (target.protocol !== "http:" && target.protocol !== "https:") { reject(new Error("only HTTP addresses can be called")); return; }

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
        const chunks: Buffer[] = [];
        let read = 0;
        response.on("data", (chunk: Buffer) => {
          read += chunk.byteLength;
          // An upstream that never stops answering must not exhaust memory, so
          // the read stops at the cap and the call fails rather than truncating
          // into something that might still parse.
          if (read > maximumBytes) { response.destroy(); request.destroy(); reject(new Error("the answer was larger than this call accepts")); return; }
          chunks.push(chunk);
        });
        response.on("end", () => {
          clearTimeout(deadline);
          resolve({
            status: response.statusCode ?? 0,
            contentType: String(response.headers["content-type"] ?? ""),
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        response.on("error", (error) => { clearTimeout(deadline); reject(error); });
      },
    );

    // Two clocks: one for a socket that goes quiet, and one for the whole call,
    // so an upstream that answers one slow byte at a time still ends.
    const deadline = setTimeout(() => request.destroy(new Error("the address did not answer in time")), timeoutMs);
    request.setTimeout(timeoutMs, () => request.destroy(new Error("the address did not answer in time")));
    request.on("error", (error) => { clearTimeout(deadline); reject(error); });
    request.end(body ?? undefined);
  });
