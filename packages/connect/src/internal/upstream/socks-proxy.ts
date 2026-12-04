import { lookup } from "node:dns/promises";
import { Agent as InsecureAgent, type ClientRequestArgs } from "node:http";
import { Agent as SecureAgent } from "node:https";
import { connect, isIP, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { connect as secureConnect, type ConnectionOptions } from "node:tls";

/** The longest the proxy handshake and TLS together may take before the socket is dropped. */
const handshakeMs = 5_000;
const reasons = ["", "general failure", "not allowed by its rules", "network unreachable", "host unreachable", "connection refused", "time to live expired", "command not supported", "address type not supported"];
type Done = (error: Error | null, stream: Duplex) => void;
const coded = (message: string, code: string): Error => Object.assign(new Error(message), { code });

/** The proxy written without sign in details, for messages. */
export const proxyName = (proxy: URL): string => `${proxy.protocol}//${proxy.host}`;

/** Matches NO_PROXY as Node does for its own proxy agents: `*`, host, host:port, `.suffix` and `*.suffix`. */
export const bypassed = (list: string | undefined, hostname: string, port: number): boolean => {
  const host = hostname.toLowerCase();
  return (list ?? "").split(",").map((entry) => entry.trim().toLowerCase()).some((entry) =>
    entry === "*" || entry === host || entry === `${host}:${port}`
    || (entry.startsWith(".") && (host === entry.slice(1) || host.endsWith(entry)))
    || (entry.startsWith("*.") && host.endsWith(entry.slice(1))));
};

const ipv6Bytes = (address: string): number[] => {
  const groups = (part: string): string[] => part === "" ? [] : part.split(":").flatMap((group) => {
    if (!group.includes(".")) return [group];
    const [a = 0, b = 0, c = 0, d = 0] = group.split(".").map(Number);
    return [((a << 8) | b).toString(16), ((c << 8) | d).toString(16)];
  });
  const [head = "", tail] = address.split("%")[0]!.split("::");
  const left = groups(head);
  const right = tail === undefined ? [] : groups(tail);
  return [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right].flatMap((group) => { const value = parseInt(group, 16); return [value >> 8, value & 255]; });
};

const addressBytes = async (host: string, proxyResolves: boolean): Promise<Buffer> => {
  const address = isIP(host) !== 0 || proxyResolves ? host : (await lookup(host)).address;
  if (isIP(address) === 4) return Buffer.from([1, ...address.split(".").map(Number)]);
  if (isIP(address) === 6) return Buffer.from([4, ...ipv6Bytes(address)]);
  const name = Buffer.from(address);
  if (name.length > 255) throw coded("the host name is too long for a SOCKS proxy", "proxy_protocol");
  return Buffer.concat([Buffer.from([3, name.length]), name]);
};

/** RFC 1928 CONNECT, with RFC 1929 user and password when the proxy address carries them. */
const tunnel = async (socket: Socket, proxy: URL, host: string, port: number): Promise<void> => {
  const name = proxyName(proxy);
  let held = Buffer.alloc(0);
  const take = (size: number): Promise<Buffer> => new Promise((resolve, reject) => {
    const cleanup = (): void => { socket.off("readable", check); socket.off("close", closed); };
    const closed = (): void => { cleanup(); reject(coded(`the proxy ${name} closed the connection during its handshake`, "proxy_closed")); };
    function check(): void {
      for (let chunk: Buffer | null; held.length < size && (chunk = socket.read() as Buffer | null) !== null;) held = Buffer.concat([held, chunk]);
      if (held.length < size) return;
      cleanup();
      const out = held.subarray(0, size);
      held = held.subarray(size);
      resolve(out);
    }
    socket.on("readable", check);
    socket.once("close", closed);
    check();
  });
  const user = Buffer.from(decodeURIComponent(proxy.username));
  const password = Buffer.from(decodeURIComponent(proxy.password));
  if (user.length > 255 || password.length > 255) throw coded(`the sign in details for the proxy ${name} are too long`, "proxy_auth");
  const target = await addressBytes(host, proxy.protocol === "socks5h:");
  socket.write(Buffer.from(user.length > 0 ? [5, 2, 0, 2] : [5, 1, 0]));
  const [version, method] = await take(2);
  if (version !== 5) throw coded(`${name} did not answer as a SOCKS5 proxy`, "proxy_protocol");
  if (method === 2 && user.length > 0) {
    socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([password.length]), password]));
    if ((await take(2))[1] !== 0) throw coded(`the proxy ${name} refused the user name and password`, "proxy_auth");
  } else if (method !== 0) throw coded(`the proxy ${name} asks for a sign in Connect does not have`, "proxy_auth");
  socket.write(Buffer.concat([Buffer.from([5, 1, 0]), target, Buffer.from([port >> 8, port & 255])]));
  const [, reply, , kind] = await take(4);
  if (reply !== 0) throw coded(`the proxy ${name} could not reach ${host}:${port}: ${reasons[reply ?? 1] ?? "an unknown reason"}`, "proxy_refused");
  if (kind !== 1 && kind !== 3 && kind !== 4) throw coded(`${name} answered with an address type SOCKS5 does not have`, "proxy_protocol");
  await take(kind === 1 ? 6 : kind === 4 ? 18 : (await take(1))[0]! + 2);
  if (held.length > 0) socket.unshift(held);
};

const open = (proxy: URL, options: ClientRequestArgs, secure: boolean, done: Done): void => {
  const host = String(options.host ?? "localhost").replace(/^\[|\]$/g, "");
  const port = Number(options.port);
  let current = connect({ host: proxy.hostname.replace(/^\[|\]$/g, ""), port: Number(proxy.port || 1080) });
  let settled = false;
  const settle = (error: Error | null): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (error === null) { done(null, current); return; }
    current.destroy();
    done(error, current);
  };
  const timer = setTimeout(() => settle(coded(`the proxy ${proxyName(proxy)} did not open a tunnel in time`, "proxy_timeout")), handshakeMs);
  current.once("error", (error: NodeJS.ErrnoException) => settle(coded(`the proxy ${proxyName(proxy)} could not be reached: ${error.message}`, error.code ?? "proxy_closed")));
  tunnel(current, proxy, host, port).then(() => {
    if (!secure) { settle(null); return; }
    const plain = current;
    current = secureConnect({ ...(options as ConnectionOptions), socket: plain });
    current.once("secureConnect", () => settle(null));
    current.once("error", settle);
  }, settle);
};

/** An agent that opens each connection through a SOCKS5 proxy. Hosts on the bypass list go direct. */
export const socksAgent = (proxy: URL, secure: boolean, bypass: string | undefined): InsecureAgent | SecureAgent => {
  const through = (options: ClientRequestArgs, done: Done | undefined, direct: () => Duplex | null | undefined): Duplex | null | undefined => {
    if (done === undefined || bypassed(bypass, String(options.host ?? ""), Number(options.port))) return direct();
    open(proxy, options, secure, done);
    return undefined;
  };
  return secure
    ? new (class extends SecureAgent { override createConnection(options: ClientRequestArgs, done?: Done) { return through(options, done, () => super.createConnection(options, done)); } })()
    : new (class extends InsecureAgent { override createConnection(options: ClientRequestArgs, done?: Done) { return through(options, done, () => super.createConnection(options, done)); } })();
};
