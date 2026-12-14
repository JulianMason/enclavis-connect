/*
 * The Mac end of reach. The Mac dials out to the relay and listens there on a route only it can
 * claim; it opens no port. A device pairs once with a one time code, then every link is a Noise IK
 * handshake against the device key the owner paired. Each link forwards plain HTTP to this
 * daemon's own harness endpoint on loopback, as the device and under the device's own Toolkit and trust.
 */
import { randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import type WebSocket from "ws";
import type { RawData } from "ws";
import type { GrantRegister } from "../agents/grants.js";
import { relayedPaths } from "../agents/model-endpoint-primitives.js";
import { credentialLocator, type CredentialStore } from "../credentials/os-credential-store.js";
import { addPairedDevice, listPairedDevices, pairedDeviceByKey, rekeyPairedDevice, removePairedDevice, renamePairedDevice, setPairedDeviceReach, type DeviceKind, type DeviceReach, type PairedDevice } from "../persistence/paired-device-store.js";
import { clientKeyOn, type TeamRole } from "../persistence/team-store.js";
import { connectEnvironment } from "../lifecycle/connect-environment.js";
import { CHUNK, derive, Frame, inbox, LINK_PROLOGUE, SIGN_IN_HELLO, newPairingCode, openRelay, PAIR_PROLOGUE, pairingKeys, phoneMatchingCode, routeKey, type RouteKey, sealedLink, showCode, type SealedLink } from "./link.js";
import { Handshake, keyPairFrom, type KeyPair } from "./noise.js";
import type { PhoneDoor } from "./phone-door.js";
import { coseP256 } from "./phone-presence.js";
import { savePhonePasskey, type PhonePasskeyV1 } from "../persistence/phone-action-store.js";

const oneTryEveryMs = 1_000;
const failuresEndCode = 3;
const idleMs = 45_000;
const firstBackoffMs = 250;
const lastBackoffMs = 15_000;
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
const refusedText = JSON.stringify({ error: { message: "This needs the Connect window on your Mac. A paired device reaches tools and models only.", code: "connect_window_required" } });

export interface MacLinkStatus { readonly relayUrl: string | undefined; readonly listening: boolean; readonly pairingUntil: string | undefined; readonly devices: readonly PairedDevice[]; readonly phone: boolean; readonly phoneAwake: boolean; readonly phonePending: { readonly name: string; readonly until: string } | undefined }

export interface MacLink {
  status(): MacLinkStatus;
  setRelay(url: string | undefined): Promise<void>;
  /** A new one time code. It replaces any code still open. A role makes the device a team member with that role. */
  pair(name: string | undefined, role?: TeamRole, kind?: DeviceKind): Promise<{ readonly code: string; readonly expiresAt: string }>;
  /** Turns the phone remote on or off. Off ends every phone link at once. */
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
  /** Removes the device, ends its pass and closes every link it holds, at once. */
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
}

const locator = credentialLocator("reach", "reach_key", 0);

const answerOn = (link: SealedLink, stream: number, status: number, body: string): void => {
  link.send(Frame.ResponseHead, stream, Buffer.from(JSON.stringify({ status, headers: { "content-type": "application/json" } })));
  link.send(Frame.ResponseBody, stream, Buffer.from(body));
  link.send(Frame.ResponseEnd, stream);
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
  let waiting: { readonly name: string; readonly key: string; readonly passkey: PhonePasskeyV1 | undefined; readonly code: string; readonly route: string; readonly until: number; readonly told: SealedLink; readonly timer: NodeJS.Timeout; wrong: number } | undefined;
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

  /** Holds a listen socket on the relay, redialling with a growing wait, and hands each call to answer. */
  const listen = (url: string, key: RouteKey, answer: (channel: string) => void): { readonly stop: () => void; readonly opened: Promise<boolean>; listening: boolean } => {
    let socket: WebSocket | undefined;
    let timer: NodeJS.Timeout | undefined;
    let stopped = false;
    let waitMs = firstBackoffMs;
    let settle: (open: boolean) => void = () => undefined;
    const state = {
      listening: false,
      /** True once the relay first listens on the route, false if it stops before that. */
      opened: new Promise<boolean>((resolve) => { settle = resolve; }),
      stop: () => { stopped = true; clearTimeout(timer); socket?.terminate(); state.listening = false; settle(false); },
    };
    const again = (): void => { if (stopped) return; state.listening = false; timer = setTimeout(() => void open(), waitMs); waitMs = Math.min(lastBackoffMs, waitMs * 2); };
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
        socket.on("close", again);
      } catch { again(); }
    };
    void open();
    return state;
  };

  /** One finished link from a paired device: its pass, its requests, and the end of both. */
  const serve = (socket: WebSocket, device: PairedDevice, finished: ReturnType<Handshake["finish"]>, early: Buffer[]): void => {
    // A phone is no harness caller: it holds no pass and reaches only the phone door.
    let held: ReturnType<GrantRegister["issueHeld"]> | undefined;
    try { held = device.kind === "phone" ? undefined : grants.issueHeld(device.deviceId); } catch { socket.close(1013, "busy"); return; }
    const requests = new Map<number, { write(chunk: Buffer): unknown; end(): unknown; destroy(): unknown }>();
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
      held?.release();
      for (const open of requests.values()) open.destroy();
      requests.clear();
      sessions.get(device.deviceId)?.delete(link);
    });
    const answerWith = (stream: number, status: number, body: string): void => answerOn(link, stream, status, body);
    const start = (stream: number, payload: Buffer): void => {
      let head: { method?: unknown; path?: unknown; headers?: unknown };
      try { head = JSON.parse(payload.toString("utf8")) as typeof head; } catch { link.end(); return; }
      const method = typeof head.method === "string" ? head.method.toUpperCase() : "";
      const target = typeof head.path === "string" && head.path.startsWith("/") ? new URL(head.path, "http://device") : undefined;
      const asked = typeof head.headers === "object" && head.headers !== null ? head.headers as Record<string, unknown> : {};
      if (device.kind === "phone") { phoneRequest(stream, method, target, typeof asked["x-enclavis-presence"] === "string" ? asked["x-enclavis-presence"] : undefined); return; }
      const keyed = typeof asked["x-connect-client-key"] === "string" ? asked["x-connect-client-key"] : undefined;
      if (target?.pathname === "/team/action" && method === "POST" && keyed === undefined && options.team !== undefined) { teamAction(stream); return; }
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
    /** The body of a team action arrives in frames like any request; the team owner answers it here, never the harness endpoint. */
    const teamAction = (stream: number): void => {
      const parts: Buffer[] = [];
      let size = 0;
      const collector = { write: (chunk: Buffer) => { size += chunk.length; if (size <= teamBodyBytes) parts.push(chunk); }, end: () => {
        requests.delete(stream);
        if (size > teamBodyBytes) { answerWith(stream, 413, JSON.stringify({ error: { message: "That team action is too large.", code: "too_large" } })); return; }
        void options.team!(device.deviceId, Buffer.concat(parts)).then((answer) => answerWith(stream, answer.status, answer.body), () => answerWith(stream, 500, JSON.stringify({ error: { message: "Connect could not do that team action.", code: "team_failed" } })));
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
      const chunks: Buffer[] = [];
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
        releaseInput();
        for (const chunk of chunks) buffered -= chunk.length + 64;
        chunks.length = 0;
        stop?.();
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
        const chunk = chunks[0]!;
        const part = chunk.subarray(offset, offset + CHUNK);
        credit -= part.length + 32;
        if (!link.send(Frame.ResponseBody, stream, part)) { link.end(); return; }
        offset += part.length;
        if (offset === chunk.length) {
          chunks.shift();
          buffered -= chunk.length + 64;
          offset = 0;
        }
        if (chunks.length) waitingBodies.add(sendBody);
        else if (finished) finish();
      };
      const reset = (): void => {
        if (cancelled) return;
        cancel();
        requests.delete(stream);
        link.send(Frame.Reset, stream);
      };
      const reply = {
        head: (status: number, contentType: string) => { if (!cancelled) link.send(Frame.ResponseHead, stream, Buffer.from(JSON.stringify({ status, headers: { "content-type": contentType } }))); },
        body: (chunk: Buffer) => {
          if (cancelled || finished || !chunk.length) return;
          // Bound retained plaintext across slow readers. Never publish a truncated success.
          if (buffered + chunk.length + 64 > 32 * 1024 * 1024 || chunks.length >= 4096) { reset(); return; }
          buffered += chunk.length + 64;
          chunks.push(chunk);
          if (retry) return;
          waitingBodies.add(sendBody);
          flush();
        },
        end: () => { releaseInput(); finished = true; if (!cancelled && !chunks.length) finish(); },
        reset,
      };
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
          if (cancelled) stop();
          parts.length = 0;
        },
        destroy: cancel,
      });
    };
    const set = sessions.get(device.deviceId) ?? new Set<SealedLink>();
    set.add(link);
    sessions.set(device.deviceId, set);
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
    try { opened = await openRelay(url, { type: "accept", channel }, "connected"); } catch { return; }
    const { socket } = opened;
    const messages = inbox(socket);
    try {
      const { route, link } = await keys();
      const handshake = new Handshake("IK", false, link, Buffer.from(`${LINK_PROLOGUE} ${route}`));
      const hello = handshake.read(await messages.next());
      socket.send(handshake.write(), { binary: true });
      const finished = handshake.finish();
      const device = pairedDeviceByKey(database, finished.remoteStatic.toString("base64url"));
      const early = messages.stop();
      if (device === undefined && options.signIn !== undefined && hello.toString("utf8") === SIGN_IN_HELLO) { signInLink(socket, finished, early, finished.remoteStatic.toString("base64url")); return; }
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
    const { listen: own } = await keys();
    listener = listen(url, own, (channel) => void answerLink(url, channel));
  };

  const endPairing = (): void => { pairing?.stop(); pairing = undefined; };
  /** Ends the device's pass and links, and the pass of every key the member made, whose rows the store has ended. */
  const cut = (deviceId: string): void => {
    grants.revokeFor(deviceId);
    for (const { key_id } of database.prepare("SELECT key_id FROM team_client_keys WHERE device_id = ?").all(deviceId) as { key_id: string }[]) grants.revokeFor(`key-${key_id}`);
    for (const link of sessions.get(deviceId) ?? []) { link.send(Frame.Removed, 0); link.end(); }
    sessions.delete(deviceId);
  };

  const dropWaiting = (): void => { const held = waiting; waiting = undefined; if (held !== undefined) { clearTimeout(held.timer); held.told.end(); } };
  /** One pairing path: a new device, with a team role when given, a phone that then waits for the owner, or the device being rekeyed, which keeps its role. */
  const openCode = async (name: string | undefined, role: TeamRole | undefined, rekeying: string | undefined, kind: DeviceKind = "device"): Promise<{ readonly code: string; readonly expiresAt: string }> => {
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
      void answerPairing(url, channel, psk, name, role, rekeying, kind, until, () => {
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

  const answerPairing = async (url: string, channel: string, psk: Buffer, name: string | undefined, role: TeamRole | undefined, rekeying: string | undefined, kind: DeviceKind, until: number, failed: () => void, paired: () => void): Promise<void> => {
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
        waiting = { name: name ?? plain(offered.name) ?? "Phone", key, passkey, code: phoneMatchingCode(finished.handshakeHash), route: own.route, until, told, timer: setTimeout(dropWaiting, Math.max(0, until - Date.now())), wrong: 0 };
        log({ event: "reach_phone_waiting" });
        return;
      }
      const at = new Date().toISOString();
      const deviceId = rekeying ?? addPairedDevice(database, name ?? plain(offered.name) ?? "Paired device", key, at, role);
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
    status: () => ({ relayUrl: identity()?.relay_url ?? undefined, listening: listener?.listening ?? false, pairingUntil: pairing === undefined || pairing.until < Date.now() ? undefined : new Date(pairing.until).toISOString(), devices: listPairedDevices(database), phone: options.phone?.on() ?? false, phoneAwake: options.phone?.awake() ?? false, phonePending: waiting === undefined ? undefined : { name: waiting.name, until: new Date(waiting.until).toISOString() } }),
    setRelay: async (url) => {
      if (url !== undefined && !/^wss:\/\/[^\s]{1,2040}$/.test(url)) throw new Error("The relay address must start with wss://.");
      await root();
      database.prepare("UPDATE reach_identity SET relay_url = ? WHERE identity_id = 1").run(url ?? null);
      endPairing();
      dropWaiting();
      await startListening();
    },
    pair: (name, role, kind) => openCode(name, role, undefined, kind),
    setPhone: (on) => {
      if (options.phone === undefined) throw new Error("This Connect has no phone remote.");
      options.phone.set(on);
      if (on) return;
      if (pairing?.kind === "phone") endPairing();
      dropWaiting();
      for (const device of listPairedDevices(database)) if (device.kind === "phone") for (const link of sessions.get(device.deviceId) ?? []) link.end();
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
      const deviceId = addPairedDevice(database, held.name, held.key, at, undefined, "phone");
      if (held.passkey !== undefined) savePhonePasskey(database, deviceId, held.passkey, at);
      held.told.send(Frame.Hello, 0, Buffer.from(JSON.stringify({ deviceId, route: held.route })));
      held.told.end();
      log({ event: "reach_device_paired" });
      return deviceId;
    },
    cancelPhone: dropWaiting,
    rename: (deviceId, name) => renamePairedDevice(database, deviceId, name),
    setReach: (deviceId, reach) => setPairedDeviceReach(database, deviceId, reach),
    remove: (deviceId) => {
      const removed = removePairedDevice(database, deviceId, new Date().toISOString());
      cut(deviceId);
      return removed;
    },
    rotate: async (deviceId) => {
      if (listPairedDevices(database).some((device) => device.deviceId === deviceId && device.kind === "phone")) throw new Error("Remove the phone and pair it again.");
      // A key nobody holds stands in until the device pairs again, so the old key is refused from now on.
      if (!rekeyPairedDevice(database, deviceId, randomBytes(32).toString("base64url"), new Date().toISOString())) return undefined;
      cut(deviceId);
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
