/*
 * What both ends of a reach link share: reaching the relay, the pairing code, the keys
 * derived from it, and the frames that carry HTTP requests inside the sealed link.
 */
import { createPrivateKey, createPublicKey, hkdfSync, type KeyObject, randomInt, sign } from "node:crypto";
import WebSocket, { type RawData } from "ws";
import type { CipherState } from "./noise.js";
import { NoiseFailure } from "./noise.js";
import { RELAY_DIAL_WAIT_MS, RELAY_MAXIMUM_FRAME, routeClaimSigned, routeOf } from "./relay.js";
export { routeOf } from "./relay.js";

export const LINK_PROLOGUE = "enclavis-connect-link-v1";
/** What a device that holds no member key yet says first, so the Mac answers it with sign in alone. */
export const SIGN_IN_HELLO = "enclavis team sign in";
export const PAIR_PROLOGUE = "enclavis-connect-pair-v1";
export const derive = (secret: Buffer, info: string): Buffer => Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), info, 32));

/** An Ed25519 key from a 32 byte seed, and its public half as the 43 letter text the relay and team read. */
const ed25519Private = Buffer.from("302e020100300506032b657004220420", "hex");
const ed25519From = (seed: Buffer): { readonly privateKey: KeyObject; readonly publicKey: string } => {
  const privateKey = createPrivateKey({ key: Buffer.concat([ed25519Private, seed]), format: "der", type: "pkcs8" });
  return { privateKey, publicKey: String(createPublicKey(privateKey).export({ format: "jwk" }).x) };
};
/** A relay route is the fingerprint of the key that claims it, so only the holder of that key can listen there. */
export type RouteKey = ReturnType<typeof ed25519From> & { readonly route: string };
export const routeKey = (seed: Buffer): RouteKey => { const key = ed25519From(seed); return { ...key, route: routeOf(key.publicKey) }; };

/*
 * A device's approval key: Ed25519, derived from the device's own link key, so only that device can
 * sign. The signature covers the call, its waiting step, the digest of the card the member read, and
 * the answer, so it fits no other approval and no other answer.
 */
export const deviceApproveKey = (linkPrivateKey: Buffer): { readonly privateKey: KeyObject; readonly approveKey: string } => {
  const { privateKey, publicKey } = ed25519From(derive(linkPrivateKey, "enclavis device approve"));
  return { privateKey, approveKey: publicKey };
};
export const approvalSigned = (invocationId: string, continuationId: string, decisionDigest: string, decision: string): Buffer =>
  Buffer.from(JSON.stringify(["enclavis device approval v1", invocationId, continuationId, decisionDigest, decision]));

/* The pairing code: 20 symbols of Crockford base32, 100 bits, shown in groups of four. */
const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const newPairingCode = (): string => Array.from({ length: 20 }, () => alphabet[randomInt(32)]).join("");
export const showCode = (code: string): string => code.match(/.{4}/g)!.join(" ");
export const readCode = (typed: string): string | undefined => {
  const code = typed.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  return /^[0-9A-HJKMNP-TV-Z]{20}$/.test(code) ? code : undefined;
};
/** The relay route the code meets at, with its claim key, and the secret the handshake mixes in. Neither is the code. */
export const pairingKeys = (code: string) => ({ meet: routeKey(derive(Buffer.from(code), "enclavis pairing rendezvous")), psk: derive(Buffer.from(code), "enclavis pairing psk") });
/** The six digits a new phone shows after the pairing handshake. The owner types them in the window, so a QR seen by someone else pairs nothing. */
export const phoneMatchingCode = (handshakeHash: Buffer): string => String(derive(handshakeHash, "enclavis phone pair v1").readUInt32BE(0) % 1_000_000).padStart(6, "0");

export class RelayRefused extends Error { constructor(readonly code: number) { super(`The relay closed the link (${code}).`); } }

/** Opens a relay socket, says what it is for, signs the relay's challenge when it claims a route, and waits for the answer. A dial outwaits the relay's own wait for the Mac. */
export const openRelay = async (url: string, first: Record<string, string>, expect: "listening" | "connected", waitMs = first.type === "dial" ? RELAY_DIAL_WAIT_MS + 5_000 : 15_000, claim?: KeyObject): Promise<{ readonly socket: WebSocket; readonly answer: Record<string, unknown> }> => {
  if (!url.startsWith("wss://")) throw new Error("The relay address must start with wss://.");
  const socket = new WebSocket(url, { maxPayload: RELAY_MAXIMUM_FRAME, perMessageDeflate: false, handshakeTimeout: waitMs });
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.terminate(); reject(new RelayRefused(4408)); }, waitMs);
    socket.once("open", () => socket.send(JSON.stringify(first)));
    socket.once("error", (error) => { clearTimeout(timer); reject(error); });
    socket.once("close", (code) => { clearTimeout(timer); reject(new RelayRefused(code)); });
    let signed = false;
    const onMessage = (data: RawData, binary: boolean): void => {
      let answer: Record<string, unknown> = {};
      try { answer = binary ? {} : JSON.parse(String(data)) as Record<string, unknown>; } catch { /* checked below */ }
      if (answer.type === "challenge" && claim !== undefined && !signed && typeof answer.nonce === "string") { signed = true; socket.send(JSON.stringify({ type: "claim", signature: sign(null, routeClaimSigned(answer.nonce), claim).toString("base64url") })); return; }
      socket.off("message", onMessage);
      clearTimeout(timer);
      if (answer.type !== expect) { socket.terminate(); reject(new RelayRefused(4400)); return; }
      socket.removeAllListeners("close");
      socket.removeAllListeners("error");
      socket.on("error", () => undefined);
      resolve({ socket, answer });
    };
    socket.on("message", onMessage);
  });
};

/** Hands out the binary messages of a socket in order, one per call. */
export const inbox = (socket: WebSocket) => {
  const queued: Buffer[] = [];
  let waiting: { resolve: (message: Buffer) => void; reject: (error: Error) => void } | undefined;
  let ended = false;
  const onMessage = (data: RawData) => {
    const message = Buffer.isBuffer(data) ? data : Buffer.concat(Array.isArray(data) ? data : [Buffer.from(data)]);
    if (waiting !== undefined) { const taker = waiting; waiting = undefined; taker.resolve(message); } else queued.push(message);
  };
  const onClose = () => { ended = true; waiting?.reject(new NoiseFailure()); waiting = undefined; };
  socket.on("message", onMessage);
  socket.on("close", onClose);
  return {
    next: (waitMs = 10_000): Promise<Buffer> => {
      const ready = queued.shift();
      if (ready !== undefined) return Promise.resolve(ready);
      if (ended) return Promise.reject(new NoiseFailure());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { waiting = undefined; reject(new NoiseFailure()); }, waitMs);
        waiting = { resolve: (message) => { clearTimeout(timer); resolve(message); }, reject: (error) => { clearTimeout(timer); reject(error); } };
      });
    },
    /** Stops taking messages, so the link's own reader takes the rest. */
    stop: (): Buffer[] => { socket.off("message", onMessage); socket.off("close", onClose); return queued.splice(0); },
  };
};

/**
 * One stream id carries one request or one WebSocket. A WebSocket opens with Upgrade ({ path,
 * protocols }) and is Accepted ({ protocol }) or refused with ResponseHead, ResponseBody and
 * ResponseEnd. Each Message frame is one byte, 0x80 on the last part of a message plus 1 for
 * text or 2 for binary, then at most CHUNK bytes of the message. Close is a two byte code and the
 * reason, or nothing for no code. Close on stream 0 says why the Mac ends the whole link, as a code
 * in UTF-8, such as phone_remote_off. A device that does not know it drops it.
 */
export const Frame = { RequestHead: 1, RequestBody: 2, RequestEnd: 3, ResponseHead: 4, ResponseBody: 5, ResponseEnd: 6, Reset: 7, Ping: 8, Pong: 9, Hello: 10, Removed: 11, Upgrade: 12, Accepted: 13, Message: 14, Close: 15 } as const;
export type Frame = (typeof Frame)[keyof typeof Frame];
/** Body bytes per frame, so a frame and its seal fit one Noise message. */
export const CHUNK = 60_000;

/**
 * A finished handshake on a socket. Every frame is sealed with the next nonce, so any frame the
 * relay alters, replays, drops or reorders fails to open, and the link ends instead of going on wrong.
 */
export const sealedLink = (socket: WebSocket, keys: { readonly send: CipherState; readonly receive: CipherState }, early: readonly Buffer[], onFrame: (type: Frame, stream: number, payload: Buffer) => void, onEnd: (reason: "closed" | "broken") => void) => {
  let ended = false;
  // A link closed on purpose lets frames already sent go first. A broken one stops at once.
  const end = (reason: "closed" | "broken"): void => { if (ended) return; ended = true; if (reason === "closed") socket.close(1000); else socket.terminate(); onEnd(reason); };
  const take = (message: Buffer): void => {
    if (ended) return;
    let frame: Buffer;
    try { frame = keys.receive.open(message); } catch { end("broken"); return; }
    if (frame.length < 5) { end("broken"); return; }
    onFrame(frame[0] as Frame, frame.readUInt32BE(1), frame.subarray(5));
  };
  // Messages that came with the handshake are read first, once the caller holds this link.
  queueMicrotask(() => { for (const message of early) take(message); });
  socket.on("message", (data: RawData) => take(Buffer.isBuffer(data) ? data : Buffer.concat(Array.isArray(data) ? data : [Buffer.from(data)])));
  socket.on("close", () => end("closed"));
  socket.on("error", () => end("closed"));
  return {
    send: (type: Frame, stream: number, payload: Buffer = Buffer.alloc(0)): boolean => {
      if (ended || socket.readyState !== socket.OPEN) return false;
      const head = Buffer.alloc(5);
      head[0] = type;
      head.writeUInt32BE(stream, 1);
      socket.send(keys.send.seal(Buffer.concat([head, payload])), { binary: true });
      return true;
    },
    end: () => end("closed"),
    get ended() { return ended; },
  };
};
export type SealedLink = ReturnType<typeof sealedLink>;
