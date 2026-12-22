// Runner pid hidden: in the cloud computer each operation runs in its own pid namespace, so the pid the
// runner records in server-runtime.json can be one Connect cannot see. Connect must judge the runner by
// its answer on the recorded port, not by that pid. macOS has no pid namespace, so the journey builds
// Connect's view of one: a stand in runner that answers the description path, and a record whose pid is
// a process that has ended. The window stand in holds the seat and asks devices.runner, as the window does.
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pause } from "../lib/phone.mjs";
import { fail, freePort } from "../lib/scratch.mjs";
import { asWindow, takeSeat } from "../lib/window-seat.mjs";

export const title = "Runner pid hidden: Connect judges the runner by its answer, not its pid";
export const needs = [];

const describePath = "/.well-known/t3/environment";
// The stand in: a loopback server on the port it is given. good answers as a runner does; wrong answers 200 with other JSON.
const standIn = `const [port, mode] = process.argv.slice(2);
require("node:http").createServer((request, response) => {
  if (request.url !== ${JSON.stringify(describePath)}) { response.writeHead(404); response.end(); return; }
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify(mode === "good" ? { environmentId: "ual-pid-hidden", serverVersion: "0.0.0-standin", capabilities: {} } : { hello: "not a runner" }));
}).listen(Number(port), "127.0.0.1");
`;

const seen = (pid) => { try { process.kill(pid, 0); return "visible"; } catch (error) { return error.code; } };
/** A pid Connect cannot see: a process that ran and ended, as a runner in another pid namespace looks from here. */
const hiddenPid = () => {
  for (let tries = 0; tries < 5; tries += 1) {
    const { pid } = spawnSync(process.execPath, ["-e", ""]);
    if (seen(pid) === "ESRCH") return pid;
  }
  fail("No ended pid stayed free.");
};
const record = (state, pid, port) => {
  const text = JSON.stringify({ pid, port });
  writeFileSync(state.runtime, text);
  return text;
};
const answers = async (port) => (await fetch(`http://127.0.0.1:${port}${describePath}`).catch(() => undefined))?.status === 200;
const start = async (ctx, state, name, mode) => {
  const port = await freePort();
  const child = ctx.spawn(process.execPath, [state.script, String(port), mode], { log: join(state.folder, `${name}.log`) });
  for (let tries = 0; tries < 40 && !(await answers(port)); tries += 1) await pause(250);
  if (!(await answers(port))) fail(`The ${name} stand in did not answer.`, join(state.folder, `${name}.log`));
  return { child, port };
};
const stop = async (child) => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const ended = new Promise((done) => child.once("exit", done));
  child.kill("SIGTERM"); await ended;
};
/** devices.runner as the window asks it, timed, with the record Connect read kept beside the answer. */
const runnerState = async (ctx, state, name, recorded, notes = "") => {
  const began = Date.now();
  const answer = await asWindow(ctx, state.seat, "devices.runner", "query", {});
  const ms = Date.now() - began;
  let body; try { body = JSON.parse(answer.text); } catch { body = answer.text; }
  const path = ctx.save(`${name}.json`, JSON.stringify({ record: JSON.parse(recorded), notes, status: answer.status, body, ms }, null, 2));
  if (answer.status !== 200 || body?.schema !== "RunnerStateV1") fail("devices.runner did not answer RunnerStateV1.", path);
  return { state: body.state, ms, path };
};

export const beforeStart = async (ctx, state) => {
  state.folder = join(ctx.dir, "runner");
  state.base = join(state.folder, "home");
  mkdirSync(join(state.base, "userdata"), { recursive: true, mode: 0o700 });
  state.runtime = join(state.base, "userdata", "server-runtime.json");
  state.script = join(state.folder, "standin.cjs");
  writeFileSync(state.script, standIn);
  state.command = join(state.folder, "enclavis");
  writeFileSync(state.command, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  state.window = join(ctx.bin, "enclavis-connect-desktop");
  writeFileSync(state.window, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  Object.assign(ctx.env, { ENCLAVIS_CONNECT_RUNNER: JSON.stringify({ command: state.command, baseDir: state.base }), ENCLAVIS_CONNECT_WINDOW_PATH: state.window });
};

export const steps = [
  {
    setup: "A scratch Connect whose runner setting names a scratch runner home. A stand in runner answers its description on a loopback port. The window stand in takes its seat.",
    run: async (ctx, state) => {
      state.seat = await takeSeat(ctx);
      if (state.seat.status !== 200) fail("The stand in did not get the window seat.", ctx.save("seat.txt", `${state.seat.status}\n${state.seat.text ?? ""}`));
      ctx.onStop(() => state.seat?.release?.());
      state.good = await start(ctx, state, "good", "good");
      return ctx.save("setup.txt", `runner setting: ${ctx.env.ENCLAVIS_CONNECT_RUNNER}\nstand in port ${state.good.port}, pid ${state.good.child.pid}\n`);
    },
  },
  {
    user: "The runner answers on its port, but the pid it recorded is one Connect cannot see, as in another pid namespace",
    see: "Computer ready: devices.runner says ready",
    run: async (ctx, state) => {
      const pid = hiddenPid();
      const said = await runnerState(ctx, state, "1-pid-hidden", record(state, pid, state.good.port), `pid ${pid} from here: ${seen(pid)}`);
      if (said.state !== "ready") fail(`devices.runner said ${said.state} for a runner that answers.`, said.path);
      return said.path;
    },
  },
  {
    user: "The runner answers on its port with its real pid recorded",
    see: "devices.runner says ready",
    run: async (ctx, state) => {
      const { pid } = state.good.child;
      const said = await runnerState(ctx, state, "2-pid-real", record(state, pid, state.good.port), `pid ${pid} from here: ${seen(pid)}`);
      if (said.state !== "ready") fail(`devices.runner said ${said.state} for a live runner.`, said.path);
      return said.path;
    },
  },
  {
    user: "The runner stops and leaves its server-runtime.json behind, its port now closed",
    see: "devices.runner says not_ready at once, with no wait for the 5 second describe timeout",
    run: async (ctx, state) => {
      const { pid } = state.good.child;
      await stop(state.good.child);
      const closed = !(await answers(state.good.port));
      const said = await runnerState(ctx, state, "3-port-dead", JSON.stringify({ pid, port: state.good.port }), `pid ${pid} from here: ${seen(pid)}; port closed: ${closed}`);
      if (!closed) fail("The stopped stand in's port still answers.", said.path);
      if (said.state !== "not_ready") fail(`devices.runner said ${said.state} for a dead port.`, said.path);
      if (said.ms >= 2_000) fail(`devices.runner took ${said.ms} ms for a refused port.`, said.path);
      return said.path;
    },
  },
  {
    user: "A live process on the recorded port answers its description path, but not as a runner",
    see: "devices.runner says not_ready",
    run: async (ctx, state) => {
      const wrong = await start(ctx, state, "wrong", "wrong");
      const said = await runnerState(ctx, state, "4-not-a-runner", record(state, wrong.child.pid, wrong.port), `pid ${wrong.child.pid} from here: ${seen(wrong.child.pid)}`);
      await stop(wrong.child);
      if (said.state !== "not_ready") fail(`devices.runner said ${said.state} for a port that is not a runner.`, said.path);
      return said.path;
    },
  },
];
