/*
 * The relay: a meeting point for a Mac and its paired devices, so the Mac opens no port.
 * A route is the fingerprint of an Ed25519 key. A Mac claims its route by signing a fresh challenge
 * with that key, so no one else can listen there, even after the relay restarts. A device dials the
 * route; the relay joins the two sockets and passes sealed frames along. It holds no key that opens
 * a frame, stores nothing, and bounds each route's links, waiting calls, message size and byte rate.
 */
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { createServer as createPlainServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer } from "node:https";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { createExpiringMap } from "../expiring-map.js";

export interface RelayOptions {
  /** The address the relay listens on. Loopback unless the person running it names another. */
  readonly host?: string;
  readonly port: number;
  /** The owner's own certificate and key. Without them the relay speaks plain http on loopback only, behind a TLS proxy on the same host. */
  readonly cert?: Buffer | string;
  readonly key?: Buffer | string;
  readonly log?: (line: Record<string, string | number>) => void;
  /** How a frame crosses from one end to the other. The relay only passes it on. */
  readonly pass?: (from: "device" | "mac", frame: Buffer, send: (frame: Buffer) => void) => void;
}
export interface Relay { readonly port: number; close(): Promise<void> }

/** One sealed Noise message is at most 65535 bytes; the rest is room for framing. */
export const RELAY_MAXIMUM_FRAME = 66 * 1024;
const bytesPerSecond = 4 * 1024 * 1024;
const burstBytes = 8 * 1024 * 1024;
const maximumSockets = 2048;
/* ponytail: fixed per route bounds; make them relay flags if one Mac ever needs more. */
const linksPerRoute = 64;
const waitingPerRoute = 16;
const answerWithinMs = 10_000;
/** How long a dial waits for the listener to accept. A busy Mac took up to 9 s, so a dialer waits longer than this. */
export const RELAY_DIAL_WAIT_MS = 20_000;
const pingEveryMs = 15_000;

export const routeOf = (publicKey: string): string => createHash("sha256").update(publicKey).digest("base64url");
/** What a listener signs to claim its route: the relay's fresh challenge, under a label no other signature uses. */
export const routeClaimSigned = (nonce: string): Buffer => Buffer.from(JSON.stringify(["enclavis relay route claim v1", nonce]));
const claimHolds = (publicKey: string, nonce: string, signature: unknown): boolean => {
  if (typeof signature !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(signature)) return false;
  try { return verify(null, routeClaimSigned(nonce), createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: publicKey }, format: "jwk" }), Buffer.from(signature, "base64url")); } catch { return false; }
};
const keyShape = /^[A-Za-z0-9_-]{43}$/;
const loopback = (host: string): boolean => host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);

/** Close codes a client reads: the claim did not check, no Mac listening on that route, the Mac did not answer, or the link broke a bound. */
export const RELAY_CLAIM_REFUSED = 4403;
export const RELAY_OFFLINE = 4404;
export const RELAY_TIMEOUT = 4408;
export const RELAY_REPLACED = 4409;
export const RELAY_BOUND = 4413;

export const startRelay = async ({ host = "127.0.0.1", port, cert, key, log = (line) => process.stdout.write(`${JSON.stringify(line)}\n`), pass = (_from, frame, send) => send(frame) }: RelayOptions): Promise<Relay> => {
  // Refused before anything binds: a relay any other machine can reach always carries the owner's own certificate.
  if ((cert === undefined || key === undefined) && !loopback(host)) throw new Error("The relay listens on an address other machines can reach only with your own TLS certificate and key. Give --cert and --key, or keep the loopback address behind a TLS proxy.");
  // The health address answers once the relay listens, for a service manager or a proxy in front.
  const health = (request: IncomingMessage, response: ServerResponse): void => { const ok = request.method === "GET" && request.url === "/health"; response.writeHead(ok ? 200 : 404, { "content-type": "application/json" }).end(ok ? '{"status":"ok"}' : '{"error":"not_found"}'); };
  const server = cert === undefined || key === undefined ? createPlainServer(health) : createServer({ cert, key, minVersion: "TLSv1.2" }, health);
  const sockets = new WebSocketServer({ server, maxPayload: RELAY_MAXIMUM_FRAME, perMessageDeflate: false });
  const listeners = new Map<string, WebSocket>();
  const dials = new Map<string, { readonly dialer: WebSocket; readonly route: string; readonly timer: NodeJS.Timeout }>();
  // Dials that ended unanswered, kept a short while so an accept that comes too late can say whose it was.
  const ended = createExpiringMap<{ readonly route: string; readonly at: number }>(60_000, 1024);
  const short = (route: string): string => route.slice(0, 6);
  // Each route's links share one byte bucket, so many links on one route cannot outrun one link's rate.
  const routes = new Map<string, { links: number; waiting: number; readonly bucket: { level: number; at: number } }>();
  const routeState = (route: string) => { let state = routes.get(route); if (state === undefined) { state = { links: 0, waiting: 0, bucket: { level: burstBytes, at: Date.now() } }; routes.set(route, state); } return state; };
  const settle = (route: string): void => { const state = routes.get(route); if (state !== undefined && state.links === 0 && state.waiting === 0) routes.delete(route); };

  const join = (device: WebSocket, mac: WebSocket, route: string): void => {
    let bytes = 0;
    const state = routeState(route);
    state.links += 1;
    const bucket = state.bucket;
    const within = (size: number): boolean => {
      const now = Date.now();
      bucket.level = Math.min(burstBytes, bucket.level + (now - bucket.at) * bytesPerSecond / 1000);
      bucket.at = now;
      bucket.level -= size;
      return bucket.level >= 0;
    };
    const wire = (from: WebSocket, to: WebSocket, side: "device" | "mac"): void => {
      from.on("message", (data: RawData, binary: boolean) => {
        const frame = Buffer.isBuffer(data) ? data : Buffer.concat(Array.isArray(data) ? data : [Buffer.from(data)]);
        if (!binary || !within(frame.length)) { from.close(RELAY_BOUND, "bound"); to.close(RELAY_BOUND, "bound"); return; }
        bytes += frame.length;
        pass(side, frame, (sent) => { if (to.readyState === to.OPEN) to.send(sent, { binary: true }); });
      });
      from.on("close", () => { if (to.readyState === to.OPEN) to.close(1000, "closed"); });
    };
    wire(device, mac, "device");
    wire(mac, device, "mac");
    device.once("close", () => { state.links -= 1; settle(route); log({ event: "link_closed", route: short(route), bytes }); });
    for (const end of [device, mac]) end.send(JSON.stringify({ type: "connected" }));
    log({ event: "link_joined", route: short(route) });
  };

  /** A claimed route: the newest socket of the same key takes over, and dead listeners are found by ping. */
  const hold = (socket: WebSocket, route: string): void => {
    listeners.get(route)?.close(RELAY_REPLACED, "replaced");
    listeners.set(route, socket);
    let alive = true;
    socket.on("pong", () => { alive = true; });
    const ping = setInterval(() => { if (!alive) { socket.terminate(); return; } alive = false; socket.ping(); }, pingEveryMs);
    socket.on("message", () => socket.close(RELAY_BOUND, "listen only"));
    socket.on("close", () => { clearInterval(ping); if (listeners.get(route) === socket) listeners.delete(route); log({ event: "listener_left", route: short(route) }); });
    socket.send(JSON.stringify({ type: "listening", route }));
    log({ event: "listener_joined", route: short(route) });
  };

  sockets.on("connection", (socket) => {
    if (sockets.clients.size > maximumSockets) { socket.close(RELAY_BOUND, "busy"); return; }
    const quiet = setTimeout(() => socket.terminate(), answerWithinMs);
    socket.once("message", (data: RawData, binary: boolean) => {
      clearTimeout(quiet);
      let asked: { type?: unknown; key?: unknown; route?: unknown; channel?: unknown };
      try { asked = binary ? {} : JSON.parse(String(data)) as typeof asked; } catch { asked = {}; }
      if (asked.type === "listen" && typeof asked.key === "string" && keyShape.test(asked.key)) {
        const publicKey = asked.key;
        const nonce = randomBytes(32).toString("base64url");
        const unclaimed = setTimeout(() => socket.terminate(), answerWithinMs);
        socket.send(JSON.stringify({ type: "challenge", nonce }));
        socket.once("message", (claimData: RawData, claimBinary: boolean) => {
          clearTimeout(unclaimed);
          let claim: { type?: unknown; signature?: unknown } = {};
          try { claim = claimBinary ? {} : JSON.parse(String(claimData)) as typeof claim; } catch { /* refused below */ }
          if (claim.type !== "claim" || !claimHolds(publicKey, nonce, claim.signature)) { log({ event: "claim_refused", route: short(routeOf(publicKey)) }); socket.close(RELAY_CLAIM_REFUSED, "claim"); return; }
          hold(socket, routeOf(publicKey));
        });
        return;
      }
      if (asked.type === "dial" && typeof asked.route === "string" && keyShape.test(asked.route)) {
        const route = asked.route;
        const listener = listeners.get(route);
        if (listener === undefined) { log({ event: "dial_refused", route: short(route) }); socket.close(RELAY_OFFLINE, "offline"); return; }
        const state = routeState(route);
        if (state.waiting >= waitingPerRoute || state.links + state.waiting >= linksPerRoute) { log({ event: "dial_bounded", route: short(route) }); socket.close(RELAY_BOUND, "busy"); return; }
        state.waiting += 1;
        const channel = randomBytes(16).toString("base64url");
        const at = Date.now();
        dials.set(channel, { dialer: socket, route, timer: setTimeout(() => { if (dials.delete(channel)) { state.waiting -= 1; settle(route); ended.set(channel, { route, at }); } log({ event: "dial_timeout", route: short(route), waitMs: RELAY_DIAL_WAIT_MS }); socket.close(RELAY_TIMEOUT, "timeout"); }, RELAY_DIAL_WAIT_MS) });
        socket.once("close", () => { const dial = dials.get(channel); if (dial !== undefined) { clearTimeout(dial.timer); dials.delete(channel); state.waiting -= 1; settle(route); ended.set(channel, { route, at }); } });
        listener.send(JSON.stringify({ type: "call", channel }));
        log({ event: "dial", route: short(route) });
        return;
      }
      if (asked.type === "accept" && typeof asked.channel === "string") {
        const dial = dials.get(asked.channel);
        if (dial === undefined) { const late = ended.get(asked.channel); log({ event: "accept_late", ...(late && { route: short(late.route), waitMs: Date.now() - late.at }) }); socket.close(RELAY_TIMEOUT, "gone"); return; }
        clearTimeout(dial.timer);
        dials.delete(asked.channel);
        routeState(dial.route).waiting -= 1;
        join(dial.dialer, socket, dial.route);
        return;
      }
      socket.close(RELAY_BOUND, "unknown");
    });
  });

  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, host, () => resolve()); });
  const address = server.address();
  const bound = typeof address === "object" && address !== null ? address.port : port;
  log({ event: "relay_started", host, port: bound });
  return {
    port: bound,
    close: async () => {
      for (const socket of sockets.clients) socket.terminate();
      await new Promise<void>((resolve) => { sockets.close(() => resolve()); });
      await new Promise<void>((resolve) => { server.close(() => resolve()); });
    },
  };
};
