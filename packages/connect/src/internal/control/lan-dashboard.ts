import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import { isIP, type AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import type { DatabaseSync } from "node:sqlite";
import { credentialLocator, type CredentialStore } from "../credentials/os-credential-store.js";
import { lanFingerprint, makeLanIdentity, type LanIdentity } from "./lan-certificate.js";

/**
 * The browser dashboard on the local network, for a phone or another computer.
 *
 * Off until the owner turns it on in the Connect window. It listens only on
 * private addresses of this machine, never on a public one, and only over TLS
 * with Connect's own certificate. A device gets in by typing a short code the
 * window shows; it then holds a secret cookie bound to it, and the owner can
 * remove it. A request whose Host names anything but the address it arrived
 * on is refused, so a web page that points its own name here gets nothing.
 * What a device can do is what the browser page on this machine can do: the
 * same routes and the same caller, never the window's seat.
 */
export interface LanDeviceV1 { readonly deviceId: string; readonly name: string; readonly pairedAt: string; readonly lastSeenAt: string }
export interface LanDashboardStatusV1 { readonly schema: "LanDashboardStatusV1"; readonly on: boolean; readonly port?: number; readonly addresses: readonly string[]; readonly fingerprint?: string; readonly devices: readonly LanDeviceV1[] }
export type LanDashboardChangeV1 = { readonly op: "on" | "off" | "pair" } | { readonly op: "remove"; readonly deviceId: string };
type Route = (request: IncomingMessage, response: ServerResponse, origin: string) => void;
type Answer = { readonly status: number; readonly body: string };

/** The port tried first when the dashboard has never been on the local network. */
export const LAN_DASHBOARD_DEFAULT_PORT = 4792;
const identityLocator = credentialLocator("lan-dashboard", "lan_tls_key", 0);
const pairingMs = 5 * 60_000;
const codeLetters = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const deviceCookie = "__Host-enclavis-device";
/** The longest a browser keeps a cookie. */
const deviceCookieSeconds = 400 * 86_400;
const quietMs = 5_000;
const digest = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

let database: DatabaseSync | undefined;
let store: CredentialStore | undefined;
let route: Route | undefined;
let open: { readonly servers: readonly Server[]; readonly port: number; readonly addresses: readonly string[]; readonly fingerprint: string } | undefined;
let pairing: { readonly code: string; readonly expiresAt: number } | undefined;
/** One change at a time, so an off that arrives while on is still binding cannot leave a listener open. */
let queue: Promise<unknown> = Promise.resolve();

/** Wrong codes per source address. Each one doubles the wait before the next try. */
const waits = new Map<string, { readonly misses: number; readonly until: number }>();

const privateAddress = (address: string, family: string): boolean => {
  if (family === "IPv4") {
    const [first = 0, second = 0] = address.split(".").map(Number);
    return first === 10 || first === 172 && second >= 16 && second <= 31 || first === 192 && second === 168 || first === 169 && second === 254;
  }
  // ponytail: IPv6 link local (fe80::/10) needs a zone a browser cannot put in an address, so only unique local fc00::/7 is served.
  return family === "IPv6" && /^f[cd][0-9a-f]{0,2}:/i.test(address);
};
const lanAddresses = (): string[] => [...new Set(Object.values(networkInterfaces()).flatMap((list) => list ?? []).filter((entry) => !entry.internal && privateAddress(entry.address, String(entry.family))).map((entry) => entry.address))];
const hostOf = (address: string, port: number): string => isIP(address) === 6 ? `[${address}]:${port}` : `${address}:${port}`;

const refuse = (response: ServerResponse, status: number, error: string): void => {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify({ error }));
};

/** Only the address the request arrived on may be named in its Host header. */
const gate = (request: IncomingMessage, response: ServerResponse): void => {
  const local = request.socket.localAddress?.replace(/^::ffff:/, "");
  const held = open;
  if (held === undefined || local === undefined || !held.addresses.includes(local) || request.headers.host !== hostOf(local, held.port)) { refuse(response, 400, "invalid_host"); return; }
  if (route === undefined) { refuse(response, 503, "lan_dashboard_unavailable"); return; }
  route(request, response, `https://${hostOf(local, held.port)}`);
};

const bindTo = (server: Server, host: string, port: number): Promise<boolean> => new Promise<boolean>((resolve, reject) => {
  const refused = (error: NodeJS.ErrnoException): void => {
    server.off("listening", ready);
    if (error.code === "EADDRINUSE" || error.code === "EACCES" || error.code === "EADDRNOTAVAIL") resolve(false);
    else reject(error);
  };
  const ready = (): void => { server.off("error", refused); resolve(true); };
  server.once("error", refused);
  server.once("listening", ready);
  server.listen({ host, port });
});

const shutAll = async (servers: readonly Server[]): Promise<void> => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); })));
};

const setting = (): { readonly on: boolean; readonly port?: number } => {
  const row = database?.prepare("SELECT on_flag, port FROM lan_dashboard WHERE settings_id = 1").get() as { on_flag: number; port: number | null } | undefined;
  return { on: row?.on_flag === 1, ...row?.port == null ? {} : { port: row.port } };
};
const save = (on: boolean, port?: number): void => {
  database?.prepare("UPDATE lan_dashboard SET on_flag = ?, port = COALESCE(?, port), set_at = ? WHERE settings_id = 1").run(on ? 1 : 0, port ?? null, new Date().toISOString());
};

/** The key and certificate are kept with the other credentials. A missing, broken or ending one is made again. */
const identity = async (credentials: CredentialStore): Promise<LanIdentity & { readonly fingerprint: string }> => {
  const kept = await credentials.read(identityLocator);
  if (kept !== undefined) {
    try {
      const parsed = JSON.parse(kept) as LanIdentity;
      const fingerprint = lanFingerprint(parsed);
      if (fingerprint !== undefined) return { ...parsed, fingerprint };
    } catch { /* made again below */ }
  }
  const made = makeLanIdentity();
  await credentials.put(identityLocator, JSON.stringify(made));
  return { ...made, fingerprint: lanFingerprint(made)! };
};

const listen = async (credentials: CredentialStore): Promise<boolean> => {
  const addresses = lanAddresses();
  if (addresses.length === 0) return false;
  const { key, cert, fingerprint } = await identity(credentials);
  const servers: Server[] = [];
  const bound: string[] = [];
  let port = setting().port ?? LAN_DASHBOARD_DEFAULT_PORT;
  try {
    for (const address of addresses) {
      const server = createServer({ key, cert, handshakeTimeout: quietMs, maxHeaderSize: 16 * 1024, requireHostHeader: true }, gate);
      server.headersTimeout = 3_000;
      server.requestTimeout = 5_000;
      server.keepAliveTimeout = 1_000;
      server.maxHeadersCount = 32;
      server.setTimeout(quietMs, (socket) => socket.destroy());
      // Every address shares one port, so each link differs only by its address.
      const placed = await bindTo(server, address, port) || bound.length === 0 && await bindTo(server, address, 0);
      if (!placed) continue;
      port = (server.address() as AddressInfo).port;
      servers.push(server);
      bound.push(address);
    }
  } catch (error) { await shutAll(servers); throw error; }
  if (servers.length === 0) throw new Error("Connect could not open a port on the local network.");
  open = { servers, port, addresses: bound, fingerprint };
  save(true, port);
  return true;
};

const shut = async (): Promise<void> => {
  const held = open;
  open = undefined;
  pairing = undefined;
  if (held !== undefined) await shutAll(held.servers);
};

const devices = (): LanDeviceV1[] => (database?.prepare("SELECT device_id, name, paired_at, last_seen_at FROM lan_devices ORDER BY paired_at").all() as Array<{ device_id: string; name: string; paired_at: string; last_seen_at: string }> | undefined ?? [])
  .map((row) => ({ deviceId: row.device_id, name: row.name, pairedAt: row.paired_at, lastSeenAt: row.last_seen_at }));

export const lanDashboardStatus = (): LanDashboardStatusV1 => {
  const held = open;
  return { schema: "LanDashboardStatusV1", on: held !== undefined, ...held === undefined ? { addresses: [] } : { port: held.port, addresses: held.addresses.map((address) => `https://${hostOf(address, held.port)}`), fingerprint: held.fingerprint }, devices: devices() };
};

/** Called once by the browser server. The switch left on means the dashboard opens again on start. */
export const startLanDashboard = async (owner: DatabaseSync, credentials: CredentialStore, browserRoute: Route): Promise<void> => {
  database = owner;
  store = credentials;
  route = browserRoute;
  if (!setting().on) return;
  const started = listen(credentials).catch((error: unknown) => { console.error(JSON.stringify({ event: "lan_dashboard_not_started", message: error instanceof Error ? error.message.slice(0, 200) : "unknown" })); });
  queue = started;
  await started;
};

export const stopLanDashboard = shut;

const deviceName = (agent: string): string =>
  /iPhone/.test(agent) ? "iPhone" : /iPad/.test(agent) ? "iPad" : /Android/.test(agent) ? "Android device" : /Macintosh/.test(agent) ? "Mac" : /Windows/.test(agent) ? "Windows computer" : /Linux/.test(agent) ? "Linux computer" : "Device";

/**
 * Redeems the pairing code. A wrong code keeps the code and makes this source
 * wait twice as long as last time before it may try again, up to an hour.
 */
export const pairLanDevice = (request: IncomingMessage, raw: string): Answer & { readonly cookie?: string } => {
  const now = Date.now();
  for (const [source, wait] of waits) if (wait.until + 3_600_000 < now) waits.delete(source);
  const source = request.socket.remoteAddress ?? "unknown";
  const wait = waits.get(source);
  if (wait !== undefined && wait.until > now) return { status: 429, body: JSON.stringify({ error: "pairing_wait", retryAfterSeconds: Math.ceil((wait.until - now) / 1_000) }) };
  let given: unknown;
  try { given = (JSON.parse(raw) as { readonly code?: unknown }).code; } catch { given = undefined; }
  const code = typeof given === "string" && given.length <= 32 ? Buffer.from(given.replace(/\s/g, "").toUpperCase()) : Buffer.alloc(0);
  const held = pairing;
  if (database === undefined || held === undefined || held.expiresAt <= now || code.length !== held.code.length || !timingSafeEqual(code, Buffer.from(held.code))) {
    const misses = (wait?.misses ?? 0) + 1;
    waits.set(source, { misses, until: now + Math.min(2 ** misses, 3_600) * 1_000 });
    return { status: 401, body: JSON.stringify({ error: "pairing_code_wrong" }) };
  }
  pairing = undefined;
  waits.delete(source);
  const secret = randomBytes(32).toString("base64url");
  const at = new Date(now).toISOString();
  database.prepare("INSERT INTO lan_devices (device_id, name, secret_sha256, paired_at, last_seen_at) VALUES (?, ?, ?, ?, ?)").run(randomBytes(12).toString("base64url"), deviceName(request.headers["user-agent"] ?? ""), digest(secret), at, at);
  return { status: 200, body: JSON.stringify({ schema: "LanPairedV1" }), cookie: `${deviceCookie}=${secret}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=${deviceCookieSeconds}` };
};

/** The paired device this request's cookie names, read fresh each time so a removed device is out at once. */
export const lanDevice = (request: IncomingMessage): string | undefined => {
  const secret = new RegExp(`(?:^|;\\s*)${deviceCookie}=([A-Za-z0-9_-]{43})(?:;|$)`).exec(request.headers.cookie ?? "")?.[1];
  if (secret === undefined || database === undefined || open === undefined) return undefined;
  const row = database.prepare("SELECT device_id FROM lan_devices WHERE secret_sha256 = ?").get(digest(secret)) as { device_id: string } | undefined;
  if (row === undefined) return undefined;
  const now = Date.now();
  database.prepare("UPDATE lan_devices SET last_seen_at = ? WHERE device_id = ? AND last_seen_at < ?").run(new Date(now).toISOString(), row.device_id, new Date(now - 60_000).toISOString());
  return row.device_id;
};

/** Turns the dashboard on or off, shows a new pairing code, or removes a device. Only on and pair need the window. */
export const changeLanDashboard = (change: LanDashboardChangeV1): Promise<Answer> => {
  const next = queue.then(() => apply(change));
  queue = next.catch(() => undefined);
  return next;
};

const apply = async (change: LanDashboardChangeV1): Promise<Answer> => {
  if (database === undefined || store === undefined) return { status: 503, body: JSON.stringify({ error: "lan_dashboard_unavailable" }) };
  if (change.op === "off") { await shut(); save(false); return { status: 200, body: JSON.stringify(lanDashboardStatus()) }; }
  if (change.op === "remove") {
    const removed = database.prepare("DELETE FROM lan_devices WHERE device_id = ?").run(change.deviceId).changes;
    return removed === 0 ? { status: 404, body: JSON.stringify({ error: "lan_device_not_found" }) } : { status: 200, body: JSON.stringify(lanDashboardStatus()) };
  }
  if (change.op === "on") {
    if (open !== undefined) return { status: 409, body: JSON.stringify({ error: "lan_dashboard_on" }) };
    if (!await listen(store)) return { status: 409, body: JSON.stringify({ error: "lan_no_private_address" }) };
    return { status: 200, body: JSON.stringify(lanDashboardStatus()) };
  }
  const held = open;
  if (held === undefined) return { status: 409, body: JSON.stringify({ error: "lan_dashboard_off" }) };
  const code = Array.from({ length: 8 }, () => codeLetters[randomInt(codeLetters.length)]).join("");
  pairing = { code, expiresAt: Date.now() + pairingMs };
  return { status: 200, body: JSON.stringify({ schema: "LanPairingV1", code, expiresAt: new Date(pairing.expiresAt).toISOString(), links: held.addresses.map((address) => `https://${hostOf(address, held.port)}/#pair=${code}`) }) };
};
