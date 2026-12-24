// Relay slow accept: a busy Mac can take seconds to answer the relay's call. The relay waits 20 s
// for the accept, and a dialer waits longer than that, so a slow answer still links. A dial nobody
// accepts in time is closed and logged, a late accept is logged with the call it was for, and a
// failed answer is logged on the Connect side. The relay is `enclavis-connect relay` on loopback.
// Connect reaches it only through a TLS forwarder this journey holds. The forwarder slows Connect
// the way a busy box does: bytes from the relay to Connect's listening socket arrive late, and each
// new socket Connect opens (its accept) reaches the relay late. The paired web is Node 24 with
// sealed-link-web; it dials the relay directly.
import { readFileSync } from "node:fs";
import { connect as tcp } from "node:net";
import { join } from "node:path";
import { createServer as createTlsServer } from "node:tls";
import { fail, freePort, repo } from "../lib/scratch.mjs";
import { certificates, dialOnce, relayEvents, steps as heartbeat, until } from "./relay-listen-heartbeat.mjs";

export const title = "A slow Connect still links through the relay, and a dial it drops is logged";
export const needs = [];

const web = await import(join(repo, "packages/sealed-link-web/dist/index.js"));

/**
 * TLS on port, plain TCP on to the relay. slow(callMs, acceptMs) holds the relay's bytes to sockets
 * open now for callMs, in order, and holds each socket opened later for acceptMs before it reaches the relay.
 */
const forwarder = async (port, relayPort, { key, cert }) => {
  const sockets = new Set();
  const slowed = { at: Infinity, callMs: 0, acceptMs: 0 };
  const server = createTlsServer({ key, cert }, (client) => {
    const opened = Date.now();
    let upstream;
    const end = () => { client.destroy(); upstream?.destroy(); };
    sockets.add(client);
    client.pause();
    client.on("error", end); client.on("close", end);
    setTimeout(() => {
      if (client.destroyed) return;
      upstream = tcp(relayPort, "127.0.0.1");
      sockets.add(upstream);
      client.pipe(upstream);
      let last = 0;
      const later = (act) => { last = Math.max(Date.now() + (opened < slowed.at ? slowed.callMs : 0), last); setTimeout(act, last - Date.now()); };
      upstream.on("data", (chunk) => later(() => { if (!client.destroyed) client.write(chunk); }));
      upstream.on("error", end); upstream.on("close", () => later(() => client.end()));
    }, opened >= slowed.at ? slowed.acceptMs : 0);
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {
    slow: (callMs, acceptMs) => Object.assign(slowed, { at: callMs || acceptMs ? Date.now() : Infinity, callMs, acceptMs }),
    stop: () => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }),
  };
};

/** Connect's reach_answer_failed lines from its own log. */
const answerFailures = (ctx) => readFileSync(join(ctx.dir, "daemon.log"), "utf8").split("\n").filter((line) => line.includes('"reach_answer_failed"')).map((line) => JSON.parse(line.slice(line.indexOf("{"))));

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
  heartbeat[0],
  heartbeat[1],
  {
    user: "Opens the web while Connect is slow: the relay's call reaches Connect 13 s late and Connect's accept takes 4 s more.",
    see: "The dial connects after more than 15 s, and the relay joins the link.",
    run: async (ctx, state) => {
      state.route = state.invite.route.slice(0, 6);
      const joinedBefore = relayEvents(state.relayLog).filter((each) => each.event === "link_joined" && each.route === state.route).length;
      state.forwarder.slow(13_000, 4_000);
      const dialed = await dialOnce(state);
      state.forwarder.slow(0, 0);
      const saved = ctx.save("dial-slow.json", JSON.stringify(dialed, null, 2));
      if (!dialed.connected) fail("A dial Connect accepted after 17 s did not connect.", saved, state.relayLog);
      if (dialed.ms < 15_000) fail("The forwarder did not slow the accept.", saved);
      const joined = relayEvents(state.relayLog).filter((each) => each.event === "link_joined" && each.route === state.route).length;
      if (joined <= joinedBefore) fail("The relay did not join the slow link.", saved, state.relayLog);
      return [saved, state.relayLog];
    },
  },
  {
    user: "Opens the web while Connect answers too late: the call reaches Connect 13 s late and its accept takes 13 s more.",
    see: "The relay closes the dial after about 20 s with code 4408 and logs dial_timeout with the route and the 20000 ms wait. The late accept reaches the relay after about 26 s and the relay logs accept_late with the route and how long the call waited. Connect logs reach_answer_failed at stage open.",
    run: async (ctx, state) => {
      const failedBefore = answerFailures(ctx).length;
      const startedAt = Date.now();
      state.forwarder.slow(13_000, 13_000);
      const dialed = await dialOnce(state);
      const timedOut = relayEvents(state.relayLog).find((each) => each.event === "dial_timeout" && each.route === state.route);
      const late = await until(() => relayEvents(state.relayLog).find((each) => each.event === "accept_late" && each.route === state.route), 15_000);
      const failed = await until(() => answerFailures(ctx).slice(failedBefore).find((each) => each.stage === "open"), 10_000);
      state.forwarder.slow(0, 0);
      const saved = ctx.save("dial-late.json", JSON.stringify({ dialed, timedOut, late, failed, secondsInAll: (Date.now() - startedAt) / 1000 }, null, 2));
      if (dialed.connected || dialed.code !== 4408 || dialed.ms < 19_000 || dialed.ms > 24_000) fail("The relay did not close the unanswered dial after about 20 s with 4408.", saved, state.relayLog);
      if (timedOut?.waitMs !== 20_000) fail("The relay did not log dial_timeout with the route and the 20000 ms wait.", saved, state.relayLog);
      if (late === undefined || !(late.waitMs > 20_000)) fail("The relay did not log accept_late with the route and the wait.", saved, state.relayLog);
      if (failed === undefined || typeof failed.reason !== "string") fail("Connect did not log reach_answer_failed at stage open.", saved, join(ctx.dir, "daemon.log"));
      return [saved, state.relayLog, join(ctx.dir, "daemon.log")];
    },
  },
  {
    user: "A device dials and sends a first handshake message that is not a handshake.",
    see: "Connect logs reach_answer_failed at stage handshake and ends that link, and the next dial still connects.",
    run: async (ctx, state) => {
      const failedBefore = answerFailures(ctx).length;
      const pipe = await web.dial(state.relayUrl, state.invite.route);
      pipe.send(crypto.getRandomValues(new Uint8Array(96)));
      const failed = await until(() => answerFailures(ctx).slice(failedBefore).find((each) => each.stage === "handshake"), 15_000);
      pipe.close();
      const dialed = await dialOnce(state);
      const saved = ctx.save("handshake-failed.json", JSON.stringify({ failed, dialed }, null, 2));
      if (failed === undefined || typeof failed.reason !== "string") fail("Connect did not log reach_answer_failed at stage handshake.", saved, join(ctx.dir, "daemon.log"));
      if (!dialed.connected) fail("The dial after a failed handshake did not connect.", saved);
      return [saved, join(ctx.dir, "daemon.log")];
    },
  },
];
