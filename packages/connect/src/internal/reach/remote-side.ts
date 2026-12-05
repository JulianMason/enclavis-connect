/*
 * The device end of reach. Pairing keeps the Mac's key and this device's own key in one file
 * only this user reads. Running serves the same tool and model addresses on this device's loopback,
 * carried over one sealed link to the Mac. When the Mac cannot be reached, a caller hears so at once.
 */
import { randomBytes, sign } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { approvalSigned, CHUNK, deviceApproveKey, Frame, inbox, LINK_PROLOGUE, openRelay, PAIR_PROLOGUE, pairingKeys, readCode, RelayRefused, routeOf, sealedLink, type SealedLink } from "./link.js";
import { Handshake, keyPairFrom, newKeyPair } from "./noise.js";

interface PairedMac { readonly relay: string; readonly route: string; readonly macKey: string; readonly privateKey: string; readonly deviceId: string; readonly pass: string }

export const pairedMacFile = (dataDirectory: string): string => join(dataDirectory, "paired-mac.json");
const readPaired = (file: string): PairedMac | undefined => { try { return JSON.parse(readFileSync(file, "utf8")) as PairedMac; } catch { return undefined; } };

const unreachable = "Your Mac is not reachable. Check that it is awake and that Connect is running on it.";
const removedText = "This device was removed from Connect on your Mac. Pair it again to use it.";
const pingEveryMs = 10_000;
const pongWithinMs = 5_000;
const firstBackoffMs = 250;
const lastBackoffMs = 15_000;

/** Pairs this device with the code shown on the Mac. The Mac proves it holds the code before anything is kept. */
export const pairDevice = async (dataDirectory: string, relay: string, typed: string, name = hostname()): Promise<void> => {
  const code = readCode(typed);
  if (code === undefined) throw new Error("That is not a pairing code. It has 20 letters and digits.");
  const { listenKey, psk } = pairingKeys(code);
  let opened: Awaited<ReturnType<typeof openRelay>>;
  try { opened = await openRelay(relay, { type: "dial", route: routeOf(listenKey) }, "connected"); }
  catch (error) { throw new Error(error instanceof RelayRefused ? "No Mac is waiting with that code. Check the code, or ask for a new one in Connect on your Mac." : "The relay could not be reached."); }
  const { socket } = opened;
  const messages = inbox(socket);
  const own = newKeyPair();
  try {
    const handshake = new Handshake("XXpsk3", true, own, Buffer.from(PAIR_PROLOGUE), { psk });
    socket.send(handshake.write(), { binary: true });
    handshake.read(await messages.next());
    socket.send(handshake.write(Buffer.from(JSON.stringify({ name: name.slice(0, 80) }))), { binary: true });
    const finished = handshake.finish();
    // The Mac's first sealed frame opens only if the Mac mixed in the same code. A relay that swapped keys cannot make it.
    const hello = finished.receive.open(await messages.next());
    if (hello[0] !== Frame.Hello) throw new Error("hello");
    const told = JSON.parse(hello.subarray(5).toString("utf8")) as { deviceId?: unknown; route?: unknown };
    if (typeof told.deviceId !== "string" || typeof told.route !== "string") throw new Error("hello");
    const file = pairedMacFile(dataDirectory);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const paired: PairedMac = { relay, route: told.route, macKey: finished.remoteStatic.toString("base64url"), privateKey: own.privateKey.toString("base64url"), deviceId: told.deviceId, pass: randomBytes(32).toString("base64url") };
    writeFileSync(file, `${JSON.stringify(paired)}\n`, { mode: 0o600 });
    chmodSync(file, 0o600);
  } catch {
    throw new Error("Pairing failed. The code was wrong or used, or something between this device and your Mac changed the messages. Ask for a new code.");
  } finally { messages.stop(); socket.terminate(); }
};

/** The pass a harness on this device uses for the local address. */
export const devicePass = (dataDirectory: string): string | undefined => readPaired(pairedMacFile(dataDirectory))?.pass;

interface Pending { readonly response: ServerResponse; answered: boolean }

/** Serves the paired Mac's tools and models on 127.0.0.1, over one link that comes back by itself. */
export const runDevice = async (dataDirectory: string, port: number, log: (text: string) => void = (text) => console.error(text)): Promise<{ readonly port: number; close(): Promise<void> }> => {
  const paired = readPaired(pairedMacFile(dataDirectory));
  if (paired === undefined) throw new Error("This device is not paired. Run enclavis-connect remote pair first.");
  const own = keyPairFrom(Buffer.from(paired.privateKey, "base64url"));
  const macKey = Buffer.from(paired.macKey, "base64url");
  let link: SealedLink | undefined;
  let removed = false;
  let stopped = false;
  let waitMs = firstBackoffMs;
  let retry: NodeJS.Timeout | undefined;
  let ping: NodeJS.Timeout | undefined;
  let nextStream = 1;
  const pending = new Map<number, Pending>();

  const fail = (entry: Pending, status: number, text: string): void => {
    if (entry.answered) { entry.response.destroy(); return; }
    entry.answered = true;
    entry.response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: text, code: status === 403 ? "device_removed" : "mac_unreachable" } }));
  };
  const dropped = (): void => {
    link = undefined;
    clearInterval(ping);
    for (const entry of pending.values()) fail(entry, removed ? 403 : 503, removed ? removedText : unreachable);
    pending.clear();
    if (stopped || removed) return;
    retry = setTimeout(() => void connect(), waitMs);
    waitMs = Math.min(lastBackoffMs, waitMs * 2);
  };
  const onFrame = (type: Frame, stream: number, payload: Buffer): void => {
    if (type === Frame.Pong) { lastPong = Date.now(); return; }
    if (type === Frame.Removed) { removed = true; log(removedText); link?.end(); return; }
    const entry = pending.get(stream);
    if (entry === undefined) return;
    if (type === Frame.ResponseHead) {
      const head = JSON.parse(payload.toString("utf8")) as { status: number; headers: Record<string, string | string[]> };
      entry.answered = true;
      entry.response.writeHead(head.status, head.headers);
      entry.response.flushHeaders();
    } else if (type === Frame.ResponseBody) entry.response.write(payload);
    else if (type === Frame.ResponseEnd) { pending.delete(stream); entry.response.end(); }
    else if (type === Frame.Reset) { pending.delete(stream); fail(entry, 503, unreachable); }
  };
  let lastPong = 0;
  const connect = async (): Promise<void> => {
    if (stopped || removed) return;
    try {
      const { socket } = await openRelay(paired.relay, { type: "dial", route: paired.route }, "connected");
      const messages = inbox(socket);
      try {
        const handshake = new Handshake("IK", true, own, Buffer.from(`${LINK_PROLOGUE} ${paired.route}`), { remoteStatic: macKey });
        socket.send(handshake.write(), { binary: true });
        handshake.read(await messages.next());
        const finished = handshake.finish();
        const opened = sealedLink(socket, finished, messages.stop(), onFrame, dropped);
        link = opened;
        waitMs = firstBackoffMs;
        lastPong = Date.now();
        ping = setInterval(() => {
          if (Date.now() - lastPong > pingEveryMs + pongWithinMs) { opened.end(); return; }
          opened.send(Frame.Ping, 0);
        }, pingEveryMs);
        log("Linked to your Mac.");
      } catch (error) { messages.stop(); socket.terminate(); throw error; }
    } catch { link = undefined; dropped(); }
  };

  const loopbackHosts = (bound: number): string[] => [`127.0.0.1:${bound}`, `localhost:${bound}`];
  const passOf = (request: IncomingMessage): string | undefined => {
    const auth = request.headers.authorization;
    if (typeof auth === "string" && auth.startsWith("Bearer ")) return auth.slice(7);
    const key = request.headers["x-api-key"];
    return typeof key === "string" ? key : undefined;
  };
  const server = createServer((request, response) => {
    const address = server.address();
    const bound = typeof address === "object" && address !== null ? address.port : port;
    const send = (status: number, message: string, code: string): void => { response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error: { message, code } })); };
    if (!loopbackHosts(bound).includes(request.headers.host ?? "")) { send(400, "This is not the address Connect serves.", "invalid_host"); return; }
    // A member's client key passes through to the Mac, which checks it on every request.
    const given = passOf(request);
    const keyed = given !== undefined && /^eck_[0-9a-f]{16}_[A-Za-z0-9_-]{43}$/.test(given) ? given : undefined;
    if (given !== paired.pass && keyed === undefined) { send(401, "This request carried no pass for this device.", "invalid_grant"); return; }
    if (removed) { send(403, removedText, "device_removed"); return; }
    const current = link;
    if (current === undefined || current.ended) { send(503, unreachable, "mac_unreachable"); return; }
    const stream = nextStream;
    nextStream = nextStream >= 0x7fffffff ? 1 : nextStream + 1;
    const entry: Pending = { response, answered: false };
    pending.set(stream, entry);
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers)) if (typeof value === "string" && name !== "authorization" && name !== "x-api-key" && name !== "host" && name !== "x-connect-client-key") headers[name] = value;
    if (keyed !== undefined) headers["x-connect-client-key"] = keyed;
    current.send(Frame.RequestHead, stream, Buffer.from(JSON.stringify({ method: request.method, path: request.url, headers })));
    request.on("data", (chunk: Buffer) => { for (let at = 0; at < chunk.length; at += CHUNK) current.send(Frame.RequestBody, stream, chunk.subarray(at, at + CHUNK)); });
    request.on("end", () => current.send(Frame.RequestEnd, stream));
    // A caller that goes away ends its request on the Mac too.
    response.on("close", () => { if (pending.delete(stream)) current.send(Frame.Reset, stream); });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => resolve()); });
  const address = server.address();
  const bound = typeof address === "object" && address !== null ? address.port : port;
  await connect();
  return {
    port: bound,
    close: async () => {
      stopped = true;
      clearTimeout(retry);
      clearInterval(ping);
      link?.end();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};

/** One team action sent over this device's own link, answered by the team's Connect. */
export const teamAction = async (dataDirectory: string, action: string, input: unknown): Promise<{ readonly status: number; readonly body: string }> => {
  const paired = readPaired(pairedMacFile(dataDirectory));
  if (paired === undefined) throw new Error("This device is not paired. Run enclavis-connect remote pair first.");
  const pass = paired.pass;
  // An answer to an approval goes signed with this device's approval key, over the card digest the member read.
  if (action === "approve" && typeof input === "object" && input !== null) {
    const asked = input as Record<string, unknown>;
    const { privateKey, approveKey } = deviceApproveKey(Buffer.from(paired.privateKey, "base64url"));
    input = { ...asked, approveKey, signature: sign(null, approvalSigned(String(asked.invocationId), String(asked.continuationId), String(asked.decisionDigest), String(asked.decision)), privateKey).toString("base64url") };
  }
  const device = await runDevice(dataDirectory, 0, () => undefined);
  try {
    // node:http, not fetch: the packaged daemon runs --jitless, where fetch has no WebAssembly to parse with.
    return await new Promise((resolve, reject) => {
      const asked = request({ host: "127.0.0.1", port: device.port, path: "/team/action", method: "POST", headers: { host: `127.0.0.1:${device.port}`, authorization: `Bearer ${pass}`, "content-type": "application/json" } }, (response) => {
        const parts: Buffer[] = [];
        response.on("data", (chunk: Buffer) => parts.push(chunk));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(parts).toString("utf8") }));
        response.on("error", reject);
      });
      asked.on("error", reject);
      asked.end(JSON.stringify({ action, input }));
    });
  } finally { await device.close(); }
};
