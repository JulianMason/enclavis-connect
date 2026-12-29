// Runner model door: the Enclavis runner reaches Connect's models through a delegation Connect keeps for it.
// A scratch Connect, with its own HOME and data folder, sets up the stand in runner from runner-install. The
// stand in also writes the env of each command it gets to env.log. Connect writes the pass to
// <data>/model-door/pass and the door's origin to <data>/model-door/origin, and the runner's service install
// gets the origin and the pass file's path, never the pass. The pass is never saved as evidence.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { basename, join } from "node:path";
import { pause } from "../lib/phone.mjs";
import { fail, freePort, harnesses } from "../lib/scratch.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { connectModelAndNotes } from "../lib/setup.mjs";
import { asWindow, takeSeat } from "../lib/window-seat.mjs";
import { linkFacts, read, tarball } from "./runner-install.mjs";

export const title = "Runner model door: Connect keeps a models only pass for its runner and hands over only its path";
export const needs = [];

const label = "Enclavis runner";
const shape = /^ecd_[A-Za-z0-9_-]{43}$/;
const ask = { messages: [{ role: "user", content: "Reply with the single word ok" }] };
const mcpInit = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "ual", version: "1" } } };
const until = async (test, ms = 20_000) => { for (const deadline = Date.now() + ms; Date.now() < deadline; await pause(300)) { const found = await test(); if (found) return found; } return undefined; };
const mode = (path) => existsSync(path) ? (statSync(path).mode & 0o777).toString(8) : "none";
const folderOf = (ctx) => join(ctx.data, "model-door");
const passFile = (ctx) => join(folderOf(ctx), "pass");
const origin = (ctx) => `http://127.0.0.1:${ctx.env.ENCLAVIS_CONNECT_HARNESS_PORT}`;
/** Each pass seen, so the evidence shows it hidden and the last step searches for it. */
const passes = [];
const hide = (text) => passes.reduce((shown, pass, index) => shown.split(pass).join(`[runner pass ${index + 1}]`), String(text));
const currentPass = (ctx) => { const pass = read(passFile(ctx)); if (shape.test(pass) && !passes.includes(pass)) passes.push(pass); return pass; };
/** The commands the stand in got since a point in its env log, each with the two door names it was given. */
const commands = (state, from = 0) => read(state.env).slice(from).split("\n").filter(Boolean).map((line) => JSON.parse(line));
const installs = (state, from) => commands(state, from).filter((one) => one.args[0] === "service" && one.args[1] === "install");
const serviceLines = (state, from) => commands(state, from).filter((one) => one.args[0] === "service").map((one) => one.args.join(" "));
const shown = (one) => `${one.args.join(" ")}\n  ENCLAVIS_CONNECT_MODEL_ORIGIN=${one.env.ENCLAVIS_CONNECT_MODEL_ORIGIN ?? "(unset)"}\n  ENCLAVIS_CONNECT_DELEGATION_FILE=${one.env.ENCLAVIS_CONNECT_DELEGATION_FILE ?? "(unset)"}`;

const win = async (ctx, state, name, actionId, operation) => {
  const answer = await asWindow(ctx, state.seat, actionId, operation, {});
  let body; try { body = JSON.parse(answer.text); } catch { body = answer.text; }
  return { status: answer.status, body, path: ctx.save(`${name}.json`, JSON.stringify({ sent: { actionId, operation }, status: answer.status, body }, null, 2)) };
};
const seat = async (ctx, state) => {
  state.seat = await takeSeat(ctx);
  if (state.seat.status !== 200) fail("The window stand in did not get its seat.", ctx.save("seat.txt", `${state.seat.status}\n${state.seat.text ?? ""}`));
};
const restart = async (ctx, state) => { state.seat?.release?.(); await ctx.stopConnect({ graceful: true }); await ctx.start(); await seat(ctx, state); };
const ready = (ctx, state, name) => until(async () => { const said = await win(ctx, state, name, "devices.runner", "query"); return said.body?.state === "ready" ? said : undefined; });

/** One HTTP call with a pass, kept as evidence with the pass hidden. */
const call = async (ctx, name, path, token, body) => {
  const method = body ? "POST" : "GET";
  const answer = await fetch(`${origin(ctx)}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...body ? { "content-type": "application/json", accept: "application/json, text/event-stream" } : {} }, ...body ? { body: JSON.stringify(body) } : {} });
  const text = await answer.text();
  return { status: answer.status, text, path: ctx.save(`${name}.txt`, hide(`${method} ${origin(ctx)}${path}\nauthorization: Bearer ${hide(token)}\n--- answered ${answer.status}\n${text}`)) };
};
const expect = (result, status, what) => { if (result.status !== status) fail(`${what} answered ${result.status}, not ${status}.`, result.path); return result.path; };
const callsOf = (out) => Number(out.match(new RegExp(`^${label}: .*, (\\d+) calls?$`, "m"))?.[1] ?? NaN);

export const beforeStart = async (ctx, state) => {
  const folder = join(ctx.dir, "standin");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  Object.assign(state, { folder, stage: join(folder, "stage"), served: join(folder, "served"), argv: join(folder, "argv.log"), calls: join(folder, "calls.log"), env: join(folder, "env.log"), pin: join(folder, "pin.json"), link: join(ctx.home, ".local", "bin", "enclavis"), runtime: join(ctx.home, ".enclavis", "userdata", "server-runtime.json"), requests: [] });
  mkdirSync(state.served, { recursive: true });
  // The stand in from runner-install, which also writes each command's env to env.log.
  state.good = tarball(state, "good", "0.1.0-standin", (_, top) => {
    const program = join(top, "dist", "bin.mjs");
    writeFileSync(program, read(program).replace("const args = process.argv.slice(2);\n", `const args = process.argv.slice(2);\nif (args[0] !== "serve") appendFileSync(${JSON.stringify(state.env)}, JSON.stringify({ args, env: process.env }) + "\\n");\n`));
    return [];
  });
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
  writeFileSync(state.pin, JSON.stringify({ url: `http://127.0.0.1:${state.port}/${state.good.file}`, sha256: state.good.sha256, version: state.good.version }));
  state.window = join(ctx.bin, "enclavis-connect-desktop");
  writeFileSync(state.window, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  Object.assign(ctx.env, { ENCLAVIS_CONNECT_RUNNER: "discover", ENCLAVIS_CONNECT_WINDOW_PATH: state.window, ENCLAVIS_CONNECT_TEST_RUNNER_PIN: state.pin });
  ctx.onStop(() => { try { process.kill(JSON.parse(read(state.runtime)).pid); } catch {} });
};

export const steps = [
  {
    setup: "A scratch Connect with no enclavis command, a stand in model, and a pin file that names a loopback server with the stand in runner. The window stand in takes its seat.",
    run: async (ctx, state) => {
      await seat(ctx, state);
      ctx.onStop(() => state.seat?.release?.());
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      return [...await connectModelAndNotes(ctx, state.fixtures), ctx.save("setup.txt", `HOME: ${ctx.home}\ndata folder: ${ctx.data}\nharness port: ${ctx.env.ENCLAVIS_CONNECT_HARNESS_PORT}\npin: ${read(state.pin)}\n`)];
    },
  },
  {
    user: "Looks in Connect's data folder for the model door, before any runner is set up.",
    see: "model-door is mode 0700. pass is mode 0600 and holds ecd_ and 43 characters with no newline. origin is mode 0600 and holds http://127.0.0.1:<harness port>, with no /v1.",
    run: async (ctx) => {
      const folder = folderOf(ctx);
      const pass = currentPass(ctx);
      const said = read(join(folder, "origin"));
      const saved = ctx.save("door-files.txt", `model-door: mode ${mode(folder)}\npass: mode ${mode(passFile(ctx))}, ${pass.length} bytes, ecd_ shape ${shape.test(pass)}, ends in a newline ${pass.endsWith("\n")}\norigin: mode ${mode(join(folder, "origin"))}, ${JSON.stringify(said)}\nharness origin: ${origin(ctx)}\n`);
      if (mode(folder) !== "700" || mode(passFile(ctx)) !== "600" || mode(join(folder, "origin")) !== "600") fail("The model door files do not have modes 0700 and 0600.", saved);
      if (!shape.test(pass) || pass.endsWith("\n")) fail("The pass file does not hold exactly one model delegation with no newline.", saved);
      if (said !== origin(ctx)) fail("The origin file does not hold the harness origin.", saved);
      return saved;
    },
  },
  {
    user: "The window presses devices.runner_repair, then asks devices.runner until it says ready.",
    see: "The stand in's service install gets ENCLAVIS_CONNECT_MODEL_ORIGIN set to the origin and ENCLAVIS_CONNECT_DELEGATION_FILE set to <data>/model-door/pass. The pass shows in no command line, env, Connect log, service file or running process.",
    run: async (ctx, state) => {
      const pressed = await win(ctx, state, "setup-repair", "devices.runner_repair", "commit");
      const after = await ready(ctx, state, "setup-after");
      const pass = currentPass(ctx);
      const install = installs(state, 0);
      const processes = execFileSync("/bin/ps", ["-Ao", "args="], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
      const places = [state.argv, state.calls, state.env, join(ctx.dir, "daemon.log"), join(ctx.home, ".enclavis", "standin-service")];
      const holding = places.filter((path) => read(path).includes(pass));
      const saved = ctx.save("setup-env.txt", `stand in commands:\n${commands(state).map(shown).join("\n")}\nrunner: ${linkFacts(state.link)}\nfiles holding the pass: ${holding.length}\n${holding.join("\n")}\nrunning processes holding the pass: ${processes.includes(pass) ? "yes" : "none"}\n~/Library/LaunchAgents: ${existsSync(join(ctx.home, "Library", "LaunchAgents")) ? readdirSync(join(ctx.home, "Library", "LaunchAgents")).join(", ") : "(no folder)"}\n`);
      const evidence = [pressed.path, ...after ? [after.path] : [], saved];
      if (after === undefined) fail("The runner did not become ready.", evidence);
      if (install.length !== 1 || install[0].env.ENCLAVIS_CONNECT_MODEL_ORIGIN !== origin(ctx) || install[0].env.ENCLAVIS_CONNECT_DELEGATION_FILE !== passFile(ctx)) fail("The one service install did not get the origin and the pass file's path.", evidence);
      if (commands(state).some((one) => one.args[1] !== "install" && one.env.ENCLAVIS_CONNECT_DELEGATION_FILE !== undefined)) fail("A command other than service install got the door's env.", evidence);
      if (holding.length > 0 || processes.includes(pass)) fail("The pass shows outside its file.", evidence);
      state.installed = read(state.env).length;
      return evidence;
    },
  },
  {
    user: "As the runner does: reads the pass file, lists the models, asks one, then tries Connect's MCP with the same pass.",
    see: "The model list answers 200 and the model answers ok. MCP answers 403 invalid_scope.",
    run: async (ctx, state) => {
      const pass = currentPass(ctx);
      const models = await call(ctx, "door-models", "/v1/models", pass);
      expect(models, 200, "The model list");
      state.model = JSON.parse(models.text).data?.[0]?.id;
      if (!state.model) fail("The model list is empty.", models.path);
      const before = state.fixtures.model.calls.length;
      const answer = await call(ctx, "door-ask", "/v1/chat/completions", pass, { model: state.model, ...ask });
      expect(answer, 200, "The model call");
      if (JSON.parse(answer.text).choices?.[0]?.message?.content !== "ok" || state.fixtures.model.calls.length !== before + 1) fail("The model did not answer ok through the door.", answer.path);
      const mcp = await call(ctx, "door-mcp", "/mcp", pass, mcpInit);
      expect(mcp, 403, "MCP with the runner's pass");
      if (!mcp.text.includes("invalid_scope")) fail("MCP did not refuse with invalid_scope.", mcp.path);
      return [models.path, answer.path, mcp.path];
    },
  },
  {
    user: "From the terminal: enclavis-connect delegate list, then one more model call with the pass, then the list again.",
    see: `The list shows "${label}" until you revoke it, and its call count goes up by one.`,
    run: async (ctx, state) => {
      const before = await ctx.check("list-before", "enclavis-connect delegate list", [`${label}: any model, until you revoke it,`]);
      const answer = await call(ctx, "list-ask", "/v1/chat/completions", currentPass(ctx), { model: state.model, ...ask });
      expect(answer, 200, "The model call");
      const after = await ctx.check("list-after", "enclavis-connect delegate list", [`${label}: any model, until you revoke it,`]);
      const evidence = [before.path, answer.path, after.path];
      if (!(callsOf(after.out) === callsOf(before.out) + 1)) fail("The runner's call count did not go up by one.", evidence);
      return evidence;
    },
  },
  {
    user: "A real OpenCode, as the runner starts it: its provider names the door's origin with /v1 and reads the key with {file:<data>/model-door/pass}. It asks the model once.",
    see: "OpenCode answers ok, the stand in model got the call, and OpenCode's settings hold the file's path, not the pass.",
    run: async (ctx, state) => {
      if (!harnesses().opencode) fail("OpenCode is not installed, so the {file:} read was not run.", ctx.save("opencode-not-run.txt", "Name OpenCode with UAL_OPENCODE or put it on PATH.\n"));
      const settings = join(ctx.home, ".config", "opencode", "opencode.json");
      writeFileSync(settings, `${JSON.stringify({ $schema: "https://opencode.ai/config.json", provider: { "runner-door": { name: "Runner door", npm: "@ai-sdk/openai-compatible", options: { baseURL: `${origin(ctx)}/v1`, apiKey: `{file:${passFile(ctx)}}` }, models: { [state.model]: { name: state.model } } } } }, null, 2)}\n`, { mode: 0o600 });
      const before = state.fixtures.model.calls.length;
      const ran = await ctx.check("opencode-door", `opencode run -m runner-door/${state.model} "Reply with the single word ok"`, [/^ok\s*$/m], { timeoutMs: 180_000 });
      const kept = ctx.save("opencode-settings.txt", hide(read(settings)));
      if (state.fixtures.model.calls.length <= before) fail("OpenCode's answer did not come from the stand in model.", ran.path, kept);
      if (read(settings).includes(currentPass(ctx)) || !read(settings).includes(passFile(ctx))) fail("OpenCode's settings hold the pass, or not the file's path.", kept);
      return [ran.path, kept];
    },
  },
  {
    user: `From the terminal: enclavis-connect delegate revoke "${label}". Then waits up to 80 seconds and reads the pass file again.`,
    see: "The old pass answers 401 at once. Within about 70 seconds the file holds a new pass that answers 200, and the runner gets no service command.",
    run: async (ctx, state) => {
      const old = currentPass(ctx);
      const from = read(state.env).length;
      const revoked = await ctx.check("revoke", `enclavis-connect delegate revoke "${label}"`, [`Revoked "${label}".`]);
      const refused = expect(await call(ctx, "revoked-models", "/v1/models", old), 401, "The revoked pass");
      const started = Date.now();
      const renewed = await until(() => { const pass = currentPass(ctx); return shape.test(pass) && pass !== old ? pass : undefined; }, 80_000);
      const took = Date.now() - started;
      const evidence = [revoked.path, refused];
      if (renewed === undefined) fail("No new pass in the file 80 seconds after the revoke.", evidence);
      evidence.push(expect(await call(ctx, "renewed-models", "/v1/models", renewed), 200, "The new pass"));
      const saved = ctx.save("renewed.txt", `new pass after ${took} ms, pass mode ${mode(passFile(ctx))}\nservice commands since the revoke: ${serviceLines(state, from).join(", ") || "(none)"}\n`);
      evidence.push(saved);
      if (mode(passFile(ctx)) !== "600" || serviceLines(state, from).length > 0) fail("The new pass is not mode 0600, or the runner got a service command.", evidence);
      return evidence;
    },
  },
  {
    user: "Connect restarts on the same port. Then another program takes that port while Connect is stopped, and Connect restarts on a free one.",
    see: "The same port keeps the pass and runs no service command. The new port writes the new origin and a new pass, the old pass answers 401, and the runner gets exactly one service install with the new origin, then is ready.",
    run: async (ctx, state) => {
      const pass = currentPass(ctx);
      let from = read(state.env).length;
      await restart(ctx, state);
      await pause(8_000);
      const same = ctx.save("restart-same-port.txt", `pass kept: ${currentPass(ctx) === pass}\norigin: ${read(join(folderOf(ctx), "origin"))}\nservice commands: ${serviceLines(state, from).join(", ") || "(none)"}\n`);
      if (currentPass(ctx) !== pass || serviceLines(state, from).length > 0) fail("A restart on the same port changed the pass or ran a service command.", same);
      from = read(state.env).length;
      const was = origin(ctx);
      state.seat?.release?.();
      await ctx.stopConnect({ graceful: true });
      // Connect keeps the port it had, so another program takes it while Connect is stopped.
      const holder = createServer((_, response) => { response.writeHead(503); response.end(); });
      await new Promise((done) => holder.listen(Number(ctx.env.ENCLAVIS_CONNECT_HARNESS_PORT), "127.0.0.1", done));
      ctx.onStop(() => new Promise((done) => holder.close(() => done())));
      await ctx.start();
      await seat(ctx, state);
      const installed = await until(() => installs(state, from)[0], 30_000);
      const now = read(join(folderOf(ctx), "origin"));
      if (/^http:\/\/127\.0\.0\.1:\d+$/.test(now)) ctx.env.ENCLAVIS_CONNECT_HARNESS_PORT = new URL(now).port;
      const after = await ready(ctx, state, "moved-after");
      await pause(5_000);
      const moved = currentPass(ctx);
      const oldRefused = await call(ctx, "moved-old-pass", "/v1/models", pass);
      const newAnswered = await call(ctx, "moved-new-pass", "/v1/models", moved);
      const saved = ctx.save("restart-new-port.txt", hide(`origin before: ${was}\norigin file now: ${read(join(folderOf(ctx), "origin"))}\nharness origin now: ${origin(ctx)}\nnew pass: ${moved !== pass}\nservice commands since the move:\n${commands(state, from).filter((one) => one.args[0] === "service").map(shown).join("\n") || "(none)"}\nrunner state: ${after?.body.state ?? "not ready"}\n`));
      const evidence = [same, oldRefused.path, newAnswered.path, ...after ? [after.path] : [], saved];
      if (origin(ctx) === was || moved === pass) fail("The new port did not write the new origin and a new pass.", evidence);
      if (oldRefused.status !== 401 || newAnswered.status !== 200) fail("The old pass still answers, or the new one does not.", evidence);
      if (installed === undefined || serviceLines(state, from).length !== 1 || installed.env.ENCLAVIS_CONNECT_MODEL_ORIGIN !== origin(ctx) || installed.env.ENCLAVIS_CONNECT_DELEGATION_FILE !== passFile(ctx)) fail("The runner did not get exactly one service install with the new origin.", evidence);
      if (after === undefined) fail("The runner is not ready after the move.", evidence);
      return evidence;
    },
  },
  {
    user: "The cloud computer's shape: Connect names its runner with JSON in ENCLAVIS_CONNECT_RUNNER on its own data folder. The model door folder is gone and Connect restarts.",
    see: "Connect writes both files again with modes 0700 and 0600, the runner reads ready, and the runner gets no service command.",
    run: async (ctx, state) => {
      const from = read(state.env).length;
      state.seat?.release?.();
      await ctx.stopConnect({ graceful: true });
      rmSync(folderOf(ctx), { recursive: true, force: true });
      ctx.env.ENCLAVIS_CONNECT_RUNNER = JSON.stringify({ command: join(ctx.data, "runner", state.good.version, "enclavis-runner", "bin", "enclavis"), baseDir: join(ctx.home, ".enclavis") });
      await ctx.start();
      await seat(ctx, state);
      const written = await until(() => shape.test(currentPass(ctx)), 15_000);
      const after = await ready(ctx, state, "cloud-after");
      await pause(8_000);
      const saved = ctx.save("cloud-shape.txt", `ENCLAVIS_CONNECT_RUNNER: ${ctx.env.ENCLAVIS_CONNECT_RUNNER}\nmodel-door: mode ${mode(folderOf(ctx))}\npass: mode ${mode(passFile(ctx))}, ecd_ shape ${shape.test(currentPass(ctx))}\norigin: ${read(join(folderOf(ctx), "origin"))}\nrunner state: ${after?.body.state ?? "not ready"}\nservice commands: ${serviceLines(state, from).join(", ") || "(none)"}\n`);
      const evidence = [...after ? [after.path] : [], saved];
      if (!written || mode(folderOf(ctx)) !== "700" || mode(passFile(ctx)) !== "600" || read(join(folderOf(ctx), "origin")) !== origin(ctx)) fail("Connect did not write both door files on the cloud shape.", evidence);
      if (after === undefined || serviceLines(state, from).length > 0) fail("The runner is not ready, or it got a service command.", evidence);
      return evidence;
    },
  },
  {
    user: "Looks through the run folder's evidence, Connect's log, the stand in's logs, the runner's home and OpenCode's settings for any pass.",
    see: "No pass shows anywhere but the pass file. The same search finds the pass file's path in env.log and a pass in the pass file, so it reads those files.",
    run: async (ctx, state) => {
      const walk = (folder) => !existsSync(folder) ? [] : readdirSync(folder, { recursive: true }).map((name) => join(folder, name)).filter((path) => statSync(path).isFile() && statSync(path).size < 4_000_000);
      const files = [...walk(ctx.evidence), join(ctx.dir, "daemon.log"), state.argv, state.calls, state.env, state.pin, ...walk(join(ctx.home, ".enclavis")), ...walk(join(ctx.home, "Library")), join(ctx.home, ".config", "opencode", "opencode.json")];
      const leaks = files.filter((path) => passes.some((pass) => read(path).includes(pass)));
      const found = read(state.env).includes(passFile(ctx)) && passes.some((pass) => read(passFile(ctx)) === pass);
      const report = ctx.save("pass-search.txt", `searched ${files.length} files for ${passes.length} passes\nfiles holding a pass: ${leaks.length}\n${leaks.join("\n")}\nenv.log names the pass file and the pass file holds a pass: ${found}\n`);
      if (leaks.length > 0) fail("A pass shows outside its file.", report, leaks);
      if (!found || passes.length < 3) fail("The search did not find its positive controls, so it did not read the files.", report);
      return report;
    },
  },
  {
    user: 'From the terminal: enclavis-connect report "The runner model door check", then enclavis-connect report show with its id.',
    see: "The report shows the typed words and holds no pass.",
    run: async (ctx) => {
      const typed = "The runner model door check";
      const made = await ctx.type(`enclavis-connect report "${typed}"`);
      const id = made.out.match(/"reportId":\s*"([0-9a-f]+)"/)?.[1];
      const shown = id ? await ctx.type(`enclavis-connect report show ${id}`) : { code: -1, out: "", err: "no report id" };
      const leaked = passes.some((pass) => `${made.out}${made.err}${shown.out}${shown.err}`.includes(pass));
      const saved = ctx.save("report-shown.txt", hide(`$ ${made.line}\nexit ${made.code}\n${made.out}${made.err}\n$ ${shown.line ?? "(not run)"}\nexit ${shown.code}\n${shown.out}${shown.err}\nshows the typed words: ${shown.out.includes(typed)}\nholds a pass: ${leaked}\n`));
      if (made.code !== 0 || shown.code !== 0 || !shown.out.includes(typed)) fail("The report was not made and shown with the typed words.", saved);
      if (leaked) fail("The problem report holds a pass.", saved);
      return saved;
    },
  },
  {
    user: "Stops Connect, then wipes it from the terminal: enclavis-connect uninstall --remove.",
    see: "Just before, model-door holds pass and origin. After, the command says state removed and model-door is gone.",
    run: async (ctx, state) => {
      state.seat?.release?.();
      await ctx.stopConnect({ graceful: true });
      const pass = read(passFile(ctx));
      const before = `model-door: mode ${mode(folderOf(ctx))}, holds ${existsSync(folderOf(ctx)) ? readdirSync(folderOf(ctx)).sort().join(", ") : "(none)"}\npass: ${pass.length} bytes, ecd_ shape ${shape.test(pass)}\n`;
      const wiped = await ctx.type("enclavis-connect uninstall --remove", { env: { ENCLAVIS_CONNECT_LAUNCH_LABEL: `com.enclavis.connect.test.door-${process.pid}` } });
      const left = existsSync(ctx.data) ? readdirSync(ctx.data).sort().join(", ") || "(empty)" : "(data folder gone)";
      const saved = ctx.save("wipe.txt", hide(`before the wipe:\n${before}\n$ ${wiped.line}\nexit ${wiped.code}\n${wiped.out}${wiped.err}\nafter the wipe:\nmodel-door: ${existsSync(folderOf(ctx)) ? "still there" : "gone"}\ndata folder holds: ${left}\n`));
      if (!before.includes("holds origin, pass") || !shape.test(pass)) fail("model-door did not hold the pass and origin just before the wipe, so the check proves nothing.", saved);
      if (wiped.code !== 0 || !wiped.out.includes("state removed")) fail("The wipe did not finish.", saved);
      if (existsSync(folderOf(ctx))) fail("model-door is still on disk after the wipe.", saved);
      return saved;
    },
  },
];
