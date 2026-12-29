// Runner install: Set up this computer on a Mac with no enclavis command. A scratch Connect, with its own
// HOME and data folder, takes its runner pin from a file (ENCLAVIS_CONNECT_TEST_RUNNER_PIN), never from the
// shipped pin. A loopback http server serves stand in runner tarballs and counts every request. The stand in
// has the runner's layout: enclavis-runner/bin/enclavis is a sh launcher that finds its own folder and runs
// dist/bin.mjs. Its service install starts a loopback server that answers as a runner does. It never runs
// launchctl, and no real runner runs. A later step moves the pin, as a Connect update does, and Connect moves its
// own runner with no press; the next moves it back, as on macOS 15. The last step runs the presence-stub desktop
// build's menu, if built.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { pause } from "../lib/phone.mjs";
import { fail, freePort, repo } from "../lib/scratch.mjs";
import { asWindow, takeSeat } from "../lib/window-seat.mjs";

export const title = "Runner install: Set up this computer puts the pinned runner on a Mac with none";
export const needs = [];

const notAvailable = "The Enclavis runner is not available for this Mac yet.";
const leftAlone = "An enclavis command of your own is in ~/.local/bin, so Connect left it alone.";
const desktop = join(repo, "apps/desktop/src-tauri/target/debug/enclavis-connect-desktop");
export const read = (path) => existsSync(path) ? readFileSync(path, "utf8") : "";
const until = async (test, ms = 20_000) => { for (const deadline = Date.now() + ms; Date.now() < deadline; await pause(300)) { const found = await test(); if (found) return found; } return undefined; };
const sha = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
/** Every name under a folder, two levels down, or that there is none. */
export const tree = (folder) => !existsSync(folder) ? "(no folder)" : readdirSync(folder, { recursive: true }).filter((name) => name.split("/").length <= 2).sort().join("\n") || "(empty)";
export const linkFacts = (path) => { try { const facts = lstatSync(path); return facts.isSymbolicLink() ? `link to ${readlinkSync(path)}` : `file, mode ${(facts.mode & 0o777).toString(8)}`; } catch { return "nothing there"; } };

// The stand in runner's program: each call is a line in argv.log. Service install pins the version as the runner
// does, in <home>/runtime/versions/<version>/t3, but keeps a t3 that is already there. As the runner's LaunchAgent
// does, the service file names that t3, the serve that runs is stopped and serve starts again from the t3.
// With <home>/standin-install-fails there, service install fails as launchctl did on macOS 15: two stderr lines,
// the last naming a path under HOME, then a blank line, and exit 5. It plays macOS 15 too, where launchctl bootout
// --wait exits 64: a stand in older than the loaded service cannot stop it, so its service install fails the same
// way and its service uninstall leaves it running. A same or newer stand in's uninstall stops it. calls.log names
// the stand in version of each call.
const program = (state, version) => `import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const self = fileURLToPath(import.meta.url);
const args = process.argv.slice(2);
const base = args.includes("--base-dir") ? args[args.indexOf("--base-dir") + 1] : join(process.env.HOME, ".enclavis");
if (args[0] === "serve") {
  createServer((request, response) => {
    if (request.url !== "/.well-known/t3/environment") { response.writeHead(404); response.end(); return; }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ environmentId: "ual-standin-runner", serverVersion: ${JSON.stringify(version)}, capabilities: {} }));
  }).listen(0, "127.0.0.1", function () {
    mkdirSync(join(base, "userdata"), { recursive: true });
    writeFileSync(join(base, "userdata", "server-runtime.json"), JSON.stringify({ pid: process.pid, port: this.address().port }));
  });
} else {
  appendFileSync(${JSON.stringify(state.argv)}, args.join(" ") + "\\n");
  appendFileSync(${JSON.stringify(state.calls)}, ${JSON.stringify(version)} + " " + args.join(" ") + "\\n");
  const loaded = existsSync(join(base, "standin-service")) ? basename(dirname(readFileSync(join(base, "standin-service"), "utf8"))) : undefined;
  const older = loaded !== undefined && ${JSON.stringify(version)}.localeCompare(loaded, undefined, { numeric: true }) < 0;
  if (args[0] === "service" && args[1] === "uninstall" && !older) {
    try { process.kill(JSON.parse(readFileSync(join(base, "userdata", "server-runtime.json"), "utf8")).pid); } catch {}
    rmSync(join(base, "standin-service"), { force: true });
  }
  if (args[0] === "service" && args[1] === "install" && (older || existsSync(join(base, "standin-install-fails")))) {
    process.stderr.write("launchctl bootout --wait exited 64\\nlaunchctl bootstrap gui/501 " + join(process.env.HOME, "Library", "LaunchAgents", "com.enclavis.runner.plist") + " exited 5\\n\\n");
    process.exit(5);
  }
  if (args[0] === "service" && args[1] === "install") {
    const pin = join(base, "runtime", "versions", ${JSON.stringify(version)});
    if (existsSync(join(pin, "t3"))) console.log("already installed");
    else { mkdirSync(pin, { recursive: true }); writeFileSync(join(pin, "t3"), "#!/bin/sh\\nexec '" + process.execPath + "' '" + join(dirname(dirname(self)), "dist", "bin.mjs") + "' \\"$@\\"\\n", { mode: 0o755 }); }
    writeFileSync(join(base, "standin-service"), join(pin, "t3"));
    try { process.kill(JSON.parse(readFileSync(join(base, "userdata", "server-runtime.json"), "utf8")).pid); } catch {}
    spawn(join(pin, "t3"), ["serve", "--base-dir", base], { detached: true, stdio: "ignore" }).unref();
  }
}
`;

/** One stand in tarball: the runner's layout, with an inner link that stays inside, plus what the variant adds. */
export const tarball = (state, name, version, extra) => {
  const stage = join(state.stage, name);
  const top = join(stage, "enclavis-runner");
  for (const folder of ["bin", "dist", "node/bin", "node_modules/standin/bin", "node_modules/.bin"]) mkdirSync(join(top, folder), { recursive: true });
  writeFileSync(join(top, "bin", "enclavis"), `#!/bin/sh\n# Stand in launcher with the runner's layout: it finds its own folder and runs dist/bin.mjs.\nhere=$(dirname "$(readlink -f "$0")")\nexec '${process.execPath}' "$here/../dist/bin.mjs" "$@"\n`, { mode: 0o755 });
  writeFileSync(join(top, "dist", "bin.mjs"), program(state, version));
  writeFileSync(join(top, "node", "bin", "README"), "The real runner bundles Node here. The stand in uses the journey's Node.\n");
  writeFileSync(join(top, "node_modules", "standin", "bin", "standin.js"), "export {};\n");
  symlinkSync("../standin/bin/standin.js", join(top, "node_modules", ".bin", "standin"));
  const args = extra?.(stage, top) ?? [];
  const file = join(state.served, `${name}.tar.gz`);
  execFileSync("/usr/bin/tar", ["-czf", file, "-C", stage, ...args, "enclavis-runner", ...(args.length > 0 ? ["evil.txt"] : [])]);
  return { file: basename(file), sha256: sha(file), version };
};

const writePin = (state, pin) => { writeFileSync(state.pin, JSON.stringify({ url: `http://127.0.0.1:${state.port}/${pin.file}`, sha256: pin.sha256, version: pin.version })); return ctxFacts(state, pin); };
const ctxFacts = (state, pin) => `pin: ${pin.file}, version ${pin.version}, sha256 ${pin.sha256}\n`;
const win = async (ctx, state, name, actionId, operation) => {
  const answer = await asWindow(ctx, state.seat, actionId, operation, {});
  let body; try { body = JSON.parse(answer.text); } catch { body = answer.text; }
  return { status: answer.status, body, path: ctx.save(`${name}.json`, JSON.stringify({ sent: { actionId, operation }, status: answer.status, body }, null, 2)) };
};
const runnerState = async (ctx, state, name) => {
  const said = await win(ctx, state, name, "devices.runner", "query");
  if (said.status !== 200 || said.body?.schema !== "RunnerStateV1") fail("devices.runner did not answer RunnerStateV1.", said.path);
  return said;
};
/** What the stand in serve recorded in the runner's home says at its description path. */
const served = async (state) => { try { return await (await fetch(`http://127.0.0.1:${JSON.parse(read(state.runtime)).port}/.well-known/t3/environment`)).text(); } catch (error) { return `no answer: ${error.message}`; } };
/** The service commands the stand in got since a point in its argv log; Connect's stop also lists its sessions. */
const serviceLines = (state, from) => read(state.argv).slice(from).split("\n").filter((line) => line.startsWith("service ")).join("\n");
/** The same, each with the version of the stand in that ran it. */
const serviceCalls = (state, from) => read(state.calls).slice(from).split("\n").filter((line) => line.includes(" service ")).join("\n");
const setupLines = (ctx, from = 0) => read(join(ctx.dir, "daemon.log")).slice(from).split("\n").filter((line) => line.includes("\"runner_setup\"") || line.includes("\"runner_install\""));
const seat = async (ctx, state) => {
  state.seat = await takeSeat(ctx);
  if (state.seat.status !== 200) fail("The stand in did not get the window seat.", ctx.save("seat.txt", `${state.seat.status}\n${state.seat.text ?? ""}`));
};
/** A new Connect process, so the next press is a new episode: Connect tries once each time the runner is not ready. */
const restart = async (ctx, state) => { state.seat?.release?.(); await ctx.stopConnect({ graceful: true }); await ctx.start(); await seat(ctx, state); };
/** One press that must refuse: the runner stays missing, nothing is kept and no link is made. */
const refused = async (ctx, state, name, pin, reason) => {
  const facts = writePin(state, pin);
  const asked = state.requests.length;
  const log = read(join(ctx.dir, "daemon.log")).length;
  const before = await runnerState(ctx, state, `${name}-before`);
  const pressed = await win(ctx, state, `${name}-repair`, "devices.runner_repair", "commit");
  const lines = setupLines(ctx, log);
  const saved = ctx.save(`${name}.txt`, `${facts}requests to the test server: ${asked} before, ${state.requests.length} after\nConnect log lines:\n${lines.join("\n")}\n--- runner folder\n${tree(join(ctx.data, "runner"))}\n--- ~/.local/bin/enclavis: ${linkFacts(state.link)}\n--- escape files: ${["escape.txt", "runner/escape.txt"].map((path) => existsSync(join(ctx.data, path))).join(", ")}\n`);
  const evidence = [before.path, pressed.path, saved];
  if (before.body.state !== "missing" || pressed.status !== 200 || pressed.body.state !== "missing" || pressed.body.note !== undefined) fail("The press did not leave the runner missing with no note.", evidence);
  if (state.requests.length !== asked + 1) fail("The press did not download the tarball once.", evidence);
  if (!lines.some((line) => line.includes("\"refused\"") && line.includes(`"${reason}"`))) fail(`Connect's log has no plain refusal with ${reason}.`, evidence);
  if (existsSync(join(ctx.data, "runner", pin.version)) || readdirSync(join(ctx.data, "runner")).some((entry) => entry.startsWith(".unpack-")) || existsSync(join(ctx.data, "escape.txt")) || existsSync(join(ctx.data, "runner", "escape.txt"))) fail("Something of the refused tarball was kept.", evidence);
  if (linkFacts(state.link) !== "nothing there") fail("A refused tarball left ~/.local/bin/enclavis.", evidence);
  return evidence;
};

export const beforeStart = async (ctx, state) => {
  // The stand in tarballs and the pin file live in the shared scratch folder, never the person's own.
  const folder = join(homedir(), ".cache", "enclavis-work", "runner-install", basename(join(ctx.dir, "..")));
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  Object.assign(state, { folder, stage: join(folder, "stage"), served: join(folder, "served"), argv: join(folder, "argv.log"), calls: join(folder, "calls.log"), pin: join(folder, "pin.json"), link: join(ctx.home, ".local", "bin", "enclavis"), runtime: join(ctx.home, ".enclavis", "userdata", "server-runtime.json"), requests: [] });
  mkdirSync(state.served, { recursive: true });
  state.good = tarball(state, "good", "0.1.0-standin");
  state.dotdot = tarball(state, "dotdot", "0.1.0-dotdot", (stage) => { writeFileSync(join(stage, "evil.txt"), "outside\n"); return ["-s", ",^evil.txt,enclavis-runner/../escape.txt,"]; });
  state.linkout = tarball(state, "linkout", "0.1.0-linkout", (_, top) => { symlinkSync("../../../../outside", join(top, "node", "lib")); return []; });
  state.later = tarball(state, "later", "0.2.0-standin");
  state.next = tarball(state, "next", "0.1.1-standin");
  state.third = tarball(state, "third", "0.1.2-standin");
  state.listing = ctx.save("tarballs.txt", ["good", "dotdot", "linkout"].map((name) => `--- ${name}.tar.gz\n${execFileSync("/usr/bin/tar", ["-tvzf", join(state.served, `${name}.tar.gz`)], { encoding: "utf8" })}`).join("\n"));
  // The test server: loopback http, every request counted.
  state.port = await freePort();
  state.server = createServer((request, response) => {
    state.requests.push(`${request.method} ${request.url}`);
    const file = join(state.served, basename(request.url ?? ""));
    if (request.method !== "GET" || !existsSync(file)) { response.writeHead(404); response.end(); return; }
    response.writeHead(200, { "content-type": "application/gzip", "content-length": statSync(file).size });
    response.end(readFileSync(file));
  });
  await new Promise((done) => state.server.listen(state.port, "127.0.0.1", done));
  ctx.onStop(() => new Promise((done) => state.server.close(done)));
  // The window stand in that holds the seat; the presence-stub build takes its place in the last step.
  state.window = join(ctx.bin, "enclavis-connect-desktop");
  writeFileSync(state.window, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  Object.assign(ctx.env, { ENCLAVIS_CONNECT_RUNNER: "discover", ENCLAVIS_CONNECT_WINDOW_PATH: state.window, ENCLAVIS_CONNECT_TEST_RUNNER_PIN: state.pin });
  // The stand in runner outlives Connect, so the run stops it.
  ctx.onStop(() => { try { process.kill(JSON.parse(read(state.runtime)).pid); } catch {} });
};

export const steps = [
  {
    setup: "A scratch Connect with no enclavis command and no .local/bin on its PATH. Its pin file names a loopback test server with the stand in tarballs. The window stand in takes its seat.",
    run: async (ctx, state) => {
      await seat(ctx, state);
      ctx.onStop(() => state.seat?.release?.());
      const facts = ctx.save("setup.txt", `HOME: ${ctx.home}\ndata folder: ${ctx.data}\nConnect PATH: ${ctx.env.PATH}\npin file: ${state.pin}\ntest server: http://127.0.0.1:${state.port}\nstand in folder: ${state.folder}\n`);
      if (ctx.env.PATH.includes(".local/bin") || existsSync(state.link) || ctx.home === homedir()) fail("The scratch Connect is not isolated, or it already has a runner command.", facts);
      return [facts, state.listing];
    },
  },
  {
    user: "Control 4: no pin for this Mac. The window asks devices.runner, then presses devices.runner_repair.",
    see: `missing, and the press answers missing with the note "${notAvailable}" The test server saw zero requests, no runner folder and no link.`,
    run: async (ctx, state) => {
      rmSync(state.pin, { force: true });
      const before = await runnerState(ctx, state, "c4-before");
      const pressed = await win(ctx, state, "c4-repair", "devices.runner_repair", "commit");
      const saved = ctx.save("c4.txt", `requests to the test server: ${state.requests.length}\nConnect log lines:\n${setupLines(ctx).join("\n")}\n--- runner folder\n${tree(join(ctx.data, "runner"))}\n--- ~/.local/bin/enclavis: ${linkFacts(state.link)}\n`);
      const evidence = [before.path, pressed.path, saved];
      if (before.body.state !== "missing" || pressed.status !== 200 || pressed.body.state !== "missing" || pressed.body.note !== notAvailable) fail("With no pin the press did not answer missing with the plain notice.", evidence);
      if (state.requests.length !== 0 || existsSync(join(ctx.data, "runner")) || existsSync(state.link)) fail("With no pin Connect asked the test server, or made a runner folder or link.", evidence);
      return evidence;
    },
  },
  {
    user: "Control 3: a pin, but ~/.local/bin/enclavis is the member's own: first a file that does not run, then a link to a runner that is gone. The window presses repair each time.",
    see: `Each press answers missing with the note "${leftAlone}" The file and the link are left exactly as they were, and the test server saw zero requests.`,
    run: async (ctx, state) => {
      writePin(state, state.good);
      mkdirSync(join(state.link, ".."), { recursive: true });
      const evidence = [];
      for (const [name, place] of [["c3-file", () => writeFileSync(state.link, "the member's own enclavis\n", { mode: 0o644 })], ["c3-link", () => symlinkSync(join(ctx.home, "old-runner", "bin", "enclavis"), state.link)]]) {
        place();
        const was = linkFacts(state.link);
        const before = await runnerState(ctx, state, `${name}-before`);
        const pressed = await win(ctx, state, `${name}-repair`, "devices.runner_repair", "commit");
        const saved = ctx.save(`${name}.txt`, `~/.local/bin/enclavis before: ${was}, after: ${linkFacts(state.link)}\ncontent after: ${read(state.link) || "(none)"}\nrequests to the test server: ${state.requests.length}\n--- runner folder\n${tree(join(ctx.data, "runner"))}\n`);
        evidence.push(before.path, pressed.path, saved);
        if (before.body.state !== "missing" || pressed.body.state !== "missing" || pressed.body.note !== leftAlone) fail("The press did not leave the member's own command alone with the plain note.", evidence);
        if (linkFacts(state.link) !== was || state.requests.length !== 0 || existsSync(join(ctx.data, "runner"))) fail("The member's own command changed, or Connect downloaded.", evidence);
        rmSync(state.link);
      }
      return evidence;
    },
  },
  {
    user: "Control 1 and 5: the pin's sha256 does not match the tarball. The window presses repair, then presses again.",
    see: "The first press downloads once and refuses with checksum_mismatch in Connect's log: nothing unpacked, no link, the runner still missing. The second press answers missing at once and the test server sees no new request.",
    run: async (ctx, state) => {
      const pin = { ...state.good, sha256: createHash("sha256").update("not the tarball").digest("hex"), version: "0.1.0-badsha" };
      const evidence = await refused(ctx, state, "c1", pin, "checksum_mismatch");
      const asked = state.requests.length;
      const started = Date.now();
      const again = await win(ctx, state, "c5-repair-again", "devices.runner_repair", "commit");
      const saved = ctx.save("c5.txt", `requests to the test server: ${asked} after the first press, ${state.requests.length} after the second\nsecond press took ${Date.now() - started} ms and answered ${JSON.stringify(again.body)}\nConnect log lines:\n${setupLines(ctx).join("\n")}\n`);
      if (again.body.state !== "missing" || state.requests.length !== asked) fail("The second press tried the download again.", again.path, saved);
      return [...evidence, again.path, saved];
    },
  },
  {
    user: "Control 2: Connect restarts, so the next press is a new try. The pin names a tarball with an enclavis-runner/../escape.txt entry. Then, after another restart, a tarball whose node/lib link points outside its folder.",
    see: "Each press downloads once and refuses: entry_outside for the ../ entry, link_outside for the link. No escape.txt anywhere, nothing kept, no link.",
    run: async (ctx, state) => {
      await restart(ctx, state);
      const dotdot = await refused(ctx, state, "c2-dotdot", state.dotdot, "entry_outside");
      await restart(ctx, state);
      const linkout = await refused(ctx, state, "c2-link", state.linkout, "link_outside");
      return [...dotdot, ...linkout];
    },
  },
  {
    user: "Set up this computer with the right pin. The runner's home already pins 0.1.0-standin with a t3 from an older install elsewhere. Connect restarts, the window asks devices.runner, presses devices.runner_repair, and asks devices.runner until it says ready. Connect is not restarted after the press.",
    see: "missing before. The press downloads once, checks the sha256, unpacks into <data>/runner/0.1.0-standin/enclavis-runner and links ~/.local/bin/enclavis to its bin/enclavis. The old t3 does not name that folder, so Connect runs service uninstall, renames versions/0.1.0-standin aside with the old t3 kept, then runs service install --allow-downgrade --base-dir <home>/.enclavis, as Connect put it. The new t3 names Connect's folder. Then ready with the same Connect process, and the runner answers its description.",
    run: async (ctx, state) => {
      await restart(ctx, state);
      const facts = writePin(state, state.good);
      const asked = state.requests.length;
      const daemonLog = join(ctx.dir, "daemon.log");
      const versions = join(ctx.home, ".enclavis", "runtime", "versions");
      const oldT3 = "#!/bin/sh\nexec '/usr/local/lib/node_modules/enclavis/bin/t3' \"$@\"\n";
      mkdirSync(join(versions, state.good.version), { recursive: true });
      writeFileSync(join(versions, state.good.version, "t3"), oldT3, { mode: 0o755 });
      const starts = (read(daemonLog).match(/connectd ready/g) ?? []).length;
      const before = await runnerState(ctx, state, "s-before");
      const pressed = await win(ctx, state, "s-repair", "devices.runner_repair", "commit");
      const after = await until(async () => { const said = await runnerState(ctx, state, "s-after"); return said.body.state === "ready" ? said : undefined; }, 20_000);
      const target = join(ctx.data, "runner", state.good.version, "enclavis-runner", "bin", "enclavis");
      const runtime = existsSync(state.runtime) ? JSON.parse(read(state.runtime)) : {};
      const described = runtime.port === undefined ? "(no port)" : await fetch(`http://127.0.0.1:${runtime.port}/.well-known/t3/environment`).then((answer) => answer.text(), (error) => `no answer: ${error.message}`);
      const inner = join(ctx.data, "runner", state.good.version, "enclavis-runner", "node_modules", ".bin", "standin");
      const aside = readdirSync(versions).filter((name) => name.startsWith(`${state.good.version}.replaced-`));
      const newT3 = read(join(versions, state.good.version, "t3"));
      const keptT3 = aside.length === 1 ? read(join(versions, aside[0], "t3")) : "";
      const saved = ctx.save("s.txt", `${facts}requests to the test server: ${asked} before, ${state.requests.length} after: ${state.requests.slice(asked).join(", ")}\n~/.local/bin/enclavis: ${linkFacts(state.link)}\nConnect ready lines: ${starts} before the press, ${(read(daemonLog).match(/connectd ready/g) ?? []).length} after\nstand in argv log:\n${read(state.argv)}runner runtime: ${JSON.stringify(runtime)}\nrunner description: ${described}\ninner link node_modules/.bin/standin: ${linkFacts(inner)}\nruntime/versions: ${readdirSync(versions).join(", ")}\nnew t3:\n${newT3}kept t3 in ${aside[0] ?? "(none)"}:\n${keptT3}Connect log lines:\n${setupLines(ctx).slice(-3).join("\n")}\n--- runner folder\n${tree(join(ctx.data, "runner"))}\n`);
      const evidence = [before.path, pressed.path, ...(after ? [after.path] : []), saved];
      if (before.body.state !== "missing" || pressed.status !== 200 || after === undefined) fail("The press did not take the runner from missing to ready.", evidence);
      if (state.requests.length !== asked + 1 || linkFacts(state.link) !== `link to ${target}`) fail("The press did not download once and link ~/.local/bin/enclavis to Connect's runner.", evidence);
      const home = join(ctx.home, ".enclavis");
      if (read(state.argv) !== `service uninstall --base-dir ${home}\nservice install --allow-downgrade --base-dir ${home}\n`) fail("The runner did not get service uninstall, then one service install, with the default home.", evidence);
      if (!newT3.includes(join(ctx.data, "runner", state.good.version, "enclavis-runner", "dist")) || keptT3 !== oldT3) fail("The new t3 does not name Connect's folder, or the old one was not kept aside.", evidence);
      if (!described.includes("ual-standin-runner") || (read(daemonLog).match(/connectd ready/g) ?? []).length !== starts) fail("The runner does not answer, or Connect restarted.", evidence);
      return evidence;
    },
  },
  {
    user: "The runner's service install fails. The runner Connect put here stops, and its service install now exits 5 with launchctl's words on stderr, the last line naming a file under HOME. Connect restarts and the window presses repair. Then the cause is gone, Connect restarts and the window presses repair again.",
    see: "The first press logs runner_install failed with exit 5 and the reason: the last stderr line, with HOME shown as ~ and no HOME path in the line. The second press logs runner_install ok with no other field, and the runner is ready again.",
    run: async (ctx, state) => {
      const home = join(ctx.home, ".enclavis");
      const fails = join(home, "standin-install-fails");
      // Each daemon.log line starts with its time, then the JSON.
      const installLines = (from) => setupLines(ctx, from).filter((line) => line.includes("\"runner_install\"")).map((line) => line.slice(line.indexOf("{")));
      process.kill(JSON.parse(read(state.runtime)).pid);
      rmSync(state.runtime);
      writeFileSync(fails, "");
      await restart(ctx, state);
      let from = read(join(ctx.dir, "daemon.log")).length;
      const failedPress = await win(ctx, state, "install-fails-repair", "devices.runner_repair", "commit");
      const failed = await until(() => installLines(from)[0]);
      rmSync(fails);
      await restart(ctx, state);
      from = read(join(ctx.dir, "daemon.log")).length;
      const okPress = await win(ctx, state, "install-ok-repair", "devices.runner_repair", "commit");
      const ok = await until(() => installLines(from)[0]);
      const after = await until(async () => { const said = await runnerState(ctx, state, "install-ok-after"); return said.body.state === "ready" ? said : undefined; }, 20_000);
      const saved = ctx.save("install-fails.txt", `failed press answered ${JSON.stringify(failedPress.body)}\nits runner_install line: ${failed ?? "(none)"}\nok press answered ${JSON.stringify(okPress.body)}\nits runner_install line: ${ok ?? "(none)"}\nrunner state after: ${after?.body.state ?? "not ready"}\n`);
      const evidence = [failedPress.path, okPress.path, saved];
      const expected = { event: "runner_install", outcome: "failed", exit: "5", reason: "launchctl bootstrap gui/501 ~/Library/LaunchAgents/com.enclavis.runner.plist exited 5" };
      if (failed === undefined || failed.includes(ctx.home) || JSON.stringify(JSON.parse(failed)) !== JSON.stringify(expected)) fail("The failed install line does not carry exit 5 and the last stderr line with HOME as ~.", evidence);
      if (ok === undefined || JSON.stringify(JSON.parse(ok)) !== JSON.stringify({ event: "runner_install", outcome: "ok" })) fail("The good install line is not runner_install ok with no other field.", evidence);
      if (after === undefined) fail("The runner did not come back ready after the good install.", evidence);
      return evidence;
    },
  },
  {
    user: "A Connect update moves the pin. The runner Connect put here, 0.1.0-standin, runs and answers, and the runner's home holds the member's data. The pin file now names 0.1.1-standin, as a new Connect build does, and Connect restarts. Nobody presses anything: the window sends no repair.",
    see: "With no press, Connect downloads once, links ~/.local/bin/enclavis to <data>/runner/0.1.1-standin and runs service install --allow-downgrade with the 0.1.1-standin command, with no uninstall and no stopped_newer line, while 0.1.0-standin's service is loaded. The service file names versions/0.1.1-standin/t3, that t3 names the new folder, and serve answers 0.1.1-standin. The 0.1.0-standin folder, its t3 and the member's data stay.",
    run: async (ctx, state) => {
      const home = join(ctx.home, ".enclavis");
      const versions = join(home, "runtime", "versions");
      const from = state.good.version;
      const to = state.next.version;
      const was = { link: linkFacts(state.link), serve: await served(state), service: read(join(home, "standin-service")) };
      const data = join(home, "userdata", "member-threads.txt");
      writeFileSync(data, "the member's threads\n");
      const argvFrom = read(state.argv).length;
      const callsFrom = read(state.calls).length;
      const logFrom = read(join(ctx.dir, "daemon.log")).length;
      const asked = state.requests.length;
      const facts = writePin(state, state.next);
      await restart(ctx, state);
      const target = join(ctx.data, "runner", to, "enclavis-runner", "bin", "enclavis");
      const moved = await until(async () => linkFacts(state.link) === `link to ${target}` && (await served(state)).includes(`"${to}"`), 30_000);
      // The setup ends when the new runner answers, so the state reads ready a moment after serve does.
      const after = await until(async () => { const said = await runnerState(ctx, state, "pin-move-after"); return said.body.state === "ready" ? said : undefined; }, 20_000) ?? await runnerState(ctx, state, "pin-move-after");
      const now = { link: linkFacts(state.link), serve: await served(state), service: read(join(home, "standin-service")) };
      const newT3 = read(join(versions, to, "t3"));
      const oldT3 = read(join(versions, from, "t3"));
      const argv = read(state.argv).slice(argvFrom);
      const saved = ctx.save("pin-move.txt", `${facts}presses sent by the journey: 0\nrequests to the test server: ${asked} before, ${state.requests.length} after: ${state.requests.slice(asked).join(", ")}\n--- before the restart\n~/.local/bin/enclavis: ${was.link}\nservice file: ${was.service}\nserve: ${was.serve}\n--- after\n~/.local/bin/enclavis: ${now.link}\nservice file: ${now.service}\nserve: ${now.serve}\nrunner state: ${after.body.state}\nnew stand in argv lines:\n${argv || "(none)"}\nservice calls by stand in version:\n${serviceCalls(state, callsFrom) || "(none)"}\nversions/${to}/t3:\n${newT3}versions/${from}/t3:\n${oldT3}member data: ${read(data).trim() || "(gone)"}\nold folder kept: ${existsSync(join(ctx.data, "runner", from, "enclavis-runner", "bin", "enclavis"))}\nConnect log lines:\n${setupLines(ctx, logFrom).join("\n")}\n--- runner folder\n${tree(join(ctx.data, "runner"))}\n`);
      const evidence = [after.path, saved];
      if (!was.link.includes(join(ctx.data, "runner", from)) || !was.serve.includes(`"${from}"`)) fail(`Before the pin moved, the runner was not Connect's own ${from}.`, evidence);
      if (moved === undefined || after.body.state !== "ready") fail("With no press, the link and serve did not move to the new pin.", evidence);
      if (state.requests.length !== asked + 1) fail("Connect did not download the new runner exactly once.", evidence);
      if (now.service !== join(versions, to, "t3") || !newT3.includes(join(ctx.data, "runner", to, "enclavis-runner", "dist"))) fail("The service does not run the new version's t3 from Connect's new folder.", evidence);
      if (serviceLines(state, argvFrom) !== `service install --allow-downgrade --base-dir ${home}` || serviceCalls(state, callsFrom) !== `${to} service install --allow-downgrade --base-dir ${home}`) fail("The runner did not get one service install from the new command and no other service command.", evidence);
      if (setupLines(ctx, logFrom).some((line) => line.includes("_newer"))) fail("A move up stopped the older runner with an extra command.", evidence);
      if (!oldT3.includes(join(ctx.data, "runner", from)) || !existsSync(join(ctx.data, "runner", from, "enclavis-runner", "bin", "enclavis")) || read(data) !== "the member's threads\n") fail("The old version folder, its t3 or the member's data did not stay.", evidence);
      return evidence;
    },
  },
  {
    user: "A rollback release moves the pin back. The runner Connect put here, 0.1.1-standin, runs and answers. The stand in plays macOS 15: an older runner's service install exits 5 while a newer runner's service is loaded, and only the newer runner's service uninstall stops it. The pin file names 0.1.0-standin again and Connect restarts. Nobody presses anything.",
    see: "With no press and no download (the 0.1.0-standin folder is kept), Connect links ~/.local/bin/enclavis back to <data>/runner/0.1.0-standin, runs service uninstall with the 0.1.1-standin command it linked before and logs runner_setup stopped_newer 0.1.1-standin, then runs service install --allow-downgrade with the 0.1.0-standin command and logs runner_install ok. serve answers 0.1.0-standin and the member's data stays.",
    run: async (ctx, state) => {
      const home = join(ctx.home, ".enclavis");
      const from = state.next.version;
      const to = state.good.version;
      const was = { link: linkFacts(state.link), serve: await served(state), service: read(join(home, "standin-service")) };
      const data = join(home, "userdata", "member-threads.txt");
      const callsFrom = read(state.calls).length;
      const logFrom = read(join(ctx.dir, "daemon.log")).length;
      const asked = state.requests.length;
      const facts = writePin(state, state.good);
      await restart(ctx, state);
      const target = join(ctx.data, "runner", to, "enclavis-runner", "bin", "enclavis");
      const installed = await until(() => setupLines(ctx, logFrom).find((line) => line.includes("\"runner_install\"")), 30_000);
      const after = installed?.includes("\"ok\"") ? await until(async () => { const said = await runnerState(ctx, state, "pin-back-after"); return said.body.state === "ready" && (await served(state)).includes(`"${to}"`) ? said : undefined; }, 20_000) : undefined;
      const now = { link: linkFacts(state.link), serve: await served(state), service: read(join(home, "standin-service")) };
      const lines = setupLines(ctx, logFrom).map((line) => line.slice(line.indexOf("{")));
      const calls = serviceCalls(state, callsFrom);
      const saved = ctx.save("pin-back.txt", `${facts}presses sent by the journey: 0\nrequests to the test server: ${asked} before, ${state.requests.length} after\n--- before the restart\n~/.local/bin/enclavis: ${was.link}\nservice file: ${was.service}\nserve: ${was.serve}\n--- after\n~/.local/bin/enclavis: ${now.link}\nservice file: ${now.service}\nserve: ${now.serve}\nrunner state: ${after?.body.state ?? "not ready"}\nservice calls by stand in version:\n${calls || "(none)"}\nmember data: ${read(data).trim() || "(gone)"}\nConnect log lines:\n${lines.join("\n") || "(none)"}\n`);
      const evidence = [...(after ? [after.path] : []), saved];
      const stop = lines.indexOf(JSON.stringify({ event: "runner_setup", outcome: "stopped_newer", version: from }));
      const ok = lines.indexOf(JSON.stringify({ event: "runner_install", outcome: "ok" }));
      if (!was.link.includes(join(ctx.data, "runner", from)) || !was.serve.includes(`"${from}"`)) fail(`Before the pin moved back, the runner was not Connect's own ${from}.`, evidence);
      if (calls !== `${from} service uninstall --base-dir ${home}\n${to} service install --allow-downgrade --base-dir ${home}`) fail("The newer command did not run service uninstall before the older command's service install.", evidence);
      if (stop < 0 || ok < stop) fail("Connect's log has no stopped_newer line before runner_install ok.", evidence);
      if (after === undefined || now.link !== `link to ${target}` || now.service !== join(home, "runtime", "versions", to, "t3")) fail("The runner is not ready on the older pin's service and link.", evidence);
      if (state.requests.length !== asked || read(data) !== "the member's threads\n") fail("Connect downloaded a kept version again, or the member's data did not stay.", evidence);
      return evidence;
    },
  },
  {
    user: "Control: ~/.local/bin/enclavis is now the member's own link, to a copy of the runner outside Connect's folder, and the pin names 0.1.2-standin. Connect restarts with no press, then the window presses repair.",
    see: "No download at the start or on the press. The link stays exactly as it was, the press answers ready, the stand in gets no service command, and serve still answers 0.1.0-standin.",
    run: async (ctx, state) => {
      const own = join(ctx.home, "own-runner");
      execFileSync("/bin/cp", ["-R", join(ctx.data, "runner", state.good.version, "enclavis-runner"), own]);
      rmSync(state.link);
      symlinkSync(join(own, "bin", "enclavis"), state.link);
      const was = linkFacts(state.link);
      const argvFrom = read(state.argv).length;
      const logFrom = read(join(ctx.dir, "daemon.log")).length;
      const asked = state.requests.length;
      const facts = writePin(state, state.third);
      await restart(ctx, state);
      await pause(5_000);
      const pressed = await win(ctx, state, "own-link-repair", "devices.runner_repair", "commit");
      const serve = await served(state);
      const saved = ctx.save("own-link.txt", `${facts}~/.local/bin/enclavis before: ${was}, after: ${linkFacts(state.link)}\nrequests to the test server: ${asked} before, ${state.requests.length} after\nnew stand in argv lines: ${read(state.argv).slice(argvFrom) || "(none)"}\nserve: ${serve}\nConnect log lines:\n${setupLines(ctx, logFrom).join("\n") || "(none)"}\n--- runner folder\n${tree(join(ctx.data, "runner"))}\n`);
      const evidence = [pressed.path, saved];
      if (pressed.status !== 200 || pressed.body.state !== "ready") fail("The press did not answer ready.", evidence);
      if (linkFacts(state.link) !== was || state.requests.length !== asked || existsSync(join(ctx.data, "runner", state.third.version)) || serviceLines(state, argvFrom) !== "") fail("Connect moved, downloaded or ran a runner it does not own.", evidence);
      if (!serve.includes(`"${state.good.version}"`)) fail("Serve no longer answers the version that ran.", evidence);
      return evidence;
    },
  },
  {
    user: "The companion menu, with the presence-stub desktop build. The runner stops and its link is taken away; the pin file is gone. Connect restarts and the app starts with --companion and no web, so it runs in the menu bar only. A stub press on the computer row. Then a pin for a newer runner is written and the row is pressed again.",
    see: `The first press makes the row say "${notAvailable}" with no download. The second downloads once, links ~/.local/bin/enclavis to the newer runner and the row says Computer ready.`,
    run: async (ctx, state) => {
      if (!existsSync(desktop)) { const skipped = ctx.save("companion-not-run.txt", "The presence-stub desktop build is missing, so the companion path was not run. Build it with cargo build --features presence-stub in apps/desktop/src-tauri.\n"); fail("The presence-stub desktop build is missing.", skipped); }
      process.kill(JSON.parse(read(state.runtime)).pid);
      rmSync(state.runtime);
      rmSync(state.link);
      rmSync(state.pin, { force: true });
      state.seat?.release?.();
      await ctx.stopConnect({ graceful: true });
      rmSync(state.window);
      copyFileSync(desktop, state.window);
      chmodSync(state.window, 0o755);
      await ctx.start();
      const companion = join(ctx.data, "companion.log");
      const app = ctx.spawn(state.window, [`--c0-data-dir=${ctx.data}`, `--c0-socket=${join(ctx.data, "connectd.sock")}`, "--companion"], { log: join(ctx.dir, "desktop.log") });
      const ended = new Promise((done) => app.once("exit", done));
      const menu = (from, words, ms = 60_000) => until(() => read(companion).slice(from).match(/menu: .*/g)?.find((line) => line.includes(words)), ms);
      const press = () => writeFileSync(join(ctx.data, "companion-stub-press"), "companion-computer\n", { flag: "a" });
      const offered = await menu(0, "| Set up this computer |");
      const asked = state.requests.length;
      let from = read(companion).length;
      press();
      const notice = await menu(from, `| ${notAvailable} |`);
      const afterNotice = state.requests.length;
      const pin = writePin(state, state.later);
      from = read(companion).length;
      press();
      const ready = await menu(from, "| Computer ready |", 120_000);
      const target = join(ctx.data, "runner", state.later.version, "enclavis-runner", "bin", "enclavis");
      app.kill("SIGTERM");
      await Promise.race([ended, pause(10_000)]);
      const log = ctx.save("companion.log", read(companion).replace(/connect-link=\S+/g, "connect-link=..."));
      const saved = ctx.save("companion.txt", `${pin}requests to the test server: ${asked} before, ${afterNotice} after the first press, ${state.requests.length} after the second\n~/.local/bin/enclavis: ${linkFacts(state.link)}\nstand in argv log:\n${read(state.argv)}`);
      const evidence = [log, saved];
      if (offered === undefined) fail("With no runner the menu does not offer Set up this computer.", evidence);
      if (notice === undefined || afterNotice !== asked) fail("With no pin the press did not show the plain notice, or it downloaded.", evidence);
      if (ready === undefined || state.requests.length !== asked + 1 || linkFacts(state.link) !== `link to ${target}`) fail("With the pin the press did not download once, link the newer runner and say Computer ready.", evidence);
      return evidence;
    },
  },
];
