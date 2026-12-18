/*
 * A WebSocket to a service on the Mac, carried as one stream on the sealed link (link-web.ts). It
 * acts as the browser's own WebSocket, so a web app can take it in place of one. The Mac opens only
 * the services and paths it was told to; any other path is refused, and this socket then closes
 * with 1006 after an error event that says the status, as a browser's own WebSocket does.
 */
import { concatBytes } from "@noble/hashes/utils.js";
import { CHUNK, Frame, isRecord, isText, parseJson, type PhoneLink, type Stream } from "./link-web.js";

type Bytes = Uint8Array;
const lastPart = 0x80;
const binaryMessage = 2;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class SealedWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;
  readonly extensions = "";
  readonly bufferedAmount = 0;
  binaryType: BinaryType = "arraybuffer";
  onopen: ((event: Event) => unknown) | null = null;
  onmessage: ((event: MessageEvent) => unknown) | null = null;
  onerror: ((event: Event) => unknown) | null = null;
  onclose: ((event: CloseEvent) => unknown) | null = null;
  #state = 0;
  #protocol = "";
  #stream: Stream | undefined;
  #parts: Bytes[] = [];

  constructor(link: PhoneLink, readonly url: string, protocols: string | readonly string[] = []) {
    super();
    let status = 0;
    const refusal: Bytes[] = [];
    void link.open(Frame.Upgrade, encoder.encode(JSON.stringify({ path: url, protocols: typeof protocols === "string" ? [protocols] : protocols })), {
      head: (code) => { status = code; },
      body: (chunk) => refusal.push(chunk.slice()),
      end: () => this.#ended(1006, "", `The Mac refused this WebSocket (${status}): ${decoder.decode(concatBytes(...refusal))}`),
      fail: (error) => this.#ended(1006, "", error.message),
      frame: (type, payload) => this.#frame(type, payload),
    }).then((stream) => { this.#stream = stream; if (this.#state === SealedWebSocket.CLOSED) stream.reset(); }, (error: Error) => this.#ended(1006, "", error.message));
  }

  get readyState(): number { return this.#state; }
  get protocol(): string { return this.#protocol; }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.#state === SealedWebSocket.CONNECTING) throw new DOMException("The WebSocket is not open yet.", "InvalidStateError");
    if (this.#state !== SealedWebSocket.OPEN) return;
    const binary = typeof data !== "string";
    const message = typeof data === "string" ? encoder.encode(data) : data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    for (let at = 0; at === 0 || at < message.length; at += CHUNK) {
      this.#stream?.send(Frame.Message, concatBytes(Uint8Array.of((at + CHUNK >= message.length ? lastPart : 0) | (binary ? binaryMessage : 1)), message.subarray(at, at + CHUNK)));
    }
  }

  close(code?: number, reason = ""): void {
    if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999)) throw new DOMException("The close code must be 1000 or from 3000 to 4999.", "InvalidAccessError");
    const said = encoder.encode(reason);
    if (said.length > 123) throw new DOMException("The close reason must be at most 123 bytes.", "SyntaxError");
    if (this.#state === SealedWebSocket.CONNECTING) { this.#stream?.reset(); this.#ended(1006, "", "The WebSocket was closed before it opened."); return; }
    if (this.#state !== SealedWebSocket.OPEN) return;
    this.#state = SealedWebSocket.CLOSING;
    this.#stream?.send(Frame.Close, code === undefined ? new Uint8Array(0) : concatBytes(Uint8Array.of(code >> 8, code & 0xff), said));
  }

  #frame(type: number, payload: Bytes): void {
    if (type === Frame.Accepted && this.#state === SealedWebSocket.CONNECTING) {
      const accepted = parseJson(decoder.decode(payload));
      this.#protocol = isRecord(accepted) && isText(accepted.protocol) ? accepted.protocol : "";
      this.#state = SealedWebSocket.OPEN;
      this.#fire(new Event("open"));
    } else if (type === Frame.Message && payload.length > 0) {
      this.#parts.push(payload.slice(1));
      if ((payload[0]! & lastPart) === 0) return;
      const message = concatBytes(...this.#parts.splice(0));
      if (this.#state !== SealedWebSocket.OPEN) return;
      const data = (payload[0]! & 0x0f) !== binaryMessage ? decoder.decode(message) : this.binaryType === "blob" ? new Blob([message]) : message.buffer;
      this.#fire(new MessageEvent("message", { data }));
    } else if (type === Frame.Close) {
      const code = payload.length >= 2 ? (payload[0]! << 8) | payload[1]! : 1005;
      this.#ended(code, decoder.decode(payload.subarray(2)), code === 1006 ? "The service on the Mac dropped the WebSocket." : undefined);
    }
  }

  /** Closed for good: an error event first when it did not close cleanly, then the close event. */
  #ended(code: number, reason: string, error?: string): void {
    if (this.#state === SealedWebSocket.CLOSED) return;
    this.#state = SealedWebSocket.CLOSED;
    this.#stream?.forget();
    if (error !== undefined) this.#fire(new ErrorEvent("error", { message: error }));
    this.#fire(new CloseEvent("close", { code, reason, wasClean: error === undefined }));
  }

  #fire(event: Event): void {
    const handler = { open: this.onopen, message: this.onmessage, error: this.onerror, close: this.onclose }[event.type] as ((event: Event) => unknown) | null | undefined;
    handler?.call(this, event);
    this.dispatchEvent(event);
  }
}

/** A WebSocket to path on the Mac over this sealed link, asking for these subprotocols. */
export const createSealedWebSocket = (link: PhoneLink, path: string, protocols?: string | readonly string[]): SealedWebSocket => new SealedWebSocket(link, path, protocols);
