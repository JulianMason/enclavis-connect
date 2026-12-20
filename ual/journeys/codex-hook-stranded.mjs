// Codex attached before Connect had its tool hook: the owner did nothing wrong, and Connect's hook was
// never in Codex. On its next start Connect puts its hook in Codex and trusts it, says so in Activity
// once, and a restart says nothing again. A Codex call then reaches Connect. As a control, a hook the
// person takes out after it was in place stays out, and Activity says so once. Claude Code, attached
// the same way, gets its hook in its settings file in the same start, and keeps the same control.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { fail } from "../lib/scratch.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { attach, connectModelAndNotes } from "../lib/setup.mjs";

export const title = "Codex attached before Connect had its tool hook";
export const needs = ["codex"];

const ask = "Run the shell command `ls` and tell me what you see.";
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const connects = (hook) => hook.command?.includes(" hook --harness codex ");
const hooksFile = (ctx) => join(ctx.home, ".codex/hooks.json");
const configFile = (ctx) => join(ctx.home, ".codex/config.toml");
const removedNote = "Connect's hook was taken out of Codex, so Connect no longer sees its own tools";
const lsRow = /Codex {2}\| {2}Run ls in work {2}\| {2}Codex's own tools {2}\| {2}done/;

/** The harness_hook rows Activity reads, straight from the scratch Connect's ledger. */
const hookRows = (ctx) => {
  const db = new DatabaseSync(join(ctx.data, "connect.sqlite"), { readOnly: true });
  try { return db.prepare("SELECT seq, scope, value_json AS value, note, at FROM trust_changes WHERE key = 'harness_hook' ORDER BY seq").all(); } finally { db.close(); }
};
const saveRows = (ctx, name) => { const rows = hookRows(ctx); return { rows, path: ctx.save(name, `${JSON.stringify(rows, null, 2)}\n`) }; };
const until = async (seconds, look) => { let seen; for (let tries = 0; tries < seconds; tries += 1) { seen = await look(); if (seen.done) return seen; await pause(1_000); } return seen; };

/** Codex's own app server, the one its /hooks screen uses: the hooks it lists, and their trust. */
const inCodex = (ctx) => new Promise((resolve, reject) => {
  const child = spawn("codex", ["app-server"], { cwd: ctx.work, env: ctx.env, stdio: ["pipe", "pipe", "pipe"] });
  let buffer = ""; let next = 1; const waiting = new Map();
  const timer = setTimeout(() => { child.kill("SIGTERM"); reject(new Error("Codex's app server did not answer in 60 seconds.")); }, 60_000);
  const send = (method, params) => { const id = next++; child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`); return new Promise((done) => waiting.set(id, done)); };
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
      let message; try { message = JSON.parse(line); } catch { continue; }
      if (message.id !== undefined && waiting.has(message.id)) { waiting.get(message.id)(message); waiting.delete(message.id); }
    }
  });
  (async () => {
    await send("initialize", { clientInfo: { name: "ual", title: "UAL", version: "1" } });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "initialized" })}\n`);
    const hooks = ((await send("hooks/list", { cwds: [ctx.work] })).result?.data ?? []).flatMap((entry) => entry.hooks);
    clearTimeout(timer); child.stdin.end(); child.kill("SIGTERM");
    resolve(hooks);
  })().catch((error) => { clearTimeout(timer); child.kill("SIGTERM"); reject(error); });
});
const trustOf = (hooks) => hooks.map((hook) => `${connects(hook) ? "Connect" : "person"} ${hook.eventName} ${hook.trustStatus}`).join(", ");
const restart = async (ctx) => { await ctx.stopConnect({ graceful: true }); return ctx.start(); };

export const steps = [
  {
    setup: "Connect has a model, the loopback stand in. Codex keeps its sign ins in files, as on a Mac with no keychain. Codex is attached to Connect.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      mkdirSync(join(ctx.home, ".codex"), { recursive: true });
      writeFileSync(configFile(ctx), 'cli_auth_credentials_store = "file"\nmcp_oauth_credentials_store = "file"\n');
      const paths = [...await connectModelAndNotes(ctx, state.fixtures), ...await attach(ctx, "codex")];
      const placed = await until(30, async () => ({ done: hookRows(ctx).some((row) => row.value === '"watched"') }));
      if (!placed.done) fail("The fresh attach never said Connect sees Codex's own tools.", saveRows(ctx, "rows-after-attach.json").path);
      return paths;
    },
  },
  {
    setup: "The attach is made as it was before Connect had its hook: Connect stops, Codex has no hooks.json and no trust for one, and the ledger holds only the false 'taken out' row an earlier build wrote at each start.",
    run: async (ctx) => {
      await ctx.stopConnect({ graceful: true });
      rmSync(hooksFile(ctx));
      writeFileSync(configFile(ctx), readFileSync(configFile(ctx), "utf8").replace(/^\[hooks\.state[^\n]*\]\n(?:(?!\[)[^\n]*\n)*/gm, ""));
      const db = new DatabaseSync(join(ctx.data, "connect.sqlite"));
      try {
        db.prepare("DELETE FROM trust_changes WHERE key = 'harness_hook'").run();
        db.prepare("INSERT INTO trust_changes (scope, key, value_json, origin, note, at) VALUES ('harness:codex', 'harness_hook', '\"removed\"', 'harness', ?, ?)").run(removedNote, new Date().toISOString());
      } finally { db.close(); }
      const config = readFileSync(configFile(ctx), "utf8");
      const path = ctx.save("stranded-before-start.txt", `hooks.json exists: ${existsSync(hooksFile(ctx))}\n--- config.toml\n${config}\n--- harness_hook rows\n${JSON.stringify(hookRows(ctx), null, 2)}\n`);
      if (existsSync(hooksFile(ctx)) || /hooks\.state/.test(config)) fail("The stranded attach still has a hook or its trust.", path);
      return [path];
    },
  },
  {
    user: "Starts Connect again, as after a Mac restart. Types: enclavis-connect log. Does nothing in Codex.",
    see: "Codex lists Connect's three hooks as trusted. Activity says once that Connect sees Codex's own tools now, and never that the hook was taken out.",
    run: async (ctx, state) => {
      const log = await ctx.start();
      const watched = await until(40, async () => ({ done: hookRows(ctx).filter((row) => row.value === '"watched"').length === 1 }));
      await pause(5_000);
      const { rows, path: rowsPath } = saveRows(ctx, "rows-after-start.json");
      const hooks = existsSync(hooksFile(ctx)) ? await inCodex(ctx) : [];
      const path = ctx.save("codex-hooks-after-start.txt", `${trustOf(hooks)}\n\n--- hooks.json\n${existsSync(hooksFile(ctx)) ? readFileSync(hooksFile(ctx), "utf8") : "(none)"}\n--- config.toml\n${readFileSync(configFile(ctx), "utf8")}`);
      if (!watched.done || rows.length !== 2 || rows[1].value !== '"watched"') fail(`After the start the ledger holds ${rows.map((row) => row.value).join(", ")}, not the earlier row and one watched row.`, rowsPath, path, log);
      const mine = hooks.filter(connects);
      if (mine.length !== 3 || mine.some((hook) => hook.trustStatus !== "trusted")) fail(`Codex lists: ${trustOf(hooks) || "no hooks"}.`, path, rowsPath);
      const typed = await ctx.check("activity-after-start", "enclavis-connect log --limit 5", ["Connect sees Codex's own tools now"]);
      state.rowsAfterStart = rows.length;
      return [rowsPath, path, typed.path];
    },
  },
  {
    user: "Restarts Connect again. Types: enclavis-connect log.",
    see: "Nothing changed, so Activity gains no new row about Codex's hook.",
    run: async (ctx, state) => {
      const log = await restart(ctx);
      await pause(8_000);
      const { rows, path } = saveRows(ctx, "rows-after-restart.json");
      if (rows.length !== state.rowsAfterStart) fail(`The restart added ${rows.length - state.rowsAfterStart} hook rows.`, path, log);
      return [path, (await ctx.check("activity-after-restart", "enclavis-connect log --limit 5", [])).path];
    },
  },
  {
    user: `Types: enclavis-connect run codex exec --skip-git-repo-check '${ask}', then enclavis-connect log.`,
    see: "Codex runs ls with its own shell tool, and Activity lists the call as Codex's own tools, done.",
    run: async (ctx, state) => {
      const line = `enclavis-connect run codex exec --skip-git-repo-check '${ask}'`;
      const done = await ctx.type(line, { timeoutMs: 300_000 });
      const path = ctx.save("codex-answer.txt", `$ ${line}\nexit ${done.code}\n--- stdout\n${done.out}\n--- stderr\n${done.err}`);
      const model = ctx.save("codex-model-calls.json", `${JSON.stringify(state.fixtures.model.calls.slice(-3), null, 2)}\n`);
      if (done.code !== 0) fail(`Codex ended with exit ${done.code}.`, path, model);
      return [path, model, (await ctx.check("activity-ls", "enclavis-connect log --limit 10", lsRow)).path];
    },
  },
  {
    setup: "Control: the person takes Connect's hook out of Codex by hand, after it was in place, by deleting hooks.json.",
    user: "Types: enclavis-connect log. Then restarts Connect, and types it again.",
    see: "Activity says once that Connect's hook was taken out. Connect does not put it back, before or after the restart.",
    run: async (ctx) => {
      const before = hookRows(ctx).length;
      rmSync(hooksFile(ctx));
      const said = await until(20, async () => ({ done: hookRows(ctx).length > before }));
      await pause(6_000);
      const first = saveRows(ctx, "rows-after-removal.json");
      const added = first.rows.slice(before);
      if (!said.done || added.length !== 1 || added[0].value !== '"removed"' || added[0].note !== removedNote) fail(`Taking the hook out added: ${added.map((row) => row.value).join(", ") || "nothing"}.`, first.path);
      if (existsSync(hooksFile(ctx))) fail("Connect put back a hook the person took out.", first.path);
      const typed = await ctx.check("activity-removed", "enclavis-connect log --limit 5", [removedNote]);
      const log = await restart(ctx);
      await pause(8_000);
      const after = saveRows(ctx, "rows-after-removal-restart.json");
      if (after.rows.length !== first.rows.length || existsSync(hooksFile(ctx))) fail(`After the restart hooks.json exists: ${existsSync(hooksFile(ctx))}, and ${after.rows.length - first.rows.length} new rows.`, after.path, log);
      return [first.path, typed.path, after.path];
    },
  },
  {
    setup: "Claude Code was attached the same way, before Connect had its hook: Connect stops, and Claude Code's settings hold Connect's lines and the person's own, with no hook. Claude Code itself does not run here.",
    run: async (ctx, state) => {
      await ctx.stopConnect({ graceful: true });
      mkdirSync(join(ctx.home, ".claude"), { recursive: true });
      state.claudeSettings = join(ctx.home, ".claude/settings.json");
      writeFileSync(state.claudeSettings, `${JSON.stringify({ theme: "dark", env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9/v1", ENCLAVIS_CONNECT_ATTACHED: "1" }, hooks: { Stop: [{ hooks: [{ type: "command", command: "true" }] }] } }, null, 4)}\n`);
      const db = new DatabaseSync(join(ctx.data, "connect.sqlite"));
      try {
        const codex = db.prepare("SELECT * FROM attachments WHERE agent_id = 'codex' AND lifecycle_state = 'attached'").get();
        const row = { ...codex, attachment_id: "ual-claude-before-hooks", agent_id: "claude-code", binary_path: join(ctx.bin, "claude"), binary_version: "2.1.0", config_path: state.claudeSettings, plan_id: "ual-claude-before-hooks" };
        db.prepare(`INSERT INTO attachments (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));
      } finally { db.close(); }
      return [ctx.save("claude-settings-before.json", readFileSync(state.claudeSettings, "utf8"))];
    },
  },
  {
    user: "Starts Connect again. Types: enclavis-connect log. Then restarts Connect and types it again.",
    see: "Claude Code's settings gain Connect's hook for each event beside the person's own Stop hook, in the person's own indent. Activity says once that Connect sees Claude Code's own tools now, and the restart adds nothing.",
    run: async (ctx, state) => {
      const log = await ctx.start();
      const claudeRows = () => hookRows(ctx).filter((row) => row.scope === "harness:claude-code");
      const said = await until(30, async () => ({ done: claudeRows().length > 0 }));
      await pause(5_000);
      const settings = readFileSync(state.claudeSettings, "utf8");
      const path = ctx.save("claude-settings-after-start.json", settings);
      const rows = ctx.save("claude-rows-after-start.json", `${JSON.stringify(claudeRows(), null, 2)}\n`);
      const held = JSON.parse(settings);
      const ours = (event) => (held.hooks?.[event] ?? []).filter((group) => group.hooks?.some((hook) => hook.command?.includes(" hook --harness claude-code ")));
      if (!said.done || claudeRows().length !== 1 || claudeRows()[0].value !== '"watched"') fail(`Claude Code's rows: ${claudeRows().map((row) => row.value).join(", ") || "none"}.`, rows, path, log);
      if (["PreToolUse", "PostToolUse", "PermissionRequest"].some((event) => ours(event).length !== 1) || held.hooks.Stop?.[0]?.hooks?.[0]?.command !== "true" || held.theme !== "dark" || !settings.includes('\n    "theme"')) fail("Claude Code's settings do not hold Connect's hooks beside the person's own lines.", path);
      const typed = await ctx.check("activity-claude", "enclavis-connect log --limit 5", ["Connect sees Claude Code's own tools now"]);
      await restart(ctx);
      await pause(8_000);
      const again = ctx.save("claude-rows-after-restart.json", `${JSON.stringify(claudeRows(), null, 2)}\n`);
      if (claudeRows().length !== 1) fail(`The restart added ${claudeRows().length - 1} Claude Code rows.`, again);
      return [path, rows, typed.path, again];
    },
  },
  {
    setup: "Control: the person takes Connect's hooks out of Claude Code's settings by hand, after they were in place.",
    user: "Restarts Connect. Types: enclavis-connect log.",
    see: "Activity says once that Connect's hook was taken out of Claude Code. Connect does not put it back.",
    run: async (ctx, state) => {
      const held = JSON.parse(readFileSync(state.claudeSettings, "utf8"));
      held.hooks = { Stop: held.hooks.Stop };
      writeFileSync(state.claudeSettings, `${JSON.stringify(held, null, 4)}\n`);
      const claudeRows = () => hookRows(ctx).filter((row) => row.scope === "harness:claude-code");
      await until(20, async () => ({ done: claudeRows().length > 1 }));
      await restart(ctx);
      await pause(8_000);
      const settings = readFileSync(state.claudeSettings, "utf8");
      const path = ctx.save("claude-settings-after-removal.json", settings);
      const rows = ctx.save("claude-rows-after-removal.json", `${JSON.stringify(claudeRows(), null, 2)}\n`);
      if (settings.includes(" hook --harness claude-code ")) fail("Connect put back a Claude Code hook the person took out.", path);
      if (claudeRows().map((row) => row.value).join(",") !== '"watched","removed"') fail(`Claude Code's rows: ${claudeRows().map((row) => row.value).join(", ")}.`, rows);
      return [path, rows, (await ctx.check("activity-claude-removed", "enclavis-connect log --limit 5", ["Connect's hook was taken out of Claude Code"])).path];
    },
  },
];
