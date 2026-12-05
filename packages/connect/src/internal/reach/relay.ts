/*
 * The relay: a meeting point for a Mac and its paired devices, so the Mac opens no port.
 * A Mac listens on a route it proves by a secret listen key; a device dials that route;
 * the relay joins the two sockets and passes sealed frames along. It holds no key that
 * opens a frame, stores nothing, and bounds every link's message size and byte rate.
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer as createPlainServer } from "node:http";
import { createServer } from "node:https";
import { WebSocketServer, type RawData, type WebSocket } from "ws";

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
const answerWithinMs = 10_000;
const pingEveryMs = 15_000;

export const routeOf = (listenKey: string): string => createHash("sha256").update(listenKey).digest("base64url");
const keyShape = /^[A-Za-z0-9_-]{43}$/;
const loopback = (host: string): boolean => host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);

/** Close codes a client reads: no Mac listening on that route, the Mac did not answer, or the link broke a bound. */
export const RELAY_OFFLINE = 4404;
export const RELAY_TIMEOUT = 4408;
export const RELAY_REPLACED = 4409;
export const RELAY_BOUND = 4413;

export const startRelay = async ({ host = "127.0.0.1", port, cert, key, log = (line) => process.stdout.write(`${JSON.stringify(line)}\n`), pass = (_from, frame, send) => send(frame) }: RelayOptions): Promise<Relay> => {
  // Refused before anything binds: a relay any other machine can reach always carries the owner's own certificate.
  if ((cert === undefined || key === undefined) && !loopback(host)) throw new Error("The relay listens on an address other machines can reach only with your own TLS certificate and key. Give --cert and --key, or keep the loopback address behind a TLS proxy.");
  const server = cert === undefined || key === undefined ? createPlainServer() : createServer({ cert, key, minVersion: "TLSv1.2" });
  const sockets = new WebSocketServer({ server, maxPayload: RELAY_MAXIMUM_FRAME, perMessageDeflate: false });
  const listeners = new Map<string, WebSocket>();
  const dials = new Map<string, { readonly dialer: WebSocket; readonly route: string; readonly timer: NodeJS.Timeout }>();
  const short = (route: string): string => route.slice(0, 6);

  const join = (device: WebSocket, mac: WebSocket, route: string): void => {
    let bytes = 0;
    const bucket = { level: burstBytes, at: Date.now() };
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
    device.once("close", () => log({ event: "link_closed", route: short(route), bytes }));
    for (const end of [device, mac]) end.send(JSON.stringify({ type: "connected" }));
    log({ event: "link_joined", route: short(route) });
  };

  sockets.on("connection", (socket) => {
    if (sockets.clients.size > maximumSockets) { socket.close(RELAY_BOUND, "busy"); return; }
    const quiet = setTimeout(() => socket.terminate(), answerWithinMs);
    socket.once("message", (data: RawData, binary: boolean) => {
      clearTimeout(quiet);
      let asked: { type?: unknown; key?: unknown; route?: unknown; channel?: unknown };
      try { asked = binary ? {} : JSON.parse(String(data)) as typeof asked; } catch { asked = {}; }
      if (asked.type === "listen" && typeof asked.key === "string" && keyShape.test(asked.key)) {
        const route = routeOf(asked.key);
        listeners.get(route)?.close(RELAY_REPLACED, "replaced");
        listeners.set(route, socket);
        let alive = true;
        socket.on("pong", () => { alive = true; });
        const ping = setInterval(() => { if (!alive) { socket.terminate(); return; } alive = false; socket.ping(); }, pingEveryMs);
        socket.on("message", () => socket.close(RELAY_BOUND, "listen only"));
        socket.on("close", () => { clearInterval(ping); if (listeners.get(route) === socket) listeners.delete(route); log({ event: "listener_left", route: short(route) }); });
        socket.send(JSON.stringify({ type: "listening", route }));
        log({ event: "listener_joined", route: short(route) });
        return;
      }
      if (asked.type === "dial" && typeof asked.route === "string" && keyShape.test(asked.route)) {
        const route = asked.route;
        const listener = listeners.get(route);
        if (listener === undefined) { log({ event: "dial_refused", route: short(route) }); socket.close(RELAY_OFFLINE, "offline"); return; }
        const channel = randomBytes(16).toString("base64url");
        dials.set(channel, { dialer: socket, route, timer: setTimeout(() => { dials.delete(channel); socket.close(RELAY_TIMEOUT, "timeout"); }, answerWithinMs) });
        socket.once("close", () => { const dial = dials.get(channel); if (dial !== undefined) { clearTimeout(dial.timer); dials.delete(channel); } });
        listener.send(JSON.stringify({ type: "call", channel }));
        log({ event: "dial", route: short(route) });
        return;
      }
      if (asked.type === "accept" && typeof asked.channel === "string") {
        const dial = dials.get(asked.channel);
        if (dial === undefined) { socket.close(RELAY_TIMEOUT, "gone"); return; }
        clearTimeout(dial.timer);
        dials.delete(asked.channel);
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
