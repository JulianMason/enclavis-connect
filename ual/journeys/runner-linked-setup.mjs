// Linked runner setup: a Mac linked to Enclavis gets its runner with no press. A scratch Connect, with its own
// HOME and data folder, takes its runner pin from a file that names a loopback test server. The server holds
// each download a few seconds, so the web can see the setup while it runs. The Enclavis web links over the real
// relay, as Link Enclavis does, and reads computer.runner in connections.snapshot over the link: missing, then
// installing, then ready. An unlinked Connect never sets the runner up by itself. A linked Connect that starts
// with its runner gone sets it up again. The journey never sends devices.runner_repair.
import { mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { basename, join } from "node:path";
import { pause, relay } from "../lib/phone.mjs";
import { fail, freePort } from "../lib/scratch.mjs";
import { asWindow, takeSeat } from "../lib/window-seat.mjs";
import { phone } from "./cloud-computer-pair.mjs";
import { linkEnclavis } from "./linked-web-authority.mjs";
import { linkFacts, read, tarball, tree } from "./runner-install.mjs";

export const title = "Linked runner setup: a Mac linked to Enclavis gets its runner with no press";
export const needs = [];

const HOLD_MS = 8_000;
const setupLines = (ctx) => read(join(ctx.dir, "daemon.log")).split("\n").filter((line) => line.includes("\"runner_setup\"") || line.includes("\"runner_install\""));
const win = async (ctx, state, name, actionId, operation) => {
  const answer = await asWindow(ctx, state.seat, actionId, operation, {});
  let body; try { body = JSON.parse(answer.text); } catch { body = answer.text; }
  return { status: answer.status, body, path: ctx.save(`${name}.json`, JSON.stringify({ sent: { actionId, operation }, status: answer.status, body }, null, 2)) };
};
const seat = async (ctx, state) => {
  state.seat = await takeSeat(ctx);
  if (state.seat.status !== 200) fail("The window stand in did not get its seat.", ctx.save("seat.txt", `${state.seat.status}\n${state.seat.text ?? ""}`));
};
/** The relay on with the phone remote on, as Link Enclavis needs. */
const reachOn = async (ctx) => {
  const relayed = await ctx.check("relay", `enclavis-connect devices relay wss://${relay}/relay`);
  for (let tries = 0; tries < 60 && JSON.parse((await ctx.type("enclavis-connect devices list")).out || "{}").listening !== true; tries += 1) await pause(500);
  const on = await ctx.check("phone-on", "enclavis-connect devices phone on --confirm");
  return [relayed.path, on.path];
};
/** The stand in runner's serve, stopped, so the next start finds no runner answering. */
const stopRunner = (state) => { try { process.kill(JSON.parse(read(state.runtime)).pid); } catch {} };

export const beforeStart = async (ctx, state) => {
  // The stand in tarballs and the pin file live in this run's own folder.
  const folder = join(ctx.dir, "standin");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  Object.assign(state, { stage: join(folder, "stage"), served: join(folder, "served"), argv: join(folder, "argv.log"), calls: join(folder, "calls.log"), pin: join(folder, "pin.json"), link: join(ctx.home, ".local", "bin", "enclavis"), runtime: join(ctx.home, ".enclavis", "userdata", "server-runtime.json"), requests: [] });
  mkdirSync(state.served, { recursive: true });
  state.good = tarball(state, "good", "0.1.0-standin");
  // The test server: loopback http, every request counted, each answer held so the setup takes a while.
  state.port = await freePort();
  state.server = createServer((request, response) => {
    state.requests.push(`${request.method} ${request.url}`);
    const file = join(state.served, basename(request.url ?? ""));
    if (request.method !== "GET" || !existsSync(file)) { response.writeHead(404); response.end(); return; }
    setTimeout(() => {
      response.writeHead(200, { "content-type": "application/gzip", "content-length": statSync(file).size });
      response.end(readFileSync(file));
    }, HOLD_MS);
  });
  await new Promise((done) => state.server.listen(state.port, "127.0.0.1", done));
  ctx.onStop(() => new Promise((done) => state.server.close(done)));
  writeFileSync(state.pin, JSON.stringify({ url: `http://127.0.0.1:${state.port}/${state.good.file}`, sha256: state.good.sha256, version: state.good.version }));
  state.window = join(ctx.bin, "enclavis-connect-desktop");
  writeFileSync(state.window, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  Object.assign(ctx.env, { ENCLAVIS_CONNECT_RUNNER: "discover", ENCLAVIS_CONNECT_WINDOW_PATH: state.window, ENCLAVIS_CONNECT_TEST_RUNNER_PIN: state.pin });
  ctx.onStop(() => stopRunner(state));
};

export const steps = [
  {
    setup: "A scratch Connect with no enclavis command. Its pin file names a loopback test server that holds each download 8 seconds. The window stand in takes its seat. Connect points at the relay with the phone remote on.",
    run: async (ctx, state) => {
      await seat(ctx, state);
      ctx.onStop(() => state.seat?.release?.());
      const paths = await reachOn(ctx);
      return [ctx.save("setup.txt", `HOME: ${ctx.home}\ndata folder: ${ctx.data}\npin: ${read(state.pin)}\ntest server: http://127.0.0.1:${state.port}\n`), ...paths];
    },
  },
  {
    user: "Control: Connect is not linked. It starts, then starts again, and the window reads connections.snapshot and devices.runner.",
    see: "No download from the test server, no ~/.local/bin/enclavis, no linked_auto log line; the snapshot says computer.runner missing and devices.runner says missing",
    run: async (ctx, state) => {
      await pause(5_000);
      state.seat.release?.();
      await ctx.stopConnect({ graceful: true });
      await ctx.start();
      await seat(ctx, state);
      await reachOn(ctx);
      await pause(5_000);
      const snapshot = await win(ctx, state, "control-snapshot", "connections.snapshot", "query");
      const runner = await win(ctx, state, "control-runner", "devices.runner", "query");
      const saved = ctx.save("control.txt", `requests to the test server: ${state.requests.length}\n~/.local/bin/enclavis: ${linkFacts(state.link)}\nConnect log lines:\n${setupLines(ctx).join("\n")}\n`);
      const evidence = [snapshot.path, runner.path, saved];
      if (state.requests.length !== 0 || linkFacts(state.link) !== "nothing there" || setupLines(ctx).some((line) => line.includes("linked_auto"))) fail("An unlinked Connect set up the runner by itself.", evidence);
      if (snapshot.body?.computer?.runner !== "missing" || runner.body?.state !== "missing") fail("The unlinked Connect does not say its runner is missing.", evidence);
      return evidence;
    },
  },
  {
    user: "The window presses Link Enclavis, the web pairs over the relay and the owner types its six digits. The web waits on product.changes over the link and reads connections.snapshot each time it wakes, and the window reads devices.runner.",
    see: "With no press, computer.runner goes from missing to installing to ready, and product.changes wakes the web for each move; devices.runner says installing during the download; one download; ~/.local/bin/enclavis links into Connect's data folder",
    run: async (ctx, state) => {
      const before = await win(ctx, state, "link-before", "connections.snapshot", "query");
      state.web = await linkEnclavis(ctx, state);
      const seen = [before.body?.computer?.runner];
      const unwoken = [];
      let during;
      let cursor;
      // The web marks where it is with a first product.changes, then waits on it and reads the snapshot only when it wakes, as Enclavis does.
      for (let tries = 0; tries < 40 && seen.at(-1) !== "ready"; tries += 1) {
        const woke = await phone(ctx, state.web.link, `link-changes-${tries}`, "product.changes", "query", cursor === undefined ? {} : { after: cursor });
        cursor = { boot: woke.body?.boot, revision: woke.body?.revision };
        const read = await phone(ctx, state.web.link, `link-snapshot-${tries}`, "connections.snapshot", "query", {});
        const runner = read.body?.computer?.runner ?? `status ${read.status}`;
        if (runner !== seen.at(-1)) { seen.push(runner); if (tries > 0 && woke.body?.changed !== true) unwoken.push(runner); }
        if (runner === "installing" && during === undefined) during = await win(ctx, state, "link-runner-during", "devices.runner", "query");
      }
      const after = await phone(ctx, state.web.link, "link-snapshot-after", "connections.snapshot", "query", {});
      const target = join(ctx.data, "runner", state.good.version, "enclavis-runner", "bin", "enclavis");
      const saved = ctx.save("link.txt", `computer.runner seen over the link, in order: ${seen.join(" > ")}\ndevices.runner while installing: ${during?.body?.state ?? "(never installing)"}\nrequests to the test server: ${state.requests.join(", ")}\n~/.local/bin/enclavis: ${linkFacts(state.link)}\n--- runner folder\n${tree(join(ctx.data, "runner"))}\nConnect log lines:\n${setupLines(ctx).join("\n")}\n`);
      const evidence = [before.path, ...state.web.paths, ...(during ? [during.path] : []), after.path, saved];
      if (seen.join(">") !== "missing>installing>ready") fail(`computer.runner went ${seen.join(" > ")}, not missing > installing > ready.`, evidence);
      if (unwoken.length) fail(`product.changes did not wake the web when computer.runner moved to ${unwoken.join(" and ")}.`, evidence);
      if (during?.body?.state !== "installing") fail("devices.runner did not say installing during the download.", evidence);
      if (after.body?.computer?.runner !== "ready" || typeof after.body?.computer?.name !== "string") fail("The snapshot after the setup does not name the computer with its runner ready.", evidence);
      if (state.requests.length !== 1 || linkFacts(state.link) !== `link to ${target}`) fail("The setup did not download once and link ~/.local/bin/enclavis into Connect's data folder.", evidence);
      // The runner's service starts it just after service install returns, so the log line may still say not_ready.
      if (!setupLines(ctx).some((line) => line.includes("\"linked_auto\""))) fail("Connect's log has no linked_auto line.", evidence);
      return evidence;
    },
  },
  {
    user: "The runner goes away while Connect is stopped: its serve stops and ~/.local/bin/enclavis is removed. The linked Connect starts again. The web links again and reads connections.snapshot over the link.",
    see: "With no press, ~/.local/bin/enclavis links into Connect's data folder again and computer.runner reads ready; the unpacked runner is reused, so no second download",
    run: async (ctx, state) => {
      state.seat.release?.();
      state.web.link.close();
      await ctx.stopConnect({ graceful: true });
      stopRunner(state);
      unlinkSync(state.link);
      const gone = linkFacts(state.link);
      const from = read(join(ctx.dir, "daemon.log")).length;
      await ctx.start();
      await seat(ctx, state);
      await reachOn(ctx);
      let runner;
      for (let tries = 0; tries < 60; tries += 1) { runner = await win(ctx, state, "restart-runner", "devices.runner", "query"); if (runner.body?.state === "ready") break; await pause(500); }
      state.web = await linkEnclavis(ctx, state);
      const after = await phone(ctx, state.web.link, "restart-snapshot", "connections.snapshot", "query", {});
      const lines = read(join(ctx.dir, "daemon.log")).slice(from).split("\n").filter((line) => line.includes("\"runner_setup\"") || line.includes("\"runner_install\""));
      const target = join(ctx.data, "runner", state.good.version, "enclavis-runner", "bin", "enclavis");
      const saved = ctx.save("restart.txt", `~/.local/bin/enclavis while stopped: ${gone}, after start: ${linkFacts(state.link)}\ndevices.runner after start: ${runner.body?.state}\ncomputer.runner over the link: ${after.body?.computer?.runner}\nrequests to the test server: ${state.requests.join(", ")}\nConnect log lines since the start:\n${lines.join("\n")}\n`);
      const evidence = [runner.path, after.path, saved];
      if (gone !== "nothing there" || linkFacts(state.link) !== `link to ${target}`) fail("The linked Connect did not link the runner again at start.", evidence);
      if (runner.body?.state !== "ready" || after.body?.computer?.runner !== "ready") fail("The runner is not ready after the linked start.", evidence);
      if (state.requests.length !== 1 || !lines.some((line) => line.includes("\"linked_auto\""))) fail("The start downloaded again, or set up the runner by another way.", evidence);
      return evidence;
    },
  },
];
