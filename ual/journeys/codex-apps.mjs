// Codex's ChatGPT apps in a session Connect starts. The Enclavis runner starts Codex's app server
// through Connect, `enclavis-connect run codex app-server` with its own `-c` settings, and speaks
// JSON-RPC to it as it would to Codex. Connect's hooks are in effect, ChatGPT apps are off, the
// runner's settings arrive unchanged, nothing but Codex's own answers reaches stdout, and a stop
// reaches Codex. A setting or profile that would move the model route is refused, with the reason. A Gmail call Codex makes
// through ChatGPT reaches Connect's hook as Codex sends it, and Activity names it in plain words.
// As a control, the same talk with Codex started without Connect has ChatGPT apps on.
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fail } from "../lib/scratch.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { attach, connectModelAndNotes } from "../lib/setup.mjs";

export const title = "Codex's ChatGPT apps in a session Connect starts";
export const needs = ["codex"];

const ask = "Run the shell command `ls` and tell me what you see.";
const runnerSetting = 'model_reasoning_effort="low"';
const connects = (hook) => hook.command?.includes(" hook --harness codex ");
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The runner's side of Codex's app server: JSON-RPC lines on stdin and stdout, as the Enclavis runner speaks it. */
const talk = (ctx, command, args, turn) => new Promise((resolve, reject) => {
  const child = spawn(command, args, { cwd: ctx.work, env: ctx.env, stdio: ["pipe", "pipe", "pipe"] });
  const lines = []; let stderr = ""; let buffer = ""; let next = 1; const waiting = new Map(); const notes = [];
  const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`${command} did not finish in 240 seconds.\n${lines.join("\n")}\n${stderr}`)); }, 240_000);
  const send = (method, params) => { const id = next++; child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`); return new Promise((done) => waiting.set(id, done)); };
  const until = (method) => new Promise((done) => notes.push({ method, done }));
  const ended = new Promise((done) => child.on("close", (code, signal) => done({ code, signal })));
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
      lines.push(line);
      let message; try { message = JSON.parse(line); } catch { continue; }
      if (message.id !== undefined && message.method !== undefined) child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { decision: "accept" } })}\n`);
      else if (message.id !== undefined && waiting.has(message.id)) { waiting.get(message.id)(message); waiting.delete(message.id); }
      for (const note of notes.filter((each) => each.method === message.method)) note.done(message);
    }
  });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  // A wrapper that refuses to start closes its stdin before the runner is done writing.
  child.stdin.on("error", () => undefined);
  (async () => {
    const hello = await Promise.race([send("initialize", { clientInfo: { name: "enclavis-runner", title: "Enclavis runner", version: "1" } }), ended]);
    if (hello.result === undefined) { clearTimeout(timer); resolve({ hello, lines, stderr, exit: await ended }); return; }
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "initialized" })}\n`);
    const config = (await send("config/read", { cwd: ctx.work })).result?.config ?? {};
    const features = (await send("experimentalFeature/list", {})).result?.data ?? [];
    const hooks = ((await send("hooks/list", { cwds: [ctx.work] })).result?.data ?? []).flatMap((entry) => entry.hooks);
    let answered;
    if (turn) {
      const thread = (await send("thread/start", { cwd: ctx.work })).result?.thread;
      const completed = until("turn/completed");
      await send("turn/start", { threadId: thread?.id, input: [{ type: "text", text: ask }] });
      answered = await completed;
    }
    const codex = execFileSync("/usr/bin/pgrep", ["-P", String(child.pid)], { encoding: "utf8" }).trim().split("\n").filter(Boolean).map(Number);
    child.kill("SIGTERM");
    const exit = await ended;
    await pause(1_000);
    const left = codex.filter((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } });
    clearTimeout(timer);
    resolve({ hello, config, features, hooks, answered, codex, left, lines, stderr, exit });
  })().catch((error) => { clearTimeout(timer); child.kill("SIGKILL"); reject(error); });
});
const appsOf = (said) => said.features?.find((feature) => feature.name === "apps");
const transcript = (said) => `exit ${JSON.stringify(said.exit)}\ncodex child ${JSON.stringify(said.codex)}, left after the stop ${JSON.stringify(said.left)}\nconfig features ${JSON.stringify(said.config?.features)}\nconfig model_reasoning_effort ${JSON.stringify(said.config?.model_reasoning_effort)}\napps feature ${JSON.stringify(appsOf(said))}\nhooks ${(said.hooks ?? []).map((hook) => `${connects(hook) ? "Connect" : "person"} ${hook.eventName} ${hook.trustStatus}`).join(", ")}\n--- stdout\n${said.lines.join("\n")}\n--- stderr\n${said.stderr}`;
// `settings` are the arguments after `codex`, in the place Codex reads them.
const refused = async (ctx, file, settings, reason) => {
  const said = await talk(ctx, "enclavis-connect", ["run", "codex", ...settings], false);
  const path = ctx.save(file, `${JSON.stringify(said.hello)}\n${transcript(said)}`);
  if (said.hello.result !== undefined || said.exit.code !== 1 || said.lines.some((line) => line.length > 0)) fail(`Connect started Codex on ${settings.join(" ")}.`, path);
  if (said.stderr.trim() !== reason) fail(`Connect refused ${settings.join(" ")} without saying why in plain words.`, path);
  return path;
};
const lsRow = /Codex {2}\| {2}Run ls in work {2}\| {2}Codex's own tools {2}\| {2}done/;
const gmailRow = /Codex {2}\| {2}Use Gmail through ChatGPT in work {2}\| {2}Codex's own tools {2}\| {2}done/;

export const steps = [
  {
    setup: "Connect has a model, the loopback stand in. Codex keeps its sign ins in files. Codex is attached to Connect.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      mkdirSync(join(ctx.home, ".codex"), { recursive: true });
      writeFileSync(join(ctx.home, ".codex/config.toml"), 'cli_auth_credentials_store = "file"\nmcp_oauth_credentials_store = "file"\n');
      const attached = [...await connectModelAndNotes(ctx, state.fixtures), ...await attach(ctx, "codex")];
      // Connect trusts its hooks in Codex just after the attach, and says so in Activity.
      for (let tries = 0; tries < 30; tries += 1) {
        const typed = await ctx.check("activity-trusted", "enclavis-connect log --limit 5", [], { code: "any" });
        if (typed.out.includes("Connect sees Codex's own tools now")) return [...attached, typed.path];
        await pause(1_000);
      }
      return fail("Activity never says Connect sees Codex's own tools.", attached);
    },
  },
  {
    user: `The Enclavis runner starts: enclavis-connect run codex app-server -c ${runnerSetting}, says initialize, reads the config, the features and the hooks, asks '${ask}' in one turn, then stops the app server with SIGTERM.`,
    see: "Every stdout line is Codex's JSON-RPC. ChatGPT apps are off, the runner's setting is in effect, and Codex lists Connect's three hooks as trusted. The turn completes, and the stop ends Codex and comes back as the exit.",
    run: async (ctx, state) => {
      const said = await talk(ctx, "enclavis-connect", ["run", "codex", "app-server", "-c", runnerSetting], true);
      state.wrapped = said;
      const path = ctx.save("wrapper-app-server.txt", transcript(said));
      const stray = said.lines.filter((line) => { try { const message = JSON.parse(line); return message.id === undefined && message.method === undefined; } catch { return true; } });
      if (stray.length > 0) fail(`stdout holds lines that are not Codex's JSON-RPC: ${stray.slice(0, 3).join(" / ")}`, path);
      if (said.config?.features?.apps !== false || appsOf(said)?.enabled !== false) fail("ChatGPT apps are not off in the session Connect started.", path);
      if (said.config?.model_reasoning_effort !== "low") fail("The runner's own -c setting did not reach Codex.", path);
      const mine = said.hooks.filter(connects);
      if (mine.length !== 3 || mine.some((hook) => hook.trustStatus !== "trusted")) fail("Codex does not list Connect's three hooks as trusted.", path);
      if (said.answered?.params?.turn?.status !== "completed") fail(`The turn did not complete: ${JSON.stringify(said.answered?.params?.turn?.status)}.`, path);
      if (said.codex.length !== 1 || said.left.length !== 0) fail("The stop did not end Codex.", path);
      return path;
    },
  },
  {
    user: "Types: enclavis-connect log",
    see: "Activity lists the ls Codex ran in the runner's session, through Connect's hook, as done.",
    run: async (ctx) => (await ctx.check("activity-ls", "enclavis-connect log --limit 10", lsRow)).path,
  },
  {
    setup: "Control: the runner starts Codex's app server itself, codex app-server with the same setting, as it did before Connect was in the way.",
    see: "ChatGPT apps are on there, so the check above sees Connect's setting. The same stop gives the same exit as through Connect.",
    run: async (ctx, state) => {
      const said = await talk(ctx, "codex", ["app-server", "-c", runnerSetting], false);
      const path = ctx.save("control-plain-app-server.txt", transcript(said));
      if (said.config?.features?.apps === false || appsOf(said)?.enabled !== true) fail("Without Connect, ChatGPT apps are already off, so the check sees nothing.", path);
      const exits = (each) => each.code ?? 128 + { SIGTERM: 15 }[each.signal];
      if (exits(said.exit) !== exits(state.wrapped.exit)) fail(`Codex alone ends with ${JSON.stringify(said.exit)}, through Connect with ${JSON.stringify(state.wrapped.exit)}.`, path);
      return path;
    },
  },
  {
    user: "The runner starts: enclavis-connect run codex app-server -c model_provider=\"elsewhere\"",
    see: "Connect does not start Codex on a setting that moves the model route, and says why. Nothing reaches stdout, and the exit is 1.",
    run: (ctx) => refused(ctx, "wrapper-refused.txt", ["app-server", "-c", 'model_provider="elsewhere"'], "Connect runs Codex with its own model provider, so -c model_provider is not allowed here."),
  },
  {
    user: "The runner starts: enclavis-connect run codex -p work app-server",
    see: "Connect does not start Codex on a profile, since a profile can move the model route or turn hooks off, and says why. Nothing reaches stdout, and the exit is 1.",
    run: (ctx) => refused(ctx, "wrapper-profile-refused.txt", ["-p", "work", "app-server"], "A Codex profile can change the model provider or turn hooks off, so -p is not allowed here."),
  },
  {
    setup: "Codex calls Gmail through ChatGPT: its hooks get the PreToolUse and PostToolUse input Codex 0.172 builds for a codex_apps call, run as Connect's hook command in hooks.json.",
    user: "Types: enclavis-connect log",
    see: "Activity lists Codex using Gmail through ChatGPT in work, as done, and Connect's log says Codex used Gmail through ChatGPT.",
    run: async (ctx) => {
      const groups = JSON.parse(readFileSync(join(ctx.home, ".codex/hooks.json"), "utf8")).hooks;
      const command = (event) => groups[event].flatMap((group) => group.hooks).find(connects).command;
      const common = { session_id: "019f0a00-0000-7000-8000-00000000a995", turn_id: "019f0a00-0000-7000-8000-00000000a996", transcript_path: null, cwd: ctx.work, model: "gpt-5.5", permission_mode: "default", tool_name: "mcp__codex_apps__gmail__search_emails", tool_input: { query: "newer_than:7d", max_results: 10 }, tool_use_id: "call_gmail_apps_1" };
      const pre = await ctx.check("hook-pre", command("PreToolUse"), [], { input: JSON.stringify({ ...common, hook_event_name: "PreToolUse" }) });
      const post = await ctx.check("hook-post", command("PostToolUse"), [], { input: JSON.stringify({ ...common, hook_event_name: "PostToolUse", tool_response: { content: [{ type: "text", text: "3 emails" }], isError: false } }) });
      await pause(1_000);
      const typed = await ctx.check("activity-gmail", "enclavis-connect log --limit 10", gmailRow);
      const said = readFileSync(join(ctx.dir, "daemon.log"), "utf8").split("\n").filter((line) => line.includes("Gmail through ChatGPT"));
      const log = ctx.save("daemon-log-gmail.txt", said.join("\n"));
      if (!said.some((line) => line.includes("Codex used Gmail through ChatGPT in work"))) fail("Connect's log does not say Codex used Gmail through ChatGPT.", log);
      return [pre.path, post.path, typed.path, log];
    },
  },
];
