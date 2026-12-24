// Relay listen heartbeat: the path between Connect and its relay dies with no close, as when a NAT or
// bridge mapping inside a cloud VM is dropped. Connect must notice on its own, dial the relay again
// and be reachable. The relay is `enclavis-connect relay` on loopback. Connect reaches it only through
// a TLS forwarder this journey holds, the way a cloud guest reaches the public relay. Freezing the
// forwarder black holes every flow it carries: no byte passes either way and no socket closes. New
// flows pass as before, the way a fresh NAT mapping does. The paired web is Node 24 with
// sealed-link-web; it dials the relay directly, so only Connect's path is dead.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect as tcp } from "node:net";
import { join } from "node:path";
import { createServer as createTlsServer } from "node:tls";
import { pause } from "../lib/phone.mjs";
import { fail, freePort, repo } from "../lib/scratch.mjs";

export const title = "Connect notices a silently dead relay path and listens again";
export const needs = [];

const web = await import(join(repo, "packages/sealed-link-web/dist/index.js"));
// Connect pings the relay every 20 s and ends the socket after 40 s with nothing heard, so it dials
// again within 60 s of the path dying. The rest is room for the new TLS handshake and claim.
const noticeWithinMs = 75_000;

/** A scratch CA and a certificate for 127.0.0.1 it signs, so Connect's own TLS check passes against the forwarder. */
export const certificates = (folder) => {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const openssl = (...args) => execFileSync("/usr/bin/openssl", args, { cwd: folder, stdio: "ignore" });
  writeFileSync(join(folder, "ca.cnf"), "[req]\ndistinguished_name=dn\nx509_extensions=ca\n[dn]\n[ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\n");
  writeFileSync(join(folder, "leaf.cnf"), "subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n");
  openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "2", "-subj", "/CN=UAL stand in CA", "-config", "ca.cnf");
  openssl("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "leaf.key", "-out", "leaf.csr", "-subj", "/CN=127.0.0.1");
  openssl("x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "leaf.pem", "-days", "2", "-extfile", "leaf.cnf");
  return { ca: join(folder, "ca.pem"), key: readFileSync(join(folder, "leaf.key")), cert: readFileSync(join(folder, "leaf.pem")) };
};

/** TLS on port, plain TCP on to the relay. freeze() black holes the flows open now and closes none of them. */
const forwarder = async (port, relayPort, { key, cert }) => {
  const flows = new Set();
  const sockets = [];
  const seen = { opened: [], frozen: [] };
  const server = createTlsServer({ key, cert }, (client) => {
    const upstream = tcp(relayPort, "127.0.0.1");
    const flow = { client, upstream, id: seen.opened.length + 1 };
    sockets.push(client, upstream);
    flows.add(flow);
    seen.opened.push({ id: flow.id, at: Date.now() });
    client.pipe(upstream); upstream.pipe(client);
    const end = () => { if (flow.frozen) return; flows.delete(flow); client.destroy(); upstream.destroy(); };
    for (const side of [client, upstream]) { side.on("error", end); side.on("close", end); }
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {
    seen,
    freeze: () => {
      for (const flow of flows) {
        flow.frozen = true;
        flow.client.unpipe(flow.upstream); flow.upstream.unpipe(flow.client);
        flow.client.pause(); flow.upstream.pause();
        seen.frozen.push({ id: flow.id, at: Date.now() });
      }
      flows.clear();
    },
    stop: () => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }),
  };
};

/** The relay's own log: who listens on which route, from its JSON lines. */
export const relayEvents = (log) => { try { return readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return {}; } }); } catch { return []; } };
export const until = async (test, withinMs) => { const end = Date.now() + withinMs; while (Date.now() < end) { const found = test(); if (found) return found; await pause(250); } return undefined; };
/** One dial on the Mac's route, the way a paired device opens a link: connected, or the relay's close code. */
export const dialOnce = async (state) => {
  const started = Date.now();
  try { const pipe = await web.dial(state.relayUrl, state.invite.route); pipe.close(); return { connected: true, ms: Date.now() - started }; }
  catch (error) { return { connected: false, code: error.code, message: error.message, ms: Date.now() - started }; }
};

export const beforeStart = async (ctx, state) => {
  const certs = certificates(join(ctx.dir, "certs"));
  state.relayPort = await freePort();
  state.forwardPort = await freePort();
  state.relayLog = join(ctx.dir, "relay.log");
  ctx.spawn(join(ctx.bin, "enclavis-connect"), ["relay", "--port", String(state.relayPort)], { log: state.relayLog });
  if (!await until(() => readFileSync(state.relayLog, "utf8").includes("The relay listens"), 15_000)) fail("The relay did not start.", state.relayLog);
  state.forwarder = await forwarder(state.forwardPort, state.relayPort, certs);
  ctx.onStop(() => state.forwarder.stop());
  ctx.env.NODE_EXTRA_CA_CERTS = certs.ca;
  state.relayUrl = `ws://127.0.0.1:${state.relayPort}/relay`;
};

export const steps = [
  {
    setup: "Connect points at the relay through the forwarder, with the phone remote on.",
    run: async (ctx, state) => {
      const relayed = await ctx.check("relay", `enclavis-connect devices relay wss://127.0.0.1:${state.forwardPort}/relay`);
      const on = await ctx.check("phone-on", "enclavis-connect devices phone on --confirm");
      const joined = await until(() => relayEvents(state.relayLog).find((each) => each.event === "listener_joined"), 15_000);
      if (!joined) fail("Connect did not listen on the relay.", relayed.path, state.relayLog);
      return [relayed.path, on.path, state.relayLog];
    },
  },
  {
    user: "Pairs the Enclavis web and types the six digits it shows.",
    see: "The web pairs, links and reads Connect with connections.snapshot.",
    run: async (ctx, state) => {
      const asked = await ctx.check("phone-pair", "enclavis-connect devices phone pair --confirm", "/pair#p=");
      state.invite = web.readInvite(new URL(asked.out.match(/https:\/\/\S+/)[0]).hash);
      state.own = web.newKeyPair();
      let code;
      const paired = web.pairDevice(state.relayUrl, state.invite, state.own, "Enclavis web", (shown) => { code = shown; }).then((done) => done, (error) => ({ error: error.message }));
      for (let tries = 0; tries < 100 && code === undefined; tries += 1) await pause(300);
      if (!/^\d{6}$/.test(code ?? "")) fail("The web did not show six digits.", asked.path);
      const confirmed = await ctx.check("phone-confirm", `enclavis-connect devices phone confirm ${code} --confirm`);
      const answer = await Promise.race([paired, pause(30_000).then(() => ({ error: "still waiting for Connect" }))]);
      const saved = ctx.save("paired.json", JSON.stringify(answer, null, 2));
      if (answer.deviceId === undefined) fail("The web did not pair.", asked.path, confirmed.path, saved);
      const read = await snapshot(ctx, "before", state);
      if (read.status !== 200) fail("The paired web could not read Connect.", read.path);
      return [asked.path, confirmed.path, saved, read.path];
    },
  },
  {
    setup: "The path between Connect and the relay goes silently dead: the forwarder stops passing bytes both ways and closes no socket.",
    run: async (ctx, state) => {
      state.route = state.invite.route.slice(0, 6);
      state.frozenAt = Date.now();
      state.joinedBefore = relayEvents(state.relayLog).filter((each) => each.event === "listener_joined" && each.route === state.route).length;
      state.forwarder.freeze();
      if (state.forwarder.seen.frozen.length === 0) fail("No flow was open to freeze.");
      return [ctx.save("frozen.json", JSON.stringify(state.forwarder.seen, null, 2))];
    },
  },
  {
    user: "Opens the web while the path is dead.",
    see: "The relay drops the silent listener, and the web's dial is told the Mac is offline.",
    run: async (ctx, state) => {
      const left = await until(() => relayEvents(state.relayLog).find((each) => each.event === "listener_left" && each.route === state.route), 40_000);
      if (!left) fail("The relay never dropped the silent listener.", state.relayLog);
      const dialed = await dialOnce(state);
      const saved = ctx.save("dial-while-dead.json", JSON.stringify({ secondsAfterFreeze: (Date.now() - state.frozenAt) / 1000, ...dialed }, null, 2));
      if (dialed.connected || dialed.code !== 4404) fail("The dial while the path was dead was not told the Mac is offline.", saved);
      return [saved, state.relayLog];
    },
  },
  {
    user: "Waits for Connect, with no action on the Mac.",
    see: `Within ${noticeWithinMs / 1000} seconds of the path dying, Connect ends the dead socket, dials the relay again and the relay shows it listening on the same route.`,
    run: async (ctx, state) => {
      const back = await until(() => relayEvents(state.relayLog).filter((each) => each.event === "listener_joined" && each.route === state.route).length > state.joinedBefore, noticeWithinMs - (Date.now() - state.frozenAt));
      const saved = ctx.save("notice.json", JSON.stringify({ noticed: Boolean(back), secondsAfterFreeze: (Date.now() - state.frozenAt) / 1000, forwarder: state.forwarder.seen }, null, 2));
      if (!back) fail(`Connect did not dial the relay again within ${noticeWithinMs / 1000} seconds of the path dying.`, saved, state.relayLog);
      return [saved, state.relayLog];
    },
  },
  {
    user: "Opens the web again.",
    see: "The dial connects, and the web links and reads Connect with connections.snapshot.",
    run: async (ctx, state) => {
      const dialed = await dialOnce(state);
      const saved = ctx.save("dial-after.json", JSON.stringify(dialed, null, 2));
      if (!dialed.connected) fail("The dial after Connect listened again did not connect.", saved);
      const read = await snapshot(ctx, "after", state);
      if (read.status !== 200) fail("The web could not read Connect after the path came back.", read.path);
      return [saved, read.path];
    },
  },
];

/** A fresh link from the web and one connections.snapshot on it. */
async function snapshot(ctx, name, state) {
  const link = web.createLink({ relay: state.relayUrl, route: state.invite.route, macKey: state.invite.macKey, own: state.own });
  let said;
  try { const answer = await web.controlAction(link, { actionId: "connections.snapshot", operation: "query", input: {} }); said = { status: answer.status, schema: answer.body?.schema }; }
  catch (error) { said = { error: error.message, state: link.state }; }
  finally { link.close(); }
  return { ...said, path: ctx.save(`snapshot-${name}.json`, JSON.stringify(said, null, 2)) };
}
