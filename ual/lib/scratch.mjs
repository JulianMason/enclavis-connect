// A scratch Connect for one journey: its own HOME, data, ports and PATH, never the person's own.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { closeSync, copyFileSync, chmodSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { dirname, join } from "node:path";
import { journeyModel, useDelegation } from "./delegation.mjs";

export const repo = realpathSync(join(dirname(new URL(import.meta.url).pathname), "..", ".."));
const artifacts = join(repo, "artifacts");
const sidecarBuild = join(artifacts, "connectd-macos-arm64");
const reserved = new Set([3874, 4180, 4193, 4792, 8741, 8795, 8798, 9334, 11434, 47990, 49374, 55432, 55440, 54838, 47411, 47412, 56571]);

export const freePort = () => new Promise((resolve, reject) => {
  const server = createServer();
  server.listen(0, "127.0.0.1", () => {
    const { port } = server.address();
    server.close(() => (reserved.has(port) ? freePort().then(resolve, reject) : resolve(port)));
  });
  server.on("error", reject);
});

// Setting a port alone preserves disabled:true on OpenCode 2.5.1.
export async function privateOpenCode(ctx) {
  ctx.checkIsolation();
  const file = join(ctx.home, ".config/opencode/service.json");
  const check = expected => {
    if (realpathSync(file) !== file || !lstatSync(file).isFile() || !isDeepStrictEqual(JSON.parse(readFileSync(file, "utf8")), expected)) fail("Unexpected scratch OpenCode service configuration.");
  };
  check({ disabled: true });
  const port = await freePort();
  const selected = await ctx.check("service-port", `opencode service set port ${port}`);
  check({ disabled: true, port });
  const enabled = await ctx.check("service-enabled", "opencode service set disabled false");
  check({ disabled: false, port });
  ctx.onStop(async () => {
    let stage = "opencode-config";
    try {
      ctx.checkIsolation();
      if (realpathSync(file) !== file || !lstatSync(file).isFile()) fail("Unexpected scratch OpenCode service configuration.");
      const config = JSON.parse(readFileSync(file, "utf8"));
      if (!config || typeof config !== "object" || Array.isArray(config)) fail("Unexpected scratch OpenCode service configuration.");
      const { password, ...rest } = config;
      if ((Object.hasOwn(config, "password") && (typeof password !== "string" || password === "")) || !isDeepStrictEqual(rest, { disabled: false, port })) fail("Unexpected scratch OpenCode service configuration.");
      const darwin = process.platform === "darwin";
      const bad = () => fail("Scratch OpenCode service could not be verified.");
      const lsof = args => {
        const r = spawnSync("/usr/sbin/lsof", args, { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "pipe"] });
        if (r.error || r.signal || r.stderr !== "") bad();
        return r;
      };
      const listeners = () => {
        const r = lsof(["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpc"]);
        if (r.status === 1 && r.stdout === "") return [];
        if (r.status !== 0) bad();
        const procs = [];
        for (const line of r.stdout.split("\n").filter(Boolean)) {
          if (line[0] === "p") { if (!/^p[1-9]\d*$/.test(line)) bad(); procs.push({ pid: Number(line.slice(1)) }); }
          else if (line[0] === "c" && procs.length && procs.at(-1).command === undefined) procs.at(-1).command = line.slice(1);
          else if (line[0] !== "f") bad();
        }
        return procs;
      };
      let pid;
      if (darwin) {
        stage = "opencode-listener";
        const procs = listeners();
        if (procs.length === 0) {
          stage = "opencode-database";
          const db = join(ctx.home, ".local/share/opencode/opencode.db");
          if (realpathSync(db) !== db || !lstatSync(db).isFile()) bad();
          const held = lsof(["-nP", "-Fpc", "--", db]);
          // Connect's own OpenCode server shares this database until Connect stops after these endings. It records its pid.
          const served = join(ctx.data, "opencode-serve.json");
          const own = existsSync(served) ? `p${JSON.parse(readFileSync(served, "utf8")).pid}` : undefined;
          const holders = held.stdout.split("\n").filter(line => line[0] === "p" || line[0] === "c");
          if ((held.status !== 1 || held.stdout !== "") && (held.status !== 0 || !isDeepStrictEqual(holders, [own, "copencode"]))) bad();
          ctx.save("opencode-database-holder.txt", held.status === 0 ? `accepted Connect's own OpenCode server pid ${own.slice(1)} as the one holder\n` : "no holder\n");
          stage = "opencode-listener";
          if (listeners().length !== 0) bad();
          return;
        }
        if (procs.length !== 1 || !(procs[0].pid > 1) || procs[0].command !== "opencode") bad();
        pid = procs[0].pid;
        stage = "opencode-database";
        const db = join(ctx.home, ".local/share/opencode/opencode.db");
        if (realpathSync(db) !== db) bad();
        const r = lsof(["-nP", "-p", String(pid), "-Fn"]);
        const lines = r.stdout.split("\n");
        if (r.status !== 0 || lines.some(l => l[0] === "p" && l !== `p${pid}`) || !lines.includes(`p${pid}`) || !lines.includes(`n${db}`)) bad();
      }
      stage = "opencode-stop";
      if ((await ctx.type("opencode service stop", { timeoutMs: 30_000 })).code !== 0) fail("Scratch OpenCode service did not stop cleanly.");
      if (darwin) {
        stage = "opencode-exit";
        for (let i = 0; ; i += 1) {
          let alive = true;
          try { process.kill(pid, 0); } catch (error) { if (error?.code !== "ESRCH") bad(); alive = false; }
          if (!alive && listeners().length === 0) break;
          if (i >= 40) fail("Scratch OpenCode service did not exit.");
          await new Promise(resolve => setTimeout(resolve, 250));
        }
      }
    } catch (error) { if (error && typeof error === "object") error.stage = stage; throw error; }
  });
  return [selected.path, enabled.path];
}

const which = (name, override) => {
  if (override) return override;
  const found = spawnSync("/usr/bin/which", [name], { encoding: "utf8" }).stdout.trim();
  return found ? realpathSync(found) : undefined;
};

/** The harness programs the journeys drive. Each can be named with UAL_OPENCODE, UAL_PI or UAL_CODEX. */
export const harnesses = () => ({ opencode: which("opencode", process.env.UAL_OPENCODE), pi: which("pi", process.env.UAL_PI), codex: which("codex", process.env.UAL_CODEX) });

/** Builds the packaged daemon once, unless this checkout already has one. */
export const ensureSidecar = (log) => {
  if (existsSync(sidecarBuild) && existsSync(join(artifacts, "conductor-runtime-manifest.json"))) return;
  const out = openSync(log, "a");
  execFileSync("pnpm", ["run", "package:daemon"], { cwd: repo, stdio: ["ignore", out, out] });
};

/** Ends a step as failed, naming the evidence that shows why. */
export const fail = (message, ...evidence) => { const error = new Error(message); error.evidence = evidence.flat(); throw error; };

const shim =(target, mode) => `#!/bin/sh\nexec "${target}" ${mode} "$@"\n`;

const requirePrivateDirectory = path => {
  const info = lstatSync(path);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) || realpathSync(path) !== path)
    fail("A delegated run needs a private, canonical scratch directory.");
};

export const scratch = async (dir, { delegate = true, browserOnly = false, onboarding = false } = {}) => {
  if (onboarding && (delegate || browserOnly)) fail("Onboarding requires its own scratch environment.");
  if (onboarding) requirePrivateDirectory(dir);
  if (browserOnly && delegate) fail("A browser-only run cannot use delegation.");
  if (browserOnly) requirePrivateDirectory(dir);
  const delegated = delegate && Boolean(process.env.UAL_DELEGATION_FILE);
  if (delegated) {
    requirePrivateDirectory(dirname(dir));
    mkdirSync(dir, { mode: 0o700 }); // Never reuse a previous run's data or follow a symlink.
  }
  const home = join(dir, "home"); const data = join(dir, "data"); const bin = join(dir, "bin");
  const runtime = join(data, "runtime"); const evidence = join(dir, "evidence"); const work = join(home, "work");
  if (join(data, "connectd.sock").length > 103) throw new Error(`The run folder path is too long for Connect's socket. Pass a shorter one with --dir.`);
  for (const path of [home, runtime, bin, evidence, work, join(dir, "tmp")]) mkdirSync(path, { recursive: true, mode: 0o700 });
  // The work folder is its own git project, so a harness that looks for project files in the
  // folders above stops here and never reads the person's own home folder.
  if (!browserOnly) execFileSync("/usr/bin/git", ["init", "-q"], { cwd: work, env: { HOME: home, PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1" }, stdio: "ignore" });
  // OpenCode 2 starts a shared background service for a command such as `opencode session list`, on the
  // fixed port the person's own OpenCode service holds. With it off, each OpenCode command runs a private server.
  if (!browserOnly && !onboarding) {
    mkdirSync(join(home, ".config/opencode"), { recursive: true, mode: 0o700 });
    // A delegated run's folder is always new, so refuse to follow or reuse anything already there.
    writeFileSync(join(home, ".config/opencode/service.json"), '{ "disabled": true }\n', { mode: 0o600, flag: "wx" });
  }
  const sidecar = join(runtime, "connectd");
  copyFileSync(sidecarBuild, sidecar); chmodSync(sidecar, 0o755);
  const pinned = process.env.UAL_SIDECAR_SHA256;
  if (pinned !== undefined && createHash("sha256").update(readFileSync(sidecar)).digest("hex") !== pinned)
    fail("The scratch daemon does not match the approved package.");
  for (const name of ["conductor-runtime.cjs", "conductor-runtime-manifest.json"]) copyFileSync(join(artifacts, name), join(runtime, name));
  const extension = join(runtime, "pi-connect-extension.mjs");
  copyFileSync(join(repo, "packages/connect/src/runtime/pi-connect-extension.mjs"), extension);
  writeFileSync(join(bin, "enclavis-connect"), shim(sidecar, "owner"), { mode: 0o755 });
  writeFileSync(join(bin, "connect"), shim(sidecar, "cli"), { mode: 0o755 });
  if (!browserOnly) for (const [name, path] of Object.entries(harnesses())) if (path) symlinkSync(path, join(bin, name));
  const env = {
    HOME: home, TMPDIR: join(dir, "tmp"), LANG: "en_US.UTF-8",
    XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local/share"),
    XDG_STATE_HOME: join(home, ".local/state"), XDG_CACHE_HOME: join(home, ".cache"),
    PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`,
    OPENCODE_DISABLE_AUTOUPDATE: "1", PI_OFFLINE: "1",
    // OpenCode never loads skills or CLAUDE.md from any .claude or .agents folder, the person's own included.
    OPENCODE_DISABLE_CLAUDE_CODE: "1", OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
    ENCLAVIS_CONNECT_HEADLESS: "on", ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_SIDECAR: sidecar,
    ENCLAVIS_CONNECT_PI_EXTENSION: extension, ENCLAVIS_CONNECT_TEST_AGENT_PATH: "1",
    ENCLAVIS_CONNECT_SCRATCH_PRICE_FEED: "off",
    // A scratch Chrome seals its logins with the mock keychain's password, never a real keychain item.
    ...browserOnly || onboarding ? {} : { ENCLAVIS_CONNECT_SCRATCH_KEYCHAIN: "mock" },
    // A run may name its own keychain service, so Connect keeps the run's sign ins apart from any other.
    ...process.env.ENCLAVIS_CONNECT_KEYCHAIN_SERVICE ? { ENCLAVIS_CONNECT_KEYCHAIN_SERVICE: process.env.ENCLAVIS_CONNECT_KEYCHAIN_SERVICE } : {},
    ENCLAVIS_CONNECT_HARNESS_PORT: String(await freePort()), ENCLAVIS_CONNECT_API_PORT: String(await freePort()),
  };
  const checkIsolation = () => {
    if (browserOnly) {
      for (const path of [dir, home, data, work, runtime, bin, evidence, join(dir, "tmp")]) requirePrivateDirectory(path);
      if (env.HOME !== home || env.ENCLAVIS_CONNECT_DATA_DIR !== data || env.ENCLAVIS_CONNECT_SIDECAR !== sidecar ||
          env.ENCLAVIS_CONNECT_SOCKET || env.ENCLAVIS_CONNECT_SCRATCH_KEYCHAIN || env.ENCLAVIS_CONNECT_KEYCHAIN_SERVICE ||
          (env.ENCLAVIS_CONNECT_HEADLESS !== "on" && env.ENCLAVIS_CONNECT_WINDOW_PATH !== join(bin, "enclavis-connect-desktop"))) fail("Unsafe browser scratch environment.");
      return;
    }
    if (!delegated) return;
    for (const path of [dir, home, data, work, runtime, bin, evidence, join(dir, "tmp")]) requirePrivateDirectory(path);
    if (env.HOME !== home || env.ENCLAVIS_CONNECT_HEADLESS !== "on" || env.ENCLAVIS_CONNECT_DATA_DIR !== data ||
        env.ENCLAVIS_CONNECT_SIDECAR !== sidecar || env.ENCLAVIS_CONNECT_SCRATCH_KEYCHAIN !== "mock" ||
        (env.ENCLAVIS_CONNECT_KEYCHAIN_SERVICE && !/^phoneual\.[a-f0-9]{32}$/.test(env.ENCLAVIS_CONNECT_KEYCHAIN_SERVICE)) ||
        Object.keys(env).some(key => /^ENCLAVIS_CONNECT_.*(SOCKET|DATABASE|CREDENTIAL_KEY)/.test(key)))
      fail("Unsafe delegated scratch environment.");
  };
  let daemon;
  // Only the guarded M6 launcher can request this observation. It enables no journey.
  const mode = process.argv[2];
  const observeDelivery = browserOnly && process.argv[1] === join(repo, "ual/m6-live.mjs") && process.argv.length === 3 &&
    (mode === "revoke-phone" || mode === "revoke-removal") && dir === process.env.UAL_M6_RUN;
  const refusal = mode === "revoke-phone" ? "phone_off" : "unavailable";
  const deliveries = [];
  let consumed = false;
  const stopChild = async child => {
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) fail("Scratch child was not running at shutdown.");
    const log = join(dir, "daemon.log");
    let from;
    // Missing evidence fails the run, but must not prevent us stopping the child.
    if (child === daemon) try { from = lstatSync(log).size; } catch { /* checked after exit */ }
    // Drain this daemon's private IPC before accepting its final count.
    const ended = new Promise(resolve => child.once(observeDelivery && child === daemon ? "close" : "exit", resolve));
    let forced = false;
    const force = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        forced = true;
        child.kill("SIGKILL");
      }
    }, 10_000);
    let limit;
    let stage = "signal";
    try {
      if (!child.kill("SIGTERM")) fail("Scratch child did not receive SIGTERM.");
      stage = "exit-wait";
      await Promise.race([ended, new Promise((_, reject) => { limit = setTimeout(() => reject(new Error("Scratch child did not exit.")), 13_000); })]);
      stage = forced ? "forced-kill" : "exit-status";
      if (forced || (child.exitCode !== 0 && child.exitCode !== 143 && child.signalCode !== "SIGTERM")) fail("Scratch child did not stop cleanly.");
      if (child === daemon) {
        stage = "daemon-exit-code";
        if (child.exitCode !== 0) fail("No clean stop from scratch Connect.");
        stage = "daemon-log-offset";
        if (from === undefined) fail("No clean stop from scratch Connect.");
        stage = "daemon-log-line";
        if (!readFileSync(log).subarray(from).includes("connectd stopped signal=SIGTERM")) fail("No clean stop from scratch Connect.");
        stage = "daemon-socket";
        if (lstatSync(join(data, "connectd.sock"), { throwIfNoEntry: false })) fail("No clean stop from scratch Connect.");
        ctx.stoppedPids.push(child.pid);
      }
    } catch (error) {
      if (error && typeof error === "object") error.stage = stage;
      throw error;
    } finally { clearTimeout(force); clearTimeout(limit); }
  };
  let count = 0;
  const started = []; const endings = [];
  const ctx = {
    dir, home, data, work, bin, evidence, env, checkIsolation,
    stoppedPids: [],
    get stopped() { return [...started, daemon].every(child => !child || child.exitCode !== null || child.signalCode !== null); },
    get daemonPid() { return daemon?.pid; },
    // Consume once, after both clean stops, against the independent read-only ledger witness.
    verifyDesktopDelivery: witness => {
      if (!observeDelivery || consumed) fail("Desktop delivery evidence unavailable.");
      consumed = true;
      ctx.guard();
      const binding = witness?.binding;
      if (!ctx.stopped || typeof binding !== "string" || witness.mode !== mode ||
          witness.ledger !== "permission_denied" || witness.rememberedSettingUnchanged !== true || witness.sameDenialAfterRestart !== true ||
          deliveries.length !== 2 || deliveries[0].pid === deliveries[1].pid || !isDeepStrictEqual(ctx.stoppedPids, deliveries.map(d => d.pid)) ||
          deliveries[0].receipt !== binding || deliveries[1].receipt !== true) fail("Missing, ambiguous or repeated desktop delivery. Do not retry.");
      return { binding, refusal, desktopDeliveries: 1, deliveriesAfterRestart: 0 };
    },
    /** Writes one evidence file and returns its path. */
    save: (name, text) => { const path = join(evidence, name); writeFileSync(path, text); return path; },
    /** A command line exactly as the person types it, in their scratch shell. */
    // Async, so loopback stand ins in this process can answer while the line runs.
    type: (line, { cwd = work, input, timeoutMs = 180_000, env: extra = {} } = {}) => new Promise((resolve) => {
      if (onboarding) ctx.guard();
      const child = spawn("/bin/sh", ["-c", line], { cwd, env: { ...env, ...extra }, stdio: ["pipe", "pipe", "pipe"] });
      let out = ""; let err = "";
      child.stdout.on("data", (chunk) => { out += chunk; });
      child.stderr.on("data", (chunk) => { err += chunk; });
      if (browserOnly || onboarding) child.once("error", () => resolve({ line, code: -1, out: "", err: "Scratch command failed." }));
      const timer = setTimeout(() => { err += `\n[stopped after ${timeoutMs / 1000} seconds]`; child.kill("SIGKILL"); }, timeoutMs);
      child.on("close", (code) => { clearTimeout(timer); resolve({ line, code: code ?? -1, out, err }); });
      child.stdin.end(input ?? "");
    }),
    /** Types a line, keeps what the screen showed, and fails unless every wanted text shows. */
    check: async (name, line, wants = [], options = {}) => {
      const result = await ctx.type(line, options);
      count += 1;
      const path = ctx.save(`${String(count).padStart(2, "0")}-${name}.txt`, `$ ${line}\nexit ${result.code}\n--- stdout\n${result.out}\n--- stderr\n${result.err}`);
      const text = result.out + result.err;
      const code = options.code ?? 0;
      if (code !== "any" && result.code !== code) fail(`"${line}" ended with exit ${result.code}, not ${code}.`, path);
      for (const want of [wants].flat()) if (!(want instanceof RegExp ? want.test(text) : text.includes(want))) fail(`"${line}" did not show: ${want}`, path);
      return { ...result, path };
    },
    /** The headless owner's two typed lines for one change: prepare it, then commit it with --confirm. */
    change: async (name, action, input, { timeoutMs } = {}) => {
      const prepared = await ctx.check(`${name}-prepare`, `enclavis-connect control ${action} prepare '${JSON.stringify(input)}'`, "\"planDigest\"");
      const plan = JSON.parse(prepared.out);
      const committed = await ctx.check(`${name}-commit`, `enclavis-connect control ${action} commit '${JSON.stringify({ planId: plan.planId, planDigest: plan.planDigest, decision: "approve" })}' --confirm`, [], { timeoutMs, code: "any" });
      return { ...committed, result: JSON.parse(committed.out || "{}"), paths: [prepared.path, committed.path] };
    },
    /** A long running program the journey starts and the runner stops. */
    spawn: (command, args, { cwd = work, log } = {}) => {
      if (onboarding) ctx.guard();
      const out = log && !browserOnly && !onboarding ? openSync(log, "a") : "ignore";
      const child = spawn(command, args, { cwd, env, stdio: ["ignore", out, out] });
      if (browserOnly || onboarding) child.once("error", () => { child.failed = true; });
      started.push(child); return child;
    },
    start: async () => {
      if (onboarding) ctx.guard();
      checkIsolation();
      if (observeDelivery) {
        ctx.guard();
        if (consumed || deliveries.length >= 2 || !isDeepStrictEqual(ctx.stoppedPids, deliveries.map(d => d.pid)) ||
            env.ENCLAVIS_CONNECT_HEADLESS || env.ENCLAVIS_CONNECT_INSTALL_PATH || process.env.UAL_M6_NATIVE !== "signed-disposable-seat" ||
            process.env.UAL_M6_ACCOUNT !== "fresh-disposable-no-owner-data" || !process.stdin.isTTY ||
            env.ENCLAVIS_CONNECT_WINDOW_PATH !== join(bin, "enclavis-connect-desktop") || env.ENCLAVIS_CONNECT_RUNTIME_BINDING !== join(dir, "binding.json")) fail("Invalid desktop observation.");
      }
      const log = join(dir, "daemon.log");
      const from = existsSync(log) ? readFileSync(log, "utf8").length : 0;
      const out = openSync(log, "a");
      try { daemon = spawn(sidecar, [], { cwd: work, env, stdio: observeDelivery ? ["ignore", out, out, "ipc"] : ["ignore", out, out] }); }
      finally { closeSync(out); }
      if (observeDelivery) {
        const observation = { pid: daemon.pid };
        deliveries.push(observation);
        daemon.on("message", message => {
          if (Object.hasOwn(observation, "receipt")) { observation.receipt = false; return; }
          if (observation !== deliveries[0]) {
            observation.receipt = isDeepStrictEqual(message, { schema: "DesktopDeliveryV1", attempts: 0 });
            return;
          }
          const binding = message?.binding;
          observation.receipt = typeof binding === "string" && /^[a-f0-9]{64}$/.test(binding) &&
            isDeepStrictEqual(message, { schema: "DesktopDeliveryV1", attempts: 1, binding, refusal }) ? binding : false;
        });
        daemon.on("error", () => { observation.receipt = false; });
      }
      if (browserOnly || onboarding) daemon.once("error", () => { daemon.failed = true; });
      if (process.platform === "darwin" && process.env.UAL_PHONE_RSS === "1") {
        const child = daemon;
        const samples = [];
        const timer = setInterval(() => {
          if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
          const rssKiB = Number(spawnSync("/bin/ps", ["-p", String(child.pid), "-o", "rss="], { encoding: "utf8", timeout: 500 }).stdout);
          if (rssKiB > 0) samples.push({ at: Date.now(), rssKiB });
        }, 500);
        child.once("exit", () => clearInterval(timer));
        ctx.onStop(() => {
          clearInterval(timer);
          ctx.save(`phone-rss-${child.pid}.json`, JSON.stringify({ exit: child.exitCode, signal: child.signalCode, samples }));
        });
      }
      for (let i = 0; i < 120; i += 1) {
        if (readFileSync(log, "utf8").slice(from).includes("connectd ready")) return log;
        if (daemon.failed || daemon.signalCode !== null || daemon.exitCode !== null) throw new Error(`Connect stopped while starting. See ${log}`);
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      throw new Error(`Connect did not start in 30 seconds. See ${log}`);
    },
    /** Stops Connect alone, the way an update does before the new Connect starts. */
    stopConnect: async ({ crash = false, graceful = false } = {}) => {
      if (browserOnly) return stopChild(daemon);
      if (!daemon || daemon.exitCode !== null || daemon.signalCode !== null) {
        if (crash || graceful) fail("The scratch daemon was not running at the requested interruption.");
        return;
      }
      const log = join(dir, "daemon.log");
      const from = graceful ? readFileSync(log, "utf8").length : 0;
      const exited = new Promise((resolve) => daemon.once("exit", resolve));
      if (!daemon.kill(crash ? "SIGKILL" : "SIGTERM")) fail("The scratch daemon did not receive the requested signal.", log);
      let timer;
      try {
        await Promise.race([exited, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Scratch shutdown exceeded 15 seconds.")), 15_000); })]);
      } finally { clearTimeout(timer); }
      if (crash && daemon.signalCode !== "SIGKILL") fail("The scratch daemon did not exit from the requested interruption.");
      if (graceful && (daemon.exitCode !== 0 || !readFileSync(log, "utf8").slice(from).includes("connectd stopped signal=SIGTERM"))) fail("Connect did not confirm a clean shutdown.", log);
    },
    /** Something the journey set up that the runner ends when the journey ends. */
    onStop: (end) => { endings.push(end); },
    stop: async () => {
      // A failed cleanup must not leave a service, grant or second model router running.
      const errors = []; const stages = [];
      const sub = error => (typeof error?.stage === "string" && /^[a-z-]+$/.test(error.stage) ? error.stage : "unknown");
      for (const [index, end] of endings.splice(0).reverse().entries()) {
        try { await end(); } catch (error) { stages.push(`ending-${index}:${sub(error)}`); errors.push(error); }
      }
      for (const [index, child] of [...started.reverse(), daemon].entries()) {
        if (!browserOnly && (!child || child.exitCode !== null || child.signalCode !== null)) continue;
        try { await stopChild(child); } catch (error) { stages.push(`${child && child === daemon ? "daemon" : `child-${index}`}:${sub(error)}`); errors.push(error); }
      }
      if (errors.length) { const failure = new AggregateError(errors, "Scratch cleanup failed."); failure.stages = stages; throw failure; }
    },
  };
  // With a delegation from the installed Connect, the harnesses here may use the owner's models through it.
  if (delegated) {
    checkIsolation();
    ctx.delegatedModels = await useDelegation(ctx);
  }
  if (ctx.delegatedModels && !ctx.delegatedModels.includes(`${journeyModel.provider}/${journeyModel.id}`)) throw new Error(`The delegation does not reach ${journeyModel.id}. Name one it reaches in UAL_DELEGATION_MODEL.`);
  return ctx;
};
