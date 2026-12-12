// Harness own tools, Codex: the owner attaches real Codex and does nothing else. Connect trusts its own
// hook in Codex, and only that one. Codex runs on the loopback model stand in, which asks for its own
// shell tool once, and Activity lists the call. A Connect update that moves its helper writes its hook
// anew in the same place and is trusted again, with no old trust left. A detach takes the trust out
// and leaves no empty trust table. As a control, Connect's hook put back by hand while Connect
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
/** The trust entries in Codex's settings file, by hook key. */
const stateKeys = (config) => [...config.matchAll(/^\[hooks\.state\."([^"]+)"\]$/gm)].map((match) => match[1]);
/** Entries that trust no hook of Connect's as Codex lists them now: left over, or pointing at someone else's hook. */
const inert = (config, hooks) => stateKeys(config).filter((key) => !hooks.some((hook) => hook.key === key && connects(hook) && hook.trustStatus === "trusted"));
const oldHelper = "'/Applications/Enclavis Connect Old.app/Contents/MacOS/connectd'";
const secondHook = { matcher: "*", hooks: [{ type: "command", command: "/usr/bin/true", timeout: 5 }] };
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
    setup: "The person adds a second hook of their own after Connect's. Connect is updated and the app moves: it stops, and the hook an earlier Connect wrote, from the old app's place with a 30 second ask, is the one Codex trusts, as that Connect trusted it. The new Connect starts.",
    see: "The new Connect writes its hook anew in the same place and trusts it in Codex again. Codex's settings hold exactly Connect's three entries, each for a hook it lists as trusted, and the person's two hooks stay as they were.",
    run: async (ctx, state) => {
      await ctx.stopConnect();
      const held = JSON.parse(readFileSync(hooksFile(ctx), "utf8"));
      const earlier = (group) => !connects(group.hooks[0]) ? group : { ...group, hooks: [{ ...group.hooks[0], command: group.hooks[0].command.replace(/^.*? hook --harness codex /, `${oldHelper} hook --harness codex `) }] };
      held.hooks = Object.fromEntries(Object.entries(held.hooks).map(([event, groups]) => [event, groups.map(earlier)]));
      held.hooks.PermissionRequest = held.hooks.PermissionRequest.map((group) => connects(group.hooks[0]) ? { ...group, hooks: [{ ...group.hooks[0], timeout: 30 }] } : group);
      held.hooks.PreToolUse.push(secondHook);
      writeFileSync(hooksFile(ctx), `${JSON.stringify(held, null, 2)}\n`);
      const trustedBefore = await inCodex(ctx, (hook) => connects(hook) && hook.trustStatus !== "trusted");
      const configBefore = readFileSync(join(ctx.home, ".codex/config.toml"), "utf8");
      const before = ctx.save("codex-hooks-earlier-connect.txt", `${trustOf(trustedBefore.hooks)}\n\n--- config.toml\n${configBefore}\n--- hooks.json\n${readFileSync(hooksFile(ctx), "utf8")}\n${trustedBefore.transcript}`);
      if (trustedBefore.wrote?.result === undefined) fail("The earlier Connect's hook could not be set up as trusted.", before);
      // Control: an update that took Connect's group out and put it last, as before this change, moves its place, so its old entry trusts the person's second hook.
      const appended = { ...held, hooks: { ...held.hooks, PreToolUse: [...held.hooks.PreToolUse.filter((group) => !connects(group.hooks[0])), ...held.hooks.PreToolUse.filter((group) => connects(group.hooks[0]))] } };
      writeFileSync(hooksFile(ctx), `${JSON.stringify(appended, null, 2)}\n`);
      const moved = await inCodex(ctx);
      const control = ctx.save("codex-hooks-moved-control.txt", `${trustOf(moved.hooks)}\ninert: ${inert(configBefore, moved.hooks).join(", ")}\n\n${moved.transcript}`);
      if (inert(configBefore, moved.hooks).length === 0) fail("The control found no left over trust when Connect's group moved, so the check sees nothing.", control);
      writeFileSync(hooksFile(ctx), `${JSON.stringify(held, null, 2)}\n`);
      const log = await ctx.start();
      const again = await until(30, async () => { const typed = await ctx.check("activity-trusted-again", "enclavis-connect log --limit 10", []); return { typed, done: typed.out.match(/Connect sees Codex's own tools now/g)?.length === 2 }; });
      if (!again.done) fail("Activity does not say Connect sees Codex's own tools a second time.", again.typed.path, log);
      const listed = await inCodex(ctx);
      const config = readFileSync(join(ctx.home, ".codex/config.toml"), "utf8");
      const hooksNow = JSON.parse(readFileSync(hooksFile(ctx), "utf8")).hooks;
      const path = ctx.save("codex-hooks-after-update.txt", `${trustOf(listed.hooks)}\ninert: ${inert(config, listed.hooks).join(", ")}\n\n--- config.toml\n${config}\n--- hooks.json\n${JSON.stringify(hooksNow, null, 2)}\n\n${listed.transcript}`);
      const asks = listed.hooks.find((hook) => connects(hook) && hook.eventName === "permissionRequest");
      if (listed.hooks.filter(connects).length !== 3 || listed.hooks.filter(connects).some((hook) => hook.trustStatus !== "trusted") || Number(asks?.timeoutSec) !== 60) fail(`After the update Codex lists: ${trustOf(listed.hooks)}, ask hook timeout ${asks?.timeoutSec}.`, path);
      if (stateKeys(config).length !== 3 || inert(config, listed.hooks).length > 0) fail(`After the update Codex's settings hold ${stateKeys(config).length} trust entries, ${inert(config, listed.hooks).length} of them for no hook of Connect's.`, path);
      if (config.includes("Enclavis Connect Old.app") || JSON.stringify(hooksNow).includes("Enclavis Connect Old.app") || !connects(hooksNow.PreToolUse[1].hooks[0]) || hooksNow.PreToolUse[2].hooks[0].command !== "/usr/bin/true") fail("Connect's hook is not in its old place with the new helper.", path);
      if (listed.hooks.filter((hook) => !connects(hook)).some((hook) => hook.trustStatus !== "untrusted")) fail(`The person's hooks changed: ${trustOf(listed.hooks)}.`, path);
      return [before, control, again.typed.path, path];
    },
  },
  {
    user: "Detaches Codex: enclavis-connect control agents.attach prepare, then commit with --confirm.",
    see: "Codex no longer lists Connect's hook, and its settings keep no trust for it and no empty trust table. The person's two hooks stay.",
    run: async (ctx, state) => {
      state.connectGroups = JSON.parse(readFileSync(hooksFile(ctx), "utf8")).hooks;
      // Control: the earlier Connect's trust left a bare trust table in the settings, which the check below must see gone.
      const configBefore = readFileSync(join(ctx.home, ".codex/config.toml"), "utf8");
      const before = ctx.save("codex-config-before-detach.txt", configBefore);
      if (!/^\[hooks\.state\]$/m.test(configBefore)) fail("Before the detach the settings hold no bare trust table, so the check below sees nothing.", before);
      const detached = await ctx.change("detach-codex", "agents.attach", { kind: "detach", agentId: "codex" }, { timeoutMs: 120_000 });
      if (detached.result.status !== "detached") fail(`Detaching Codex was not applied: ${detached.result.reason ?? detached.result.status}.`, detached.paths);
      const listed = await inCodex(ctx);
      const config = readFileSync(join(ctx.home, ".codex/config.toml"), "utf8");
      const path = ctx.save("codex-after-detach.txt", `${trustOf(listed.hooks)}\n\n--- config.toml\n${config}\n--- hooks.json\n${readFileSync(hooksFile(ctx), "utf8")}`);
      if (listed.hooks.some(connects) || /trusted_hash/.test(config) || /hooks\.state/.test(config) || listed.hooks.length !== 2) fail(`After detach Codex lists: ${trustOf(listed.hooks)}, and its settings still name hooks.state: ${/hooks\.state/.test(config)}.`, path);
      return [before, ...detached.paths, path];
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
