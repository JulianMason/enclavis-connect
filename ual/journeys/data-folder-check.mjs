import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fail } from "../lib/scratch.mjs";

export const title = "First start claims a new data folder, also when the local folder check is slow, and names why when the check fails";
export const loopbackOnly = true;

const marker = "Enclavis Connect owned data directory v1\n";
const checkFailed = "Connect could not verify that its data directory uses a local filesystem";

// connectd started as launchd starts it, with no arguments, on a data folder that does not exist yet.
// ENCLAVIS_CONNECT_TEST_DF_DELAY_SECONDS runs the real /bin/df after a pause, as on a cold, busy first launch.
const firstStart = async (ctx, name, delay) => {
  const data = join(ctx.dir, name);
  if (existsSync(data)) fail(`The run folder already has ${name}. Use a new run folder.`);
  const log = ctx.save(`${name}.log`, "");
  const out = openSync(log, "a");
  const env = { ...ctx.env, ENCLAVIS_CONNECT_DATA_DIR: data, ...delay ? { ENCLAVIS_CONNECT_TEST_DF_DELAY_SECONDS: String(delay) } : {} };
  const began = Date.now();
  let daemon;
  try { daemon = spawn(ctx.env.ENCLAVIS_CONNECT_SIDECAR, [], { cwd: ctx.work, env, stdio: ["ignore", out, out] }); }
  finally { closeSync(out); }
  const exited = new Promise((resolve) => daemon.once("exit", resolve));
  ctx.onStop(async () => { if (daemon.exitCode === null && daemon.signalCode === null) { daemon.kill("SIGKILL"); await exited; } });
  for (let i = 0; i < 240; i += 1) {
    const text = readFileSync(log, "utf8");
    if (text.includes("connectd ready")) {
      const seconds = (Date.now() - began) / 1000;
      daemon.kill("SIGTERM");
      await exited;
      if (!readFileSync(log, "utf8").includes("connectd stopped signal=SIGTERM")) fail("Connect did not stop cleanly.", log);
      return { ready: true, seconds, data, log };
    }
    if (daemon.exitCode !== null || daemon.signalCode !== null) return { ready: false, seconds: (Date.now() - began) / 1000, data, log, text };
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  fail("Connect neither started nor stopped in 60 seconds.", log);
};

const claimed = (start) => {
  const path = join(start.data, ".connect-owner");
  return existsSync(path) && readFileSync(path, "utf8") === marker;
};

export const steps = [{
  setup: "Stop the scratch Connect, so each first start below has the ports to itself.",
  run: async (ctx) => {
    if (ctx.env.ENCLAVIS_CONNECT_HEADLESS !== "on" || ctx.env.ENCLAVIS_CONNECT_DATA_DIR !== ctx.data || ctx.env.HOME !== ctx.home) fail("Expected isolated Connect.");
    await ctx.stopConnect({ graceful: true });
    return [];
  },
}, {
  user: "Start Connect for the first time on an ordinary Mac.",
  see: "Connect starts and claims its new data folder.",
  run: async (ctx) => {
    const start = await firstStart(ctx, "f-plain");
    if (!start.ready) fail("Connect did not start on a new data folder.", start.log);
    if (!claimed(start)) fail("Connect started but did not claim its new data folder.", start.log);
    return [start.log, ctx.save("f-plain.json", JSON.stringify({ ready: true, claimed: true, seconds: start.seconds }))];
  },
}, {
  user: "Start Connect for the first time while the local folder check takes 3 seconds each time.",
  see: "Connect still starts and claims its new data folder.",
  run: async (ctx) => {
    const start = await firstStart(ctx, "f-slow", 3);
    if (!start.ready) fail(`Connect did not start when the folder check took 3 seconds: ${start.text.split("\n").find((line) => line.includes(checkFailed)) ?? "no reason in the log"}`, start.log);
    if (!claimed(start)) fail("Connect started but did not claim its new data folder.", start.log);
    return [start.log, ctx.save("f-slow.json", JSON.stringify({ ready: true, claimed: true, seconds: start.seconds }))];
  },
}, {
  user: "Start Connect for the first time while the local folder check takes 12 seconds.",
  see: "Connect stays stopped, makes no data folder, and its log says the check took longer than 10 seconds, with no folder path.",
  run: async (ctx) => {
    const start = await firstStart(ctx, "f-stuck", 12);
    if (start.ready) fail("Connect started although the folder check never answered in time.", start.log);
    const line = start.text.split("\n").find((entry) => entry.includes(checkFailed));
    if (line === undefined) fail("The log does not say that the folder check failed.", start.log);
    const reason = line.slice(line.indexOf(checkFailed));
    if (reason !== `${checkFailed}: the check took longer than 10 seconds`) fail(`The log does not name the cause: ${reason}`, start.log);
    if (reason.includes(ctx.dir) || reason.includes(ctx.home)) fail("The reason shows a folder path.", start.log);
    if (existsSync(start.data)) fail("Connect made the data folder although the check failed.", start.log);
    return [start.log, ctx.save("f-stuck.json", JSON.stringify({ ready: false, folderMade: false, seconds: start.seconds, reason }))];
  },
}];
