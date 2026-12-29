// The socket to Enclavis ends, and Connect says so. A stand in Enclavis on loopback acts as the production box
// did on 2026-12-29: it refuses a handshake that asks for room-wake.binding.v1, takes the next smaller set,
// then answers the owner's catalogue search with protocol.error request_failed and closes the ready socket 1002.
// Each time, the account status leaves ready until a new socket is ready, the daemon log says the socket
// closed with its code, and no later handshake asks for room-wake.binding.v1 again. When the box answers,
// the channel is ready and the search reaches it.
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { fail } from "../lib/scratch.mjs";
import { signIn, startEnclavis } from "../lib/enclavis.mjs";

export const title = "Enclavis ends the socket, Connect says so and reconnects";
export const needs = [];

const binding = "room-wake.binding.v1";
const failures = 5;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const channelOf = async (ctx) => JSON.parse((await ctx.type("enclavis-connect control enclavis.account query '{}'")).out || "{}").channel ?? {};
const search = (ctx) => ctx.type(`enclavis-connect control catalogue.search query '{"resourceKind":"tool"}'`);
const asked = (enclavis) => enclavis.handshakes.filter((each) => each.includes(binding)).length;
// A ready socket at the stand in with this generation: the one Connect may call ready.
const open = (enclavis, generation) => enclavis.sockets.some((each) => !each.closed && each.generation === generation && Number.isFinite(each.readyAt));
const closeLines = (ctx) => readFileSync(join(ctx.dir, "daemon.log"), "utf8").split("\n").filter((line) => line.includes("\"remote_channel_closed\"")).flatMap((line) => { try { return [JSON.parse(line.slice(line.indexOf("{")))]; } catch { return []; } });

export const steps = [
  {
    setup: "A stand in Enclavis on loopback that, like the production box, refuses a handshake asking for room-wake.binding.v1. Connect signs in to it and Enclavis chat is attached.",
    run: async (ctx, state) => {
      state.enclavis = await startEnclavis({ refuse: [binding] });
      ctx.onStop(() => state.enclavis.stop());
      const evidence = await signIn(ctx, state.enclavis);
      let channel = {};
      for (let tries = 0; tries < 40 && !(channel.state === "ready" && open(state.enclavis, channel.socketGeneration)); tries += 1) { channel = await channelOf(ctx); await pause(250); }
      const saved = ctx.save("signed-in.json", JSON.stringify({ channel: { state: channel.state, socketGeneration: channel.socketGeneration }, handshakes: state.enclavis.handshakes.length, askedBinding: asked(state.enclavis) }, null, 2));
      if (channel.state !== "ready" || asked(state.enclavis) !== 1) fail("Connect did not reach ready after one refused handshake.", saved);
      return [...evidence, saved];
    },
  },
  {
    user: `Searches the catalogue in the owner terminal while Enclavis fails each search and closes the socket, ${failures} times.`,
    see: "Each time the socket closes, the account status leaves ready until a new socket is ready, and the daemon log has one remote_channel_closed line with code 1002 and protocolError request_failed. Only the first handshake asked for room-wake.binding.v1.",
    run: async (ctx, state) => {
      const { enclavis } = state;
      enclavis.failReads = failures;
      // A read says ready while the stand in holds no ready socket for it: the status lies.
      const samples = []; const lies = [];
      const ends = Date.now() + 120_000;
      while (Date.now() < ends) {
        const before = enclavis.sockets.filter((each) => each.closed).length;
        const channel = await channelOf(ctx);
        const settled = enclavis.sockets.filter((each) => each.closed).length === before;
        const sample = { at: Date.now(), state: channel.state, socketGeneration: channel.socketGeneration, reconnects: channel.reconnects, failReadsLeft: enclavis.failReads };
        samples.push(sample);
        if (settled && sample.state === "ready" && !open(enclavis, sample.socketGeneration)) lies.push(sample);
        if (enclavis.failReads === 0 && sample.state === "ready" && open(enclavis, sample.socketGeneration)) break;
        if (sample.state === "ready" && enclavis.failReads > 0) await search(ctx);
        await pause(100);
      }
      const lines = closeLines(ctx);
      const failed = lines.filter((line) => line.code === 1002 && line.protocolError === "request_failed");
      const saved = ctx.save("closes.json", JSON.stringify({ failReadsLeft: enclavis.failReads, handshakes: enclavis.handshakes.length, askedBinding: asked(enclavis), lies, closeLines: lines, samples }, null, 2));
      state.lastGeneration = samples.at(-1)?.socketGeneration;
      if (enclavis.failReads !== 0) fail(`Enclavis failed only ${failures - enclavis.failReads} of ${failures} searches in two minutes.`, saved);
      if (lies.length > 0) fail(`The status said ready with no socket ${lies.length} time(s).`, saved);
      if (failed.length < failures) fail(`The daemon log has ${failed.length} close line(s) with code 1002 and request_failed, not ${failures}.`, saved);
      if (asked(enclavis) !== 1) fail(`${asked(enclavis)} handshakes asked for ${binding}, not 1.`, saved);
      return [saved, join(ctx.dir, "daemon.log")];
    },
  },
  {
    user: "Searches the catalogue again once Enclavis answers.",
    see: "The channel is ready on the same socket, the search reaches Enclavis and is answered, and still only one handshake asked for room-wake.binding.v1.",
    run: async (ctx, state) => {
      const { enclavis } = state;
      const before = enclavis.kinds.filter((kind) => kind === "catalogue.search").length;
      const result = await ctx.check("search-after", `enclavis-connect control catalogue.search query '{"resourceKind":"tool"}'`, "SearchPageV1");
      const channel = await channelOf(ctx);
      const reached = enclavis.kinds.filter((kind) => kind === "catalogue.search").length - before;
      const saved = ctx.save("recovered.json", JSON.stringify({ channel: { state: channel.state, socketGeneration: channel.socketGeneration, reconnects: channel.reconnects }, reached, askedBinding: asked(enclavis), handshakes: enclavis.handshakes.length }, null, 2));
      if (channel.state !== "ready" || channel.socketGeneration !== state.lastGeneration || !open(enclavis, channel.socketGeneration)) fail("The channel is not ready on the socket it recovered to.", saved);
      if (reached < 1) fail("The search did not reach Enclavis.", saved);
      if (asked(enclavis) !== 1) fail(`${asked(enclavis)} handshakes asked for ${binding}, not 1.`, saved);
      return [result.path, saved];
    },
  },
];
