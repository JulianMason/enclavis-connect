// Relay wake: a cloud computer sleeps by snapshot, so Connect, its timers and its kernel stop together and
// no close from the relay reaches it. After the wake, Connect must listen on its main route again at once.
// The journey stands in for the snapshot on the Mac: it stops Connect with SIGSTOP and black holes the
// relay flows Connect held, as a stopped guest kernel does, then wakes it with SIGCONT. The relay is the
// real public relay. Connect reaches it through a TLS forwarder the journey holds; the paired web dials
// the public relay directly. From the wake, the web dials Connect's main route every 250 ms.
import { connect as tlsConnect, createServer as createTlsServer } from "node:tls";
import { join } from "node:path";
import { pause, relay } from "../lib/phone.mjs";
import { fail, freePort, repo } from "../lib/scratch.mjs";
import { certificates } from "./relay-listen-heartbeat.mjs";

export const title = "Connect listens on the relay again at once after a wake";
export const needs = [];

const web = await import(join(repo, "packages/sealed-link-web/dist/index.js"));
const publicRelay = `wss://${relay}/relay`;
// Longer than the relay's 15 s ping takes to drop a silent listener, shorter than Connect's own 40 s silence.
const frozenMs = Number(process.env.UAL_WAKE_FROZEN_S ?? 25) * 1000;
const backWithinMs = 2_000;

/** TLS on port, TLS on to the public relay. freeze() black holes the flows open now and closes none of them. */
const forwarder = async (port, { key, cert }) => {
  const flows = new Set();
  const sockets = [];
  const server = createTlsServer({ key, cert }, (client) => {
    const upstream = tlsConnect({ host: relay, port: 443, servername: relay });
    const flow = { client, upstream };
    sockets.push(client, upstream);
    flows.add(flow);
    // The relay's proxy serves only its own name, so the upgrade names it as the cloud computer's does.
    client.once("data", (head) => { upstream.write(head.toString("latin1").replace(/^host:.*$/im, `Host: ${relay}\r`), "latin1"); client.pipe(upstream); });
    upstream.pipe(client);
    const end = () => { if (flow.frozen) return; flows.delete(flow); client.destroy(); upstream.destroy(); };
    for (const side of [client, upstream]) { side.on("error", end); side.on("close", end); }
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {
    freeze: () => {
      const count = flows.size;
      for (const flow of flows) { flow.frozen = true; flow.client.unpipe(flow.upstream); flow.upstream.unpipe(flow.client); flow.client.pause(); flow.upstream.pause(); }
      flows.clear();
      return count;
    },
    stop: () => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }),
  };
};

const dialOnce = async (route) => {
  const started = Date.now();
  try { const pipe = await web.dial(publicRelay, route, 10_000); pipe.close(); return { connected: true, startedAt: started, ms: Date.now() - started }; }
  catch (error) { return { connected: false, code: error.code, startedAt: started, ms: Date.now() - started }; }
};

/** A fresh link from the web and one connections.snapshot on it. */
const snapshot = async (ctx, name, state) => {
  const link = web.createLink({ relay: publicRelay, route: state.invite.route, macKey: state.invite.macKey, own: state.own });
  let said;
  try { const answer = await web.controlAction(link, { actionId: "connections.snapshot", operation: "query", input: {} }); said = { status: answer.status, schema: answer.body?.schema }; }
  catch (error) { said = { error: error.message, state: link.state }; }
  finally { link.close(); }
  return { ...said, path: ctx.save(`snapshot-${name}.json`, JSON.stringify(said, null, 2)) };
};

export const beforeStart = async (ctx, state) => {
  const certs = certificates(join(ctx.dir, "certs"));
  state.forwardPort = await freePort();
  state.forwarder = await forwarder(state.forwardPort, certs);
  ctx.onStop(() => state.forwarder.stop());
  ctx.env.NODE_EXTRA_CA_CERTS = certs.ca;
};

export const steps = [
  {
    setup: "Connect points at the public relay through the forwarder, with the phone remote on.",
    run: async (ctx, state) => {
      const relayed = await ctx.check("relay", `enclavis-connect devices relay wss://127.0.0.1:${state.forwardPort}/relay`);
      const on = await ctx.check("phone-on", "enclavis-connect devices phone on --confirm");
      return [relayed.path, on.path];
    },
  },
  {
    user: "Pairs the Enclavis web and types the six digits it shows.",
    see: "The web pairs, dials Connect's main route on the public relay and reads Connect.",
    run: async (ctx, state) => {
      const asked = await ctx.check("phone-pair", "enclavis-connect devices phone pair --confirm", "/pair#p=");
      state.invite = web.readInvite(new URL(asked.out.match(/https:\/\/\S+/)[0]).hash);
      state.own = web.newKeyPair();
      let code;
      const paired = web.pairDevice(publicRelay, state.invite, state.own, "Enclavis web", (shown) => { code = shown; }).then((done) => done, (error) => ({ error: error.message }));
      for (let tries = 0; tries < 100 && code === undefined; tries += 1) await pause(300);
      if (!/^\d{6}$/.test(code ?? "")) fail("The web did not show six digits.", asked.path);
      const confirmed = await ctx.check("phone-confirm", `enclavis-connect devices phone confirm ${code} --confirm`);
      const answer = await Promise.race([paired, pause(30_000).then(() => ({ error: "still waiting for Connect" }))]);
      const saved = ctx.save("paired.json", JSON.stringify(answer, null, 2));
      if (answer.deviceId === undefined) fail("The web did not pair.", asked.path, confirmed.path, saved);
      const dialed = await dialOnce(state.invite.route);
      const dial = ctx.save("dial-before.json", JSON.stringify(dialed, null, 2));
      if (!dialed.connected) fail("The web could not dial Connect's main route.", dial);
      const read = await snapshot(ctx, "before", state);
      if (read.status !== 200) fail("The paired web could not read Connect.", read.path);
      return [asked.path, confirmed.path, saved, dial, read.path];
    },
  },
  {
    setup: `Connect sleeps: SIGSTOP on the scratch Connect this journey started, its relay flows black holed, for ${frozenMs / 1000} s. Then SIGCONT.`,
    run: async (ctx, state) => {
      const pid = ctx.daemonPid;
      if (!pid) fail("No scratch Connect to stop.");
      process.kill(pid, "SIGSTOP");
      const frozen = state.forwarder.freeze();
      if (frozen === 0) { process.kill(pid, "SIGCONT"); fail("Connect held no relay flow to freeze."); }
      await pause(frozenMs);
      process.kill(pid, "SIGCONT");
      state.wokeAt = Date.now();
      return [ctx.save("sleep.json", JSON.stringify({ pid, frozenFlows: frozen, frozenMs, wokeAt: new Date(state.wokeAt).toISOString() }, null, 2))];
    },
  },
  {
    user: "Opens the web as the cloud computer wakes, dialing every 250 ms.",
    see: `A dial on Connect's main route connects within ${backWithinMs / 1000} s of the wake, and the web reads Connect.`,
    run: async (ctx, state) => {
      const dials = [];
      let first;
      while (first === undefined && Date.now() - state.wokeAt < 60_000) {
        dials.push(dialOnce(state.invite.route).then((done) => { const at = done.startedAt + done.ms - state.wokeAt; if (done.connected && (first === undefined || at < first)) first = at; return { ...done, startedAfterWakeMs: done.startedAt - state.wokeAt, endedAfterWakeMs: at }; }));
        await pause(250);
      }
      const all = await Promise.all(dials);
      const refused = all.filter((each) => !each.connected);
      const summary = { firstConnectedAfterWakeMs: first, dials: all.length, refused: refused.length, refusedCodes: refused.reduce((codes, each) => ({ ...codes, [each.code]: (codes[each.code] ?? 0) + 1 }), {}), all };
      const saved = ctx.save("wake.json", JSON.stringify(summary, null, 2));
      console.log(`relay-wake: frozen ${frozenMs / 1000} s, first main route dial connected ${first === undefined ? "never" : `${(first / 1000).toFixed(2)} s`} after the wake; ${refused.length} of ${all.length} dials refused ${JSON.stringify(summary.refusedCodes)}`);
      if (first === undefined || first > backWithinMs) fail(`No dial on the main route connected within ${backWithinMs / 1000} s of the wake.`, saved);
      const read = await snapshot(ctx, "after", state);
      if (read.status !== 200) fail("The web could not read Connect after the wake.", read.path);
      return [saved, read.path];
    },
  },
];
