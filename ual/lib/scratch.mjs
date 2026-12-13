// A scratch Connect for one journey: its own HOME, data, ports and PATH, never the person's own.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { copyFileSync, chmodSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { journeyModel, useDelegation } from "./delegation.mjs";

export const repo = realpathSync(join(dirname(new URL(import.meta.url).pathname), "..", ".."));
const artifacts = join(repo, "artifacts");
const sidecarBuild = join(artifacts, "connectd-macos-arm64");
const reserved = new Set([4180, 4193, 4792, 8741, 8795, 8798, 9334, 11434, 47990, 55432, 55440, 54838, 47411, 47412]);

export const freePort = () => new Promise((resolve, reject) => {
  const server = createServer();
  server.listen(0, "127.0.0.1", () => {
    const { port } = server.address();
    server.close(() => (reserved.has(port) ? freePort().then(resolve, reject) : resolve(port)));
  });
  server.on("error", reject);
});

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

export const scratch = async (dir) => {
  const home = join(dir, "home"); const data = join(dir, "data"); const bin = join(dir, "bin");
  const runtime = join(data, "runtime"); const evidence = join(dir, "evidence"); const work = join(home, "work");
  if (join(data, "connectd.sock").length > 103) throw new Error(`The run folder path is too long for Connect's socket. Pass a shorter one with --dir.`);
  for (const path of [home, runtime, bin, evidence, work, join(dir, "tmp")]) mkdirSync(path, { recursive: true, mode: 0o700 });
  // The work folder is its own git project, so a harness that looks for project files in the
  // folders above stops here and never reads the person's own home folder.
  execFileSync("/usr/bin/git", ["init", "-q"], { cwd: work, env: { HOME: home, PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1" }, stdio: "ignore" });
  // OpenCode 2 starts a shared background service for a command such as `opencode session list`, on the
  // fixed port the person's own OpenCode service holds. With it off, each OpenCode command runs a private server.
  mkdirSync(join(home, ".config/opencode"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, ".config/opencode/service.json"), "{ \"disabled\": true }\n");
  const sidecar = join(runtime, "connectd");
  copyFileSync(sidecarBuild, sidecar); chmodSync(sidecar, 0o755);
  for (const name of ["conductor-runtime.cjs", "conductor-runtime-manifest.json"]) copyFileSync(join(artifacts, name), join(runtime, name));
  const extension = join(runtime, "pi-connect-extension.mjs");
  copyFileSync(join(repo, "packages/connect/src/runtime/pi-connect-extension.mjs"), extension);
  writeFileSync(join(bin, "enclavis-connect"), shim(sidecar, "owner"), { mode: 0o755 });
  writeFileSync(join(bin, "connect"), shim(sidecar, "cli"), { mode: 0o755 });
  for (const [name, path] of Object.entries(harnesses())) if (path) symlinkSync(path, join(bin, name));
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
    ENCLAVIS_CONNECT_SCRATCH_KEYCHAIN: "mock",
    // A run may name its own keychain service, so Connect keeps the run's sign ins apart from any other.
    ...process.env.ENCLAVIS_CONNECT_KEYCHAIN_SERVICE ? { ENCLAVIS_CONNECT_KEYCHAIN_SERVICE: process.env.ENCLAVIS_CONNECT_KEYCHAIN_SERVICE } : {},
    ENCLAVIS_CONNECT_HARNESS_PORT: String(await freePort()), ENCLAVIS_CONNECT_API_PORT: String(await freePort()),
  };
  let daemon;
  let count = 0;
  const started = []; const endings = [];
  const ctx = {
    dir, home, data, work, bin, evidence, env,
    /** Writes one evidence file and returns its path. */
    save: (name, text) => { const path = join(evidence, name); writeFileSync(path, text); return path; },
    /** A command line exactly as the person types it, in their scratch shell. */
    // Async, so loopback stand ins in this process can answer while the line runs.
    type: (line, { cwd = work, input, timeoutMs = 180_000, env: extra = {} } = {}) => new Promise((resolve) => {
      const child = spawn("/bin/sh", ["-c", line], { cwd, env: { ...env, ...extra }, stdio: ["pipe", "pipe", "pipe"] });
      let out = ""; let err = "";
      child.stdout.on("data", (chunk) => { out += chunk; });
      child.stderr.on("data", (chunk) => { err += chunk; });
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
      const out = log ? openSync(log, "a") : "ignore";
      const child = spawn(command, args, { cwd, env, stdio: ["ignore", out, out] });
      started.push(child); return child;
    },
    start: async () => {
      const log = join(dir, "daemon.log");
      const from = existsSync(log) ? readFileSync(log, "utf8").length : 0;
      daemon = spawn(sidecar, [], { cwd: work, env, stdio: ["ignore", openSync(log, "a"), openSync(log, "a")] });
      for (let i = 0; i < 120; i += 1) {
        if (readFileSync(log, "utf8").slice(from).includes("connectd ready")) return log;
        if (daemon.exitCode !== null) throw new Error(`Connect stopped while starting. See ${log}`);
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      throw new Error(`Connect did not start in 30 seconds. See ${log}`);
    },
    /** Stops Connect alone, the way an update does before the new Connect starts. */
    stopConnect: async () => {
      if (!daemon || daemon.exitCode !== null || daemon.signalCode !== null) return;
      const exited = new Promise((resolve) => daemon.once("exit", resolve));
      daemon.kill("SIGTERM"); await exited;
    },
    /** Something the journey set up that the runner ends when the journey ends. */
    onStop: (end) => { endings.push(end); },
    stop: async () => {
      for (const end of endings.reverse()) await end();
      for (const child of [...started.reverse(), daemon]) {
        if (!child || child.exitCode !== null || child.signalCode !== null) continue;
        child.kill("SIGTERM");
        const ended = await Promise.race([new Promise((resolve) => child.once("exit", () => resolve(true))), new Promise((resolve) => setTimeout(() => resolve(false), 10_000))]);
        if (!ended) child.kill("SIGKILL");
      }
    },
  };
  // With a delegation from the installed Connect, the harnesses here may use the owner's models through it.
  if (process.env.UAL_DELEGATION_FILE) ctx.delegatedModels = await useDelegation(ctx);
  if (ctx.delegatedModels && !ctx.delegatedModels.includes(`${journeyModel.provider}/${journeyModel.id}`)) throw new Error(`The delegation does not reach ${journeyModel.id}. Name one it reaches in UAL_DELEGATION_MODEL.`);
  return ctx;
};
