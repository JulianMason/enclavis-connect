// Companion: Connect in the menu bar only, for the Enclavis web. A scratch Connect finds a stub
// enclavis runner where the runner's installer puts it, <home>/.local/bin, which is not on Connect's
// PATH, as under launchd. The stub records each command and, on service install, starts a loopback
// server that answers as a runner. A web client pairs over the real relay with no passkey, as the
// Enclavis web does. Journeys 1 to 7 hold the window seat with a stand in that passes Connect's peer
// check. Journeys 8, 4 and 9 run the desktop presence-stub build, which never asks macOS: it logs to
// companion.log and notify-stub.log, and takes presses from files. The fresh order step runs it on new
// data folders of its own, to show Connect claims a folder the app wrote into first. The last eight steps
// run the install script's open step over a running app, ask for the code in a window that is still
// loading and twice in a loaded one, set up the computer from the menu, count the linked devices, log a
// failed start on a data folder not made yet, restart a Connect stalled idle and log why, and keep a
// Connect stalled busy until a ceiling.
// Build it first: cargo build --features presence-stub in apps/desktop/src-tauri.
import { execFile, spawn } from "node:child_process";
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { openBrowser, openWindow } from "../lib/browser.mjs";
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

// What the app runs in its window when it asks there for the code, at the ask and again as the page loads.
const askScript = "window.connectPhoneCode = true; window.dispatchEvent(new Event('connect-phone-code'))";
/** Link to Enclavis, a web client pairs from the link, and the notice is pressed open, so the app asks in its window. Resolves with the six digits. */
const askInWindow = async (ctx, state, name) => {
  const from = companionLog(ctx).length;
  const notices = (noticeLog(ctx).match(/notify phone-code:/g) ?? []).length;
  press(ctx, "companion-stub-press", "companion-link");
  const opened = await until(() => companionLog(ctx).slice(from).match(/would open (\S+)/)?.[1]);
  if (opened === undefined) fail("Link to Enclavis did not open the web link.", saveLog(ctx, `${name}-companion.log`, companionLog(ctx).slice(from)));
  const code = await openPair(ctx, state, decodeURIComponent(opened.slice(`${origin}/settings/connections#connect-link=`.length)), name);
  if (await until(() => (noticeLog(ctx).match(/notify phone-code:/g) ?? []).length > notices, 10_000) === undefined) fail("No notice asked for the code.", ctx.save(`${name}-notify.log`, noticeLog(ctx)));
  press(ctx, "notify-stub-press", "phone-code open");
  if (await until(() => companionLog(ctx).slice(from).includes("asked for the code in the window"), 10_000) === undefined) fail("The opened notice did not ask in the window.", saveLog(ctx, `${name}-companion.log`, companionLog(ctx).slice(from)));
  return code;
};
const typeCode = async (browser, code) => {
  await browser.click("Type the six digits your browser shows");
  await browser.evaluate(`document.getElementById("phone-digits").select()`);
  await browser.send("Input.insertText", { text: code });
  await browser.click("Confirm");
};
/* The window's sheet when a web client waits for its code, and once it is linked. */
const askText = "Enclavis is open in your browser and shows six digits";
const pairedText = "Enclavis is linked to";
/* The window's first screen: the link offer, or the companion once a web is linked. */
const firstScreen = /Use Connect on its own|Show full Connect/;
/** Closes a browser of the step's own and waits for all its processes, so none outlives the run. */
const closeBrowser = async (browser, profile) => {
  await browser.root.send("Browser.close");
  const running = async () => (await new Promise((done) => execFile("/bin/ps", ["-U", String(process.getuid()), "-ww", "-o", "command="], (_, out) => done(out ?? "")))).includes(`--user-data-dir=${profile}`);
  if (await until(async () => !await running(), 10_000) === undefined) fail(`The browser on ${profile} did not close.`);
};

// The health watch's ceiling for a Connect still at work, shortened for the stall steps.
const ceiling = 75;
/**
 * A scratch Connect runs and answers, the app starts beside it with --companion, then Connect stalls: idle with
 * SIGSTOP, or busy with SIGUSR2, which a preload in Connect turns into a CPU loop on its event loop. The restart
 * program beside the app is a stand in, since the real one asks launchd: it kills the stalled Connect and starts
 * the real one again. Fails unless companion.log says why Connect restarted and how, and Connect answers after.
 */
const stall = async (ctx, name, busy) => {
  const place = await freshPlace(ctx, name);
  const spin = join(ctx.dir, `${name}-spin.cjs`);
  writeFileSync(spin, "process.on(\"SIGUSR2\", () => { for (const end = Date.now() + 600_000; Date.now() < end;); });\n");
  const daemon = own(ctx, ctx.env.ENCLAVIS_CONNECT_SIDECAR, [], busy ? { ...place.env, NODE_OPTIONS: `--require ${spin}` } : place.env, place.log);
  if (await until(() => read(place.log).includes("connectd ready"), 30_000) === undefined) fail("The scratch Connect did not start.", ctx.save(`${name}-connectd.log`, read(place.log)));
  const folder = `${name}w`;
  const exe = appCopy(ctx, folder, false);
  const ran = join(ctx.dir, folder, "connectd-ran.log");
  const again = join(ctx.dir, folder, "again.pid");
  writeFileSync(join(ctx.dir, folder, "connectd"), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(ran)}\n[ "$2" = restart ] || exit 0\nkill -KILL ${daemon.pid}\nunset ENCLAVIS_CONNECT_CONDUCTOR_RUNTIME_DIR\nENCLAVIS_CONNECT_SIDECAR=${JSON.stringify(ctx.env.ENCLAVIS_CONNECT_SIDECAR)} nohup ${JSON.stringify(ctx.env.ENCLAVIS_CONNECT_SIDECAR)} </dev/null >> ${JSON.stringify(place.log)} 2>&1 &\necho $! > ${JSON.stringify(again)}\ni=0; while [ "$(grep -c 'connectd ready' ${JSON.stringify(place.log)})" -lt 2 ] && [ $i -lt 300 ]; do sleep 0.2; i=$((i+1)); done\n`, { mode: 0o755 });
  ctx.onStop(() => { const pid = Number(read(again)); if (pid > 0) try { process.kill(pid, "SIGKILL"); } catch {} });
  const app = own(ctx, exe, [`--c0-data-dir=${place.data}`, `--c0-socket=${join(place.data, "connectd.sock")}`, "--companion", origin], { ...place.env, ENCLAVIS_CONNECT_TEST_SILENT_CEILING_SECONDS: String(ceiling) }, join(ctx.dir, `${name}-desktop.log`));
  await until(() => read(ran).includes("lifecycle start"), 30_000);
  await pause(6_000);
  daemon.kill(busy ? "SIGUSR2" : "SIGSTOP");
  const stopped = Date.now();
  const log = () => read(join(place.data, "companion.log"));
  const restarted = await until(() => log().includes("so it restarts"), (ceiling + 60) * 1000);
  const took = Math.round((Date.now() - stopped) / 1000);
  const ended = restarted && await until(() => /The restart after silence \w+ in [\d.]+ s/.test(log()), 90_000);
  const status = await ctx.check(`${name}-status`, "enclavis-connect status", [], { env: place.env, code: "any", timeoutMs: 20_000 });
  const appEnded = await end(app);
  const pid = Number(read(again));
  if (pid > 0) try { process.kill(pid, "SIGTERM"); } catch {}
  const companion = ctx.save(`${name}-companion.log`, log());
  const facts = ctx.save(`${name}.txt`, `stalled with ${busy ? "SIGUSR2, a CPU loop" : "SIGSTOP"}; ceiling ${ceiling} s\n${restarted ? "restart line" : "no restart line"} ${took} s after the stall\nrestart program ran: ${read(ran).trim()}\napp ended: ${appEnded}\n--- desktop log\n${read(join(ctx.dir, `${name}-desktop.log`)).slice(-3_000)}`);
  const evidence = [companion, facts, status.path];
  if (!ended) fail("companion.log does not say how the restart after silence ended.", ...evidence);
  if (!/restarts: \d+ health probes in a row had no answer, the last because .+; (\d+ s since its last answer|no answer in the \d+ s)/.test(log())) fail("companion.log does not say why Connect restarted.", ...evidence);
  if (!read(ran).includes("lifecycle restart") || !log().includes("The restart after silence finished") || status.code !== 0) fail("The restart did not run, or Connect does not answer after it.", ...evidence);
  return { text: log(), took, evidence };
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
  Object.assign(ctx.env, { ENCLAVIS_CONNECT_RUNNER: "discover", ENCLAVIS_CONNECT_WINDOW_PATH: state.window });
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
  {
    user: `Install over a running Connect. An app bundle of this run's own runs as ordinary Connect. The install script's open step runs with ENCLAVIS_CONNECT_COMPANION=1 and ${origin}; open is recorded, not run, and the journey then starts the app with the arguments open got.`,
    see: "The app runs before the script (control). The script asks it to quit and it quits by its own quit: exit 0, no signal. Then the script opens it with --args --companion and the origin, and started so the app is the companion: the marker holds the origin. Before the fix the script only said to quit Connect, and never passed --companion.",
    run: async (ctx) => {
      const place = await freshPlace(ctx, "id");
      mkdirSync(place.data, { mode: 0o700 });
      const app = join(ctx.dir, "ia", "Enclavis Connect.app");
      const exe = join(app, "Contents/MacOS/enclavis-connect-desktop");
      mkdirSync(join(app, "Contents/MacOS"), { recursive: true });
      copyFileSync(desktop, exe);
      // A test bundle identifier, so nothing here can name the real app.
      writeFileSync(join(app, "Contents/Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>CFBundleExecutable</key><string>enclavis-connect-desktop</string><key>CFBundleIdentifier</key><string>com.enclavis.connect.ual-install</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>\n`);
      const c0 = [`--c0-data-dir=${place.data}`, `--c0-socket=${join(place.data, "connectd.sock")}`];
      const placeLog = () => read(join(place.data, "companion.log"));
      writeFileSync(join(place.data, "companion-stub-press"), "window\n");
      const running = own(ctx, exe, c0, place.env, join(ctx.dir, "id-desktop.log"));
      const up = await until(() => placeLog().includes("window visible: true"), 30_000);
      const fake = join(ctx.dir, "ib");
      mkdirSync(fake);
      writeFileSync(join(fake, "open"), `#!/bin/sh\nfor arg in "$@"; do printf '%s\\n' "$arg"; done > ${JSON.stringify(join(fake, "open.log"))}\n`, { mode: 0o755 });
      // The script up to its Linux part, then the Mac open step from install_mac as it stands in the script.
      const text = read(join(repo, "scripts/install.sh"));
      const step = text.match(/\n {2}if \[ "\$\{ENCLAVIS_CONNECT_NO_OPEN:-\}" = 1 \][^]*?\n {2}fi\n/)?.[0];
      if (step === undefined) fail("install.sh has no Mac open step.");
      const env = { PATH: `${fake}:/usr/bin:/bin:/usr/sbin`, HOME: place.env.HOME, ENCLAVIS_CONNECT_COMPANION: "1", ENCLAVIS_CONNECT_COMPANION_WEB_ORIGIN: origin, app, dir: join(ctx.dir, "ia"), version: "0.0.0-ual" };
      const ran = await new Promise((done) => execFile("/bin/sh", ["-c", `${text.slice(0, text.indexOf("\ninstall_linux() {"))}\n${step}`], { env, timeout: 90_000 }, (error, stdout, stderr) => done({ code: error ? error.code : 0, out: `${stdout}${stderr}` })));
      const quit = await Promise.race([running.ended.then(() => true), pause(5_000).then(() => false)]);
      const opened = read(join(fake, "open.log")).split("\n").filter(Boolean);
      const facts = ctx.save("install-running.txt", `app ran before the script: ${Boolean(up)}\n--- script, exit ${ran.code}\n${ran.out}--- app quit: ${quit}, exit ${running.exitCode}, signal ${running.signalCode}\n--- open got\n${opened.join("\n")}\n`);
      if (!up) fail("The app did not start before the script.", facts, join(ctx.dir, "id-desktop.log"));
      if (!quit || running.exitCode !== 0 || running.signalCode !== null) fail("The script did not have the running app quit by its own quit.", facts);
      if (ran.code !== 0 || opened.join(" ") !== `${app} --args --companion ${origin}`) fail("The script did not open the app with --companion and the web origin.", facts);
      const from = placeLog().length;
      const again = own(ctx, exe, [...c0, ...opened.slice(2)], place.env, join(ctx.dir, "id-desktop.log"));
      const companion = await until(() => placeLog().slice(from).includes("login item registered"), 30_000);
      const ended = await end(again);
      const log = ctx.save("install-companion.log", placeLog());
      if (!companion || read(join(place.data, "companion")) !== origin) fail("Started as the script opened it, the app is not the companion for the web origin.", facts, log);
      return [facts, log, ctx.save("install-ended.txt", `companion app ended: ${ended}\n`)];
    },
  },
  {
    user: "Asked before the window loads. The app starts with no arguments. A browser holds the app's window: first opened on a fresh profile with nothing asked. Then the app asks for the code in the window, and the window loads while the ask arrives, before its page can draw a sheet. The person types the six digits and Confirm, then Done.",
    see: "With nothing asked the window shows its first screen: Use Connect on its own, or Show full Connect once a web is linked (control). With the ask, the window shows Link this Mac to Enclavis straight away, with no first screen, and the code links the web client. After Done the first screen is back. Before the fix the ask was lost and the web client waited until its code ran out.",
    run: async (ctx, state) => {
      launch(ctx, state, []);
      await seated(ctx, "Early ask");
      const profile = join(ctx.dir, "mq");
      const browser = await openBrowser(ctx, { profile, log: join(ctx.dir, "early-browser.log") });
      const first = await ctx.check("early-link-1", "enclavis-connect link", "This link opens Connect once");
      await browser.go(first.out.trim().split("\n").at(-1));
      const plain = await browser.see(firstScreen, { name: "early-no-first-run" });
      const code = await askInWindow(ctx, state, "Early one");
      const second = await ctx.check("early-link-2", "enclavis-connect link", "This link opens Connect once");
      // The ask reaches each page as it starts to load, before the app has drawn anything: the app asks again
      // whenever its window finishes a load, and this stands in for that.
      const { identifier } = await browser.send("Page.addScriptToEvaluateOnNewDocument", { source: askScript });
      await browser.go(second.out.trim().split("\n").at(-1));
      const asked = await browser.see(askText, { name: "early-not-asked", timeoutMs: 30_000 });
      await browser.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
      const shot = await browser.shot("early-ask");
      await typeCode(browser, code);
      await browser.see(pairedText, { name: "early-not-paired" });
      const paired = await state.browser.evaluate("settled(15000)");
      await browser.click("Done");
      const after = await browser.see(firstScreen, { name: "early-no-first-run-after" });
      const seen = ctx.save("early.txt", `--- with nothing asked\n${plain}\n\n--- the ask\n${asked}\n\n--- web: ${paired}\n\n--- after Done\n${after}\n`);
      if (/Skip for now|Use Connect on its own|Show full Connect|Looking at/.test(asked)) fail("The window showed the first run with the code ask.", seen, shot);
      if (paired !== "paired") fail("The code typed in the window did not link the web client.", seen);
      await closeBrowser(browser, profile);
      return [first.path, second.path, seen, shot];
    },
  },
  {
    user: "Asked twice in the window. The app still runs. The Connect window is open in a browser, which holds the app's window here. The app asks for the code in the window; the person types the six digits and Confirm, and leaves the Linked sheet open, as a hidden window does. Then a second web client does the same.",
    see: "Each ask shows Link this Mac to Enclavis and each code links its web client. Just before the second ask the first Linked sheet is still open (control); the ask takes its place. Before the fix the second ask never showed, and the web client waited until its code ran out.",
    run: async (ctx, state) => {
      const profile = join(ctx.dir, "mp");
      const mac = { browser: await openBrowser(ctx, { profile, log: join(ctx.dir, "mac-browser.log") }) };
      const evidence = [await openWindow(ctx, mac)];
      for (const [round, name] of [[1, "Sheet one"], [2, "Sheet two"]]) {
        const code = await askInWindow(ctx, state, name);
        const before = await mac.browser.text();
        await mac.browser.evaluate(askScript);
        const asked = await mac.browser.see(askText, { name: `ask-${round}-not-shown`, timeoutMs: 10_000 });
        evidence.push(await mac.browser.shot(`ask-${round}`));
        await typeCode(mac.browser, code);
        await mac.browser.see(pairedText, { name: `paired-${round}-not-shown` });
        const paired = await state.browser.evaluate("settled(15000)");
        evidence.push(ctx.save(`ask-${round}.txt`, `before the ask:\n${before}\n\n--- the ask:\n${asked}\n\n--- web: ${paired}\n`));
        if (round === 2 && !before.includes(pairedText)) fail("The first Linked sheet was not open before the second ask.", ...evidence);
        if (asked.includes(pairedText) || paired !== "paired") fail(`Ask ${round} did not take the six digits and link the web client.`, ...evidence);
      }
      const listed = await ctx.check("ask-devices", "enclavis-connect devices list");
      const names = (JSON.parse(listed.out).devices ?? []).filter((device) => !device.removedAt).map((device) => device.name);
      if (!names.includes("Sheet one") || !names.includes("Sheet two")) fail("The devices list lacks a web client linked from the window.", listed.path);
      await closeBrowser(mac.browser, profile);
      await quit(state);
      return [...evidence, listed.path];
    },
  },
  {
    user: "Set up this computer. The runner stops and its command is taken away, then the app starts with no arguments. A stub press on the computer row. Then the command comes back and the row is pressed again.",
    see: "The menu offers Set up this computer. With no command, and no runner pin for a scratch Connect, the press says the runner is not available for this Mac yet and runs no install. With the command, the press runs one service install and the row says Computer ready. Before the fix the row said Computer not ready, and a press did nothing.",
    run: async (ctx, state) => {
      process.kill(JSON.parse(read(state.runtime)).pid);
      rmSync(state.command);
      const start = companionLog(ctx).length;
      launch(ctx, state, []);
      await seated(ctx, "Set up");
      const menu = (from, words) => until(() => companionLog(ctx).slice(from).match(/menu: .*/g)?.find((line) => line.includes(words)), 40_000);
      const offered = await menu(start, "| Open Connect");
      const installed = installs(state);
      let from = companionLog(ctx).length;
      press(ctx, "companion-stub-press", "companion-computer");
      const missing = await menu(from, "| The Enclavis runner is not available for this Mac yet. |");
      const afterMissing = installs(state);
      placeRunner(state);
      from = companionLog(ctx).length;
      press(ctx, "companion-stub-press", "companion-computer");
      const ready = await menu(from, "| Computer ready |");
      const log = saveLog(ctx, "set-up-companion.log", companionLog(ctx).slice(start));
      const argv = ctx.save("set-up-argv.log", read(state.argv));
      const counts = ctx.save("set-up-counts.txt", `installs before ${installed}, after the press with no runner ${afterMissing}, after the press with the runner ${installs(state)}\n`);
      if (!offered?.includes("| Set up this computer |")) fail("With no runner the menu does not offer Set up this computer.", log);
      if (missing === undefined || afterMissing !== installed) fail("With no runner the press did not say the runner is not available, or it ran an install.", log, counts);
      if (ready === undefined || installs(state) !== installed + 1) fail("With the runner the press did not run one install and leave the computer ready.", log, counts, argv);
      return [log, argv, counts];
    },
  },
  {
    user: "Linked count. The app from the last step still runs, with several web clients linked.",
    see: "The menu's first row counts them, Linked: N devices, as enclavis-connect devices list does. Journey 8, with one, said Linked as Enclavis web (control). Before the fix the row named only the first, Linked as Enclavis web, with two linked: journey 9's menu on 202ef5e8f.",
    run: async (ctx, state) => {
      const listed = await ctx.check("linked-devices", "enclavis-connect devices list");
      const count = (JSON.parse(listed.out).devices ?? []).filter((device) => device.kind === "phone" && !device.removedAt).length;
      const last = companionLog(ctx).match(/menu: .*/g)?.at(-1) ?? "";
      const log = ctx.save("linked-menu.txt", `${count} linked in devices list\n${last}\n`);
      if (count < 2 || !last.startsWith(`menu: Linked: ${count} devices |`)) fail("The menu does not count the linked devices.", log, listed.path);
      await quit(state);
      return [log, listed.path];
    },
  },
  {
    user: "Start failed on a new Mac. Ordinary Connect, the app with a Connect beside it that refuses every start, starts on a data folder that is not there yet.",
    see: "The data folder is not there before (control) and the refusing Connect ran its start (control). notify.log in the new folder, made for the owner only, says start failed with Connect's reason. Before the fix the line was lost: on 202ef5e8f the folder stayed unmade and nothing said why Connect did not start.",
    run: async (ctx) => {
      const place = await freshPlace(ctx, "nd");
      const before = existsSync(place.data);
      const exe = appCopy(ctx, "nw", false);
      const ran = join(ctx.dir, "nw", "connectd-ran.log");
      writeFileSync(join(ctx.dir, "nw", "connectd"), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(ran)}\necho "this Connect refuses every start" >&2\nexit 1\n`, { mode: 0o755 });
      const app = own(ctx, exe, [`--c0-data-dir=${place.data}`, `--c0-socket=${join(ctx.dir, "nd.sock")}`], place.env, join(ctx.dir, "nd-desktop.log"));
      const line = await until(() => read(join(place.data, "notify.log")).match(/.*start failed: .*/)?.[0], 30_000);
      const ended = await end(app);
      const mode = existsSync(place.data) ? (statSync(place.data).mode & 0o777).toString(8) : "none";
      const facts = ctx.save("start-failed.txt", `folder there before the app: ${before}\nConnect ran: ${read(ran).trim() || "no"}\nfolder mode: ${mode}\n--- folder\n${listing(place.data)}\n--- notify.log\n${read(join(place.data, "notify.log"))}--- app ended: ${ended}\n--- desktop log\n${read(join(ctx.dir, "nd-desktop.log")).slice(-3_000)}`);
      if (before || !read(ran).includes("lifecycle start")) fail("The folder was there already, or the refusing Connect never ran its start.", facts);
      if (!line?.includes("this Connect refuses every start") || mode !== "700") fail("notify.log in a new owner only folder does not say why Connect did not start.", facts);
      return [facts];
    },
  },
  {
    user: `Connect stalls idle. A scratch Connect runs and answers, the app starts beside it with --companion ${origin}, then Connect is stopped with SIGSTOP, so its socket takes calls and never answers, and it uses no CPU.`,
    see: `After 30 s of silence the app's health watch restarts Connect, before the ${ceiling} s ceiling, and companion.log says why: the probe count, the last probe's error and the seconds since the last answer, then how the restart ended and how long it took. Connect answers again (control). No line says Connect is busy.`,
    run: async (ctx) => {
      const idle = await stall(ctx, "hs", false);
      if (idle.text.includes("busy, not restarting") || idle.took >= ceiling) fail("A stopped Connect was taken as busy, or it restarted only at the ceiling.", ...idle.evidence);
      return idle.evidence;
    },
  },
  {
    user: `Connect stalls busy. As before, but Connect gets SIGUSR2, which a preload turns into a CPU loop on its event loop, as a long sqlite job does. ENCLAVIS_CONNECT_TEST_SILENT_CEILING_SECONDS sets the app's ceiling to ${ceiling} s.`,
    see: `From 30 s of silence companion.log says connectd is busy, not restarting, with the CPU seconds, and Connect does not restart before the ${ceiling} s ceiling. At the ceiling it restarts anyway, and Connect answers again (control). Before the fix a busy Connect restarted after 30 s of silence: on 2816a1ac8 the restart line came 39 s after the stall, with no busy line.`,
    run: async (ctx) => {
      const busy = await stall(ctx, "hb", true);
      const first = busy.text.indexOf("connectd is busy, not restarting");
      if (first < 0 || first > busy.text.indexOf("so it restarts") || busy.took < ceiling) fail("A busy Connect restarted before the ceiling, or companion.log does not say it was busy.", ...busy.evidence);
      return busy.evidence;
    },
  },
];
