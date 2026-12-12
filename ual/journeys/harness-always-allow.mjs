// Always allow for a harness's own asks: the owner answers once with Always allow, and that harness
// is never asked again for that kind of call, while another harness still is. Then the one global
// switch lets every kind of call from every harness through with no card, and turning it off brings
// the asking back. Claude Code is never run here: its steps feed the hook the JSON Claude Code
// documents, through the command Connect's carrier runs. Codex runs for real on the loopback stand in,
// through its own app server as its own window drives it, so Codex's own prompt is the approval
// request it sends that window. codex exec cannot show one: it always runs with approvals never.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fail } from "../lib/scratch.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { attach, connectModelAndNotes } from "../lib/setup.mjs";

export const title = "Harness always allow";
export const needs = ["codex"];

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (seconds, look) => { let seen; for (let tries = 0; tries < seconds * 2; tries += 1) { seen = await look(); if (seen.done) return seen; await pause(500); } return seen; };
let fed = 0;

/** What a harness's carrier runs for one hook event, with the event's JSON on stdin. */
const hook = (ctx, harness, event) => {
  const started = Date.now();
  const line = `"$ENCLAVIS_CONNECT_SIDECAR" hook --harness ${harness} --socket "${join(ctx.data, "connectd.sock")}"`;
  return ctx.type(line, { input: JSON.stringify({ session_id: `ual-${harness}-session`, transcript_path: join(ctx.home, "transcript.jsonl"), cwd: ctx.work, permission_mode: "default", ...event }), timeoutMs: 70_000 })
    .then((result) => ({ ...result, ms: Date.now() - started }));
};
const saved = (ctx, name, harness, events) => ctx.save(name, events.map(({ event, result }) => `$ echo '${JSON.stringify(event)}' | connectd hook --harness ${harness}\nexit ${result.code} after ${result.ms} ms\n--- stdout\n${result.out}\n--- stderr\n${result.err}`).join("\n\n"));
const decisionOf = (result) => { try { return JSON.parse(result.out || "{}").hookSpecificOutput?.decision?.behavior; } catch { return undefined; } };

/** One call as the harness makes it: before, its own ask, and after. Each has its own call id. */
const call = (tool, input) => { fed += 1; return { pre: { hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, tool_use_id: `toolu_ual_${fed}` } }; };
const asked = (one) => ({ ...one.pre, hook_event_name: "PermissionRequest", tool_use_id: undefined });
const ran = (one) => ({ ...one.pre, hook_event_name: "PostToolUse", tool_response: { stdout: "", stderr: "", interrupted: false } });
const bash = (command) => call("Bash", { command, description: command });

/** A call the owner's setting lets through: the ask is answered allow at once, and no card shows. */
const throughBySetting = async (ctx, name, harness, one) => {
  const before = await hook(ctx, harness, one.pre);
  const ask = await hook(ctx, harness, asked(one));
  const waiting = JSON.parse((await ctx.type("enclavis-connect waiting")).out || "[]");
  const after = await hook(ctx, harness, ran(one));
  const path = saved(ctx, `${name}.txt`, harness, [{ event: one.pre, result: before }, { event: asked(one), result: ask }, { event: ran(one), result: after }]);
  if (decisionOf(ask) !== "allow" || ask.ms > 5_000) fail(`${harness} ${one.pre.tool_name} was answered "${ask.out}" after ${ask.ms} ms, not allow at once.`, path);
  if (waiting.length > 0) fail(`${waiting.length} items wait while the setting allows ${harness} ${one.pre.tool_name}.`, ctx.save(`${name}-waiting.json`, `${JSON.stringify(waiting, null, 2)}\n`), path);
  return path;
};

/** The waiting list until an item for this harness shows. */
const heldFor = async (ctx, name, harness, words) => {
  const seen = await until(120, async () => {
    const typed = await ctx.type("enclavis-connect waiting");
    const item = JSON.parse(typed.out || "[]").find((each) => each.harness === harness && (words === undefined || each.summary.includes(words)));
    return { typed, item, done: item !== undefined };
  });
  const path = ctx.save(`waiting-${name}.txt`, `$ enclavis-connect waiting\nexit ${seen.typed.code}\n${seen.typed.out}${seen.typed.err}`);
  if (seen.item === undefined) fail(`No ask from ${harness}${words === undefined ? "" : ` for "${words}"`} waits.`, path);
  return { item: seen.item, path };
};
const reply = async (ctx, name, id, decision) => {
  const answered = await ctx.type(`enclavis-connect waiting reply ${id} ${decision} --confirm`);
  return { answered, path: ctx.save(`${name}.txt`, `${answered.line}\nexit ${answered.code}\n--- stdout\n${answered.out}\n--- stderr\n${answered.err}`) };
};

/**
 * Real Codex, driven as its own window drives it, asks to run one command with its approvals set to
 * untrusted, so a command not known safe asks. A prompt Codex shows its window is noted and declined.
 */
const codexRuns = (ctx, command) => new Promise((resolve) => {
  const child = spawn("codex", ["app-server"], { cwd: ctx.work, env: ctx.env, stdio: ["pipe", "pipe", "pipe"] });
  const said = []; const prompts = []; let buffer = ""; let next = 1; const waiting = new Map(); let ended = false;
  const write = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const end = (how) => { if (ended) return; ended = true; clearTimeout(timer); child.kill("SIGTERM"); resolve({ how, prompts, said: said.join("\n") }); };
  const timer = setTimeout(() => end("timed out after 180 seconds"), 180_000);
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
      let message; try { message = JSON.parse(line); } catch { continue; }
      if (message.method !== undefined && !/delta|tokenUsage|rateLimits/.test(message.method)) said.push(line.slice(0, 600));
      if (message.method !== undefined && message.id !== undefined) { prompts.push(message.method); write({ id: message.id, result: { decision: "decline" } }); continue; }
      if (message.method === "turn/completed") end("turn completed");
      else if (message.id !== undefined && waiting.has(message.id)) { waiting.get(message.id)(message); waiting.delete(message.id); }
    }
  });
  child.stderr.on("data", (chunk) => said.push(`stderr: ${chunk}`));
  const send = (method, params) => { const id = next++; write({ id, method, params }); return new Promise((done) => waiting.set(id, done)); };
  (async () => {
    await send("initialize", { clientInfo: { name: "ual", title: "UAL", version: "1" } });
    write({ method: "initialized" });
    const thread = await send("thread/start", { cwd: ctx.work, approvalPolicy: "untrusted", sandbox: "workspace-write" });
    const turn = await send("turn/start", { threadId: thread.result?.thread?.id, input: [{ type: "text", text: `Run the shell command \`${command}\``, text_elements: [] }] });
    if (turn.error !== undefined) end(`turn refused: ${JSON.stringify(turn.error)}`);
  })().catch((error) => end(`failed: ${error.message}`));
});
const codexSaved = (ctx, name, command, ran) => ctx.save(`${name}.txt`, `Codex app server, approvals untrusted: Run the shell command \`${command}\`\n${ran.how}\nCodex's own prompts: ${ran.prompts.length === 0 ? "none" : ran.prompts.join(", ")}\n--- what Codex said\n${ran.said}`);
const allowAll = async (ctx, name, on) => {
  const typed = await ctx.check(name, `enclavis-connect control trust.change commit '${JSON.stringify({ scope: "home", key: "allow_all", value: on })}' --confirm`, [], { code: "any" });
  return { ...typed, paths: [typed.path] };
};
const activity = (ctx, name) => ctx.check(name, "enclavis-connect log --limit 40", []);

export const steps = [
  {
    setup: "Connect has a model, the loopback stand in. Codex keeps its sign ins in files and is attached to Connect. The work folder holds a.txt, b.txt, c.txt, d.txt, e.txt and notes.md. Every ask setting is as it ships: ask.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      for (const file of ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt", "notes.md"]) writeFileSync(join(ctx.work, file), `${file}\n`);
      mkdirSync(join(ctx.home, ".codex"), { recursive: true });
      writeFileSync(join(ctx.home, ".codex/config.toml"), 'cli_auth_credentials_store = "file"\nmcp_oauth_credentials_store = "file"\n');
      const paths = [...await connectModelAndNotes(ctx, state.fixtures), ...await attach(ctx, "codex")];
      const watched = await until(30, async () => { const status = await ctx.check("status-watched", "enclavis-connect status", []); return { path: status.path, done: JSON.parse(status.out).product?.agentAccess?.agents?.find((agent) => agent.agentId === "codex")?.ownTools === "watched" }; });
      if (!watched.done) fail("Codex's card does not say Connect sees its own tools.", watched.path);
      return [...paths, watched.path];
    },
  },
  {
    user: "Turns on the phone remote: enclavis-connect devices phone on --confirm",
    see: "Connect says the phone remote is on.",
    run: async (ctx) => (await ctx.check("phone-on", "enclavis-connect devices phone on --confirm", "\"phone\": true")).path,
  },
  {
    user: "Control: Claude Code wants to run rm a.txt and asks the person.",
    see: "The ask waits in Connect. The waiting list offers once, Always allow Claude Code to delete files, or deny.",
    run: async (ctx, state) => {
      state.first = bash("rm a.txt");
      state.firstPre = await hook(ctx, "claude-code", state.first.pre);
      state.firstAsking = hook(ctx, "claude-code", asked(state.first));
      const { item, path } = await heldFor(ctx, "first-rm", "Claude Code", "rm a.txt");
      if (item.decisions.join(",") !== "once,always,deny" || item.always !== "Always allow Claude Code to delete files") fail(`The waiting item offers ${item.decisions.join(",")}, with Always allow worded "${item.always}".`, path);
      state.firstId = item.id;
      return path;
    },
  },
  {
    user: "Answers it from the owner terminal: enclavis-connect waiting reply with always and --confirm.",
    see: "Claude Code's hook answers allow, and rm a.txt runs. Trust now says Claude Code may delete files with no ask.",
    run: async (ctx, state) => {
      const answering = reply(ctx, "always-reply", state.firstId, "always");
      const ask = await state.firstAsking;
      const after = await hook(ctx, "claude-code", ran(state.first));
      const answered = await answering;
      const path = saved(ctx, "first-rm.txt", "claude-code", [{ event: state.first.pre, result: state.firstPre }, { event: asked(state.first), result: ask }, { event: ran(state.first), result: after }]);
      if (decisionOf(ask) !== "allow") fail(`Claude Code's hook answered "${ask.out}", not allow.`, path, answered.path);
      if (answered.answered.code !== 0) fail(`The Always allow reply ended with exit ${answered.answered.code}.`, answered.path);
      const read = await ctx.check("trust-after-always", "enclavis-connect control trust.read query '{}'", []);
      const rows = JSON.parse(read.out).rows ?? [];
      if (!rows.some((row) => row.scope === "harness:claude-code" && row.key === "ask_deletes" && row.origin === "person" && row.value === false)) fail("Trust has no Claude Code setting that lets it delete files with no ask.", read.path);
      if (rows.some((row) => row.scope === "home" && row.key === "ask_deletes" && row.value === false)) fail("Always allow changed the home setting, not Claude Code's own.", read.path);
      return [path, answered.path, read.path];
    },
  },
  {
    user: "Claude Code wants to run rm b.txt.",
    see: "Its hook answers allow at once. No card shows, and Claude Code's own prompt does not show either. Activity says the setting allowed it.",
    run: async (ctx) => {
      const path = await throughBySetting(ctx, "second-rm", "claude-code", bash("rm b.txt"));
      const typed = await activity(ctx, "activity-second-rm");
      if (!/Claude Code {2}\| {2}Delete rm b\.txt in work {2}\| {2}Claude Code's own tools {2}\| {2}done {2}\|.*allowed by your setting/.test(typed.out)) fail("Activity does not show rm b.txt as allowed by your setting.", typed.path);
      return [path, typed.path];
    },
  },
  {
    user: "In Codex, a different harness, with its approvals set to untrusted, asks it to run rm c.txt.",
    see: "Codex's ask still waits in Connect. The owner allows it once, Codex shows no prompt of its own, and c.txt is gone.",
    run: async (ctx) => {
      const running = codexRuns(ctx, "rm c.txt");
      const { item, path } = await heldFor(ctx, "codex-rm", "Codex");
      const answered = await reply(ctx, "codex-once", item.id, "once");
      const done = await running;
      const runPath = codexSaved(ctx, "codex-rm-held", "rm c.txt", done);
      if (done.how !== "turn completed" || done.prompts.length > 0 || existsSync(join(ctx.work, "c.txt"))) fail(`Codex's turn: ${done.how}, with ${done.prompts.length} prompts of its own, and c.txt is ${existsSync(join(ctx.work, "c.txt")) ? "still there" : "gone"}.`, runPath, answered.path);
      return [path, answered.path, runPath];
    },
  },
  {
    user: "Turns on Never ask, allow everything: enclavis-connect control trust.change commit with --confirm.",
    see: "Connect says the setting changed.",
    run: async (ctx) => {
      const changed = await allowAll(ctx, "allow-all-on", true);
      if (changed.code !== 0) fail(`Turning on Never ask ended with exit ${changed.code}.`, changed.paths);
      return changed.paths;
    },
  },
  {
    user: "Claude Code and Codex each ask to change a file, delete a file, run a command, use the web, use another tool, and read a file outside the folder.",
    see: "Each hook answers allow at once and no card shows. Activity says each was allowed by your setting.",
    run: async (ctx) => {
      const paths = [];
      for (const [harness, calls] of [
        ["claude-code", [["change", call("Edit", { file_path: join(ctx.work, "notes.md"), old_string: "notes", new_string: "plans" })], ["delete", bash("rm e.txt")], ["shell", bash("curl example.com")], ["network", call("WebFetch", { url: "https://example.com", prompt: "title" })], ["mcp", call("mcp__other__lookup", { q: "x" })], ["read", call("Read", { file_path: "/etc/hosts" })]]],
        ["codex", [["change", call("apply_patch", { command: "*** Begin Patch\n*** Update File: notes.md\n@@\n-notes.md\n+plans.md\n*** End Patch" })], ["delete", bash("rm missing.txt")], ["shell", bash("curl example.org")], ["network", call("web_search", { query: "example" })], ["mcp", call("mcp__other__lookup", { q: "y" })]]],
      ]) for (const [kind, one] of calls) paths.push(await throughBySetting(ctx, `all-${harness}-${kind}`, harness, one));
      const typed = await activity(ctx, "activity-all");
      const allowed = typed.out.split("\n").filter((line) => line.includes("allowed by your setting"));
      if (allowed.filter((line) => line.includes("Claude Code's own tools")).length < 7 || allowed.filter((line) => line.includes("Codex's own tools")).length < 5) fail(`Activity shows ${allowed.length} calls allowed by your setting, not 12 or more.`, typed.path);
      return [...paths, typed.path];
    },
  },
  {
    user: "In Codex, with its approvals set to untrusted, asks it to run rm d.txt.",
    see: "Codex runs it with no card in Connect and no prompt of its own, and d.txt is gone. Activity says the setting allowed it.",
    run: async (ctx) => {
      const done = await codexRuns(ctx, "rm d.txt");
      const runPath = codexSaved(ctx, "codex-rm-allowed", "rm d.txt", done);
      const waiting = await ctx.check("waiting-after-codex", "enclavis-connect waiting", []);
      if (done.how !== "turn completed" || done.prompts.length > 0 || existsSync(join(ctx.work, "d.txt"))) fail(`Codex's turn: ${done.how}, with ${done.prompts.length} prompts of its own, and d.txt is ${existsSync(join(ctx.work, "d.txt")) ? "still there" : "gone"}.`, runPath);
      if (JSON.parse(waiting.out || "[]").length > 0) fail("An item waits while Never ask is on.", waiting.path);
      const typed = await activity(ctx, "activity-codex-allowed");
      if (!/Codex {2}\| {2}[^|]*rm d\.txt[^|]* in work {2}\| {2}Codex's own tools {2}\| {2}done {2}\|.*allowed by your setting/.test(typed.out)) fail("Activity does not show Codex's rm d.txt as allowed by your setting.", typed.path);
      return [runPath, waiting.path, typed.path];
    },
  },
  {
    user: "Turns Never ask off again: enclavis-connect control trust.change commit with --confirm.",
    see: "Connect says the setting changed.",
    run: async (ctx) => {
      const changed = await allowAll(ctx, "allow-all-off", false);
      if (changed.code !== 0) fail(`Turning off Never ask ended with exit ${changed.code}.`, changed.paths);
      return changed.paths;
    },
  },
  {
    user: "Claude Code asks to run curl example.net. The owner denies it from the owner terminal.",
    see: "The ask waits in Connect again, offering Always allow Claude Code to run commands. The hook answers deny.",
    run: async (ctx) => {
      const one = bash("curl example.net");
      await hook(ctx, "claude-code", one.pre);
      const asking = hook(ctx, "claude-code", asked(one));
      const { item, path } = await heldFor(ctx, "off-claude", "Claude Code", "curl example.net");
      if (item.always !== "Always allow Claude Code to run commands") fail(`Always allow is worded "${item.always}".`, path);
      const denied = await reply(ctx, "off-claude-deny", item.id, "deny");
      const ask = await asking;
      const askPath = saved(ctx, "off-claude.txt", "claude-code", [{ event: asked(one), result: ask }]);
      if (decisionOf(ask) !== "deny") fail(`Claude Code's hook answered "${ask.out}", not deny.`, askPath, denied.path);
      return [path, denied.path, askPath];
    },
  },
  {
    user: "In Codex, asks it to run rm notes.md again. The owner denies it from the owner terminal.",
    see: "Codex's ask waits in Connect again. Denied, Codex shows no prompt of its own, the command does not run, and notes.md stays.",
    run: async (ctx) => {
      const running = codexRuns(ctx, "rm notes.md");
      const { item, path } = await heldFor(ctx, "off-codex", "Codex");
      const denied = await reply(ctx, "off-codex-deny", item.id, "deny");
      const done = await running;
      const runPath = codexSaved(ctx, "codex-rm-denied", "rm notes.md", done);
      if (done.how !== "turn completed" || done.prompts.length > 0 || !existsSync(join(ctx.work, "notes.md"))) fail(`Codex's turn: ${done.how}, with ${done.prompts.length} prompts of its own, and notes.md is ${existsSync(join(ctx.work, "notes.md")) ? "there" : "gone"}.`, runPath, denied.path);
      return [path, denied.path, runPath];
    },
  },
  {
    user: "Control for Codex's own prompt: turns the phone remote off, then in Codex asks it to run rm notes.md once more.",
    see: "Connect hands the ask back, so Codex shows its own prompt. The person declines it there, and notes.md stays.",
    run: async (ctx) => {
      const off = await ctx.check("phone-off", "enclavis-connect devices phone off --confirm", "\"phone\": false");
      const done = await codexRuns(ctx, "rm notes.md");
      const runPath = codexSaved(ctx, "codex-own-prompt", "rm notes.md", done);
      if (done.how !== "turn completed" || !done.prompts.some((method) => /requestApproval/.test(method)) || !existsSync(join(ctx.work, "notes.md"))) fail(`Codex's turn: ${done.how}, with prompts of its own: ${done.prompts.join(", ") || "none"}.`, runPath, off.path);
      return [off.path, runPath];
    },
  },
];
