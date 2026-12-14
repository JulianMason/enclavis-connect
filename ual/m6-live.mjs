// One real run, on a disposable offline Mac only. No build, delegation, system lifecycle or profile reuse.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeStart, disposableHome as home, isolated, prepare, refusal, steps } from "./journeys/browser-recovery-live.mjs";
import { fail, freePort, repo, scratch } from "./lib/scratch.mjs";
import { authentication, desktop, registration } from "./lib/m6-steps.mjs";

const mode = process.argv[2];
const binary = join(repo, "artifacts/connectd-macos-arm64");
const desktopPath = join(home, "enclavis-connect-desktop");
const verified = (path, hash) => /^[a-f0-9]{64}$/.test(hash) && realpathSync(path) === path && lstatSync(path).isFile() &&
  createHash("sha256").update(readFileSync(path)).digest("hex") === hash;
const conductor = process.env.UAL_M6_CONDUCTOR_SHA256;
const manifest = process.env.UAL_M6_MANIFEST_SHA256;
const runtimeMatches = dir => verified(join(dir, "conductor-runtime.cjs"), conductor) && verified(join(dir, "conductor-runtime-manifest.json"), manifest);
const idle = () => spawnSync("/usr/bin/pgrep", ["-f", "(^|/)(Google Chrome( Helper[^/]*)?|browse|opencode-browse|connectd|enclavis-connect-desktop|enclavis-connect)( |$)"], { stdio: "ignore", timeout: 3000 }).status === 1;

// Bind one origin across restarts so a new port cannot masquerade as revocation.
const bind = async (ctx, build) => {
  const port = await freePort();
  const socket = join(ctx.data, "connectd.sock");
  ctx.origin = `http://127.0.0.1:${port}`;
  const launch = {
    browser_port: port, commit: build.source_commit, control_socket: socket,
    executable_digest: build.executable_digest, executable_sha256: process.env.UAL_M6_DAEMON_SHA256,
    public_entrypoints: [{ kind: "http", value: ctx.origin }, { kind: "product_control", value: socket }],
    repo_path: repo, schema: "EnclavisRuntimeLaunchConfigV1",
  };
  // Keys above and in each entrypoint are in canonical order.
  const digest = createHash("sha256").update(JSON.stringify(launch)).digest("hex");
  ctx.env.ENCLAVIS_CONNECT_RUNTIME_BINDING = join(ctx.dir, "binding.json");
  writeFileSync(ctx.env.ENCLAVIS_CONNECT_RUNTIME_BINDING, JSON.stringify({ ...launch, schema: "EnclavisRuntimeBindingV1", launch_config_digest: digest }), { flag: "wx" });
  const start = ctx.start;
  const identities = [];
  ctx.start = async () => {
    ctx.guard();
    if (!verified(ctx.env.ENCLAVIS_CONNECT_SIDECAR, launch.executable_sha256) || !runtimeMatches(join(ctx.data, "runtime"))) fail("Package changed.");
    await start();
    const result = await ctx.type(`exec "$CONNECT" control product.status query '{}'`, { timeoutMs: 15_000 });
    if (result.code) fail("Scratch did not identify itself.");
    const { browser, runtimeIdentity: runtime } = JSON.parse(result.out);
    if (browser.origin !== ctx.origin || runtime.status !== "verified" || runtime.identity.commit !== launch.commit ||
        runtime.identity.executable_digest !== launch.executable_digest || runtime.identity.launch_config_digest !== digest ||
        runtime.identity.process_identity.value !== String(ctx.daemonPid)) fail("Wrong scratch runtime.");
    identities.push({ commit: launch.commit, digest, pid: ctx.daemonPid });
    ctx.save("identity.json", JSON.stringify(identities));
  };
};

async function main() {
  if (process.argv.length !== 3 || !["auth", "recovery", "desktop", "refusal"].includes(mode)) fail("Choose one M6 journey.");
  isolated();
  // Chrome and the signed app can use macOS facilities outside HOME. Require
  // a freshly provisioned account; do not inspect any keychain to infer this.
  if (process.env.UAL_M6_ACCOUNT !== "fresh-disposable-no-owner-data") fail("A scratch HOME alone cannot isolate macOS account state.");
  if (mode === "refusal" && (!process.stdin.isTTY || process.env.UAL_M6_EXTENSION !== "offline-disposable-browse-only")) fail("Need an operator and the offline Browse extension.");
  if (process.version !== `v${JSON.parse(readFileSync(join(repo, "sources/runtime-pins.json"))).node.version}` ||
      !repo.startsWith(`${home}/`) || realpathSync(home) !== home || lstatSync(home).uid !== process.getuid() ||
      Object.keys(process.env).some(key => !["HOME", "PATH", "LANG", "TMPDIR", "UAL_M6", "UAL_M6_ACCOUNT", "UAL_M6_DAEMON_SHA256", "UAL_M6_CONDUCTOR_SHA256", "UAL_M6_MANIFEST_SHA256", "UAL_M6_NATIVE", "UAL_M6_DESKTOP_SHA256", "UAL_BROWSE", "UAL_M6_EXTENSION"].includes(key)) ||
      !idle() || !verified(binary, process.env.UAL_M6_DAEMON_SHA256) || !runtimeMatches(join(repo, "artifacts")) ||
      spawnSync("/usr/bin/codesign", ["--verify", "--strict", binary], { stdio: "ignore", timeout: 10_000 }).status !== 0) fail("Unsafe M6 host, environment or package.");
  const build = JSON.parse(readFileSync(join(repo, "artifacts/runtime-build-identity.json")));
  if (build.schema !== "EnclavisBuildIdentityV1" || !/^[a-f0-9]{40}$/.test(build.source_commit) || !/^[a-f0-9]{64}$/.test(build.executable_digest)) fail("Incomplete package identity.");
  if (mode === "desktop" && (process.env.UAL_M6_NATIVE !== "signed-disposable-seat" || !process.stdin.isTTY ||
      !verified(desktopPath, process.env.UAL_M6_DESKTOP_SHA256) ||
      spawnSync("/usr/bin/codesign", ["--verify", "--strict", desktopPath], { stdio: "ignore", timeout: 10_000 }).status !== 0)) fail("Need the matching signed desktop executable and an operator.");
  process.umask(0o077);
  process.env.PATH = "/usr/bin:/bin";
  const dir = process.env.UAL_M6_RUN = mkdtempSync(`${home}/m6-`);
  let ctx;
  try { ctx = await scratch(dir, { delegate: false, browserOnly: true }); }
  catch (error) {
    // No child starts during browser-only provisioning. Remove the incomplete private copy.
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  const state = {};
  const evidence = [];
  let stage = "preflight";
  let complete = false;
  let interrupted = false;
  const interrupt = () => { interrupted = true; };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  const guard = () => {
    if (interrupted) fail("Interrupted M6 run.");
    isolated();
    ctx.checkIsolation();
  };
  const spawn = ctx.spawn;
  ctx.guard = guard;
  ctx.spawn = (...args) => { guard(); return spawn(...args); };
  const type = ctx.type;
  ctx.type = (...args) => { guard(); return type(...args); };
  console.log(`Private evidence: ${ctx.evidence}`);
  try {
    if (mode === "recovery" || mode === "refusal") await beforeStart(ctx, state);
    else await prepare(ctx);
    ctx.observeBrowse = mode === "refusal";
    await bind(ctx, build);
    if (mode === "desktop") {
      // lib.rs only starts and watches lifecycle when connectd is beside this executable.
      state.executable = join(ctx.bin, "enclavis-connect-desktop");
      copyFileSync(desktopPath, state.executable);
      if (existsSync(join(ctx.bin, "connectd")) || !verified(state.executable, process.env.UAL_M6_DESKTOP_SHA256)) fail("Unexpected desktop payload.");
      delete ctx.env.ENCLAVIS_CONNECT_HEADLESS;
      ctx.env.ENCLAVIS_CONNECT_WINDOW_PATH = state.executable;
    }
    guard();
    stage = "scratch start";
    await ctx.start();
    const route = mode === "recovery" ? [...steps, registration] : [mode === "auth" ? authentication : mode === "refusal" ? refusal : desktop];
    for (const step of route) {
      guard();
      stage = step.user;
      console.log(stage);
      const files = [await step.run(ctx, state)].flat();
      evidence.push({ user: stage, expected: step.see, files: files.map(path => {
        if (!realpathSync(path).startsWith(`${ctx.evidence}/`)) fail("Evidence escaped scratch.");
        return { file: path.slice(ctx.evidence.length + 1), sha256: createHash("sha256").update(readFileSync(path)).digest("hex") };
      }) });
    }
    guard();
    complete = true;
  } finally {
    let cleaned = false;
    // Teardown can still issue the scratch-only Browser removal after an interrupt.
    ctx.type = (...args) => { ctx.checkIsolation(); return type(...args); };
    try {
      await ctx.stop();
      for (let count = 0; count < 20 && !cleaned; count++) {
        cleaned = idle();
        if (!cleaned) await new Promise(resolve => setTimeout(resolve, 250));
      }
    }
    finally {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
      const pass = complete && cleaned && !interrupted && Number.isSafeInteger(ctx.chromePid) && ctx.stoppedPids.length === (mode === "recovery" ? 5 : 2);
      const identity = join(ctx.evidence, "identity.json");
      ctx.save("report.json", JSON.stringify({ mode, pass, cleaned, stage, chromePid: ctx.chromePid, stoppedPids: ctx.stoppedPids, daemon: process.env.UAL_M6_DAEMON_SHA256, conductor, manifest, desktop: mode === "desktop" ? process.env.UAL_M6_DESKTOP_SHA256 : undefined, browse: state.sha, identitySha256: existsSync(identity) ? createHash("sha256").update(readFileSync(identity)).digest("hex") : undefined, evidence }, null, 2));
      if (!pass) { console.error(`Failed at ${stage}; cleanup verified: ${cleaned}`); process.exitCode = 1; }
    }
  }
}

// Never print navigation URLs, CLI output, session data or protocol errors.
main().catch(() => { console.error("M6 refused or incomplete. Check the selected route and isolated prerequisites."); process.exitCode = 1; });
