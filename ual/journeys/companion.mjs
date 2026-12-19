// Companion: Connect in the menu bar only, for the Enclavis web. A scratch Connect finds a stub
// enclavis runner where the runner's installer puts it, <home>/.local/bin, which is not on Connect's
// PATH, as under launchd. The stub records each command and, on service install, starts a loopback
// server that answers as a runner. A web client pairs over the real relay with no passkey, as the
// Enclavis web does. Journeys 1 to 7 hold the window seat with a stand in that passes Connect's peer
// check. Journeys 8, 4 and 9 run the desktop presence-stub build, which never asks macOS: it logs to
// companion.log and notify-stub.log, and takes presses from files. The fresh order step runs it on new
// data folders of its own, to show Connect claims a folder the app wrote into first.
// Build it first: cargo build --features presence-stub in apps/desktop/src-tauri.
import { spawn } from "node:child_process";
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { openBrowser } from "../lib/browser.mjs";
import { csp, pause, relay } from "../lib/phone.mjs";
import { fail, freePort, repo } from "../lib/scratch.mjs";
import { asWindow, takeSeat } from "../lib/window-seat.mjs";

export const title = "Companion: menu bar Connect for the Enclavis web";
export const needs = [];

// A local Enclavis web, http on loopback; and http on any other host, which the companion refuses.
const origin = "http://localhost:6133";
const notLoopback = "http://enclavis-web.ual.test";
const page = `https://${relay}/companion-check`;
const desktop = join(repo, "apps/desktop/src-tauri/target/debug/enclavis-connect-desktop");

// The web client: it pairs with the invite after #, with no passkey, links, and sends control actions.
const pageScript = `
import { controlAction, createLink, newKeyPair, pairDevice, readInvite, relayOf } from "@enclavis/sealed-link-web";
const own = newKeyPair();
const relay = relayOf(location.host);
let invite, link;
window.readInvite = readInvite;
window.pair = (name) => { invite = readInvite(location.hash); window.code = undefined; window.paired = pairDevice(relay, invite, own, name, (code) => { window.code = code; }).then(() => "paired", (error) => "not paired: " + error.message); return "started"; };
window.settled = (ms) => Promise.race([window.paired, new Promise((done) => setTimeout(done, ms, "still waiting"))]);
window.connect = () => { link = createLink({ relay, route: invite.route, macKey: invite.macKey, own }); return link.connect().then(() => "linked"); };
window.control = (actionId, operation, input) => controlAction(link, { actionId, operation, input }).catch((error) => ({ status: -1, body: error.message }));
`;

// The stub runner: each call is a line in argv.log. service install starts the runner server unless
// the broken file is there; serve is that server, which records its pid and port as the runner does.
const stubRunner = (node, folder) => `#!${node}
const { appendFileSync, existsSync, mkdirSync, writeFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
const { createServer } = require("node:http");
const { join } = require("node:path");
const args = process.argv.slice(2);
const base = args[args.indexOf("--base-dir") + 1];
if (args[0] === "serve") {
  createServer((request, response) => {
    if (request.url !== "/.well-known/t3/environment") { response.writeHead(404); response.end(); return; }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ environmentId: "ual-stub", serverVersion: "0.0.0-stub", capabilities: {} }));
  }).listen(0, "127.0.0.1", function () {
    mkdirSync(join(base, "userdata"), { recursive: true });
    writeFileSync(join(base, "userdata", "server-runtime.json"), JSON.stringify({ pid: process.pid, port: this.address().port }));
  });
} else {
  appendFileSync(${JSON.stringify(join(folder, "argv.log"))}, args.join(" ") + "\\n");
  if (args[0] === "service" && args[1] === "install" && !existsSync(${JSON.stringify(join(folder, "broken"))})) {
    spawn(process.execPath, [__filename, "serve", "--base-dir", base], { detached: true, stdio: "ignore" }).unref();
  }
}
`;

const read = (path) => existsSync(path) ? readFileSync(path, "utf8") : "";
const placeRunner = (state) => { mkdirSync(join(state.command, ".."), { recursive: true }); copyFileSync(state.stub, state.command); chmodSync(state.command, 0o755); };
const installs = (state) => read(state.argv).split("\n").filter((line) => line.startsWith("service install")).length;
const until = async (test, ms = 20_000) => { for (const deadline = Date.now() + ms; Date.now() < deadline; await pause(300)) { const found = await test(); if (found) return found; } return undefined; };

/** One control action from the window stand in, kept as evidence. */
const win = async (ctx, state, name, actionId, operation, input = {}) => {
  const answer = await asWindow(ctx, state.seat, actionId, operation, input);
  let body; try { body = JSON.parse(answer.text); } catch { body = answer.text; }
  return { status: answer.status, body, path: ctx.save(`${name}.json`, JSON.stringify({ sent: { actionId, operation, input }, status: answer.status, body }, null, 2)) };
};
const runnerState = async (ctx, state, name) => {
  const said = await win(ctx, state, name, "devices.runner", "query");
  if (said.status !== 200 || said.body?.schema !== "RunnerStateV1") fail("devices.runner did not answer RunnerStateV1.", said.path);
  return said;
};
const web = async (ctx, state, name, actionId, operation, input = {}) => {
  const answer = await state.browser.evaluate(`control(${JSON.stringify(actionId)}, ${JSON.stringify(operation)}, ${JSON.stringify(input)})`);
  return { ...answer, path: ctx.save(`${name}.json`, JSON.stringify({ sent: { actionId, operation, input }, answer }, null, 2)) };
};
/** Opens the web client on a pairing link and starts to pair; resolves with the six digits it shows. */
const openPair = async (ctx, state, link, name) => {
  await state.browser.go(`${page}${new URL(link).hash}`);
  await state.browser.evaluate(`pair(${JSON.stringify(name)})`);
  const code = await until(async () => { const shown = await state.browser.evaluate("window.code"); return /^\d{6}$/.test(shown ?? "") ? shown : undefined; });
  if (code === undefined) fail("The web client did not show six digits.", ctx.save(`${name.replaceAll(" ", "-")}-page.txt`, `${await state.browser.evaluate("location.pathname + ' ' + typeof window.pair")}\n${await state.browser.evaluate("settled(1000)")}\n`));
  return code;
};
const pairLink = async (ctx, state, name) => {
  const pair = await win(ctx, state, name, "devices.phone", "commit", { op: "pair" });
  if (pair.status !== 200 || pair.body?.schema !== "PhonePairingV1") fail("The pair answer is not PhonePairingV1.", pair.path);
  return pair;
};
const seatProbe = async (ctx) => { const seat = await takeSeat(ctx); seat.release?.(); return seat.status; };

const companionLog = (ctx) => read(join(ctx.data, "companion.log"));
// Evidence keeps the page the companion opens, but not the pairing link in it.
const saveLog = (ctx, name, text) => ctx.save(name, text.replace(/connect-link=\S+/g, "connect-link=..."));
const noticeLog = (ctx) => read(join(ctx.data, "notify-stub.log"));
const press = (ctx, file, line) => writeFileSync(join(ctx.data, file), `${line}\n`, { flag: "a" });
/** Starts the presence-stub app on this scratch Connect, as macOS starts it at login when args is empty. */
const launch = (ctx, state, args) => {
  state.app = ctx.spawn(state.window, [`--c0-data-dir=${ctx.data}`, `--c0-socket=${join(ctx.data, "connectd.sock")}`, ...args], { log: join(ctx.dir, "desktop.log") });
  state.appExit = new Promise((done) => state.app.once("exit", done));
};
const quit = async (state) => { state.app.kill("SIGTERM"); await Promise.race([state.appExit, pause(10_000)]); };
const seated = async (ctx, what) => { if (await until(async () => await seatProbe(ctx) === 409) === undefined) fail(`${what}: the app did not take the window seat.`, join(ctx.dir, "desktop.log")); };

/** A second scratch Connect place: a data folder not made yet, with its own home and ports, so it never shares the run's. */
const freshPlace = async (ctx, name) => {
  const home = join(ctx.dir, `${name}-home`);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const data = join(ctx.dir, name);
  const env = { ...ctx.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local/share"), XDG_STATE_HOME: join(home, ".local/state"), XDG_CACHE_HOME: join(home, ".cache"), ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_HARNESS_PORT: String(await freePort()), ENCLAVIS_CONNECT_API_PORT: String(await freePort()) };
  return { data, env, log: join(ctx.dir, `${name}.log`) };
};
/** A program this step starts and ends itself; the run ends it too if the step fails first. */
const own = (ctx, command, args, env, log) => {
  const out = openSync(log, "a");
  const child = spawn(command, args, { cwd: env.HOME, env, stdio: ["ignore", out, out] });
  closeSync(out);
  child.ended = new Promise((done) => child.once("exit", done));
  ctx.onStop(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await child.ended; } });
  return child;
};
const end = async (child) => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM"); return Promise.race([child.ended.then(() => true), pause(15_000).then(() => false)]); };
const listing = (folder) => existsSync(folder) ? readdirSync(folder).sort().join("\n") : "(no folder)";
/** The desktop build in its own folder; with Connect beside it, the app starts Connect as the installed app does. */
const appCopy = (ctx, name, withConnect) => {
  const folder = join(ctx.dir, name);
  mkdirSync(folder, { mode: 0o700 });
  copyFileSync(desktop, join(folder, "enclavis-connect-desktop"));
  if (withConnect) { copyFileSync(ctx.env.ENCLAVIS_CONNECT_SIDECAR, join(folder, "connectd")); chmodSync(join(folder, "connectd"), 0o755); }
  return join(folder, "enclavis-connect-desktop");
};

export const beforeStart = (ctx, state) => {
  const folder = join(ctx.dir, "runner");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  // The runner's own places: the command in ~/.local/bin, the home in ~/.enclavis. Journey 1 puts the command there.
  state.stub = join(folder, "enclavis-stub.js");
  state.command = join(ctx.home, ".local", "bin", "enclavis");
  state.base = join(ctx.home, ".enclavis");
  state.argv = join(folder, "argv.log");
  state.broken = join(folder, "broken");
  state.runtime = join(state.base, "userdata", "server-runtime.json");
  writeFileSync(state.stub, stubRunner(process.execPath, folder));
  // The window stand in for journeys 1 to 7 sits where the desktop build goes for journeys 8 and 9.
  state.window = join(ctx.bin, "enclavis-connect-desktop");
  writeFileSync(state.window, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  // discover: the scratch Connect looks for the runner as an installed one does, in its scratch home.
  Object.assign(ctx.env, { ENCLAVIS_CONNECT_SCRATCH_RUNNER: "discover", ENCLAVIS_CONNECT_WINDOW_PATH: state.window });
  // The runner server outlives Connect, so the run stops it.
  ctx.onStop(() => { try { process.kill(JSON.parse(read(state.runtime)).pid); } catch {} });
};

export const steps = [
  {
    setup: "A scratch Connect whose PATH has no .local/bin. The window stand in takes its seat, and the web client page is built and opened.",
    run: async (ctx, state) => {
      if (!existsSync(desktop)) fail("The presence-stub desktop build is missing. Run cargo build --features presence-stub in apps/desktop/src-tauri.");
      state.seat = await takeSeat(ctx);
      ctx.onStop(() => state.seat?.release?.());
      if (state.seat.status !== 200) fail("The stand in did not get the seat.", ctx.save("seat.txt", `${state.seat.status}\n${state.seat.text ?? ""}`));
      const bundled = await build({ stdin: { contents: pageScript, resolveDir: join(repo, "apps/phone"), loader: "js" }, bundle: true, format: "esm", write: false, target: "es2022" });
      state.script = bundled.outputFiles[0].text;
      const browser = state.browser = await openBrowser(ctx);
      browser.root.on("Fetch.requestPaused", ({ requestId, request }) => {
        const script = new URL(request.url).pathname.endsWith(".js");
        const body = script ? state.script : "<!doctype html><title>Companion check</title><script type=module src=/companion-check.js></script>";
        browser.root.send("Fetch.fulfillRequest", { requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: script ? "text/javascript" : "text/html" }, { name: "content-security-policy", value: csp }], body: Buffer.from(body).toString("base64") }).catch(() => {});
      });
      await browser.root.send("Fetch.enable", { patterns: [{ urlPattern: `${page}*`, requestStage: "Request" }] });
      await browser.go(page);
      const facts = ctx.save("setup.txt", `Connect PATH: ${ctx.env.PATH}\nrunner command: ${state.command}\nrunner home: ${state.base}\n`);
      if (ctx.env.PATH.includes(".local/bin")) fail("The scratch Connect's PATH holds .local/bin.", facts);
      return facts;
    },
  },
  {
    user: `Fresh order, as on a new Mac. The app starts with --companion ${origin} on a data folder that is not there yet, writes its files and quits. Then Connect starts on that folder. Then, on a second folder that holds a file of the owner's, the app starts with Connect beside it, as the installed app does.`,
    see: "Connect claims the first folder (.connect-owner) and answers, with the app's own files still there. On the second folder Connect refuses (control: an unknown file still makes a folder foreign), nothing is claimed, and companion.log says why the start failed. Before the fix the first folder was refused with refusing unowned, and companion.log was silent.",
    run: async (ctx, state) => {
      // Connect on the first folder: the app starts first, with no Connect beside it, as the install opens it.
      const first = await freshPlace(ctx, "fd");
      const before = existsSync(first.data);
      const alone = appCopy(ctx, "fw", false);
      const firstApp = own(ctx, alone, [`--c0-data-dir=${first.data}`, `--c0-socket=${join(first.data, "connectd.sock")}`, "--companion", origin], first.env, join(ctx.dir, "fd-desktop.log"));
      const wrote = await until(() => read(join(first.data, "companion.log")).includes("login item registered"), 15_000);
      await pause(1_000);
      await end(firstApp);
      const shell = listing(first.data);
      const daemon = own(ctx, ctx.env.ENCLAVIS_CONNECT_SIDECAR, [], first.env, first.log);
      const started = await until(() => /connectd ready|connectd did not start/.test(read(first.log)) || daemon.exitCode !== null, 30_000);
      const status = await ctx.check("fresh-status", "enclavis-connect status", [], { env: first.env, code: "any", timeoutMs: 20_000 });
      const stopped = await end(daemon);
      const claimed = read(join(first.data, ".connect-owner"));
      const facts = ctx.save("fresh-order.txt", `folder there before the app: ${before}\napp wrote its files: ${Boolean(wrote)}\n--- after the app\n${shell}\n--- after Connect\n${listing(first.data)}\n--- marker\n${claimed}--- Connect started: ${Boolean(started)}, stopped: ${stopped} exit ${daemon.exitCode}\n`);
      const daemonLog = ctx.save("fresh-connectd.log", read(first.log).slice(0, 8_000));
      const firstLog = ctx.save("fresh-companion.log", read(join(first.data, "companion.log")));
      // The second folder: the owner's file makes it foreign, so the start the app runs is refused before it reaches launchd.
      const second = await freshPlace(ctx, "fx");
      mkdirSync(second.data, { mode: 0o700 });
      writeFileSync(join(second.data, "notes.txt"), "the owner's own file\n");
      // A test label, so even a start that got past the refusal could never name the real service.
      const { ENCLAVIS_CONNECT_TEST_AGENT_PATH: _, ...appEnv } = { ...second.env, ENCLAVIS_CONNECT_LAUNCH_LABEL: "com.enclavis.connect.test.ual-fresh" };
      const shellApp = own(ctx, appCopy(ctx, "fa", true), [`--c0-data-dir=${second.data}`, `--c0-socket=${join(second.data, "connectd.sock")}`, "--companion", origin], appEnv, join(ctx.dir, "fx-desktop.log"));
      const why = await until(() => read(join(second.data, "companion.log")).match(/.*start failed: .*/)?.[0], 30_000);
      await until(() => read(join(second.data, "companion.log")).includes("login item registered"), 5_000);
      const quitApp = await end(shellApp);
      const refusedLog = ctx.save("fresh-refused-companion.log", read(join(second.data, "companion.log")));
      const refusedFacts = ctx.save("fresh-refused.txt", `--- folder\n${listing(second.data)}\n--- app quit: ${quitApp}\n--- desktop log\n${read(join(ctx.dir, "fx-desktop.log")).slice(-4_000)}`);
      const evidence = [facts, daemonLog, firstLog, status.path, refusedLog, refusedFacts];
      if (before || !wrote || !existsSync(join(first.data, "companion"))) fail("The app did not make the new folder and write its files first.", evidence);
      if (claimed !== "Enclavis Connect owned data directory v1\n" || !read(first.log).includes("connectd ready")) fail(`Connect did not claim the folder the app wrote first: ${read(first.log).match(/refusing unowned[^\n]*/)?.[0] ?? "no ready line"}`, evidence);
      if (status.code !== 0 || !stopped || !read(first.log).includes("connectd stopped signal=SIGTERM") || read(join(first.data, "companion")) !== origin) fail("Connect on the new folder did not answer and stop cleanly, or the app's marker was lost.", evidence);
      if (existsSync(join(second.data, ".connect-owner")) || read(join(second.data, "notes.txt")) !== "the owner's own file\n") fail("Connect claimed a folder that holds the owner's own file.", evidence);
      if (!why?.includes("refusing unowned non-empty Connect data directory")) fail("companion.log does not say why Connect did not start.", evidence);
      return evidence;
    },
  },
  {
    user: "Journey 1. The window asks devices.runner with no runner command. Then the runner's command is put in ~/.local/bin, and the window asks devices.runner, then devices.runner_repair, then devices.runner again.",
    see: "missing with no command (control). With the command off PATH in ~/.local/bin: not_ready before the repair, ready after it. The stub's argv log has one service install --base-dir <home>/.enclavis.",
    run: async (ctx, state) => {
      const none = await runnerState(ctx, state, "j1-none");
      if (none.body.state !== "missing") fail("With no runner command the runner is not missing.", none.path);
      placeRunner(state);
      const before = await runnerState(ctx, state, "j1-before");
      if (before.body.state !== "not_ready" || installs(state) !== 0) fail("Before the repair the runner is not not_ready, or an install ran.", before.path);
      const repaired = await win(ctx, state, "j1-repair", "devices.runner_repair", "commit");
      const after = await until(async () => { const said = await runnerState(ctx, state, "j1-after"); return said.body.state === "ready" ? said : undefined; }, 10_000);
      const argv = ctx.save("j1-argv.log", read(state.argv));
      const lines = read(state.argv).split("\n").filter((line) => line.startsWith("service install"));
      if (repaired.status !== 200 || after === undefined || lines.length !== 1 || lines[0] !== `service install --base-dir ${state.base}`) fail("The repair did not run one service install and leave the runner ready.", repaired.path, argv);
      return [none.path, before.path, repaired.path, after.path, argv];
    },
  },
  {
    user: "Journey 2. The runner stops, and its install now fails to start it. The window presses repair twice.",
    see: "not_ready after the stop. The first repair logs one install (control); the second logs none, so two repairs log exactly one.",
    run: async (ctx, state) => {
      process.kill(JSON.parse(read(state.runtime)).pid);
      writeFileSync(state.broken, "");
      const stopped = await until(async () => { const said = await runnerState(ctx, state, "j2-stopped"); return said.body.state === "not_ready" ? said : undefined; }, 10_000);
      if (stopped === undefined) fail("The stopped runner is not not_ready.");
      const start = installs(state);
      const first = await win(ctx, state, "j2-repair-1", "devices.runner_repair", "commit");
      const afterFirst = installs(state);
      const second = await win(ctx, state, "j2-repair-2", "devices.runner_repair", "commit");
      const argv = ctx.save("j2-argv.log", read(state.argv));
      const counts = ctx.save("j2-counts.txt", `installs before ${start}, after first ${afterFirst}, after second ${installs(state)}\nfirst ${first.body?.state}, second ${second.body?.state}\n`);
      if (afterFirst !== start + 1) fail("The first repair did not log one install.", counts, argv);
      if (installs(state) !== start + 1 || second.body?.state !== "not_ready") fail("The second repair ran the install again.", counts, argv);
      // The runner comes back as its own service brings it back; ready ends the episode.
      rmSync(state.broken);
      ctx.save("j2-restart.txt", "the journey runs the stub install itself, as the runner's service would\n");
      await import("node:child_process").then(({ execFileSync }) => execFileSync(state.command, ["service", "install", "--base-dir", state.base]));
      const ready = await until(async () => { const said = await runnerState(ctx, state, "j2-ready"); return said.body.state === "ready" ? said : undefined; }, 10_000);
      if (ready === undefined) fail("The runner did not come back ready.");
      return [stopped.path, first.path, second.path, argv, counts, ready.path];
    },
  },
  {
    user: "Journey 3. The runner's command is taken away, and the window asks devices.runner. Then it comes back.",
    see: "missing with the command gone. Journey 1 gave ready with the same setup (control), and ready comes back with the command.",
    run: async (ctx, state) => {
      rmSync(state.command);
      const gone = await runnerState(ctx, state, "j3-missing");
      placeRunner(state);
      const back = await runnerState(ctx, state, "j3-back");
      if (gone.body.state !== "missing" || back.body.state !== "ready") fail("The runner was not missing without its command, or not ready with it.", gone.path, back.path);
      return [gone.path, back.path];
    },
  },
  {
    user: "Journey 6. The window sets the relay, turns the phone remote on and asks for a pairing link. The web client opens it and waits with its six digits. The window presses Not me: devices.phone cancel.",
    see: "phonePending is there before the cancel (control) and gone after it, and the web client is not paired.",
    run: async (ctx, state) => {
      const relayed = await win(ctx, state, "j6-relay", "devices.relay", "commit", { url: `wss://${relay}/relay` });
      const on = await win(ctx, state, "j6-phone-on", "devices.phone", "commit", { op: "on" });
      if (relayed.status !== 200 || on.status !== 200) fail("The relay or the phone remote was not set.", relayed.path, on.path);
      const pair = await pairLink(ctx, state, "j6-pair");
      await openPair(ctx, state, pair.body.link, "Companion check");
      // Connect holds the web client a moment after it shows its digits, as in Journey 5.
      const before = await until(async () => { const read = await win(ctx, state, "j6-before", "devices.read", "query"); return read.body?.phonePending ? read : undefined; }) ?? await win(ctx, state, "j6-before", "devices.read", "query");
      const cancel = await win(ctx, state, "j6-cancel", "devices.phone", "commit", { op: "cancel" });
      const after = await win(ctx, state, "j6-after", "devices.read", "query");
      const paired = await state.browser.evaluate("settled(10000)");
      const seen = ctx.save("j6-web.txt", `web: ${paired}\n`);
      if (!before.body?.phonePending) fail("No phonePending before the cancel.", before.path);
      if (cancel.status !== 200 || after.body?.phonePending !== undefined || paired === "paired") fail("The cancel did not clear phonePending.", cancel.path, after.path, seen);
      return [relayed.path, on.path, pair.path, before.path, cancel.path, after.path, seen];
    },
  },
  {
    user: "Journey 5. A new link. The web client opens it and shows six digits. The window types a wrong code, then the right one, and the web client links.",
    see: "The wrong code is refused with reach_refused. The right code gives PhonePairedV1 (control), the web client is paired and links over the relay.",
    run: async (ctx, state) => {
      const pair = await pairLink(ctx, state, "j5-pair");
      // The route and key after the code stay the same from one pairing link to the next; journey 4 checks against them.
      state.routeKey = new URL(pair.body.link).hash.replace(/^#p=[^.]+\./, "");
      const code = await openPair(ctx, state, pair.body.link, "Enclavis web");
      // The web shows its digits as the handshake ends; Connect holds the phone a moment later, as the notice waits for.
      if (await until(async () => (await win(ctx, state, "j5-waiting", "devices.read", "query")).body?.phonePending) === undefined) fail("Connect never held the waiting web client.");
      const wrong = await win(ctx, state, "j5-wrong", "devices.phone", "commit", { op: "confirm", code: code === "000000" ? "111111" : "000000" });
      if (wrong.body?.error !== "reach_refused") fail("A wrong code was not refused with reach_refused.", wrong.path);
      const right = await win(ctx, state, "j5-confirm", "devices.phone", "commit", { op: "confirm", code });
      const paired = await state.browser.evaluate("settled(15000)");
      const linked = paired === "paired" ? await state.browser.evaluate("connect()") : "not linked";
      const seen = ctx.save("j5-web.txt", `six digits: ${code}\nweb: ${paired}, ${linked}\n`);
      if (right.body?.schema !== "PhonePairedV1" || typeof right.body.deviceId !== "string" || paired !== "paired" || linked !== "linked") fail("The right code did not pair and link the web client.", right.path, seen);
      return [pair.path, wrong.path, right.path, seen];
    },
  },
  {
    user: "Journey 7. The web client reads trust.read. The window turns the phone remote off, the web reads again, then the window turns it on.",
    see: "200 with the phone remote on (control), then 409 phone_remote_off. On again, the read answers 200.",
    run: async (ctx, state) => {
      const before = await web(ctx, state, "j7-on-read", "trust.read", "query");
      if (before.status !== 200) fail("With the phone remote on the read did not answer 200.", before.path);
      const off = await win(ctx, state, "j7-off", "devices.phone", "commit", { op: "off" });
      const refused = await until(async () => { const said = await web(ctx, state, "j7-off-read", "trust.read", "query"); return said.status === 409 ? said : undefined; });
      if (refused === undefined || refused.body?.error?.code !== "phone_remote_off") fail("With the phone remote off the read was not refused 409 phone_remote_off.", off.path, join(ctx.dir, "evidence/j7-off-read.json"));
      const on = await win(ctx, state, "j7-on", "devices.phone", "commit", { op: "on" });
      const again = await until(async () => { const said = await web(ctx, state, "j7-on-again", "trust.read", "query"); return said.status === 200 ? said : undefined; });
      if (again === undefined) fail("On again, the read did not answer 200.", on.path);
      return [before.path, off.path, refused.path, on.path, again.path];
    },
  },
  {
    user: "Ordinary control. The stand in leaves the seat. The presence-stub desktop app starts with no --companion and no marker. A stub press asks whether the window shows, then closes it.",
    see: "No companion marker, no login item line, no companion menu; the window shows and takes the seat. Closing it ends the app and frees the seat, as Connect always did.",
    run: async (ctx, state) => {
      state.seat.release();
      state.seat = undefined;
      rmSync(state.window);
      copyFileSync(desktop, state.window);
      launch(ctx, state, []);
      await seated(ctx, "Ordinary");
      press(ctx, "companion-stub-press", "window");
      const shown = await until(() => companionLog(ctx).includes("window visible:"));
      press(ctx, "companion-stub-press", "close");
      const ended = await Promise.race([state.appExit.then(() => true), pause(10_000).then(() => false)]);
      if (!ended) await quit(state);
      const freed = await until(async () => await seatProbe(ctx) === 403, 10_000);
      const log = saveLog(ctx, "ordinary-companion.log", companionLog(ctx));
      const facts = ctx.save("ordinary.txt", `marker: ${existsSync(join(ctx.data, "companion"))}\nwindow shown line: ${Boolean(shown)}\napp ended on close: ${ended}\nseat free after: ${Boolean(freed)}\n`);
      if (existsSync(join(ctx.data, "companion")) || /login item|menu:/.test(companionLog(ctx)) || !companionLog(ctx).includes("window visible: true")) fail("Ordinary Connect acted as the companion.", log, facts);
      if (!ended || !freed) fail("Closing the ordinary window did not end the app and free the seat.", log, facts);
      return [log, facts];
    },
  },
  {
    user: `Journey 8. The app starts with --companion ${notLoopback}, an http web that is not on this Mac. A stub press asks whether the window shows, then closes it. The web client asks for a change. Stub presses on Link to Enclavis and Open Enclavis. Then the app quits and the web asks again.`,
    see: `No window, the marker holds the origin, companion.log says login item registered and shows the companion menu with Enclavis not set up: http off loopback is refused, and neither press opens a page. The ask waits; closing the window keeps the seat. With the app quit, the ask is declined no_local_seat (control).`,
    run: async (ctx, state) => {
      launch(ctx, state, ["--companion", notLoopback]);
      await seated(ctx, "Companion");
      await until(() => companionLog(ctx).includes("menu: Linked as"));
      press(ctx, "companion-stub-press", "window");
      await until(() => (companionLog(ctx).match(/window visible:/g) ?? []).length >= 2);
      const ask = await web(ctx, state, "j8-ask", "trust.change", "commit", { scope: "home", key: "ask_shell", value: false });
      press(ctx, "companion-stub-press", "close\nwindow");
      await until(() => (companionLog(ctx).match(/window visible:/g) ?? []).length >= 3);
      await pause(2_500);
      const kept = await seatProbe(ctx);
      const alive = state.app.exitCode === null && state.app.signalCode === null;
      const log = saveLog(ctx, "j8-companion.log", companionLog(ctx));
      const facts = ctx.save("j8.txt", `marker: ${existsSync(join(ctx.data, "companion"))}\nask: ${JSON.stringify(ask.body)}\nseat after close: ${kept}\napp alive after close: ${alive}\n`);
      const visible = companionLog(ctx).split("\n").filter((line) => line.includes("stub press") || line.includes("window visible:")).slice(-4).join("\n");
      if (read(join(ctx.data, "companion")) !== notLoopback || !companionLog(ctx).includes("login item registered")) fail("The companion marker does not hold the origin, or the login item line is missing.", log, facts);
      if (!companionLog(ctx).includes("menu: Linked as Enclavis web | Computer ready | Enclavis not set up | Pause phone remote | Open Enclavis | Open Connect")) fail("The companion menu is not as asked.", log);
      if ((companionLog(ctx).match(/window visible: true/g) ?? []).length !== 1 || !visible.endsWith("window visible: false")) fail("The companion showed its window.", log);
      if (ask.status !== 200 || ask.body?.state !== "waiting") fail("The device ask did not wait with the companion running.", ask.path);
      if (kept !== 409 || !alive) fail("Closing the companion's window gave up the seat.", log, facts);
      const from = companionLog(ctx).length;
      press(ctx, "companion-stub-press", "companion-link\ncompanion-enclavis");
      await until(() => companionLog(ctx).slice(from).includes("stub press companion-enclavis") && /Enclavis is not set up on this Mac\n[^]*Enclavis is not set up on this Mac/.test(companionLog(ctx).slice(from)), 10_000);
      const refusedLog = saveLog(ctx, "j8-refused.log", companionLog(ctx).slice(from));
      if (!refusedLog || !companionLog(ctx).slice(from).includes("link not started: Enclavis is not set up on this Mac") || companionLog(ctx).slice(from).includes("would open")) fail("An http web off loopback was not refused.", refusedLog);
      await quit(state);
      const declined = await until(async () => { const said = await web(ctx, state, "j8-no-app", "trust.change", "commit", { scope: "home", key: "ask_shell", value: false }); return said.body?.reason === "no_local_seat" ? said : undefined; }, 10_000);
      if (declined === undefined || declined.body.state !== "declined") fail("With the app quit, the ask was not declined no_local_seat.", join(ctx.dir, "evidence/j8-no-app.json"));
      return [log, facts, refusedLog, ask.path, declined.path];
    },
  },
  {
    user: `Journey 4. The app starts with --companion ${origin}, the local Enclavis web. A stub press on Link to Enclavis.`,
    see: `The marker holds ${origin} and the menu says Link to Enclavis. The page it opens is exactly ${origin}/settings/connections#connect-link= and the encoded link, with no "?". The fragment decodes to a pairing link for this Connect's route and key (control: journey 5's link), and it parses with readInvite.`,
    run: async (ctx, state) => {
      launch(ctx, state, ["--companion", origin]);
      await seated(ctx, "Local web");
      const from = companionLog(ctx).length;
      await until(() => companionLog(ctx).slice(from).includes("menu: Linked as"));
      press(ctx, "companion-stub-press", "companion-link");
      const opened = await until(() => companionLog(ctx).slice(from).match(/would open (\S+)/)?.[1]);
      const log = saveLog(ctx, "j4-companion.log", companionLog(ctx).slice(from));
      if (opened === undefined) fail("Link to Enclavis did not open the web page.", log);
      const prefix = `${origin}/settings/connections#connect-link=`;
      const link = opened.startsWith(prefix) ? decodeURIComponent(opened.slice(prefix.length)) : "";
      const invite = await state.browser.evaluate(`(() => { try { const read = readInvite(${JSON.stringify(link.includes("#") ? link.slice(link.indexOf("#")) : "")}); return { route: typeof read.route, macKey: typeof read.macKey }; } catch (error) { return { error: error.message }; } })()`);
      const ours = link.startsWith(`https://${relay}/pair#p=`) && link.endsWith(`.${state.routeKey}`);
      const seen = ctx.save("j4-web-link.json", JSON.stringify({ marker: read(join(ctx.data, "companion")), opened: `${opened.split("#")[0]}#connect-link=...`, exact: opened === prefix + encodeURIComponent(link), hasQuery: opened.includes("?"), sameRouteAndKey: ours, invite }, null, 2));
      if (read(join(ctx.data, "companion")) !== origin || !companionLog(ctx).slice(from).includes("| Link to Enclavis |")) fail("The marker does not hold the local web, or the menu is not set up.", log, seen);
      if (opened !== prefix + encodeURIComponent(link) || opened.includes("?") || !ours) fail("The opened page is not the connections page with this Connect's pairing link in the fragment.", log, seen);
      if (invite?.route !== "string" || invite.macKey === undefined) fail("The link does not parse with readInvite.", seen);
      await quit(state);
      return [log, seen];
    },
  },
  {
    user: "Journey 9. The app starts with no arguments, as at login. A stub press on Link to Enclavis opens the web link; the web client pairs from it. A stub press types a wrong code in the notice, then the right one. Then Pause phone remote.",
    see: "The marker keeps it the companion. The notice has the text field and Not me. The wrong code asks again; the right one links the device, as journey 5 did. Pause turns the phone remote off.",
    run: async (ctx, state) => {
      launch(ctx, state, []);
      await seated(ctx, "Login start");
      const from = companionLog(ctx).length;
      press(ctx, "companion-stub-press", "companion-link");
      const opened = await until(() => companionLog(ctx).slice(from).match(/would open (\S+)/)?.[1]);
      if (opened === undefined) fail("Link to Enclavis did not open the web link.", saveLog(ctx, "j9-companion.log", companionLog(ctx)));
      const link = decodeURIComponent(opened.slice(`${origin}/settings/connections#connect-link=`.length));
      if (read(join(ctx.data, "companion")) !== origin) fail("The marker lost the web origin at a start with no arguments.");
      const code = await openPair(ctx, state, link, "Enclavis web two");
      const posted = await until(() => noticeLog(ctx).includes("notify phone-code:"), 10_000);
      press(ctx, "notify-stub-press", `phone-code code ${code === "000000" ? "111111" : "000000"}`);
      const again = await until(() => noticeLog(ctx).includes("That code did not match"), 10_000);
      press(ctx, "notify-stub-press", `phone-code code ${code}`);
      const linked = await until(() => companionLog(ctx).includes("linked from the notice"), 10_000);
      const paired = await state.browser.evaluate("settled(15000)");
      const listed = await ctx.check("j9-devices", "enclavis-connect devices list");
      const named = JSON.parse(listed.out).devices?.some((device) => device.name === "Enclavis web two" && !device.removedAt);
      const notices = ctx.save("j9-notify-stub.log", noticeLog(ctx));
      if (!posted || !noticeLog(ctx).includes("[connect-phone-code: Type the six digits (text field: Link, Six digits), Not me]")) fail("The notice has no text field and Not me.", notices);
      if (!again) fail("A wrong code did not ask again.", notices);
      if (!linked || paired !== "paired" || !named) fail("The code typed in the notice did not link the device.", notices, listed.path);
      press(ctx, "companion-stub-press", "companion-phone");
      const paused = await until(() => companionLog(ctx).includes("Resume phone remote"), 10_000);
      const log = saveLog(ctx, "j9-companion.log", companionLog(ctx));
      if (!paused) fail("Pause phone remote did not turn the phone remote off.", log);
      await quit(state);
      return [log, notices, listed.path, ctx.save("j9.txt", `web link opened: ${opened.split("#")[0]}#...\nweb: ${paired}\n`)];
    },
  },
];
