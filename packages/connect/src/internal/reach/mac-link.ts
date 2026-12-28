/*
 * The Mac end of reach. The Mac dials out to the relay and listens there on a route only it can
 * claim; it opens no port. A device pairs once with a one time code, then every link is a Noise IK
 * handshake against the device key the owner paired. Each link forwards plain HTTP to this
 * daemon's own harness endpoint on loopback, as the device and under the device's own Toolkit and trust,
 * and WebSockets to the loopback services the caller names, and to no other.
 */
import { randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import WebSocket, { type RawData } from "ws";
import type { GrantRegister } from "../agents/grants.js";
import { relayedPaths } from "../agents/model-endpoint-primitives.js";
import { credentialLocator, type CredentialStore } from "../credentials/os-credential-store.js";
import { addPairedDevice, enclavisWebLinks, linkIsStale, listPairedDevices, markEnclavisLink, notePairedDeviceLinked, pairedDeviceByKey, pairedDeviceKind, rekeyPairedDevice, removePairedDevice, renamePairedDevice, setPairedDeviceReach, type DeviceKind, type DeviceReach, type PairedDevice } from "../persistence/paired-device-store.js";
import { clientKeyOn, type TeamRole } from "../persistence/team-store.js";
import { connectEnvironment } from "../lifecycle/connect-environment.js";
import { forgetCloudConnections } from "../control/cloud-connections.js";
import { CHUNK, derive, Frame, inbox, LINK_PROLOGUE, SIGN_IN_HELLO, newPairingCode, openRelay, PAIR_PROLOGUE, pairingKeys, phoneMatchingCode, routeKey, type RouteKey, sealedLink, showCode, type SealedLink } from "./link.js";
import { Handshake, keyPairFrom, type KeyPair } from "./noise.js";
import type { MemberKeys, TeamStateV1 } from "./member-keys.js";
import type { PhoneDoor } from "./phone-door.js";
import { coseP256 } from "./phone-presence.js";
import { onWake } from "../wake-clock.js";
import { runnerBytesRoute, setUpMissingRunner, type BytesRequest, type RunnerBridge } from "./runner-bridge.js";
import { recordPhoneAction, savePhonePasskey, type PhonePasskeyV1 } from "../persistence/phone-action-store.js";

const oneTryEveryMs = 1_000;
const failuresEndCode = 3;
const idleMs = 45_000;
const firstBackoffMs = 250;
const lastBackoffMs = 15_000;
const relayPingMs = 20_000;
const relaySilentMs = 40_000;
const relayAnswerMs = 15_000;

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

const teamBodyBytes = 2 * 1024 * 1024;
const signInBodyBytes = 64 * 1024;
const signInIdleMs = 30_000;
const messageBytes = 100 * 1024 * 1024;
const lastPart = 0x80;
const binaryMessage = 2;
const badSubprotocol = JSON.stringify({ error: { message: "That WebSocket asked for a subprotocol it cannot have.", code: "bad_subprotocol" } });
const refusedText = JSON.stringify({ error: { message: "This needs the Connect window on your Mac. A paired device reaches tools and models only.", code: "connect_window_required" } });
// As the phone door answers (phone-door.ts), so a device can tell the remote is off from a runner that does not answer.
const remoteOffText = JSON.stringify({ error: { code: "phone_remote_off", message: "The phone remote is off on this Mac." }, message: "The phone remote is off on this Mac." });

export interface MacLinkStatus { readonly relayUrl: string | undefined; readonly listening: boolean; readonly pairingUntil: string | undefined; readonly devices: readonly (PairedDevice & { readonly stale: boolean; readonly enclavis: boolean })[]; readonly phone: boolean; readonly phoneAwake: boolean; readonly phonePending: { readonly name: string; readonly until: string } | undefined; readonly team?: TeamStateV1 }

export interface MacLink {
  status(): MacLinkStatus;
  setRelay(url: string | undefined): Promise<void>;
  /** A new one time code. It replaces any code still open. A role makes the device a team member with that role. A phone paired with `enclavis` is the Enclavis web link. */
  pair(name: string | undefined, role?: TeamRole, kind?: DeviceKind, enclavis?: boolean): Promise<{ readonly code: string; readonly expiresAt: string }>;
  /** Turns the phone remote on or off. Off ends every phone link at once, saying phone_remote_off first. */
  setPhone(on: boolean): void;
  /** Keeps this Mac awake on power for a paired phone while the remote is on, or lets it sleep as usual. */
  setPhoneAwake(on: boolean): void;
  /** Pairs the phone that waits, when the code the owner typed is the one the phone shows. */
  confirmPhone(code: string): string;
  /** Drops the phone that waits, if any. */
  cancelPhone(): void;
  rename(deviceId: string, name: string): boolean;
  /** Keeps the device to read tools, or lets it reach what any harness on its Toolkit may. Its next call follows. */
  setReach(deviceId: string, reach: DeviceReach): boolean;
  /** Removes the device, ends its pass, closes every link it holds and revokes Connect's runner session, at once. */
  remove(deviceId: string): boolean;
  /**
   * Ends the device's key, pass and links at once, and opens a one time code that pairs it
   * again as the same device. The old key never vouches for the new one, so a stolen key cannot.
   */
  rotate(deviceId: string): Promise<{ readonly code: string; readonly expiresAt: string } | undefined>;
  /** Makes a member who signed in, or moves one who signed in again to this key, ending the old key's links. */
  admit(key: string, name: string, role: TeamRole | undefined, deviceId?: string): string;
  /** What a member's device dials to sign in: the relay, this Mac's route and its link key. None of it is secret. */
  address(): Promise<string | undefined>;
  /** The root every reach key derives from. Made on first use, kept in the keychain. */
  root(): Promise<Buffer>;
  /** Removes the device and closes its links, telling it why. */
  end(deviceId: string, code: string): void;
  linked(deviceId: string): boolean;
  close(): Promise<void>;
}

export interface MacLinkOptions {
  readonly database: DatabaseSync;
  readonly credentials: CredentialStore;
  readonly grants: GrantRegister;
  readonly origin: () => string;
  readonly log?: (line: Record<string, string | number>) => void;
  /** A team action a member sent over their own link, answered by the team owner. */
  readonly team?: (deviceId: string, body: Buffer) => Promise<{ readonly status: number; readonly body: string }>;
  /** A sign in step from a device that holds no member key yet, named by the key of its link. */
  readonly signIn?: (linkKey: string, body: Buffer) => Promise<{ readonly status: number; readonly body: string }>;
  /** What a paired phone reaches instead of tools and models. */
  readonly phone?: PhoneDoor;
  /** Loopback WebSocket services a device may open, by name. None by default, so every Upgrade is refused. */
  readonly webSockets?: Readonly<Record<string, WebSocketTarget>>;
  /** The local Enclavis runner, for a paired phone or web app while the phone remote is on. A team member's device never reaches it. */
  readonly runner?: RunnerBridge;
  /** Member keys the trusted team cloud signs: who may link, and who each link is. */
  readonly members?: MemberKeys;
  /** The sign ins this Mac hands its cloud computer (sign-in-handover.ts). Every other device is refused. */
  readonly handover?: { digest(deviceId: string): Promise<string | undefined>; answer(deviceId: string): Promise<{ readonly status: number; readonly body: string }> };
}

/** A WebSocket service on this Mac's loopback: its port, and the only paths a device may open on it. */
export interface WebSocketTarget { readonly port: number; readonly paths: readonly string[] }

/** What one stream id holds: a request whose body is still coming, or an open WebSocket. */
interface Stream { write?(chunk: Buffer): unknown; end?(): unknown; destroy(): unknown; frame?(type: Frame, payload: Buffer): void }

const locator = credentialLocator("reach", "reach_key", 0);

const answerOn = (link: SealedLink, stream: number, status: number, body: string): void => {
  link.send(Frame.ResponseHead, stream, Buffer.from(JSON.stringify({ status, headers: { "content-type": "application/json" } })));
  const bytes = Buffer.from(body);
  for (let at = 0; at < bytes.length; at += CHUNK) link.send(Frame.ResponseBody, stream, bytes.subarray(at, at + CHUNK));
  link.send(Frame.ResponseEnd, stream);
};

const bytesOf = (data: RawData): Buffer => Buffer.isBuffer(data) ? data : Buffer.concat(Array.isArray(data) ? data : [Buffer.from(data)]);

/**
 * One WebSocket from a device to a loopback target. The target's refusal goes back as a response,
 * each message whole in Message frames, and its close as Close. A Close from the device closes the
 * target; a Reset or the end of the link drops it at once. A message is passed on only once all its parts are in.
 */
export const loopbackSocket = (url: string, protocols: readonly string[], headers?: Record<string, string>): WebSocket => new WebSocket(url, [...protocols], { perMessageDeflate: false, maxPayload: messageBytes, headers });

const forwardWebSocket = (link: SealedLink, stream: number, target: WebSocket, done: () => void): Stream => {
  let opened = false;
  let over = false;
  const finish = (): boolean => { if (over) return false; over = true; done(); return true; };
  target.on("open", () => { opened = true; link.send(Frame.Accepted, stream, Buffer.from(JSON.stringify({ protocol: target.protocol }))); });
  target.on("message", (data: RawData, binary: boolean) => {
    const message = bytesOf(data);
    for (let at = 0; at === 0 || at < message.length; at += CHUNK) link.send(Frame.Message, stream, Buffer.concat([Buffer.of((at + CHUNK >= message.length ? lastPart : 0) | (binary ? binaryMessage : 1)), message.subarray(at, at + CHUNK)]));
  });
  target.on("unexpected-response", (_request, response) => {
    if (!finish()) return;
    const headers: Record<string, string | string[]> = {};
    for (const [name, value] of Object.entries(response.headers)) if (!hopHeaders.has(name) && value !== undefined) headers[name] = value;
    link.send(Frame.ResponseHead, stream, Buffer.from(JSON.stringify({ status: response.statusCode ?? 502, headers })));
    response.on("data", (chunk: Buffer) => { for (let at = 0; at < chunk.length; at += CHUNK) link.send(Frame.ResponseBody, stream, chunk.subarray(at, at + CHUNK)); });
    response.on("end", () => { link.send(Frame.ResponseEnd, stream); target.terminate(); });
    response.on("error", () => { link.send(Frame.Reset, stream); target.terminate(); });
  });
  target.on("error", () => undefined);
  target.on("close", (code: number, reason: Buffer) => {
    if (!finish()) return;
    if (!opened) answerOn(link, stream, 502, JSON.stringify({ error: { message: "That service on your Mac did not answer.", code: "connect_unavailable" } }));
    else link.send(Frame.Close, stream, code === 1005 ? Buffer.alloc(0) : Buffer.concat([Buffer.from([code >> 8, code & 0xff]), reason]));
  });
  const parts: Buffer[] = [];
  let size = 0;
  return {
    frame: (type, payload) => {
      if (type === Frame.Close) {
        try { target.close(payload.length >= 2 ? payload.readUInt16BE(0) : undefined, payload.subarray(2)); } catch { target.close(); }
        return;
      }
      if (type !== Frame.Message || payload.length === 0 || target.readyState !== WebSocket.OPEN) return;
      size += payload.length - 1;
      if (size > messageBytes) { if (finish()) { target.terminate(); link.send(Frame.Reset, stream); } return; }
      parts.push(payload.subarray(1));
      if ((payload[0]! & lastPart) === 0) return;
      target.send(Buffer.concat(parts.splice(0)), { binary: (payload[0]! & 0x0f) === binaryMessage });
      size = 0;
    },
    destroy: () => { if (finish()) target.terminate(); },
  };
};

export const createMacLink = (options: MacLinkOptions): MacLink => {
  const { database, credentials, grants } = options;
  const log = options.log ?? ((line) => console.error(JSON.stringify(line)));
  // All phones on this route share the relay's 4 MiB/s, 8 MiB burst with uploads.
  // Leave room for two paced screenshot uploads and control frames. Pace before sealing.
  const waitingBodies = new Set<() => void>();
  let buffered = 0;
  let incoming = 0;
  let credit = 1024 * 1024;
  let last = performance.now();
  let waking: NodeJS.Timeout | undefined;
  const flush = (): void => {
    if (waking) return;
    const now = performance.now();
    credit = Math.min(1024 * 1024, credit + (now - last) * 2100);
    last = now;
    while (waitingBodies.size) {
      if (credit < CHUNK + 32) {
        waking = setTimeout(() => { waking = undefined; flush(); }, 20);
        return;
      }
      const next = waitingBodies.values().next().value!;
      waitingBodies.delete(next);
      next();
    }
  };
  const sessions = new Map<string, Set<SealedLink>>();
  let rootKey: Promise<Buffer> | undefined;
  let listener: { readonly stop: () => void; listening: boolean } | undefined;
  let pairing: { readonly stop: () => void; readonly until: number; readonly kind: DeviceKind } | undefined;
  // A phone that finished the pairing handshake, held until the owner types the code it shows.
  let waiting: { readonly name: string; readonly key: string; readonly enclavis: boolean; readonly passkey: PhonePasskeyV1 | undefined; readonly code: string; readonly route: string; readonly until: number; readonly told: SealedLink; readonly timer: NodeJS.Timeout; wrong: number } | undefined;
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
  const keys = async (): Promise<{ readonly listen: RouteKey; readonly route: string; readonly link: KeyPair }> => {
    const secret = await root();
    const listen = routeKey(derive(secret, "enclavis reach listen"));
    return { listen, route: listen.route, link: keyPairFrom(derive(secret, "enclavis reach link")) };
  };

  /** Holds a listen socket on the relay, redialling with a growing wait and at once after a wake, and hands each call to answer. */
  const listen = (url: string, key: RouteKey, answer: (channel: string) => void): { readonly stop: () => void; readonly opened: Promise<boolean>; listening: boolean } => {
    let socket: WebSocket | undefined; let timer: NodeJS.Timeout | undefined;
    let stopped = false; let waitMs = firstBackoffMs;
    let settle: (open: boolean) => void = () => undefined;
    const state = {
      listening: false,
      /** True once the relay first listens on the route, false if it stops before that. */
      opened: new Promise<boolean>((resolve) => { settle = resolve; }),
      stop: () => { stopped = true; woke(); clearTimeout(timer); socket?.terminate(); state.listening = false; settle(false); },
    };
    const again = (): void => { if (stopped) return; state.listening = false; timer = setTimeout(() => { timer = undefined; void open(); }, waitMs); waitMs = Math.min(lastBackoffMs, waitMs * 2); };
    const woke = onWake(() => { if (state.listening) socket?.terminate(); else if (timer !== undefined) { clearTimeout(timer); timer = undefined; void open(); } });
    const open = async (): Promise<void> => {
      try {
        const opened = await openRelay(url, { type: "listen", key: key.publicKey }, "listening", undefined, key.privateKey);
        if (stopped) { opened.socket.terminate(); return; }
        socket = opened.socket;
        state.listening = true;
        settle(true);
        waitMs = firstBackoffMs;
        socket.on("message", (data: RawData, binary: boolean) => {
          if (binary) return;
          try { const call = JSON.parse(String(data)) as { type?: unknown; channel?: unknown }; if (call.type === "call" && typeof call.channel === "string") answer(call.channel); } catch { /* not a call */ }
        });
        // A path that dies with no close (a dropped NAT mapping) says nothing, so two silent pings end it and it dials again.
        let heard = Date.now(); const hear = (): void => { heard = Date.now(); };
        const beat = setInterval(() => { if (Date.now() - heard > relaySilentMs) opened.socket.terminate(); else opened.socket.ping(); }, relayPingMs);
        socket.on("message", hear).on("ping", hear).on("pong", hear).on("close", () => { clearInterval(beat); again(); });
      } catch { again(); }
    };
    void open();
    return state;
  };

  /** One finished link from a paired device: its pass, its requests, and the end of both. */
  const serve = (socket: WebSocket, device: PairedDevice, finished: ReturnType<Handshake["finish"]>, early: Buffer[]): void => {
    // A phone or the cloud is no harness caller: it holds no pass and reaches only the phone door.
    let held: ReturnType<GrantRegister["issueHeld"]> | undefined;
    try { held = device.kind !== "device" ? undefined : grants.issueHeld(device.deviceId); } catch { socket.close(1013, "busy"); return; }
    const requests = new Map<number, Stream>();
    let idle: NodeJS.Timeout | undefined, noted = Date.now(); // A hard stop skips the end note: a live link notes itself each minute.
    const link: SealedLink = sealedLink(socket, finished, early, (type, stream, payload) => {
      clearTimeout(idle); idle = setTimeout(() => link.end(), idleMs);
      if (Date.now() - noted >= 60_000) { noted = Date.now(); notePairedDeviceLinked(database, device.deviceId); }
      // A cloud computer hears in each Pong which handover this Mac holds, so it asks again when that changes.
      if (type === Frame.Ping) {
        const copy = device.kind === "device" ? options.handover?.digest(device.deviceId) : undefined;
        if (copy === undefined) link.send(Frame.Pong, 0); else void copy.then((digest) => link.send(Frame.Pong, 0, digest === undefined ? undefined : Buffer.from(digest)), () => link.send(Frame.Pong, 0));
        return;
      }
      if (type === Frame.RequestHead) { start(stream, payload); return; }
      if (type === Frame.Upgrade) { upgrade(stream, payload); return; }
      const open = requests.get(stream);
      if (type === Frame.RequestBody) open?.write?.(payload);
      else if (type === Frame.RequestEnd) open?.end?.();
      else if (type === Frame.Reset) { open?.destroy(); requests.delete(stream); }
      else open?.frame?.(type, payload);
    }, () => {
      clearTimeout(idle);
      held?.release();
      for (const open of requests.values()) open.destroy();
      requests.clear();
      sessions.get(device.deviceId)?.delete(link);
      notePairedDeviceLinked(database, device.deviceId);
    });
    const answerWith = (stream: number, status: number, body: string): void => answerOn(link, stream, status, body);
    const start = (stream: number, payload: Buffer): void => {
      let head: { method?: unknown; path?: unknown; headers?: unknown };
      try { head = JSON.parse(payload.toString("utf8")) as typeof head; } catch { link.end(); return; }
      const method = typeof head.method === "string" ? head.method.toUpperCase() : "";
      const target = typeof head.path === "string" && head.path.startsWith("/") ? new URL(head.path, "http://device") : undefined;
      const asked = typeof head.headers === "object" && head.headers !== null ? head.headers as Record<string, unknown> : {};
      if (method === "POST" && target?.pathname === "/device/forget") { forget(stream); return; }
      if (method === "POST" && target?.pathname === "/device/handover") { void (options.handover?.answer(device.deviceId) ?? Promise.resolve({ status: 403, body: refusedText })).then((answer) => answerWith(stream, answer.status, answer.body), () => answerWith(stream, 500, JSON.stringify({ error: { message: "Connect could not read the sign-ins to hand over.", code: "handover_failed" } }))); return; }
      // The Enclavis team cloud reaches Brain sync on the phone door and removes itself, and nothing else.
      if (device.kind === "cloud") { if (method === "POST" && target?.pathname === "/phone/control") phoneRequest(stream, method, target, undefined); else answerWith(stream, 403, refusedText); return; }
      if (method === "POST" && target?.pathname === "/team/trust" && device.kind === "phone" && options.members !== undefined) { teamAction(stream, (body) => options.members!.offer(device, finished.remoteStatic.toString("base64url"), body)); return; }
      if (method === "GET" && target !== undefined && runnerFor(target.pathname, options.runner?.gets)) {
        if (options.phone?.on() === true) void options.runner!.get(target.pathname).then((answer) => answerWith(stream, answer.status, answer.body));
        else answerWith(stream, 409, remoteOffText);
        return;
      }
      // A path off the byte routes' list is refused here, so its token is written nowhere, Activity included.
      const bytesRoute = device.kind === "phone" && target !== undefined ? runnerBytesRoute(method, target.pathname) : undefined;
      if (bytesRoute === true && options.runner !== undefined) { runnerBytes(stream, method, target!, asked); return; }
      if (bytesRoute !== undefined) { answerWith(stream, 403, refusedText); return; }
      if (device.kind === "phone") { phoneRequest(stream, method, target, typeof asked["x-enclavis-presence"] === "string" ? asked["x-enclavis-presence"] : undefined); return; }
      const keyed = typeof asked["x-connect-client-key"] === "string" ? asked["x-connect-client-key"] : undefined;
      if (target?.pathname === "/team/action" && method === "POST" && keyed === undefined && options.team !== undefined) { teamAction(stream, (body) => options.team!(device.deviceId, body)); return; }
      if (target === undefined || !reachable(method, target.pathname)) { answerWith(stream, 403, refusedText); return; }
      // A member's client key is its own caller, checked on every request, so a revoked key stops at once.
      const key = keyed === undefined ? undefined : clientKeyOn(database, device.deviceId, keyed);
      if (keyed !== undefined && key === undefined) { answerWith(stream, 401, JSON.stringify({ error: { message: "This client key is not valid. It may have been revoked.", code: "invalid_grant" } })); return; }
      let pass: ReturnType<GrantRegister["issueHeld"]> | undefined;
      try { pass = key === undefined ? undefined : grants.issueHeld(key.agentId, undefined, key.projectId, "request"); } catch { answerWith(stream, 503, JSON.stringify({ error: { message: "Connect is busy. Try again.", code: "connect_unavailable" } })); return; }
      const done = (): void => pass?.release();
      const origin = new URL(options.origin());
      const headers: Record<string, string> = { host: origin.host, authorization: `Bearer ${(pass ?? held!).token}` };
      for (const [name, value] of Object.entries(typeof head.headers === "object" && head.headers !== null ? head.headers : {})) if (passedHeaders.has(name.toLowerCase()) && typeof value === "string") headers[name.toLowerCase()] = value;
      let answered = false;
      const forwarded = httpRequest({ host: origin.hostname, port: origin.port, method, path: `${target.pathname}${target.search}`, headers }, (response) => {
        answered = true;
        const out: Record<string, string | string[]> = {};
        for (const [name, value] of Object.entries(response.headers)) if (!hopHeaders.has(name) && value !== undefined) out[name] = value;
        link.send(Frame.ResponseHead, stream, Buffer.from(JSON.stringify({ status: response.statusCode ?? 502, headers: out })));
        response.on("data", (chunk: Buffer) => { for (let at = 0; at < chunk.length; at += CHUNK) link.send(Frame.ResponseBody, stream, chunk.subarray(at, at + CHUNK)); });
        response.on("end", () => { done(); requests.delete(stream); link.send(Frame.ResponseEnd, stream); });
        response.on("error", () => { done(); requests.delete(stream); link.send(Frame.Reset, stream); });
      });
      forwarded.on("close", done);
      forwarded.on("error", () => { if (!requests.has(stream)) return; requests.delete(stream); if (answered) link.send(Frame.Reset, stream); else answerWith(stream, 502, JSON.stringify({ error: { message: "Connect on your Mac could not answer that.", code: "connect_unavailable" } })); });
      requests.set(stream, forwarded);
    };
    /**
     * A WebSocket goes only to a target the caller named, on a path that target allows. The port
     * comes from that target and never from the device; a phone needs the phone remote on.
     */
    const upgrade = (stream: number, payload: Buffer): void => {
      let head: { path?: unknown; protocols?: unknown };
      let asked: URL | undefined;
      try {
        head = JSON.parse(payload.toString("utf8")) as typeof head;
        asked = typeof head.path === "string" && head.path.startsWith("/") ? new URL(head.path, "http://device") : undefined;
      } catch { link.end(); return; }
      const path = device.kind === "device" || device.kind === "phone" && options.phone?.on() === true ? asked?.pathname : undefined;
      const target = path === undefined ? undefined : Object.values(options.webSockets ?? {}).find((each) => each.paths.includes(path));
      const protocols = Array.isArray(head.protocols) ? head.protocols.filter((each): each is string => typeof each === "string") : [];
      if (asked !== undefined && runnerFor(asked.pathname, options.runner?.paths)) { if (path === undefined) answerWith(stream, 409, remoteOffText); else toRunner(stream, asked, protocols); return; }
      if (target === undefined || asked === undefined) { answerWith(stream, 403, refusedText); return; }
      // ws refuses, before it dials, a subprotocol that is not a token or one asked twice.
      try { requests.set(stream, forwardWebSocket(link, stream, loopbackSocket(`ws://127.0.0.1:${target.port}${asked.pathname}${asked.search}`, protocols), () => requests.delete(stream))); }
      catch { answerWith(stream, 400, badSubprotocol); }
    };
    const runnerFor = (path: string, paths: readonly string[] | undefined): boolean => paths?.includes(path) === true && device.kind === "phone";
    /** The runner WebSocket waits for Connect's own ticket. A Reset or the end of the link meanwhile drops it. */
    const toRunner = (stream: number, asked: URL, protocols: readonly string[]): void => {
      let dropped = false;
      requests.set(stream, { destroy: () => { dropped = true; } });
      void options.runner!.open(asked, protocols, options.members?.who(device.deviceId)).then((socket) => {
        if (dropped) { socket?.terminate(); return; }
        if (socket !== undefined) { requests.set(stream, forwardWebSocket(link, stream, socket, () => requests.delete(stream))); return; }
        requests.delete(stream);
        answerWith(stream, 502, JSON.stringify({ error: { message: "Enclavis is not running on this Mac.", code: "runner_unavailable" } }));
      }, () => { if (!dropped) { requests.delete(stream); answerWith(stream, 400, badSubprotocol); } });
    };
    /**
     * The device removes itself, as the owner's removal does, with no yes on the Mac: it only lowers access.
     * The link's own key names the device, so a body that names any other is refused. The answer goes before the link ends.
     */
    const forget = (stream: number): void => {
      const parts: Buffer[] = [];
      let size = 0;
      requests.set(stream, { write: (chunk: Buffer) => { size += chunk.length; if (size > signInBodyBytes) link.end(); else parts.push(chunk); }, end: () => {
        requests.delete(stream);
        const action = { deviceId: device.deviceId, operation: "forget", target: "itself", body: Buffer.concat(parts) };
        recordPhoneAction(database, action, "asked");
        const status = size === 0 ? 200 : 400;
        recordPhoneAction(database, action, "answered", status);
        if (status === 400) { answerWith(stream, 400, JSON.stringify({ error: { message: "A device can remove only itself, so this request takes no body.", code: "forget_self_only" } })); return; }
        answerWith(stream, 200, JSON.stringify({ schema: "DeviceForgottenV1", deviceId: device.deviceId }));
        removeDevice(device.deviceId, "itself");
        log({ event: "reach_device_removed_itself" });
      }, destroy: () => undefined });
    };
    /** The body of a team action arrives in frames like any request; the team owner answers it here, never the harness endpoint. */
    const teamAction = (stream: number, answer: (body: Buffer) => Promise<{ readonly status: number; readonly body: string }>): void => {
      const parts: Buffer[] = [];
      let size = 0;
      const collector = { write: (chunk: Buffer) => { size += chunk.length; if (size <= teamBodyBytes) parts.push(chunk); }, end: () => {
        requests.delete(stream);
        if (size > teamBodyBytes) { answerWith(stream, 413, JSON.stringify({ error: { message: "That team action is too large.", code: "too_large" } })); return; }
        void answer(Buffer.concat(parts)).then((answer) => answerWith(stream, answer.status, answer.body), () => answerWith(stream, 500, JSON.stringify({ error: { message: "Connect could not do that team action.", code: "team_failed" } })));
      }, destroy: () => undefined };
      requests.set(stream, collector);
    };
    /** A phone request, its body taken whole, goes to the phone door, which answers and records it. */
    const phoneRequest = (stream: number, method: string, target: URL | undefined, presence: string | undefined): void => {
      const door = options.phone;
      if (door === undefined || target === undefined) { answerWith(stream, 403, refusedText); return; }
      if (requests.has(stream) || requests.size >= 64) { link.end(); return; }
      // Up to 3 MiB of images, base64 encoded, in addition to the ordinary request budget.
      const phoneBodyBytes = 128 * 1024 + (method === "POST" && /^\/api\/session\/[^/]+\/prompt$/.test(target.pathname) ? 4 * 1024 * 1024 : 0);
      const parts: Buffer[] = [];
      let size = 0;
      let busy = false;
      let heldBytes = 0;
      const releaseInput = (): void => {
        incoming -= heldBytes;
        heldBytes = 0;
        parts.length = 0;
      };
      let ended = false;
      let stop: (() => void) | undefined;
      const paced = pacedReply(stream, () => { releaseInput(); stop?.(); });
      const reply = { ...paced.reply, head: (status: number, contentType: string) => paced.reply.head(status, { "content-type": contentType }), end: () => { releaseInput(); paced.reply.end(); } };
      requests.set(stream, {
        write: (chunk: Buffer) => {
          if (ended || busy || size > phoneBodyBytes || !chunk.length) return;
          size += chunk.length;
          if (size > phoneBodyBytes) { releaseInput(); return; }
          // Count partial bodies, frame overhead and requests awaiting a reply across
          // all links. Leave the last MiB for ordinary requests, including approvals.
          const cost = chunk.length + 128;
          if (incoming + cost > (phoneBodyBytes > 128 * 1024 ? 11 : 12) * 1024 * 1024 || parts.length >= 4096) {
            busy = true;
            releaseInput();
            return;
          }
          incoming += cost;
          heldBytes += cost;
          parts.push(chunk);
        },
        end: () => {
          if (ended) return;
          ended = true;
          if (size > phoneBodyBytes) { requests.delete(stream); answerWith(stream, 413, JSON.stringify({ error: { message: "That request is too large.", code: "too_large" } })); return; }
          if (busy) { requests.delete(stream); answerWith(stream, 409, JSON.stringify({ error: { code: "phone_busy" }, message: "Your Mac is receiving other requests. Wait a moment and try again." })); return; }
          stop = door.request(device.deviceId, method, target, Buffer.concat(parts), reply, presence);
          if (paced.cancelled()) stop();
          parts.length = 0;
        },
        destroy: paced.cancel,
      });
    };
    /**
     * An answer paced to the relay: every link on this route shares its rate, so each body chunk
     * waits its turn. A chunk's sent runs once it is on its way. stopped runs once, when the answer is dropped.
     */
    const pacedReply = (stream: number, stopped: () => void) => {
      const chunks: { readonly chunk: Buffer; readonly sent: (() => void) | undefined }[] = [];
      let offset = 0;
      let finished = false;
      let cancelled = false;
      let retry: NodeJS.Timeout | undefined;
      let blockedSince: number | undefined;
      const cancel = (): void => {
        if (cancelled) return;
        cancelled = true;
        clearTimeout(retry);
        waitingBodies.delete(sendBody);
        for (const { chunk } of chunks) buffered -= chunk.length + 64;
        chunks.length = 0;
        stopped();
      };
      const finish = (): void => { requests.delete(stream); link.send(Frame.ResponseEnd, stream); };
      const sendBody = (): void => {
        // A slow path to the relay must not move the entire queue into ws. Other
        // links keep their turn. Break a stuck socket so Safari can reconnect.
        if (socket.bufferedAmount > 512 * 1024) {
          blockedSince ??= performance.now();
          if (performance.now() - blockedSince > 10_000) { socket.terminate(); link.end(); return; }
          retry = setTimeout(() => { retry = undefined; waitingBodies.add(sendBody); flush(); }, 50);
          return;
        }
        blockedSince = undefined;
        const { chunk, sent } = chunks[0]!;
        const part = chunk.subarray(offset, offset + CHUNK);
        credit -= part.length + 32;
        if (!link.send(Frame.ResponseBody, stream, part)) { link.end(); return; }
        offset += part.length;
        if (offset === chunk.length) {
          chunks.shift();
          buffered -= chunk.length + 64;
          offset = 0;
          sent?.();
        }
        if (chunks.length) waitingBodies.add(sendBody);
        else if (finished) finish();
      };
      /** Stops the answer. A reason is the JSON error the device gets for the stop. */
      const reset = (reason?: string): void => {
        if (cancelled) return;
        cancel();
        requests.delete(stream);
        link.send(Frame.Reset, stream, reason === undefined ? undefined : Buffer.from(reason));
      };
      const reply = {
        head: (status: number, headers: Record<string, string>) => { if (!cancelled) link.send(Frame.ResponseHead, stream, Buffer.from(JSON.stringify({ status, headers }))); },
        body: (chunk: Buffer, sent?: () => void) => {
          if (cancelled || finished || !chunk.length) return;
          // Bound retained plaintext across slow readers. Never publish a truncated success.
          if (buffered + chunk.length + 64 > 32 * 1024 * 1024 || chunks.length >= 4096) { reset(); return; }
          buffered += chunk.length + 64;
          chunks.push({ chunk, sent });
          if (retry) return;
          waitingBodies.add(sendBody);
          flush();
        },
        end: () => { finished = true; if (!cancelled && !chunks.length) finish(); },
        reset,
      };
      return { reply, cancel, cancelled: () => cancelled };
    };
    /** A runner byte route, for a phone kind device while the phone remote is on. Its body streams in and its answer streams out. */
    const runnerBytes = (stream: number, method: string, target: URL, asked: Record<string, unknown>): void => {
      if (options.phone?.on() !== true) { answerWith(stream, 409, remoteOffText); return; }
      if (requests.has(stream) || requests.size >= 64) { link.end(); return; }
      let forwarded: BytesRequest | undefined;
      const paced = pacedReply(stream, () => forwarded?.destroy());
      requests.set(stream, { write: (chunk: Buffer) => forwarded?.write(chunk), end: () => forwarded?.end(), destroy: paced.cancel });
      forwarded = options.runner!.bytes(method, target, asked, paced.reply, options.members?.who(device.deviceId));
    };
    const set = sessions.get(device.deviceId) ?? new Set<SealedLink>();
    set.add(link);
    sessions.set(device.deviceId, set);
    notePairedDeviceLinked(database, device.deviceId);
    idle = setTimeout(() => link.end(), idleMs);
  };

  /** A device that is not a member may only sign in: one small request on this link, answered, then the link ends. */
  const signInLink = (socket: WebSocket, finished: ReturnType<Handshake["finish"]>, early: Buffer[], linkKey: string): void => {
    const parts: Buffer[] = [];
    let size = 0;
    let asked = false;
    let idle: NodeJS.Timeout | undefined;
    const link: SealedLink = sealedLink(socket, finished, early, (type, stream, payload) => {
      if (type === Frame.RequestHead) {
        let head: { method?: unknown; path?: unknown } = {};
        try { head = JSON.parse(payload.toString("utf8")) as typeof head; } catch { /* refused below */ }
        if (asked || head.method !== "POST" || head.path !== "/team/sso") { link.end(); return; }
        asked = true;
      } else if (type === Frame.RequestBody) {
        size += payload.length;
        if (size > signInBodyBytes) link.end(); else parts.push(payload);
      } else if (type === Frame.RequestEnd && asked) {
        clearTimeout(idle);
        void options.signIn!(linkKey, Buffer.concat(parts)).then((answer) => answerOn(link, stream, answer.status, answer.body), () => answerOn(link, stream, 500, JSON.stringify({ error: { message: "Connect could not finish that sign in.", code: "sign_in_failed" } }))).finally(() => link.end());
      }
    }, () => clearTimeout(idle));
    idle = setTimeout(() => link.end(), signInIdleMs);
  };

  const answerLink = async (url: string, channel: string): Promise<void> => {
    let opened: Awaited<ReturnType<typeof openRelay>>;
    const failed = (stage: string, error: unknown): void => log({ event: "reach_answer_failed", stage, reason: String(error instanceof Error ? error.message : error).slice(0, 200) });
    try { opened = await openRelay(url, { type: "accept", channel }, "connected"); } catch (error) { failed("open", error); return; }
    const { socket } = opened, messages = inbox(socket);
    try {
      const { route, link } = await keys();
      const handshake = new Handshake("IK", false, link, Buffer.from(`${LINK_PROLOGUE} ${route}`));
      const hello = handshake.read(await messages.next());
      socket.send(handshake.write(), { binary: true });
      const finished = handshake.finish();
      const linkKey = finished.remoteStatic.toString("base64url");
      let device = pairedDeviceByKey(database, linkKey);
      const signing = device === undefined && options.signIn !== undefined && hello.toString("utf8") === SIGN_IN_HELLO;
      // A trusted team's list decides a member key; the inbox holds what the device sends meanwhile.
      const said = signing ? undefined : await options.members?.decide(linkKey, device);
      if (said !== undefined && typeof said !== "string") device = said;
      const early = messages.stop();
      if (socket.readyState !== WebSocket.OPEN) return;
      if (signing) { signInLink(socket, finished, early, linkKey); return; }
      if (device === undefined || typeof said === "string") {
        // A removed or unknown key learns only that, sealed, and the link closes. A member key learns why.
        const told = sealedLink(socket, finished, [], () => undefined, () => undefined);
        if (typeof said === "string") told.send(Frame.Close, 0, Buffer.from(said)); else told.send(Frame.Removed, 0);
        told.end();
        log({ event: "reach_link_refused" });
        return;
      }
      serve(socket, device, finished, early);
    } catch (error) { failed("handshake", error); messages.stop(); socket.terminate(); }
  };

  const startListening = async (): Promise<void> => {
    listener?.stop();
    listener = undefined;
    const url = identity()?.relay_url ?? undefined;
    if (url === undefined || url === null || closed) return;
    const { listen: own } = await keys();
    listener = listen(url, own, (channel) => void answerLink(url, channel));
  };

  const endPairing = (): void => { pairing?.stop(); pairing = undefined; };
  /** Ends the device's pass and links, and the pass of every key the member made, whose rows the store has ended. */
  const cut = (deviceId: string, code?: string): void => {
    grants.revokeFor(deviceId);
    for (const { key_id } of database.prepare("SELECT key_id FROM team_client_keys WHERE device_id = ?").all(deviceId) as { key_id: string }[]) grants.revokeFor(`key-${key_id}`);
    for (const link of sessions.get(deviceId) ?? []) { if (code === undefined) link.send(Frame.Removed, 0); else link.send(Frame.Close, 0, Buffer.from(code)); link.end(); }
    sessions.delete(deviceId);
  };

  /** A device that holds its link now reached this Mac now. */
  const seen = (device: PairedDevice): PairedDevice => (sessions.get(device.deviceId)?.size ?? 0) > 0 ? { ...device, linkedAt: new Date().toISOString() } : device;
  const removeDevice = (deviceId: string, by: "owner" | "itself", code?: string): boolean => {
    const cloud = pairedDeviceKind(database, deviceId) === "cloud";
    const removed = removePairedDevice(database, deviceId, new Date().toISOString(), by);
    cut(deviceId, code);
    if (removed && cloud) void forgetCloudConnections(database, credentials).catch(() => undefined);
    if (removed) options.runner?.end();
    return removed;
  };

  const dropWaiting = (): void => { const held = waiting; waiting = undefined; if (held !== undefined) { clearTimeout(held.timer); held.told.end(); } };
  /** One pairing path: a new device, with a team role when given, a phone that then waits for the owner, or the device being rekeyed, which keeps its role. */
  const openCode = async (name: string | undefined, role: TeamRole | undefined, rekeying: string | undefined, kind: DeviceKind = "device", enclavis = false): Promise<{ readonly code: string; readonly expiresAt: string }> => {
    const url = identity()?.relay_url;
    if (url === undefined || url === null) throw new Error("Set the relay this Mac listens on first.");
    if (kind === "phone" && options.phone?.on() !== true) throw new Error("Turn the phone remote on first.");
    endPairing();
    dropWaiting();
    const code = newPairingCode();
    const { meet, psk } = pairingKeys(code);
    const lifetime = connectEnvironment.pairingMs();
    const until = Date.now() + lifetime;
    let failures = 0;
    let lastTry = 0;
    let used = false;
    const expiry = setTimeout(endPairing, lifetime);
    const held = listen(url, meet, (channel) => {
      // A code is used once, tried at most once a second, and ends after three wrong tries.
      if (used || Date.now() - lastTry < oneTryEveryMs || Date.now() > until) return;
      lastTry = Date.now();
      void answerPairing(url, channel, psk, name, role, rekeying, kind, enclavis, until, () => {
        failures += 1;
        if (pairing === mine && failures >= failuresEndCode) endPairing();
      }, () => {
        if (kind === "phone" && (pairing !== mine || Date.now() >= until || !options.phone?.on())) throw new Error("Phone invitation ended.");
        used = true; if (pairing === mine) endPairing();
      });
    });
    const mine = { kind, until, stop: () => { clearTimeout(expiry); held.stop(); } };
    pairing = mine;
    // The code shows only once the relay listens on its route, so a phone that scans at once finds this Mac.
    let late: NodeJS.Timeout | undefined;
    const open = await Promise.race([held.opened, new Promise<boolean>((resolve) => { late = setTimeout(resolve, relayAnswerMs, false); })]);
    clearTimeout(late);
    if (!open) {
      if (pairing === mine) endPairing(); else mine.stop();
      throw new Error("The relay did not answer. Check the relay address and try again.");
    }
    if (kind === "phone" && (pairing !== mine || Date.now() >= until || !options.phone?.on())) throw new Error("Show a new phone pairing code.");
    return { code: showCode(code), expiresAt: new Date(until).toISOString() };
  };

  const answerPairing = async (url: string, channel: string, psk: Buffer, name: string | undefined, role: TeamRole | undefined, rekeying: string | undefined, kind: DeviceKind, enclavis: boolean, until: number, failed: () => void, paired: () => void): Promise<void> => {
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
      let offered: { name?: unknown; passkey?: { id?: unknown; publicKey?: unknown } } = {};
      try { offered = JSON.parse(third.toString("utf8")) as typeof offered; } catch { /* no name offered */ }
      const finished = handshake.finish();
      messages.stop();
      const plain = (value: unknown): string | undefined => typeof value === "string" && value.trim().length > 0 ? value.trim().slice(0, 80) : undefined;
      const key = finished.remoteStatic.toString("base64url");
      if (kind === "phone" && rekeying === undefined) {
        // The phone is not paired yet: it waits, showing its code, until the owner types that code in the window.
        paired();
        dropWaiting();
        const told: SealedLink = sealedLink(socket, finished, [], (type) => { if (type === Frame.Ping) told.send(Frame.Pong, 0); }, () => { if (waiting?.told === told) { clearTimeout(waiting.timer); waiting = undefined; } });
        // The passkey came inside the sealed handshake. A key that is not COSE P-256 is not kept, and that phone cannot give the re-check.
        const { id, publicKey } = offered.passkey ?? {};
        const passkey = typeof id === "string" && /^[A-Za-z0-9_-]{1,1366}$/.test(id) && typeof publicKey === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(publicKey) && coseP256(Buffer.from(publicKey, "base64url")) !== undefined ? { credentialId: id, publicKey } : undefined;
        waiting = { name: name ?? plain(offered.name) ?? "Phone", key, enclavis, passkey, code: phoneMatchingCode(finished.handshakeHash), route: own.route, until, told, timer: setTimeout(dropWaiting, Math.max(0, until - Date.now())), wrong: 0 };
        log({ event: enclavis ? "reach_link_waiting" : "reach_phone_waiting" });
        return;
      }
      const at = new Date().toISOString();
      const deviceId = rekeying ?? addPairedDevice(database, name ?? plain(offered.name) ?? "Paired device", key, at, role, kind);
      if (rekeying !== undefined && !rekeyPairedDevice(database, rekeying, key, at)) throw new Error("removed");
      paired();
      const told = sealedLink(socket, finished, [], () => undefined, () => undefined);
      told.send(Frame.Hello, 0, Buffer.from(JSON.stringify({ deviceId, route: own.route })));
      told.end();
      log({ event: "reach_device_paired" });
    } catch { messages.stop(); socket.terminate(); }
  };

  void startListening().catch(() => undefined);

  return {
    status: () => { const web = new Set(enclavisWebLinks(database).map((device) => device.deviceId)); return { relayUrl: identity()?.relay_url ?? undefined, listening: listener?.listening ?? false, pairingUntil: pairing === undefined || pairing.until < Date.now() ? undefined : new Date(pairing.until).toISOString(), devices: listPairedDevices(database).map(seen).map((device) => ({ ...device, stale: linkIsStale(device), enclavis: web.has(device.deviceId) })), phone: options.phone?.on() ?? false, phoneAwake: options.phone?.awake() ?? false, phonePending: waiting === undefined ? undefined : { name: waiting.name, until: new Date(waiting.until).toISOString() }, team: options.members?.status() }; },
    setRelay: async (url) => {
      if (url !== undefined && !/^wss:\/\/[^\s]{1,2040}$/.test(url)) throw new Error("The relay address must start with wss://.");
      await root();
      database.prepare("UPDATE reach_identity SET relay_url = ? WHERE identity_id = 1").run(url ?? null);
      endPairing();
      dropWaiting();
      await startListening();
    },
    pair: (name, role, kind, enclavis) => openCode(name, role, undefined, kind, enclavis),
    setPhone: (on) => {
      if (options.phone === undefined) throw new Error("This Connect has no phone remote.");
      options.phone.set(on);
      if (on) return;
      if (pairing?.kind === "phone") endPairing();
      dropWaiting();
      for (const device of listPairedDevices(database)) if (device.kind === "phone") for (const link of sessions.get(device.deviceId) ?? []) { link.send(Frame.Close, 0, Buffer.from("phone_remote_off")); link.end(); }
    },
    setPhoneAwake: (on) => {
      if (options.phone === undefined) throw new Error("This Connect has no phone remote.");
      options.phone.setAwake(on);
    },
    confirmPhone: (code) => {
      const held = waiting;
      if (held && (Date.now() >= held.until || !options.phone?.on())) { dropWaiting(); throw new Error("Show a new phone pairing code."); }
      if (held === undefined) throw new Error("No phone is waiting. Show a new pairing code.");
      if (code !== held.code) { held.wrong += 1; if (held.wrong >= failuresEndCode) dropWaiting(); throw new Error("That code is not the one the phone shows."); }
      waiting = undefined;
      clearTimeout(held.timer);
      const at = new Date().toISOString();
      let deviceId: string;
      // A refused pairing ends the waiting link, so the phone stops waiting for Connect.
      try { deviceId = addPairedDevice(database, held.name, held.key, at, undefined, "phone"); } catch (error) { held.told.end(); throw error; }
      if (held.passkey !== undefined) savePhonePasskey(database, deviceId, held.passkey, at);
      // A Link Enclavis press retires stale web links paired before it, and sets up a missing runner with no press: Enclavis runs chats here.
      if (held.enclavis) { markEnclavisLink(database, deviceId, at); for (const old of enclavisWebLinks(database)) if (old.deviceId !== deviceId && linkIsStale(seen(old))) removeDevice(old.deviceId, "owner"); if (options.runner !== undefined) void setUpMissingRunner(options.runner); }
      held.told.send(Frame.Hello, 0, Buffer.from(JSON.stringify({ deviceId, route: held.route })));
      held.told.end();
      log({ event: "reach_device_paired" });
      return deviceId;
    },
    cancelPhone: dropWaiting,
    rename: (deviceId, name) => renamePairedDevice(database, deviceId, name),
    setReach: (deviceId, reach) => setPairedDeviceReach(database, deviceId, reach),
    remove: (deviceId) => removeDevice(deviceId, "owner"),
    rotate: async (deviceId) => {
      if (listPairedDevices(database).some((device) => device.deviceId === deviceId && device.kind === "phone")) throw new Error("Remove the phone and pair it again.");
      // A key nobody holds stands in until the device pairs again, so the old key is refused from now on.
      if (!rekeyPairedDevice(database, deviceId, randomBytes(32).toString("base64url"), new Date().toISOString())) return undefined;
      cut(deviceId);
      // As a removal does, before the new code is asked for, which can fail.
      options.runner?.end();
      return await openCode(undefined, undefined, deviceId);
    },
    admit: (key, name, role, deviceId) => {
      const at = new Date().toISOString();
      if (deviceId === undefined) return addPairedDevice(database, name, key, at, role);
      if (!rekeyPairedDevice(database, deviceId, key, at)) throw new Error("That member was removed.");
      cut(deviceId);
      return deviceId;
    },
    address: async () => {
      const relay = identity()?.relay_url;
      if (relay === undefined || relay === null) return undefined;
      const { route, link } = await keys();
      return Buffer.from(JSON.stringify({ relay, route, key: link.publicKey.toString("base64url") })).toString("base64url");
    },
    root,
    end: (deviceId, code) => void removeDevice(deviceId, "owner", code),
    linked: (deviceId) => (sessions.get(deviceId)?.size ?? 0) > 0,
    close: async () => {
      closed = true;
      endPairing();
      dropWaiting();
      listener?.stop();
      for (const set of sessions.values()) for (const link of set) link.end();
      sessions.clear();
    },
  };
};
