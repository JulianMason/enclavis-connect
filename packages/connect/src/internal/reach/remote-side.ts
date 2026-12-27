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
import { approvalSigned, CHUNK, deviceApproveKey, Frame, inbox, LINK_PROLOGUE, openRelay, PAIR_PROLOGUE, pairingKeys, readCode, RelayRefused, sealedLink, SIGN_IN_HELLO, type SealedLink } from "./link.js";
import { onWake } from "../wake-clock.js";
import { Handshake, keyPairFrom, newKeyPair, type KeyPair } from "./noise.js";

interface PairedMac { readonly relay: string; readonly route: string; readonly macKey: string; readonly privateKey: string; readonly deviceId: string; readonly pass: string }

export const pairedMacFile = (dataDirectory: string): string => join(dataDirectory, "paired-mac.json");
const readHeld = (file: string): Partial<PairedMac> => { try { return JSON.parse(readFileSync(file, "utf8")) as Partial<PairedMac>; } catch { return {}; } };
/** A pairing, not only this device's key from remote key. */
const readPaired = (file: string): PairedMac | undefined => { const held = readHeld(file); return typeof held.relay === "string" ? held as PairedMac : undefined; };

const unreachable = "Your Mac is not reachable. Check that it is awake and that Connect is running on it.";
const removedText = "This device was removed from Connect on your Mac. Pair it again to use it.";
const pingEveryMs = 10_000;
const pongWithinMs = 5_000;
const firstBackoffMs = 250;
const lastBackoffMs = 15_000;

const keepPaired = (dataDirectory: string, paired: PairedMac | Pick<PairedMac, "privateKey">): void => {
  const file = pairedMacFile(dataDirectory);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(paired)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
};

/** Pairs this device with the code shown on the Mac. The Mac proves it holds the code before anything is kept. */
export const pairDevice = async (dataDirectory: string, relay: string, typed: string, name = hostname()): Promise<void> => {
  const code = readCode(typed);
  if (code === undefined) throw new Error("That is not a pairing code. It has 20 letters and digits.");
  const { meet, psk } = pairingKeys(code);
  let opened: Awaited<ReturnType<typeof openRelay>>;
  try { opened = await openRelay(relay, { type: "dial", route: meet.route }, "connected"); }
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
    keepPaired(dataDirectory, { relay, route: told.route, macKey: finished.remoteStatic.toString("base64url"), privateKey: own.privateKey.toString("base64url"), deviceId: told.deviceId, pass: randomBytes(32).toString("base64url") });
  } catch {
    throw new Error("Pairing failed. The code was wrong or used, or something between this device and your Mac changed the messages. Ask for a new code.");
  } finally { messages.stop(); socket.terminate(); }
};

/** This device's own X25519 public key, made once and kept where a pairing keeps it. A cloud computer sends only this half to be paired. */
export const deviceKey = (dataDirectory: string): string => {
  let { privateKey } = readHeld(pairedMacFile(dataDirectory));
  if (typeof privateKey !== "string") {
    privateKey = newKeyPair().privateKey.toString("base64url");
    keepPaired(dataDirectory, { privateKey });
  }
  return keyPairFrom(Buffer.from(privateKey, "base64url")).publicKey.toString("base64url");
};

const base64Key = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
/** Pairs this device with the ComputerPairingV1 the owner's Mac answered for its key, so remote run reaches that Mac. */
export const adoptPairing = (dataDirectory: string, text: string): void => {
  const held = readHeld(pairedMacFile(dataDirectory));
  if (typeof held.privateKey !== "string") throw new Error("This device has no key yet. Run enclavis-connect remote key first.");
  let given: Record<string, unknown> | undefined;
  try { given = JSON.parse(text) as Record<string, unknown>; } catch { given = undefined; }
  const relay = given?.relay;
  if (typeof given !== "object" || given === null || Array.isArray(given) || Object.keys(given).sort().join() !== "deviceId,macKey,relay,route,schema" || given.schema !== "ComputerPairingV1"
    || typeof given.deviceId !== "string" || !/^device-[0-9a-f-]{36}$/.test(given.deviceId) || typeof relay !== "string" || !/^wss:\/\/[^\s]{1,2040}$/.test(relay) || !URL.canParse(relay)
    || !base64Key(given.route) || !base64Key(given.macKey)) throw new Error("That is not a ComputerPairingV1 from your Mac. Paste the result its approved ask answered.");
  keepPaired(dataDirectory, { relay, route: given.route, macKey: given.macKey, privateKey: held.privateKey, deviceId: given.deviceId, pass: held.pass ?? randomBytes(32).toString("base64url") });
};

/** The pass a harness on this device uses for the local address. */
export const devicePass = (dataDirectory: string): string | undefined => readPaired(pairedMacFile(dataDirectory))?.pass;

interface Pending { readonly response: ServerResponse; answered: boolean }

/** Serves the paired Mac's tools and models on 127.0.0.1, over one link that comes back by itself. */
export const runDevice = async (dataDirectory: string, port: number, log: (text: string) => void = (text) => console.error(text), onDigest?: (digest: string, port: number) => void, onRemoved?: () => void): Promise<{ readonly port: number; close(): Promise<void> }> => {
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
  // After a wake the link checks itself at once, not a tick later.
  let beat: (() => void) | undefined;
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
    beat = undefined;
    for (const entry of pending.values()) fail(entry, removed ? 403 : 503, removed ? removedText : unreachable);
    pending.clear();
    if (stopped || removed) return;
    retry = setTimeout(() => void connect(), waitMs);
    waitMs = Math.min(lastBackoffMs, waitMs * 2);
  };
  const onFrame = (type: Frame, stream: number, payload: Buffer): void => {
    // A Mac that hands this cloud computer its sign ins says in each Pong which copy it holds now.
    if (type === Frame.Pong) { lastPong = Date.now(); if (payload.length > 0) onDigest?.(payload.toString("utf8"), bound); return; }
    if (type === Frame.Removed) { removed = true; log(removedText); link?.end(); onRemoved?.(); return; }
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
        beat = () => {
          if (Date.now() - lastPong > pingEveryMs + pongWithinMs) { opened.end(); return; }
          opened.send(Frame.Ping, 0);
        };
        ping = setInterval(beat, pingEveryMs);
        opened.send(Frame.Ping, 0);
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
  const woke = onWake(() => beat?.());
  await connect();
  return {
    port: bound,
    close: async () => {
      stopped = true;
      woke();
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
  try { return await askMac(device.port, pass, "/team/action", JSON.stringify({ action, input })); }
  finally { await device.close(); }
};

/** One POST to the paired Mac through this device's own loopback address, which runDevice serves on that port. */
export const askMac = (port: number, pass: string, path: string, body: string): Promise<{ readonly status: number; readonly body: string }> => new Promise((resolve, reject) => {
  // node:http, not fetch: the packaged daemon runs --jitless, where fetch has no WebAssembly to parse with.
  const asked = request({ host: "127.0.0.1", port, path, method: "POST", headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${pass}`, "content-type": "application/json" } }, (response) => {
    const parts: Buffer[] = [];
    response.on("data", (chunk: Buffer) => parts.push(chunk));
    response.on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(parts).toString("utf8") }));
    response.on("error", reject);
  });
  asked.on("error", reject);
  asked.end(body);
});

interface TeamAddress { readonly relay: string; readonly route: string; readonly key: string }

/** One sign in step on a link of its own, from a key the team does not know yet. */
const signInStep = async (team: TeamAddress, own: KeyPair, step: object): Promise<Record<string, unknown>> => {
  let opened: Awaited<ReturnType<typeof openRelay>>;
  try { opened = await openRelay(team.relay, { type: "dial", route: team.route }, "connected"); }
  catch { throw new Error("The team's Connect could not be reached. Check that it is running."); }
  const { socket } = opened;
  const messages = inbox(socket);
  try {
    const handshake = new Handshake("IK", true, own, Buffer.from(`${LINK_PROLOGUE} ${team.route}`), { remoteStatic: Buffer.from(team.key, "base64url") });
    socket.send(handshake.write(Buffer.from(SIGN_IN_HELLO)), { binary: true });
    handshake.read(await messages.next());
    const finished = handshake.finish();
    const { status, body } = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const parts: Buffer[] = [];
      let status = 0;
      const link = sealedLink(socket, finished, messages.stop(), (type, _stream, payload) => {
        if (type === Frame.ResponseHead) status = (JSON.parse(payload.toString("utf8")) as { status: number }).status;
        else if (type === Frame.ResponseBody) parts.push(payload);
        else if (type === Frame.ResponseEnd) { resolve({ status, body: Buffer.concat(parts).toString("utf8") }); link.end(); }
        else if (type === Frame.Removed) { reject(new Error("The team's Connect does not take sign in.")); link.end(); }
      }, () => reject(new Error("The team's Connect closed the link before it answered.")));
      const sent = Buffer.from(JSON.stringify(step));
      link.send(Frame.RequestHead, 1, Buffer.from(JSON.stringify({ method: "POST", path: "/team/sso", headers: {} })));
      for (let at = 0; at < sent.length; at += CHUNK) link.send(Frame.RequestBody, 1, sent.subarray(at, at + CHUNK));
      link.send(Frame.RequestEnd, 1);
    });
    const answer = JSON.parse(body) as Record<string, unknown> & { error?: { message?: string } };
    if (status !== 200) throw new Error(answer.error?.message ?? "The team's Connect refused the sign in.");
    return answer;
  } finally { messages.stop(); socket.terminate(); }
};

/**
 * Joins a team by signing in with its identity provider. The browser comes back to this device's own
 * loopback address; the device checks the state it was given, then sends the code over a sealed link.
 */
export const signInDevice = async (dataDirectory: string, address: string, name: string | undefined, show: (signIn: string) => void, waitMs = 10 * 60_000): Promise<string> => {
  let team: TeamAddress;
  try { team = JSON.parse(Buffer.from(address, "base64url").toString("utf8")) as TeamAddress; } catch { team = {} as TeamAddress; }
  if (typeof team.relay !== "string" || !team.relay.startsWith("wss://") || typeof team.route !== "string" || typeof team.key !== "string") throw new Error("That is not a team address. Ask the owner for the one enclavis-connect team sso shows.");
  const own = newKeyPair();
  let settle: (value: { code?: string; state?: string; error?: string }) => void = () => undefined;
  const returned = new Promise<{ code?: string; state?: string; error?: string }>((resolve) => { settle = resolve; });
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/callback") { response.writeHead(404).end(); return; }
    response.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end("You can close this page and go back to the terminal.");
    settle({ code: url.searchParams.get("code") ?? undefined, state: url.searchParams.get("state") ?? undefined, error: url.searchParams.get("error") ?? undefined });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve()); });
  const timer = setTimeout(() => settle({ error: "timeout" }), waitMs);
  try {
    const port = (server.address() as { port: number }).port;
    const started = await signInStep(team, own, { step: "start", redirectUri: `http://127.0.0.1:${port}/callback` });
    show(String(started.signIn));
    const back = await returned;
    if (back.error === "timeout") throw new Error("The sign in was not finished in time. Nothing was kept.");
    if (back.error !== undefined) throw new Error("The identity provider did not sign you in. Nothing was kept.");
    if (back.state !== started.state) throw new Error("The sign in answer did not match the one this device started. Nothing was kept.");
    const joined = await signInStep(team, own, { step: "finish", state: back.state, code: back.code, ...name === undefined ? {} : { name } });
    keepPaired(dataDirectory, { relay: team.relay, route: team.route, macKey: team.key, privateKey: own.privateKey.toString("base64url"), deviceId: String(joined.deviceId), pass: randomBytes(32).toString("base64url") });
    return String(joined.deviceId);
  } finally {
    clearTimeout(timer);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
};
