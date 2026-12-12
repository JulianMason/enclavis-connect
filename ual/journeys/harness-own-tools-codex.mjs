// Harness own tools, Codex: the owner attaches real Codex, trusts Connect's hooks inside Codex,
// and asks Codex to run a shell command. Codex runs on the loopback model stand in, which asks for
// its own shell tool once. Connect's hook sees the call, and Activity lists it with its result.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fail } from "../lib/scratch.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { attach, connectModelAndNotes } from "../lib/setup.mjs";

export const title = "Harness own tools in Codex";
export const needs = ["codex"];

const ask = "Run the shell command `ls` and tell me what you see.";
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const card = async (ctx, name) => {
  const status = await ctx.check(name, "enclavis-connect status", []);
  return { path: status.path, agent: JSON.parse(status.out).product?.agentAccess?.agents?.find((agent) => agent.agentId === "codex") };
};

/** Codex's own app server, the one its /hooks screen uses: list the hooks, then trust the chosen ones. */
const trustInCodex = (ctx) => new Promise((resolve, reject) => {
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
    const listed = await send("hooks/list", { cwds: [ctx.work] });
    const hooks = (listed.result?.data ?? []).flatMap((entry) => entry.hooks).filter((hook) => hook.handler?.command?.includes(" hook --harness codex ") && hook.trustStatus !== "trusted");
    const wrote = hooks.length === 0 ? undefined : await send("config/batchWrite", { edits: [{ keyPath: "hooks.state", value: Object.fromEntries(hooks.map((hook) => [hook.key, { trusted_hash: hook.currentHash }])), mergeStrategy: "upsert" }], reloadUserConfig: true });
    clearTimeout(timer); child.stdin.end(); child.kill("SIGTERM");
    resolve({ hooks, wrote, transcript: said.join("\n") });
  })().catch((error) => { clearTimeout(timer); child.kill("SIGTERM"); reject(error); });
});

export const steps = [
  {
    setup: "Connect has a model, the loopback stand in. Codex keeps its sign ins in files, as on a Mac with no keychain. Codex is attached to Connect.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      mkdirSync(join(ctx.home, ".codex"), { recursive: true });
      writeFileSync(join(ctx.home, ".codex/config.toml"), 'cli_auth_credentials_store = "file"\nmcp_oauth_credentials_store = "file"\n');
      return [...await connectModelAndNotes(ctx, state.fixtures), ...await attach(ctx, "codex")];
    },
  },
  {
    user: "Types: enclavis-connect status, and reads Codex's card.",
    see: "Codex's card says to trust Connect's hooks in Codex with /hooks.",
    run: async (ctx) => {
      const { path, agent } = await card(ctx, "status-needs-trust");
      if (agent?.ownTools !== "needs_trust") fail(`Codex's card says ownTools is ${agent?.ownTools}, not needs_trust.`, path);
      return path;
    },
  },
  {
    user: "Trusts Connect's hooks inside Codex, through the same Codex app server calls its /hooks screen makes.",
    see: "Codex lists Connect's three hooks as not yet trusted and keeps the person's trust. Activity says Connect sees Codex's own tools now.",
    run: async (ctx) => {
      const trusted = await trustInCodex(ctx);
      const path = ctx.save("codex-hooks-trust.txt", trusted.transcript);
      if (trusted.hooks.length !== 3 || trusted.wrote?.result === undefined) fail(`Codex listed ${trusted.hooks.length} of Connect's hooks to trust, and the write said ${JSON.stringify(trusted.wrote?.error ?? null)}.`, path);
      let typed;
      for (let tries = 0; tries < 10; tries += 1) {
        await pause(1_000);
        typed = await ctx.check("activity-trusted", "enclavis-connect log --limit 5", []);
        if (typed.out.includes("Connect sees Codex's own tools now")) break;
      }
      if (!typed.out.includes("Connect sees Codex's own tools now")) fail("Activity does not say Connect sees Codex's own tools.", typed.path, path);
      const { path: statusPath, agent } = await card(ctx, "status-watched");
      if (agent?.ownTools !== "watched") fail(`Codex's card says ownTools is ${agent?.ownTools}, not watched.`, statusPath);
      return [path, typed.path, statusPath];
    },
  },
  {
    user: `Types: codex exec --skip-git-repo-check "${ask}"`,
    see: "Codex runs ls with its own shell tool and answers.",
    run: async (ctx, state) => {
      const done = await ctx.type(`codex exec --skip-git-repo-check "${ask}"`, { timeoutMs: 300_000 });
      const path = ctx.save("codex-answer.txt", `$ codex exec --skip-git-repo-check "${ask}"\nexit ${done.code}\n--- stdout\n${done.out}\n--- stderr\n${done.err}`);
      const model = ctx.save("model-calls.json", `${JSON.stringify(state.fixtures.model.calls.slice(-3), null, 2)}\n`);
      if (done.code !== 0) fail(`Codex ended with exit ${done.code}.`, path, model);
      return [path, model];
    },
  },
  {
    user: "Types: enclavis-connect log",
    see: "Activity lists Codex running ls in work with its own tools, as done.",
    run: async (ctx) => (await ctx.check("activity-ls", "enclavis-connect log --limit 10", /Codex {2}\| {2}Run ls in work {2}\| {2}Codex's own tools {2}\| {2}done/)).path,
  },
];
