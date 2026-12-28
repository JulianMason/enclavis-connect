// Runner pin: a scratch Connect puts the real pinned runner (sources/runtime-pins.json, this Mac's entry) on a
// Mac with none. It downloads the shipped tarball from the pin's own url (or, with UAL_RUNNER_TARBALL set, the same
// bytes from a local copy served on loopback, still checked against the pin's sha256), writes VERSION with the pin
// in the runner folder and runs the runner's own service install, as on a member's Mac. The member's launchd is never
// reached: the whole run is under the sandbox below, which refuses to run /bin/launchctl, security, osascript
// and open, and refuses writes to the member's own runner, Connect and LaunchAgents folders (ps, which is
// setuid, runs outside it). A Node import put in through NODE_OPTIONS sends each launchctl the runner asks for
// to a stand in that starts the service's program itself, on a free loopback port, in the scratch HOME.
// The service pin runs <runner>/bin/enclavis, so serve has its updates folder and service status reads current.
// A restart of Connect keeps <runner>.updates. The pin then moves back to an older runner (a rollback release) and up
// again, each at Connect's start with no press. A bootout, timed, ends node and OpenCode within launchd's 90 s. Run it as:
//   node --input-type=module -e 'process.stdout.write((await import("./ual/journeys/runner-pin-wrapper.mjs")).sandbox)' > <scratch>/runner-pin.sb
//   sandbox-exec -D HOME="$HOME" -f <scratch>/runner-pin.sb pnpm ual runner-pin-wrapper --dir <short folder>
import { execFileSync, spawnSync } from "node:child_process";
import { accessSync, constants, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { pause } from "../lib/phone.mjs";
import { fail, freePort, repo } from "../lib/scratch.mjs";
import { asWindow, takeSeat } from "../lib/window-seat.mjs";

export const title = "Runner pin: Set up this computer puts the pinned runner, with VERSION and a pin on bin/enclavis, a restart keeps its updates and a bootout ends it";
export const needs = [];

const mine = (path) => `(subpath (string-append (param "HOME") "${path}"))`;
export const sandbox = `(version 1)(allow default)
(deny process-exec (regex #"^/(usr/)?s?bin/(launchctl|security|osascript|open)$") (regex #"/(tailscale|cloudflared|ngrok)$"))
(deny file-write* ${["/.enclavis", "/.local/bin", "/.codex", "/.claude", "/Library/LaunchAgents", "/Library/Keychains", "/Library/Application Support/Enclavis Connect"].map(mine).join(" ")} (subpath "/Applications"))
(allow process-exec (literal "/bin/ps") (with no-sandbox))
`;

const J = JSON.stringify;
const read = (path) => existsSync(path) ? readFileSync(path, "utf8") : "";
const lines = (path) => read(path).split("\n").filter(Boolean).map((line) => JSON.parse(line));
const until = async (test, ms) => { for (const deadline = Date.now() + ms; Date.now() < deadline; await pause(500)) { const found = await test(); if (found) return found; } return undefined; };
const tree = (folder) => !existsSync(folder) ? "(no folder)" : readdirSync(folder, { recursive: true }).filter((name) => name.split("/").length <= 3).sort().join("\n");

// Every child process: launchctl goes to the stand in, a blocked name runs /usr/bin/false, and the import rides along.
const guard = ({ fake, log, url }) => `import cp from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname } from "node:path";
import { promisify } from "node:util";
const FAKE = ${J(fake)}, IMPORT = ${J(`--import=${url}`)};
const note = (what) => appendFileSync(${J(log)}, JSON.stringify({ pid: process.pid, ...what }) + "\\n");
note({ loaded: process.execPath + " " + process.argv.slice(1).join(" ").slice(0, 200) });
const blocked = /(^|[\\s/;&|(\`'"])(security|osascript|open|tailscale|cloudflared|ngrok)(?=$|[\\s;&|)\`'"])/;
const absolute = /\\/(usr\\/)?s?bin\\/launchctl\\b/g;
const envOf = (options) => {
  const env = { ...(options?.env ?? process.env) };
  env.PATH = dirname(FAKE) + ":" + (env.PATH ?? "/usr/bin:/bin");
  if (!(env.NODE_OPTIONS ?? "").includes(IMPORT)) env.NODE_OPTIONS = ((env.NODE_OPTIONS ?? "") + " " + IMPORT).trim();
  return env;
};
const text = (command, options) => {
  const env = envOf(options);
  if (blocked.test(command)) { note({ blocked: command }); return ["/usr/bin/false", { ...options, env }]; }
  if (command.search(absolute) >= 0) note({ redirected: command });
  return [command.replace(absolute, FAKE), { ...options, env }];
};
const fix = (file, args, options) => {
  if (options?.shell) { const [command, fixed] = text([file, ...args].join(" "), options); return [command, [], fixed]; }
  const env = envOf(options), name = basename(String(file));
  const flag = ["sh", "bash", "zsh", "dash"].includes(name) ? args.findIndex((arg) => /^-[a-z]*c[a-z]*$/.test(arg)) : -1;
  if (flag >= 0 && args[flag + 1] !== undefined) { const [command] = text(args[flag + 1], options); return [file, args.with(flag + 1, command), { ...options, env }]; }
  if (["security", "osascript", "open", "tailscale", "cloudflared", "ngrok"].includes(name)) { note({ blocked: [file, ...args].join(" ") }); return ["/usr/bin/false", [], { ...options, env }]; }
  if (name === "launchctl") { note({ redirected: [file, ...args].join(" ") }); return [FAKE, args, { ...options, env }]; }
  if (name === "env") return [file, args.map((arg) => basename(arg) === "launchctl" ? FAKE : arg), { ...options, env }];
  return [file, args, { ...options, env }];
};
const was = { ...cp };
const split = (args, options) => Array.isArray(args) ? [args, options] : [[], args];
cp.spawn = (file, args, options) => was.spawn(...fix(file, ...split(args, options)));
cp.spawnSync = (file, args, options) => was.spawnSync(...fix(file, ...split(args, options)));
cp.execFileSync = (file, args, options) => was.execFileSync(...fix(file, ...split(args, options)));
cp.execFile = (file, ...rest) => {
  const done = typeof rest.at(-1) === "function" ? rest.pop() : undefined;
  const fixed = fix(file, ...split(rest[0], rest[1]));
  return done ? was.execFile(...fixed, done) : was.execFile(...fixed);
};
cp.execSync = (command, options) => was.execSync(...text(command, options));
cp.exec = (command, ...rest) => {
  const done = typeof rest.at(-1) === "function" ? rest.pop() : undefined;
  const fixed = text(command, rest[0]);
  return done ? was.exec(...fixed, done) : was.exec(...fixed);
};
for (const name of ["execFile", "exec"]) cp[name][promisify.custom] = (...args) => new Promise((resolve, reject) =>
  cp[name](...args, (error, stdout, stderr) => error ? reject(Object.assign(error, { stdout, stderr })) : resolve({ stdout, stderr })));
syncBuiltinESMExports();
`;

// The launchd stand in: bootstrap starts the plist's program in its own process group with the plist's
// variables, on loopback at the journey's port; bootout stops that group, with launchd's ExitTimeOut of 90 s
// before SIGKILL; print says if it runs.
const launchd = ({ log, state, home, tmp, url, port, fake, root }) => `import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [verb, ...rest] = process.argv.slice(2);
appendFileSync(${J(log)}, JSON.stringify({ at: new Date().toISOString(), argv: process.argv.slice(2) }) + "\\n");
const pidFile = join(${J(state)}, "service.pid");
const alive = () => { try { const pid = Number(readFileSync(pidFile, "utf8")); process.kill(pid, 0); return pid; } catch { return 0; } };
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
if (verb === "getenv") { if (rest[0] === "PATH") process.stdout.write("/usr/bin:/bin:/usr/sbin:/sbin\\n"); process.exit(0); }
if (verb === "enable" || verb === "disable") process.exit(0);
if (verb === "print-disabled") { process.stdout.write("disabled services = {\\n}\\n"); process.exit(0); }
if (verb === "print") { const pid = alive(); if (!pid) process.exit(113); process.stdout.write("state = running\\npid = " + pid + "\\n"); process.exit(0); }
if (verb === "bootout") {
  const pid = alive();
  if (!pid) process.exit(3);
  try { process.kill(-pid, "SIGTERM"); } catch {}
  for (let i = 0; i < 360 && alive(); i += 1) await sleep(250);
  if (alive()) try { process.kill(-pid, "SIGKILL"); } catch {}
  rmSync(pidFile, { force: true });
  process.exit(0);
}
if (verb === "bootstrap") {
  if (alive()) process.exit(5);
  const plist = rest[1];
  const unit = JSON.parse(spawnSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", plist], { encoding: "utf8" }).stdout);
  const [program, ...args] = unit.ProgramArguments;
  if (!plist.startsWith(${J(root)}) || !program.startsWith(${J(root)})) { appendFileSync(${J(log)}, "refused: outside the scratch folder\\n"); process.exit(1); }
  const env = { ...unit.EnvironmentVariables, HOME: ${J(home)}, TMPDIR: ${J(tmp)}, NODE_OPTIONS: ${J(`--import=${url}`)},
    T3CODE_PORT: ${J(String(port))}, T3CODE_HOST: "127.0.0.1", PATH: ${J(fake)} + ":" + (unit.EnvironmentVariables?.PATH ?? "/usr/bin:/bin") };
  const out = openSync(unit.StandardOutPath ?? join(${J(state)}, "service.log"), "a");
  const err = openSync(unit.StandardErrorPath ?? unit.StandardOutPath ?? join(${J(state)}, "service.log"), "a");
  const child = spawn(program, args, { detached: true, env, cwd: unit.WorkingDirectory ?? ${J(home)}, stdio: ["ignore", out, err] });
  writeFileSync(pidFile, String(child.pid));
  child.unref();
  process.exit(0);
}
process.exit(1);
`;

// An older runner the pin moves back to, from its own url: any release older than the shipped pin.
const older = { version: "0.1.30", url: "https://app.enclavis.io/downloads/enclavis-runner-darwin-arm64-0.1.30-8bcc52dea0.tar.gz", sha256: "de08845827479be9a5cf54c29e33fe7d6e3a4e4cb7bfbcf4f76e9f860c61d677" };

const win = async (ctx, state, name, actionId, operation) => {
  const answer = await asWindow(ctx, state.seat, actionId, operation, {});
  let body; try { body = JSON.parse(answer.text); } catch { body = answer.text; }
  return { status: answer.status, body, path: ctx.save(`${name}.json`, J({ sent: { actionId, operation }, status: answer.status, body }, null, 2)) };
};
const ready = async (ctx, state, name, ms = 240_000) => until(async () => { const said = await win(ctx, state, name, "devices.runner", "query"); return said.body?.state === "ready" ? said : undefined; }, ms);
const seat = async (ctx, state) => {
  state.seat = await takeSeat(ctx);
  if (state.seat.status !== 200) fail("The stand in did not get the window seat.", ctx.save("seat.txt", `${state.seat.status}\n${state.seat.text ?? ""}`));
};
const setupLines = (ctx, from = 0) => read(join(ctx.dir, "daemon.log")).slice(from).split("\n").filter((line) => /"runner_(setup|install)"/.test(line));
const runtime = (state) => { try { return JSON.parse(read(join(state.base, "userdata", "server-runtime.json"))); } catch { return {}; } };
/** Each scratch process with the chain of parents above it, so the tree shows what parents the runner. */
const processTree = (ctx) => {
  const rows = execFileSync("/bin/ps", ["-Ao", "pid=,ppid=,pgid=,command="], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }).split("\n").filter(Boolean)
    .map((line) => { const [pid, ppid, pgid, ...command] = line.trim().split(/\s+/); return { pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), command: command.join(" ").slice(0, 220) }; });
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const ours = rows.filter((row) => row.command.includes(ctx.dir) && row.pid !== process.pid);
  const chain = (row) => { const out = []; for (let at = row; at && at.pid > 1 && out.at(-1)?.startsWith(`${process.pid} `) !== true; at = byPid.get(at.ppid)) out.push(`${at.pid} (parent ${at.ppid}, group ${at.pgid}) ${at.command}`); return out.join("\n   parent: "); };
  return { ours, byPid, text: ours.map(chain).join("\n\n") };
};
/** Processes whose working folder is in the run folder, as OpenCode's serve in the scratch HOME. */
const workingIn = (ctx) => {
  const cwd = spawnSync("/usr/sbin/lsof", ["-d", "cwd", "-Fpn"], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }).stdout ?? "";
  return [...cwd.matchAll(/^p(\d+)\n(?:f\S*\n)?n(.*)$/gm)].filter((match) => match[2].startsWith(ctx.dir)).map((match) => Number(match[1]));
};
/** The runner's side: scratch processes that are not the run's own (Connect and what it starts), with their commands. */
const runnerSide = (ctx) => {
  const { ours, byPid } = processTree(ctx);
  const runs = (pid) => { for (let at = byPid.get(pid); at && at.pid > 1; at = byPid.get(at.ppid)) if (at.pid === process.pid) return true; return false; };
  return [...new Set([...ours.map((row) => row.pid), ...workingIn(ctx)])].filter((pid) => byPid.has(pid) && !runs(pid)).map((pid) => byPid.get(pid));
};

export const beforeStart = async (ctx, state) => {
  const probe = spawnSync("/bin/launchctl", ["getenv", "UAL_RIG_PROBE"], { encoding: "utf8" });
  if (probe.status !== 126 && probe.error?.code !== "EPERM") fail("This journey runs only under its sandbox: /bin/launchctl must be refused.", ctx.save("no-sandbox.txt", J(probe)));
  const rig = join(ctx.dir, "rig");
  mkdirSync(join(rig, "fake"), { recursive: true });
  const pin = JSON.parse(readFileSync(join(repo, "sources", "runtime-pins.json"), "utf8")).enclavis_runner["darwin-arm64"];
  const port = await freePort();
  Object.assign(state, { rig, pin, port, pinFile: join(rig, "pin.json"), guardFile: join(rig, "guard.mjs"), guardLog: join(rig, "guard.log"), launchdLog: join(rig, "launchctl.log"),
    fake: join(rig, "fake", "launchctl"), base: join(ctx.home, ".enclavis"), app: join(ctx.data, "runner", pin.version, "enclavis-runner") });
  state.url = pathToFileURL(state.guardFile).href;
  // ponytail: a local copy serves the pin's bytes when its url does not yet; the sha256 is still the shipped pin's.
  const tarball = process.env.UAL_RUNNER_TARBALL;
  if (tarball) {
    const server = createServer((request, response) => { response.writeHead(200, { "content-length": statSync(tarball).size }); createReadStream(tarball).pipe(response); });
    const at = await freePort();
    await new Promise((listening) => server.listen(at, "127.0.0.1", listening));
    ctx.onStop(() => new Promise((closed) => { server.closeAllConnections(); server.close(closed); }));
    state.served = `http://127.0.0.1:${at}/${basename(tarball)}`;
  }
  writeFileSync(state.pinFile, J({ url: state.served ?? pin.url, sha256: pin.sha256, version: pin.version }));
  writeFileSync(state.guardFile, guard({ fake: state.fake, log: state.guardLog, url: state.url }));
  writeFileSync(join(rig, "launchd.mjs"), launchd({ log: state.launchdLog, state: rig, home: ctx.home, tmp: ctx.env.TMPDIR, url: state.url, port, fake: join(rig, "fake"), root: ctx.dir }));
  writeFileSync(state.fake, `#!/bin/sh\nexec '${process.execPath}' '${join(rig, "launchd.mjs")}' "$@"\n`, { mode: 0o755 });
  const window = join(ctx.bin, "enclavis-connect-desktop");
  writeFileSync(window, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  Object.assign(ctx.env, { ENCLAVIS_CONNECT_RUNNER: "discover", ENCLAVIS_CONNECT_WINDOW_PATH: window, ENCLAVIS_CONNECT_TEST_RUNNER_PIN: state.pinFile, NODE_OPTIONS: `--import=${state.url}` });
  // The runner's service outlives Connect, as under launchd, so the run stops its process group.
  // The runner starts opencode serve in its own group, in the scratch HOME, so the run also stops what works there;
  // Connect itself, started by the run, is the run's to stop.
  ctx.onStop(async () => {
    spawnSync(state.fake, ["bootout", "gui/0/com.enclavis.runner"]);
    const working = workingIn(ctx);
    const runs = new Set(spawnSync("/usr/bin/pgrep", ["-P", String(process.pid)], { encoding: "utf8" }).stdout.split("\n").filter(Boolean).map(Number));
    const left = [...new Set([...processTree(ctx).ours.map((row) => row.pid), ...working])].filter((pid) => pid !== process.pid && !runs.has(pid));
    ctx.save("stopped.txt", `stopped at the end: ${left.join(", ") || "(none)"}\n`);
    for (const pid of left) try { process.kill(pid, "SIGTERM"); } catch {}
    await until(() => left.every((pid) => { try { process.kill(pid, 0); return false; } catch { return true; } }), 10_000);
  });
};

/** The pin file moves to another runner and Connect restarts: Connect moves its own runner with no press. */
const move = (way, target) => ({
  user: `The pin moves ${way}, as a Connect update does, and Connect restarts. Nobody presses anything.`,
  see: "Connect links the moved pin's folder, runs its service install, logs runner_install ok, and the runner is ready from a new serve. service status reads installed at the moved pin's version, its pin t3 runs that folder's bin/enclavis, and VERSION holds the version.",
  run: async (ctx, state) => {
    const to = target(state), from = runtime(state).pid, logFrom = read(join(ctx.dir, "daemon.log")).length;
    const app = join(ctx.data, "runner", to.version, "enclavis-runner");
    writeFileSync(state.pinFile, J({ url: to === state.pin ? state.served ?? to.url : to.url, sha256: to.sha256, version: to.version }));
    state.seat?.release?.();
    await ctx.stopConnect({ graceful: true });
    await ctx.start();
    await seat(ctx, state);
    const installed = await until(() => setupLines(ctx, logFrom).find((line) => line.includes('"runner_install"')), 480_000);
    const now = installed?.includes('"ok"') ? await ready(ctx, state, `move-${way}`, 60_000) : undefined;
    const status = spawnSync(join(app, "bin", "enclavis"), ["service", "status", "--base-dir", state.base], { encoding: "utf8", env: ctx.env, timeout: 60_000 });
    const pinPath = join(state.base, "runtime", "versions", to.version, "t3");
    // On a failed install the runner's own words say why: Connect never reads its output.
    const why = installed?.includes('"ok"') ? undefined : spawnSync(join(app, "bin", "enclavis"), ["service", "install", "--base-dir", state.base], { encoding: "utf8", env: ctx.env, timeout: 180_000 });
    const saved = ctx.save(`move-${way}.txt`, `pin: ${J(to)}\nserve before: ${from}, after: ${runtime(state).pid}\nConnect log lines:\n${setupLines(ctx, logFrom).join("\n") || "(none)"}\n--- service status (exit ${status.status})\n${status.stdout}${status.stderr}\n--- pin ${pinPath}\n${read(pinPath)}--- VERSION: ${J(read(join(app, "VERSION")))}\n${why ? `--- plain service install from the moved pin (exit ${why.status})\n${why.stdout}${why.stderr}\n` : ""}--- launchctl stand in\n${read(state.launchdLog)}`);
    const evidence = [saved, ...(now ? [now.path] : [])];
    if (to.version === state.pin.version && way === "back") fail("The older runner is the shipped pin: name an older release.", saved);
    if (!installed?.includes('"ok"')) fail(`Connect did not install the runner the pin moved ${way} to.`, evidence);
    if (!now || runtime(state).pid === from) fail("The runner is not ready from a new serve.", evidence);
    if (status.status !== 0 || !status.stdout.includes(`Status: installed · t3@${to.version}`)) fail("service status does not read installed at the moved pin's version.", evidence);
    if (!read(pinPath).includes(`${realpathSync(app)}/bin/enclavis`) || read(join(app, "VERSION")) !== `${to.version}\n`) fail("The pin t3 does not run the moved folder's bin/enclavis, or VERSION is wrong.", evidence);
    return evidence;
  },
});

export const steps = [
  {
    setup: "The run is under the sandbox. A child Node with the import asks for launchctl three ways and for security; one without the import asks the same.",
    see: "With the import every launchctl reaches the stand in and security runs /usr/bin/false. Without it the sandbox refuses /bin/launchctl and the stand in sees nothing more.",
    run: async (ctx, state) => {
      const script = `import { spawnSync } from "node:child_process"; import * as ns from "node:child_process";
const said = (r) => r.error ? r.error.code : r.status;
console.log(JSON.stringify([said(spawnSync("launchctl", ["print-disabled", "gui/0"])), said(ns.spawnSync("/bin/launchctl", ["print", "gui/0/ual.control"])),
  said(spawnSync("/bin/sh", ["-c", "launchctl getenv UAL_CONTROL && /bin/launchctl getenv UAL_CONTROL"])), said(spawnSync("/usr/bin/security", ["help"]))]));`;
      const run = (options) => spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...ctx.env, NODE_OPTIONS: options } });
      const withGuard = run(`--import=${state.url}`).stdout.trim();
      const calls = lines(state.launchdLog).length;
      const without = run("").stdout.trim();
      const after = lines(state.launchdLog).length;
      accessSync(state.fake, constants.X_OK);
      const pathFound = spawnSync(process.execPath, ["--input-type=module", "-e", `import { spawnSync } from "node:child_process"; process.stdout.write(spawnSync("/bin/sh", ["-c", "command -v launchctl"], { encoding: "utf8" }).stdout)`], { encoding: "utf8", env: { ...ctx.env, NODE_OPTIONS: `--import=${state.url}` } }).stdout.trim();
      const saved = ctx.save("control.txt", `pin: ${J(state.pin)}\ndownloaded from: ${state.served ?? state.pin.url}\nstand in: ${state.fake} (executable)\nlaunchctl a child of the import finds first on PATH: ${pathFound}\nwith the import: ${withGuard}\nlaunchctl stand in calls: ${calls}\n${read(state.launchdLog)}without the import: ${without}\nstand in calls after: ${after}\nguard log:\n${read(state.guardLog)}`);
      if (pathFound !== state.fake) fail("The stand in is not first on PATH for a child of the import.", saved);
      if (withGuard !== "[0,113,0,1]" || calls !== 4) fail("The import did not send every launchctl to the stand in.", saved);
      if (after !== calls || !/^\[(126|"EPERM"),(126|"EPERM"),126,(126|"EPERM")\]$/.test(without)) fail("Without the import the sandbox did not refuse launchctl and security.", saved);
      await seat(ctx, state);
      ctx.onStop(() => state.seat?.release?.());
      return saved;
    },
  },
  {
    user: "The window presses devices.runner_repair on a Mac with no runner, then asks devices.runner until it is ready.",
    see: "Connect downloads the pinned tarball, logs runner_setup installed with the pin's version, runs service install, and the runner is ready.",
    run: async (ctx, state) => {
      const pressed = await win(ctx, state, "repair", "devices.runner_repair", "commit");
      const now = await ready(ctx, state, "runner");
      const saved = ctx.save("install.txt", `press: ${pressed.status} ${J(pressed.body)}\nConnect log lines:\n${setupLines(ctx).join("\n")}\n--- launchctl stand in\n${read(state.launchdLog)}`);
      const evidence = [pressed.path, saved, ...(now ? [now.path] : [])];
      if (!setupLines(ctx).some((line) => line.includes('"installed"') && line.includes(`"${state.pin.version}"`))) fail(`No runner_setup installed ${state.pin.version} in Connect's log.`, evidence);
      if (!now) fail("The runner did not become ready.", evidence);
      return evidence;
    },
  },
  {
    user: "Look in the runner folder Connect unpacked.",
    see: "VERSION holds the pin's version, next to bin/enclavis.",
    run: async (ctx, state) => {
      const version = read(join(state.app, "VERSION"));
      const saved = ctx.save("version.txt", `VERSION: ${J(version)}\n--- bin/enclavis\n${read(join(state.app, "bin", "enclavis"))}\n--- runner folder\n${tree(join(ctx.data, "runner"))}\n`);
      if (version !== `${state.pin.version}\n`) fail("VERSION is missing or does not hold the pin's version.", saved);
      return saved;
    },
  },
  {
    user: "See how the runner was started and what parents it, and ask the runner for its service status.",
    see: "launchd (the stand in) started the service launcher from the service file; the launcher parents serve. The pin runtime/versions/<version>/t3 runs <runner>/bin/enclavis, so serve has ENCLAVIS_RUNNER_UPDATES. serve listens on loopback only. service status says installed at the pin's version (current).",
    run: async (ctx, state) => {
      const { pid, port } = runtime(state);
      const unit = execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", join(ctx.home, "Library", "LaunchAgents", "com.enclavis.runner.plist")], { encoding: "utf8" });
      const t3 = JSON.parse(unit).ProgramArguments?.[0] ?? "";
      const environment = spawnSync("/bin/ps", ["eww", "-o", "command=", "-p", String(pid)], { encoding: "utf8" }).stdout;
      const names = ["ENCLAVIS_RUNNER_UPDATES", "ENCLAVIS_RUNNER_DIR", "NODE_OPTIONS", "T3CODE_HOST", "T3CODE_PORT", "T3_BOOT_SERVICE_UNIT"].map((name) => `${name}: ${environment.match(new RegExp(`(?:^|\\s)${name}=(\\S*)`))?.[1] ?? "(not set)"}`);
      const { ours, text } = processTree(ctx);
      const listening = spawnSync("/usr/sbin/lsof", ["-nP", "-a", "-iTCP", "-sTCP:LISTEN", "-p", ours.map((row) => row.pid).join(",")], { encoding: "utf8" }).stdout;
      const pinPath = join(state.base, "runtime", "versions", state.pin.version, "t3");
      const pinWanted = `#!/bin/sh\nexec '${realpathSync(state.app).replaceAll("'", "'\\''")}/bin/enclavis' "$@"\n`;
      const status = spawnSync(join(state.app, "bin", "enclavis"), ["service", "status", "--base-dir", state.base], { encoding: "utf8", env: ctx.env, timeout: 60_000 });
      const updates = environment.match(/(?:^|\s)ENCLAVIS_RUNNER_UPDATES=(\S+)/)?.[1];
      const saved = ctx.save("started.txt", `server-runtime.json: pid ${pid}, port ${port}\nservice file: ${unit}\nt3 it runs (${t3}):\n${read(t3)}\n--- pin ${pinPath}\n${read(pinPath)}--- pin wanted\n${pinWanted}--- service status (exit ${status.status})\n${status.stdout}${status.stderr}\n--- serve environment\n${names.join("\n")}\n--- process tree\n${text}\n--- listening\n${listening}\n--- launchctl stand in\n${read(state.launchdLog)}--- guard loaded in\n${lines(state.guardLog).filter((row) => row.loaded).map((row) => `${row.pid} ${row.loaded}`).join("\n")}\n`);
      const addresses = [...listening.matchAll(/TCP (\S+):\d+ \(LISTEN\)/g)].map((match) => match[1]);
      if (addresses.length === 0 || addresses.some((address) => address !== "127.0.0.1" && address !== "[::1]")) fail("The runner listens beyond loopback, or not at all.", saved);
      if (!ours.some((row) => row.pid === pid)) fail("serve is not among the scratch processes.", saved);
      if (read(pinPath) !== pinWanted) fail("The service pin does not run the runner's bin/enclavis.", saved);
      if (!updates) fail("serve has no ENCLAVIS_RUNNER_UPDATES, so self update is off under the service.", saved);
      if (status.status !== 0 || !status.stdout.includes(`Status: installed · t3@${state.pin.version}`)) fail("service status does not read current at the pin's version.", saved);
      return saved;
    },
  },
  {
    user: "Put a marker in the runner's updates folder, then restart Connect.",
    see: "Connect starts again, the runner stays ready with the same serve, no new launchctl calls, and the marker is still there.",
    run: async (ctx, state) => {
      const marker = join(`${state.app}.updates`, "ual-marker");
      mkdirSync(join(marker, ".."), { recursive: true });
      writeFileSync(marker, "kept\n");
      const before = runtime(state).pid, calls = lines(state.launchdLog).length, logFrom = read(join(ctx.dir, "daemon.log")).length;
      state.seat?.release?.();
      await ctx.stopConnect({ graceful: true });
      await ctx.start();
      await seat(ctx, state);
      const now = await ready(ctx, state, "after-restart", 60_000);
      const saved = ctx.save("restart.txt", `serve before: ${before}, after: ${runtime(state).pid}\nlaunchctl calls: ${calls} before, ${lines(state.launchdLog).length} after\nmarker: ${read(marker).trim() || "(gone)"}\nVERSION: ${J(read(join(state.app, "VERSION")))}\nConnect log lines after the restart:\n${setupLines(ctx, logFrom).join("\n") || "(none)"}\n--- ${state.app}.updates\n${tree(`${state.app}.updates`)}\n`);
      const evidence = [saved, ...(now ? [now.path] : [])];
      if (read(marker) !== "kept\n") fail("The restart removed the marker in .updates.", evidence);
      if (!now || runtime(state).pid !== before) fail("The runner did not stay ready with the same serve.", evidence);
      return evidence;
    },
  },
  {
    user: "Ask the scratch Connect's model port for /v1/models with no token, and the runner's port the same.",
    see: "Connect answers 401. The runner has no /v1/models route; its answer is kept as it is.",
    run: async (ctx, state) => {
      const ask = (port) => fetch(`http://127.0.0.1:${port}/v1/models`).then(async (response) => ({ port, status: response.status, body: (await response.text()).slice(0, 200) }), (error) => ({ port, status: 0, body: error.message }));
      const connect = await ask(ctx.env.ENCLAVIS_CONNECT_HARNESS_PORT), runner = await ask(runtime(state).port);
      const saved = ctx.save("models.txt", [["Connect", connect], ["runner", runner]].map(([who, said]) => `${who}: GET http://127.0.0.1:${said.port}/v1/models with no token: ${said.status}\n${said.body}\n`).join("\n"));
      if (connect.status !== 401) fail(`Connect's /v1/models answered ${connect.status}, not 401.`, saved);
      return saved;
    },
  },
  move("back", () => older),
  move("up", (state) => state.pin),
  {
    user: "Boot out the runner's service as launchd does on a stop (the stand in: SIGTERM, up to 90 s, then SIGKILL of the group), and time it.",
    see: "The runner's node and its OpenCode end inside 90 s with no SIGKILL needed, and no runner or OpenCode process is left in the scratch HOME.",
    run: async (ctx, state) => {
      const before = runnerSide(ctx), serve = runtime(state).pid;
      const started = Date.now();
      const out = spawnSync(state.fake, ["bootout", `gui/${process.getuid()}/com.enclavis.runner`], { encoding: "utf8" });
      const seconds = (Date.now() - started) / 1000;
      await pause(1_000);
      const after = runnerSide(ctx);
      const show = (rows) => rows.map((row) => `${row.pid} (parent ${row.ppid}, group ${row.pgid}) ${row.command}`).join("\n") || "(none)";
      const saved = ctx.save("bootout.txt", `bootout exit ${out.status} after ${seconds.toFixed(1)} s\n--- runner side before\n${show(before)}\n--- runner side after\n${show(after)}\n--- launchctl stand in\n${read(state.launchdLog)}`);
      if (!before.some((row) => /opencode/i.test(row.command)) || !before.some((row) => row.pid === serve)) fail("Before the bootout there was no serve and OpenCode to stop.", saved);
      if (out.status !== 0 || seconds >= 90) fail("The bootout did not end the runner inside launchd's 90 s.", saved);
      if (after.length > 0) fail("A runner or OpenCode process is left after the bootout.", saved);
      return saved;
    },
  },
];
