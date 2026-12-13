// OpenCode keeps working across a Connect restart: one OpenCode server runs the whole time, as the desktop app's
// background service does. Connect stops, a call starts in a new project folder, so OpenCode loads Connect's plugin
// there while Connect is down. Connect starts, and that call and the next ones answer through Connect with no
// OpenCode restart. Connect's restart writes neither the plugin nor the config again. Control: a fresh OpenCode
// server whose pass helper always fails gets Connect's grant error, and once the helper works again the same
// server answers.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fail, freePort } from "../lib/scratch.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { attach, connectModelAndNotes } from "../lib/setup.mjs";

export const title = "OpenCode keeps working across a Connect restart";
export const needs = ["opencode"];

const connectModel = "enclavis-connect/echo";
const grantError = "This request carried no live Connect grant.";
const plugin = (ctx) => join(ctx.home, ".config/opencode/plugins/enclavis-connect.js");
// OpenCode 2 reads opencode.jsonc, and Connect writes its lines into whichever of the two the harness reads.
const config = (ctx) => [join(ctx.home, ".config/opencode/opencode.json"), join(ctx.home, ".config/opencode/opencode.jsonc")].find(existsSync);
const files = (ctx) => [plugin(ctx), config(ctx)].map((path) => ({ path, bytes: readFileSync(path, "utf8"), mtimeMs: statSync(path).mtimeMs }));
const sameFiles = (before, after) => before.every((file, index) => file.bytes === after[index].bytes && file.mtimeMs === after[index].mtimeMs);
const describe = (label, list) => `${label}\n${list.map((file) => `  ${file.path} mtime ${new Date(file.mtimeMs).toISOString()} bytes ${file.bytes.length}`).join("\n")}`;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** A project folder of its own, so OpenCode opens a new location for it and loads its plugins there. */
const project = (ctx, name) => {
  const folder = join(ctx.home, name);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  execFileSync("/usr/bin/git", ["init", "-q"], { cwd: folder, env: { HOME: ctx.home, PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1" }, stdio: "ignore" });
  return folder;
};
/** An OpenCode server the journey owns, on its own port, never the background service. */
const startServer = async (ctx, name) => {
  const port = await freePort();
  // The server asks every client for this password, and the lines typed below send it.
  ctx.env.OPENCODE_PASSWORD ??= randomBytes(24).toString("base64url");
  const log = join(ctx.dir, `${name}.log`);
  const child = ctx.spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", String(port), "--print-logs", "--log-level", "info"], { log });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 120; i += 1) {
    if (child.exitCode !== null) fail(`OpenCode's server stopped while starting. See ${log}`, log);
    if (await fetch(url).then(() => true, () => false)) return { child, url, log };
    await wait(250);
  }
  return fail(`OpenCode's server did not start in 30 seconds.`, log);
};
const ask = (server) => `opencode run --server ${server.url} -m ${connectModel} "Reply with the single word ok"`;
const pluginLines = (server, from = 0) => readFileSync(server.log, "utf8").slice(from).split("\n").filter((line) => line.includes("enclavis-connect"));
const connected = (server) => pluginLines(server).some((line) => line.includes("mcp connected"));
const loadFailures = (server, from) => pluginLines(server, from).filter((line) => /failed to (load|restore) plugin|deactivat/.test(line));
/** The pass helper the plugin runs, read from the plugin Connect wrote. */
const helperPath = (ctx) => JSON.parse(/spawn\(("(?:[^"\\]|\\.)*")/.exec(readFileSync(plugin(ctx), "utf8"))[1]);

export const steps = [
  {
    setup: "Connect has a model and the Team notes tool service. OpenCode is attached. The owner then tidies OpenCode's settings file beside Connect's lines, and one OpenCode server starts and stays up.",
    run: async (ctx, state) => {
      const version = await ctx.type("opencode --version");
      if (!/(?:^|\sv?)(?:[2-9]|\d{2,})\.\d+\.\d+/.test(version.out.trim())) fail(`This journey needs OpenCode 2, which runs one server for every window. This is ${version.out.trim()}. Name OpenCode 2 with UAL_OPENCODE.`);
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      const paths = [...await connectModelAndNotes(ctx, state.fixtures), ...await attach(ctx, "opencode")];
      // The owner's own edit: the same settings, laid out again. Connect's row no longer matches the file's bytes.
      writeFileSync(config(ctx), `${JSON.stringify(JSON.parse(readFileSync(config(ctx), "utf8")), null, 4)}\n`);
      state.server = await startServer(ctx, "opencode-server");
      const first = await ctx.check("model-call-first", ask(state.server), [/^ok\s*$/m], { timeoutMs: 180_000 });
      state.files = files(ctx);
      return [...paths, first.path, ctx.save("files-before-restart.txt", describe("before Connect stops", state.files))];
    },
  },
  {
    setup: "Connect stops, the way an update stops it.",
    run: async (ctx, state) => {
      await ctx.stopConnect();
      state.logFrom = readFileSync(state.server.log, "utf8").length;
      return ctx.save("connect-stopped.txt", `Connect stopped at ${new Date().toISOString()}\n`);
    },
  },
  {
    user: `In a new project folder, types: opencode run --server <the running server> -m ${connectModel} "Reply with the single word ok". Connect starts again a few seconds later.`,
    see: "OpenCode answers ok through Connect's model. It loaded Connect's plugin in the new folder while Connect was down, and logged no plugin failure. The OpenCode server never restarted.",
    run: async (ctx, state) => {
      const before = state.fixtures.model.calls.length;
      const folder = project(ctx, "second-project");
      const call = ctx.check("model-call-while-connect-down", ask(state.server), [/^ok\s*$/m], { cwd: folder, timeoutMs: 180_000 });
      await wait(5_000);
      const loadedWhileDown = pluginLines(state.server, state.logFrom).filter((line) => line.includes("loading plugin"));
      state.startedAt = new Date().toISOString();
      await ctx.start();
      const asked = await call;
      const proof = ctx.save("recovery-proof.txt", [
        `Connect started again at ${state.startedAt}`,
        `model calls before ${before}, after ${state.fixtures.model.calls.length}`,
        `OpenCode server pid ${state.server.child.pid}, still running: ${state.server.child.exitCode === null}`,
        "--- plugin lines in the OpenCode server log since Connect stopped",
        ...pluginLines(state.server, state.logFrom),
      ].join("\n"));
      if (loadedWhileDown.length === 0) fail("OpenCode did not load Connect's plugin while Connect was down, so this call proves nothing.", proof, asked.path);
      if (loadFailures(state.server, state.logFrom).length > 0) fail("OpenCode logged a plugin failure.", proof);
      if (state.fixtures.model.calls.length === before) fail("OpenCode answered, but no call reached Connect's model.", asked.path, proof);
      if (state.server.child.exitCode !== null) fail("The OpenCode server stopped.", proof);
      return [asked.path, proof];
    },
  },
  {
    user: `In the first project folder, types: opencode run --server <the same server> -m ${connectModel} "Reply with the single word ok"`,
    see: "OpenCode answers ok through Connect's model, on the same OpenCode server.",
    run: async (ctx, state) => {
      const before = state.fixtures.model.calls.length;
      const asked = await ctx.check("model-call-after-restart", ask(state.server), [/^ok\s*$/m], { timeoutMs: 180_000 });
      if (state.fixtures.model.calls.length === before) fail("OpenCode answered, but no call reached Connect's model.", asked.path);
      if (state.server.child.exitCode !== null) fail("The OpenCode server stopped.", asked.path);
      return asked.path;
    },
  },
  {
    user: "Looks at OpenCode's settings file and the plugin beside it",
    see: "Connect's restart and the calls since wrote neither file: the bytes and the modified times are the ones from before Connect stopped.",
    run: async (ctx, state) => {
      const now = files(ctx);
      const proof = ctx.save("files-after-restart.txt", `${describe("before Connect stopped", state.files)}\n${describe("now", now)}\n`);
      if (!sameFiles(state.files, now)) fail("Connect wrote OpenCode's files again on its restart.", proof);
      return proof;
    },
  },
  {
    setup: "Control: the pass helper the plugin runs is made to always fail, and a fresh OpenCode server starts, so it holds no pass.",
    run: async (ctx, state) => {
      state.helper = helperPath(ctx);
      state.kept = `${state.helper}.kept`;
      renameSync(state.helper, state.kept);
      ctx.onStop(() => { if (existsSync(state.kept)) renameSync(state.kept, state.helper); });
      writeFileSync(state.helper, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      state.control = await startServer(ctx, "opencode-server-control");
      return ctx.save("helper-broken.txt", `${state.helper} now exits 1\n`);
    },
  },
  {
    user: `Types: opencode run --server <the fresh server> -m ${connectModel} "Reply with the single word ok"`,
    see: `The call fails with Connect's grant error, "${grantError}", and no call reaches Connect's model.`,
    run: async (ctx, state) => {
      const before = state.fixtures.model.calls.length;
      const asked = await ctx.check("model-call-helper-broken", ask(state.control), [grantError], { timeoutMs: 180_000, code: "any" });
      if (/^ok\s*$/m.test(asked.out)) fail("OpenCode answered ok with no pass.", asked.path);
      if (state.fixtures.model.calls.length !== before) fail("A call reached Connect's model with no pass.", asked.path);
      return asked.path;
    },
  },
  {
    user: `The helper works again. Types the same line on the same fresh server.`,
    see: "OpenCode answers ok through Connect's model, with no OpenCode restart, and Connect's tool server connects.",
    run: async (ctx, state) => {
      renameSync(state.kept, state.helper);
      const before = state.fixtures.model.calls.length;
      const asked = await ctx.check("model-call-helper-back", ask(state.control), [/^ok\s*$/m], { timeoutMs: 180_000 });
      if (state.fixtures.model.calls.length === before) fail("OpenCode answered, but no call reached Connect's model.", asked.path);
      if (state.control.child.exitCode !== null) fail("The fresh OpenCode server stopped.", asked.path);
      // The plugin found no pass when it loaded, so it sets Connect's tool server up again once it has one.
      for (let i = 0; i < 60 && !connected(state.control); i += 1) await wait(500);
      const tools = ctx.save("control-tool-server.txt", pluginLines(state.control).filter((line) => /mcp /.test(line)).join("\n"));
      if (!connected(state.control)) fail("Connect's tool server did not connect on the fresh server once the helper worked.", tools);
      const logs = join(ctx.home, ".local/share/opencode/log");
      const kept = existsSync(logs) ? readdirSync(logs).map((name) => ctx.save(`opencode-${name}`, readFileSync(join(logs, name), "utf8"))) : [];
      return [asked.path, tools, ...kept];
    },
  },
];
