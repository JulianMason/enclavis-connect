// Harness own tools, Codex: the owner attaches real Codex and does nothing else. Connect trusts its own
// hook in Codex, and only that one. Codex runs on the loopback model stand in, which asks for its own
// shell tool once, and Activity lists the call. A Connect update that writes its hook anew is trusted
// again, and a detach takes the trust out. As a control, Connect's hook put back by hand while Connect
// is detached stays untrusted, and Codex does not run it.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fail } from "../lib/scratch.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { attach, connectModelAndNotes } from "../lib/setup.mjs";

export const title = "Harness own tools in Codex";
export const needs = ["codex"];

const ask = "Run the shell command `ls` and tell me what you see.";
const ownHook = { matcher: "*", hooks: [{ type: "command", command: "true", timeout: 5 }] };
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const connects = (hook) => hook.command?.includes(" hook --harness codex ");
const hooksFile = (ctx) => join(ctx.home, ".codex/hooks.json");
const card = async (ctx, name) => {
  const status = await ctx.check(name, "enclavis-connect status", []);
  return { path: status.path, agent: JSON.parse(status.out).product?.agentAccess?.agents?.find((agent) => agent.agentId === "codex") };
};
const until = async (seconds, look) => { let seen; for (let tries = 0; tries < seconds; tries += 1) { seen = await look(); if (seen.done) return seen; await pause(1_000); } return seen; };

/** Codex's own app server, the one its /hooks screen uses. Lists the hooks, and trusts those `pick` chooses. */
const inCodex = (ctx, pick = () => false) => new Promise((resolve, reject) => {
  const child = spawn("codex", ["app-server"], { cwd: ctx.work, env: ctx.env, stdio: ["pipe", "pipe", "pipe"] });
  const said = []; let buffer = ""; let next = 1; const waiting = new Map();
  const timer = setTimeout(() => { child.kill("SIGTERM"); reject(new Error("Codex's app server did not answer in 60 seconds.")); }, 60_000);
  const send = (method, params) => { const id = next++; child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`); return new Promise((done) => waiting.set(id, done)); };
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
      if (!line.trim()) continue;
      said.push(line);
      const message = JSON.parse(line);
      if (message.id !== undefined && waiting.has(message.id)) { waiting.get(message.id)(message); waiting.delete(message.id); }
    }
  });
  child.stderr.on("data", (chunk) => said.push(`stderr: ${chunk}`));
  (async () => {
    await send("initialize", { clientInfo: { name: "ual", title: "UAL", version: "1" } });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "initialized" })}\n`);
    const hooks = ((await send("hooks/list", { cwds: [ctx.work] })).result?.data ?? []).flatMap((entry) => entry.hooks);
    const chosen = hooks.filter(pick);
    const wrote = chosen.length === 0 ? undefined : await send("config/batchWrite", { edits: [{ keyPath: "hooks.state", value: Object.fromEntries(chosen.map((hook) => [hook.key, { trusted_hash: hook.currentHash }])), mergeStrategy: "upsert" }], reloadUserConfig: true });
    clearTimeout(timer); child.stdin.end(); child.kill("SIGTERM");
    resolve({ hooks, wrote, transcript: said.join("\n") });
  })().catch((error) => { clearTimeout(timer); child.kill("SIGTERM"); reject(error); });
});
const trustOf = (hooks) => hooks.map((hook) => `${connects(hook) ? "Connect" : "person"} ${hook.eventName} ${hook.trustStatus}`).join(", ");

const runLs = async (ctx, state, name, options = "") => {
  const line = `codex exec --skip-git-repo-check ${options}'${ask}'`;
  const done = await ctx.type(line, { timeoutMs: 300_000 });
  const path = ctx.save(`${name}.txt`, `$ ${line}\nexit ${done.code}\n--- stdout\n${done.out}\n--- stderr\n${done.err}`);
  const model = ctx.save(`${name}-model-calls.json`, `${JSON.stringify(state.fixtures.model.calls.slice(-3), null, 2)}\n`);
  if (done.code !== 0) fail(`Codex ended with exit ${done.code}.`, path, model);
  return [path, model];
};
const lsRow = /Codex {2}\| {2}Run ls in work {2}\| {2}Codex's own tools {2}\| {2}done/;

export const steps = [
  {
    setup: "Connect has a model, the loopback stand in. Codex keeps its sign ins in files, as on a Mac with no keychain, and has one hook of the person's own. Codex is attached to Connect.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      mkdirSync(join(ctx.home, ".codex"), { recursive: true });
      writeFileSync(join(ctx.home, ".codex/config.toml"), 'cli_auth_credentials_store = "file"\nmcp_oauth_credentials_store = "file"\n');
      writeFileSync(hooksFile(ctx), `${JSON.stringify({ hooks: { PreToolUse: [ownHook] } }, null, 2)}\n`);
      return [...await connectModelAndNotes(ctx, state.fixtures), ...await attach(ctx, "codex")];
    },
  },
  {
    user: "Types: enclavis-connect status, and reads Codex's card. Does nothing in Codex.",
    see: "The card says Connect sees Codex's own tools. Activity says so. Codex trusts Connect's three hooks, and the person's own hook stays as it was.",
    run: async (ctx) => {
      const watched = await until(20, async () => { const seen = await card(ctx, "status-watched"); return { ...seen, done: seen.agent?.ownTools === "watched" }; });
      if (!watched.done) fail(`Codex's card says ownTools is ${watched.agent?.ownTools}, not watched.`, watched.path);
      const typed = await ctx.check("activity-trusted", "enclavis-connect log --limit 5", ["Connect sees Codex's own tools now"]);
      const listed = await inCodex(ctx);
      const path = ctx.save("codex-hooks-after-attach.txt", `${trustOf(listed.hooks)}\n\n${listed.transcript}`);
      const mine = listed.hooks.filter(connects); const theirs = listed.hooks.filter((hook) => !connects(hook));
      if (mine.length !== 3 || mine.some((hook) => hook.trustStatus !== "trusted") || theirs.length !== 1 || theirs[0].trustStatus !== "untrusted") fail(`Codex lists: ${trustOf(listed.hooks)}.`, path);
      return [watched.path, typed.path, path];
    },
  },
  {
    user: `Types: codex exec --skip-git-repo-check '${ask}'`,
    see: "Codex runs ls with its own shell tool and answers.",
    run: (ctx, state) => runLs(ctx, state, "codex-answer"),
  },
  {
    user: "Types: enclavis-connect log",
    see: "Activity lists Codex running ls in work with its own tools, as done.",
    run: async (ctx) => (await ctx.check("activity-ls", "enclavis-connect log --limit 10", lsRow)).path,
  },
  {
    setup: "Connect is updated: it stops, and the hook an earlier Connect wrote is the one Codex trusts. Its ask waited 30 seconds, not 60. The new Connect starts.",
    see: "The new Connect writes its hook anew and trusts it in Codex again. Activity says Connect sees Codex's own tools now.",
    run: async (ctx) => {
      await ctx.stopConnect();
      const held = JSON.parse(readFileSync(hooksFile(ctx), "utf8"));
      held.hooks.PermissionRequest = held.hooks.PermissionRequest.map((group) => connects(group.hooks[0]) ? { ...group, hooks: [{ ...group.hooks[0], timeout: 30 }] } : group);
      writeFileSync(hooksFile(ctx), `${JSON.stringify(held, null, 2)}\n`);
      const earlier = await inCodex(ctx, (hook) => connects(hook) && hook.trustStatus !== "trusted");
      const before = ctx.save("codex-hooks-earlier-connect.txt", `${trustOf(earlier.hooks)}\n\n${earlier.transcript}`);
      if (earlier.wrote?.result === undefined) fail("The earlier Connect's hook could not be set up as trusted.", before);
      const log = await ctx.start();
      const again = await until(30, async () => { const typed = await ctx.check("activity-trusted-again", "enclavis-connect log --limit 10", []); return { typed, done: typed.out.match(/Connect sees Codex's own tools now/g)?.length === 2 }; });
      if (!again.done) fail("Activity does not say Connect sees Codex's own tools a second time.", again.typed.path, log);
      const listed = await inCodex(ctx);
      const path = ctx.save("codex-hooks-after-update.txt", `${trustOf(listed.hooks)}\n\n${listed.transcript}`);
      const asks = listed.hooks.find((hook) => connects(hook) && hook.eventName === "permissionRequest");
      if (listed.hooks.filter(connects).some((hook) => hook.trustStatus !== "trusted") || Number(asks?.timeoutSec) !== 60) fail(`After the update Codex lists: ${trustOf(listed.hooks)}, ask hook timeout ${asks?.timeoutSec}.`, path);
      return [before, again.typed.path, path];
    },
  },
  {
    user: "Detaches Codex: enclavis-connect control agents.attach prepare, then commit with --confirm.",
    see: "Codex no longer lists Connect's hook, and its settings keep no trust for it. The person's own hook stays.",
    run: async (ctx, state) => {
      state.connectGroups = JSON.parse(readFileSync(hooksFile(ctx), "utf8")).hooks;
      const detached = await ctx.change("detach-codex", "agents.attach", { kind: "detach", agentId: "codex" }, { timeoutMs: 120_000 });
      if (detached.result.status !== "detached") fail(`Detaching Codex was not applied: ${detached.result.reason ?? detached.result.status}.`, detached.paths);
      const listed = await inCodex(ctx);
      const config = readFileSync(join(ctx.home, ".codex/config.toml"), "utf8");
      const path = ctx.save("codex-after-detach.txt", `${trustOf(listed.hooks)}\n\n--- config.toml\n${config}\n--- hooks.json\n${readFileSync(hooksFile(ctx), "utf8")}`);
      if (listed.hooks.some(connects) || /trusted_hash/.test(config) || listed.hooks.length !== 1) fail(`After detach Codex lists: ${trustOf(listed.hooks)}, and its settings say trusted_hash ${/trusted_hash/.test(config)}.`, path);
      return [...detached.paths, path];
    },
  },
  {
    setup: "Control: Connect's hook is put back in Codex by hand, exactly as Connect wrote it, while Connect is detached. Nobody trusts it.",
    user: `Types: codex exec --skip-git-repo-check -c model_provider=ual (the stand in) '${ask}', then enclavis-connect log.`,
    see: "Codex lists the hook as untrusted and does not run it, so Activity gains no new ls row.",
    run: async (ctx, state) => {
      writeFileSync(hooksFile(ctx), `${JSON.stringify({ hooks: state.connectGroups }, null, 2)}\n`);
      const listed = await inCodex(ctx);
      const path = ctx.save("codex-hooks-control.txt", `${trustOf(listed.hooks)}\n\n${listed.transcript}`);
      if (listed.hooks.filter(connects).length !== 3 || listed.hooks.filter(connects).some((hook) => hook.trustStatus !== "untrusted")) fail(`For the control Codex lists: ${trustOf(listed.hooks)}.`, path);
      // Detached, Codex has no Connect model, so the person points it at the stand in for this one run.
      const ran = await runLs(ctx, state, "codex-answer-control", `-c model_provider=ual -c 'model_providers.ual={name="UAL",base_url="${state.fixtures.origin}/v1",wire_api="responses"}' -m echo `);
      await pause(3_000);
      const typed = await ctx.check("activity-control", "enclavis-connect log --limit 20", []);
      if ((typed.out.match(new RegExp(lsRow.source, "g")) ?? []).length !== 1) fail("Activity gained an ls row from a hook nobody trusted.", typed.path, ...ran);
      return [path, ...ran, typed.path];
    },
  },
];
