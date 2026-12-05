/*
 * The Mac end of reach. The Mac dials out to the relay and listens there on a route only it can
 * claim; it opens no port. A device pairs once with a one time code, then every link is a Noise IK
 * handshake against the device key the owner paired. Each link forwards plain HTTP to this
 * daemon's own harness endpoint on loopback, as the device and under the device's own Toolkit and trust.
 */
import { randomBytes } from "node:crypto";
import { request as httpRequest, type ClientRequest } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import type WebSocket from "ws";
import type { RawData } from "ws";
import type { GrantRegister } from "../agents/grants.js";
import { relayedPaths } from "../agents/model-endpoint-primitives.js";
import { credentialLocator, type CredentialStore } from "../credentials/os-credential-store.js";
import { addPairedDevice, listPairedDevices, pairedDeviceByKey, rekeyPairedDevice, removePairedDevice, renamePairedDevice, setPairedDeviceReach, type DeviceReach, type PairedDevice } from "../persistence/paired-device-store.js";
import { CHUNK, derive, Frame, inbox, LINK_PROLOGUE, newPairingCode, openRelay, PAIR_PROLOGUE, pairingKeys, routeOf, sealedLink, showCode, type SealedLink } from "./link.js";
import { Handshake, keyPairFrom, type KeyPair } from "./noise.js";

const codeLifetimeMs = 5 * 60_000;
const oneTryEveryMs = 1_000;
const failuresEndCode = 3;
const idleMs = 45_000;
const firstBackoffMs = 250;
const lastBackoffMs = 15_000;

/** Headers a device may pass on. Its own pass and any address it names are never among them. */
const passedHeaders = new Set(["content-type", "accept", "mcp-session-id", "mcp-protocol-version", "last-event-id", "idempotency-key", "anthropic-version", "anthropic-beta", "openai-beta"]);
const hopHeaders = new Set(["connection", "keep-alive", "transfer-encoding", "content-length", "upgrade", "proxy-connection"]);

/** What a device may reach: tools and models. Sign in, Toolkit addresses, artifacts and every owner step stay in the Connect window. */
const reachable = (method: string, path: string): boolean =>
  (path === "/mcp" && ["POST", "GET", "DELETE"].includes(method))
  || (path === "/healthz" && (method === "GET" || method === "HEAD"))
  || (path === "/api/hello" && method === "HEAD")
  || (relayedPaths[path] !== undefined && method === "POST")
  || (/^\/v1\/models(\/[^/]+)?$/.test(path) && method === "GET")
  || (/^\/v1beta\/models([/:].*)?$/.test(path) && (method === "GET" || method === "POST"));

const refusedText = JSON.stringify({ error: { message: "This needs the Connect window on your Mac. A paired device reaches tools and models only.", code: "connect_window_required" } });

export interface MacLinkStatus { readonly relayUrl: string | undefined; readonly listening: boolean; readonly pairingUntil: string | undefined; readonly devices: readonly PairedDevice[] }

export interface MacLink {
  status(): MacLinkStatus;
  setRelay(url: string | undefined): Promise<void>;
  /** A new one time code. It replaces any code still open. */
  pair(name: string | undefined): Promise<{ readonly code: string; readonly expiresAt: string }>;
  rename(deviceId: string, name: string): boolean;
  /** Keeps the device to read tools, or lets it reach what any harness on its Toolkit may. Its next call follows. */
  setReach(deviceId: string, reach: DeviceReach): boolean;
  /** Removes the device, ends its pass and closes every link it holds, at once. */
  remove(deviceId: string): boolean;
  /**
   * Ends the device's key, pass and links at once, and opens a one time code that pairs it
   * again as the same device. The old key never vouches for the new one, so a stolen key cannot.
   */
  rotate(deviceId: string): Promise<{ readonly code: string; readonly expiresAt: string } | undefined>;
  /** The root every reach key derives from. Made on first use, kept in the keychain. */
  root(): Promise<Buffer>;
  close(): Promise<void>;
}

export interface MacLinkOptions {
  readonly database: DatabaseSync;
  readonly credentials: CredentialStore;
  readonly grants: GrantRegister;
  readonly origin: () => string;
  readonly log?: (line: Record<string, string | number>) => void;
}

const locator = credentialLocator("reach", "reach_key", 0);

export const createMacLink = (options: MacLinkOptions): MacLink => {
  const { database, credentials, grants } = options;
  const log = options.log ?? ((line) => console.error(JSON.stringify(line)));
  const sessions = new Map<string, Set<SealedLink>>();
  let rootKey: Promise<Buffer> | undefined;
  let listener: { readonly stop: () => void; listening: boolean } | undefined;
  let pairing: { readonly stop: () => void; readonly until: number } | undefined;
  let closed = false;

  const identity = (): { key_locator: string; relay_url: string | null } | undefined =>
    database.prepare("SELECT key_locator, relay_url FROM reach_identity WHERE identity_id = 1").get() as { key_locator: string; relay_url: string | null } | undefined;

  const loadRoot = async (): Promise<Buffer> => {
    const stored = identity() === undefined ? undefined : await credentials.read(locator);
    if (stored !== undefined) return Buffer.from(stored, "base64url");
    const made = randomBytes(32);
    await credentials.put(locator, made.toString("base64url"));
    database.prepare("INSERT INTO reach_identity (identity_id, key_locator, created_at) VALUES (1, ?, ?) ON CONFLICT (identity_id) DO UPDATE SET key_locator = excluded.key_locator").run(locator.account, new Date().toISOString());
    return made;
  };
  const root = (): Promise<Buffer> => { rootKey ??= loadRoot().catch((error: unknown) => { rootKey = undefined; throw error; }); return rootKey; };
  const keys = async (): Promise<{ readonly listenKey: string; readonly route: string; readonly link: KeyPair }> => {
    const secret = await root();
    const listenKey = derive(secret, "enclavis reach listen").toString("base64url");
    return { listenKey, route: routeOf(listenKey), link: keyPairFrom(derive(secret, "enclavis reach link")) };
  };

  /** Holds a listen socket on the relay, redialling with a growing wait, and hands each call to answer. */
  const listen = (url: string, key: string, answer: (channel: string) => void): { readonly stop: () => void; listening: boolean } => {
    let socket: WebSocket | undefined;
    let timer: NodeJS.Timeout | undefined;
    let stopped = false;
    let waitMs = firstBackoffMs;
    const state = {
      listening: false,
      stop: () => { stopped = true; clearTimeout(timer); socket?.terminate(); state.listening = false; },
    };
    const again = (): void => { if (stopped) return; state.listening = false; timer = setTimeout(() => void open(), waitMs); waitMs = Math.min(lastBackoffMs, waitMs * 2); };
    const open = async (): Promise<void> => {
      try {
        const opened = await openRelay(url, { type: "listen", key }, "listening");
        if (stopped) { opened.socket.terminate(); return; }
        socket = opened.socket;
        state.listening = true;
        waitMs = firstBackoffMs;
        socket.on("message", (data: RawData, binary: boolean) => {
          if (binary) return;
          try { const call = JSON.parse(String(data)) as { type?: unknown; channel?: unknown }; if (call.type === "call" && typeof call.channel === "string") answer(call.channel); } catch { /* not a call */ }
        });
        socket.on("close", again);
      } catch { again(); }
    };
    void open();
    return state;
  };

  /** One finished link from a paired device: its pass, its requests, and the end of both. */
  const serve = (socket: WebSocket, device: PairedDevice, finished: ReturnType<Handshake["finish"]>, early: Buffer[]): void => {
    let held: ReturnType<GrantRegister["issueHeld"]>;
    try { held = grants.issueHeld(device.deviceId); } catch { socket.close(1013, "busy"); return; }
    const requests = new Map<number, ClientRequest>();
    let idle: NodeJS.Timeout | undefined;
    const link: SealedLink = sealedLink(socket, finished, early, (type, stream, payload) => {
      clearTimeout(idle);
      idle = setTimeout(() => link.end(), idleMs);
      if (type === Frame.Ping) { link.send(Frame.Pong, 0); return; }
      if (type === Frame.RequestHead) { start(stream, payload); return; }
      const open = requests.get(stream);
      if (type === Frame.RequestBody) open?.write(payload);
      else if (type === Frame.RequestEnd) open?.end();
      else if (type === Frame.Reset) { open?.destroy(); requests.delete(stream); }
    }, () => {
      clearTimeout(idle);
      held.release();
      for (const open of requests.values()) open.destroy();
      requests.clear();
      sessions.get(device.deviceId)?.delete(link);
    });
    const answerWith = (stream: number, status: number, body: string): void => {
      link.send(Frame.ResponseHead, stream, Buffer.from(JSON.stringify({ status, headers: { "content-type": "application/json" } })));
      link.send(Frame.ResponseBody, stream, Buffer.from(body));
      link.send(Frame.ResponseEnd, stream);
    };
    const start = (stream: number, payload: Buffer): void => {
      let head: { method?: unknown; path?: unknown; headers?: unknown };
      try { head = JSON.parse(payload.toString("utf8")) as typeof head; } catch { link.end(); return; }
      const method = typeof head.method === "string" ? head.method.toUpperCase() : "";
      const target = typeof head.path === "string" && head.path.startsWith("/") ? new URL(head.path, "http://device") : undefined;
      if (target === undefined || !reachable(method, target.pathname)) { answerWith(stream, 403, refusedText); return; }
      const origin = new URL(options.origin());
      const headers: Record<string, string> = { host: origin.host, authorization: `Bearer ${held.token}` };
      for (const [name, value] of Object.entries(typeof head.headers === "object" && head.headers !== null ? head.headers : {})) if (passedHeaders.has(name.toLowerCase()) && typeof value === "string") headers[name.toLowerCase()] = value;
      let answered = false;
      const forwarded = httpRequest({ host: origin.hostname, port: origin.port, method, path: `${target.pathname}${target.search}`, headers }, (response) => {
        answered = true;
        const out: Record<string, string | string[]> = {};
        for (const [name, value] of Object.entries(response.headers)) if (!hopHeaders.has(name) && value !== undefined) out[name] = value;
        link.send(Frame.ResponseHead, stream, Buffer.from(JSON.stringify({ status: response.statusCode ?? 502, headers: out })));
        response.on("data", (chunk: Buffer) => { for (let at = 0; at < chunk.length; at += CHUNK) link.send(Frame.ResponseBody, stream, chunk.subarray(at, at + CHUNK)); });
        response.on("end", () => { requests.delete(stream); link.send(Frame.ResponseEnd, stream); });
        response.on("error", () => { requests.delete(stream); link.send(Frame.Reset, stream); });
      });
      forwarded.on("error", () => { if (!requests.has(stream)) return; requests.delete(stream); if (answered) link.send(Frame.Reset, stream); else answerWith(stream, 502, JSON.stringify({ error: { message: "Connect on your Mac could not answer that.", code: "connect_unavailable" } })); });
      requests.set(stream, forwarded);
    };
    const set = sessions.get(device.deviceId) ?? new Set<SealedLink>();
    set.add(link);
    sessions.set(device.deviceId, set);
    idle = setTimeout(() => link.end(), idleMs);
  };

  const answerLink = async (url: string, channel: string): Promise<void> => {
    let opened: Awaited<ReturnType<typeof openRelay>>;
    try { opened = await openRelay(url, { type: "accept", channel }, "connected"); } catch { return; }
    const { socket } = opened;
    const messages = inbox(socket);
    try {
      const { route, link } = await keys();
      const handshake = new Handshake("IK", false, link, Buffer.from(`${LINK_PROLOGUE} ${route}`));
      handshake.read(await messages.next());
      socket.send(handshake.write(), { binary: true });
      const finished = handshake.finish();
      const device = pairedDeviceByKey(database, finished.remoteStatic.toString("base64url"));
      const early = messages.stop();
      if (device === undefined) {
        // A removed or unknown key learns only that, sealed, and the link closes.
        const told = sealedLink(socket, finished, [], () => undefined, () => undefined);
        told.send(Frame.Removed, 0);
        told.end();
        log({ event: "reach_link_refused" });
        return;
      }
      serve(socket, device, finished, early);
    } catch { messages.stop(); socket.terminate(); }
  };

  const startListening = async (): Promise<void> => {
    listener?.stop();
    listener = undefined;
    const url = identity()?.relay_url ?? undefined;
    if (url === undefined || url === null || closed) return;
    const { listenKey } = await keys();
    listener = listen(url, listenKey, (channel) => void answerLink(url, channel));
  };

  const endPairing = (): void => { pairing?.stop(); pairing = undefined; };
  const cut = (deviceId: string): void => {
    grants.revokeFor(deviceId);
    for (const link of sessions.get(deviceId) ?? []) { link.send(Frame.Removed, 0); link.end(); }
    sessions.delete(deviceId);
  };

  const openCode = async (name: string | undefined, rekeying: string | undefined): Promise<{ readonly code: string; readonly expiresAt: string }> => {
    const url = identity()?.relay_url;
    if (url === undefined || url === null) throw new Error("Set the relay this Mac listens on first.");
    endPairing();
    const code = newPairingCode();
    const { listenKey, psk } = pairingKeys(code);
    const until = Date.now() + codeLifetimeMs;
    let failures = 0;
    let lastTry = 0;
    let used = false;
    const expiry = setTimeout(endPairing, codeLifetimeMs);
    const held = listen(url, listenKey, (channel) => {
      // A code is used once, tried at most once a second, and ends after three wrong tries.
      if (used || Date.now() - lastTry < oneTryEveryMs || Date.now() > until) return;
      lastTry = Date.now();
      void answerPairing(url, channel, psk, name, rekeying, () => { failures += 1; if (failures >= failuresEndCode) endPairing(); }, () => { used = true; endPairing(); });
    });
    pairing = { until, stop: () => { clearTimeout(expiry); held.stop(); } };
    return { code: showCode(code), expiresAt: new Date(until).toISOString() };
  };

  const answerPairing = async (url: string, channel: string, psk: Buffer, name: string | undefined, rekeying: string | undefined, failed: () => void, paired: () => void): Promise<void> => {
    let opened: Awaited<ReturnType<typeof openRelay>>;
    try { opened = await openRelay(url, { type: "accept", channel }, "connected"); } catch { return; }
    const { socket } = opened;
    const messages = inbox(socket);
    try {
      const own = await keys();
      const handshake = new Handshake("XXpsk3", false, own.link, Buffer.from(PAIR_PROLOGUE), { psk });
      handshake.read(await messages.next());
      socket.send(handshake.write(), { binary: true });
      // Message three carries the code's secret. A wrong code fails here, and counts.
      let third: Buffer;
      try { third = handshake.read(await messages.next()); } catch (error) { failed(); throw error; }
      let offered: { name?: unknown } = {};
      try { offered = JSON.parse(third.toString("utf8")) as typeof offered; } catch { /* no name offered */ }
      const finished = handshake.finish();
      messages.stop();
      const plain = (value: unknown): string | undefined => typeof value === "string" && value.trim().length > 0 ? value.trim().slice(0, 80) : undefined;
      const key = finished.remoteStatic.toString("base64url");
      const deviceId = rekeying ?? addPairedDevice(database, name ?? plain(offered.name) ?? "Paired device", key, new Date().toISOString());
      if (rekeying !== undefined && !rekeyPairedDevice(database, rekeying, key)) throw new Error("removed");
      paired();
      const told = sealedLink(socket, finished, [], () => undefined, () => undefined);
      told.send(Frame.Hello, 0, Buffer.from(JSON.stringify({ deviceId, route: own.route })));
      told.end();
      log({ event: "reach_device_paired" });
    } catch { messages.stop(); socket.terminate(); }
  };

  void startListening().catch(() => undefined);

  return {
    status: () => ({ relayUrl: identity()?.relay_url ?? undefined, listening: listener?.listening ?? false, pairingUntil: pairing === undefined || pairing.until < Date.now() ? undefined : new Date(pairing.until).toISOString(), devices: listPairedDevices(database) }),
    setRelay: async (url) => {
      if (url !== undefined && !/^wss:\/\/[^\s]{1,2040}$/.test(url)) throw new Error("The relay address must start with wss://.");
      await root();
      database.prepare("UPDATE reach_identity SET relay_url = ? WHERE identity_id = 1").run(url ?? null);
      endPairing();
      await startListening();
    },
    pair: (name) => openCode(name, undefined),
    rename: (deviceId, name) => renamePairedDevice(database, deviceId, name),
    setReach: (deviceId, reach) => setPairedDeviceReach(database, deviceId, reach),
    remove: (deviceId) => {
      const removed = removePairedDevice(database, deviceId, new Date().toISOString());
      cut(deviceId);
      return removed;
    },
    rotate: async (deviceId) => {
      // A key nobody holds stands in until the device pairs again, so the old key is refused from now on.
      if (!rekeyPairedDevice(database, deviceId, randomBytes(32).toString("base64url"))) return undefined;
      cut(deviceId);
      return await openCode(undefined, deviceId);
    },
    root,
    close: async () => {
      closed = true;
      endPairing();
      listener?.stop();
      for (const set of sessions.values()) for (const link of set) link.end();
      sessions.clear();
    },
  };
};
