// Held folder refusal: when a teammate asks one of the owner's agents, the Enclavis runner runs that turn
// in its own scratch/held/<chat id> folder. There Connect refuses every tool server call but the runner's
// own, Connect's own tools too, so a teammate's ask cannot use the owner's tools. Claude Code and Codex
// are never run here: each call feeds Connect's hook the JSON that harness documents for PreToolUse,
// through the command its carrier runs. OpenCode's calls go through the plugin Connect writes at attach,
// whose before hook a small driver calls as OpenCode 1.x does. The runner home is named through a link,
// so Connect must match the real folder, not the text of the path.
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fail } from "../lib/scratch.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { attach, connectModelAndNotes } from "../lib/setup.mjs";

export const title = "Held folder refusal";
export const needs = ["opencode"];

const refusal = "Connect does not let a teammate's ask use the owner's own tools.";
const harnesses = ["claude-code", "codex", "opencode"];
const shown = { "claude-code": "Claude Code", codex: "Codex", opencode: "OpenCode" };
let fed = 0;

// The driver loads Connect's OpenCode plugin and calls its before hook as OpenCode 1.x does. It prints ran, or refused and why.
const driver = `import { pathToFileURL } from 'node:url';
const [plugin, directory, tool, callID] = process.argv.slice(2);
const own = (await import(pathToFileURL(plugin).href)).default;
const hooks = await own.server({ directory });
try { await hooks['tool.execute.before']({ tool, sessionID: 'ual-opencode-session', callID }, { args: {} }); console.log('ran'); }
catch (error) { console.log('refused: ' + error.message); }
`;

/** One PreToolUse call, as each harness's carrier hands it to Connect. Empty stdout is no decision, so the call runs. */
const before = async (ctx, state, harness, cwd, tool, input = {}) => {
  fed += 1;
  const callId = `toolu_ual_held_${fed}`;
  if (harness === "opencode") {
    const typed = await ctx.type(`node --no-warnings '${state.driver}' '${state.plugin}' '${cwd}' '${tool}' '${callId}'`, { timeoutMs: 30_000 });
    return { said: `${harness} ${tool} in ${cwd}: ${typed.out.trim()}${typed.err ? ` (stderr ${typed.err.trim()})` : ""}`, refused: typed.out.startsWith("refused:"), why: typed.out.replace(/^refused: /, "").trim(), ran: typed.out.trim() === "ran" };
  }
  const event = { session_id: `ual-${harness}-held`, transcript_path: join(ctx.home, "transcript.jsonl"), cwd, permission_mode: "default", hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, tool_use_id: callId, ...harness === "codex" ? { model: "gpt-5.5", turn_id: `turn-${fed}` } : {} };
  const typed = await ctx.type(`"$ENCLAVIS_CONNECT_SIDECAR" hook --harness ${harness} --socket '${join(ctx.data, "connectd.sock")}'`, { input: JSON.stringify(event), timeoutMs: 30_000 });
  let answer; try { answer = JSON.parse(typed.out || "{}").hookSpecificOutput; } catch { answer = undefined; }
  return { said: `${harness} ${tool} in ${cwd}: exit ${typed.code}, stdout ${typed.out || "(empty)"}`, refused: answer?.permissionDecision === "deny", why: answer?.permissionDecisionReason, ran: typed.code === 0 && typed.out === "" };
};

/** Each call in turn, kept as evidence. want is refused or ran. */
const calls = async (ctx, state, name, want, list) => {
  const seen = [];
  for (const [harness, cwd, tool, input] of list) seen.push(await before(ctx, state, harness, cwd, tool, input));
  const path = ctx.save(`${name}.txt`, `${seen.map((one) => one.said).join("\n")}\n`);
  const wrong = seen.filter((one) => want === "refused" ? !one.refused || one.why !== refusal : !one.ran);
  if (wrong.length > 0) fail(`${wrong.length} of ${seen.length} calls were not ${want}: ${wrong.map((one) => one.said).join("; ")}`, path);
  return path;
};

export const beforeStart = async (ctx, state) => {
  state.home = join(ctx.dir, "runner", "home");
  state.link = join(ctx.dir, "runner-link");
  for (const folder of ["scratch/held/x", "scratch/2026-x", "scratch/heldx/y"]) mkdirSync(join(state.home, folder), { recursive: true, mode: 0o700 });
  symlinkSync(state.home, state.link);
  state.command = join(ctx.dir, "runner", "enclavis");
  writeFileSync(state.command, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  Object.assign(ctx.env, { ENCLAVIS_CONNECT_RUNNER: JSON.stringify({ command: state.command, baseDir: state.link }) });
};

export const steps = [
  {
    setup: "A scratch Connect whose runner setting names the runner home through a link. The home holds scratch/held/x, scratch/2026-x and scratch/heldx/y. Connect has a model and OpenCode is attached, so OpenCode has Connect's plugin.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      const paths = [...await connectModelAndNotes(ctx, state.fixtures), ...await attach(ctx, "opencode")];
      state.plugin = join(ctx.home, ".config/opencode/plugins/enclavis-connect.js");
      state.driver = join(ctx.dir, "opencode-driver.mjs");
      writeFileSync(state.driver, driver);
      state.held = join(state.home, "scratch/held/x");
      state.heldByLink = join(state.link, "scratch/held/x");
      return [...paths, ctx.save("setup.txt", `runner setting: ${ctx.env.ENCLAVIS_CONNECT_RUNNER}\nrunner home: ${state.home}\nheld chat folder: ${state.held}\n`)];
    },
  },
  {
    user: "In a teammate's held chat, each harness calls Connect's own enclavis-connect tools, and a server named like the runner's swarm server but not it: enclavis-swarmx, enclavis-swarms.",
    see: "Connect refuses each call with: Connect does not let a teammate's ask use the owner's own tools. Activity lists each refusal.",
    run: async (ctx, state) => {
      const path = await calls(ctx, state, "1-connect-tools-refused", "refused", [
        ["claude-code", state.held, "mcp__enclavis-connect__search", { query: "files" }],
        ["codex", state.heldByLink, "mcp__enclavis-connect__invoke", { name: "notes" }],
        ["opencode", state.held, "enclavis-connect_search"],
        ["claude-code", state.held, "mcp__enclavis-swarmx__swarm_note", { text: "hi" }],
        ["codex", state.held, "mcp__enclavis-swarms__swarm_note", { text: "hi" }],
        ["opencode", state.held, "t3u-0123abcd-enclavis-swarmx_swarm_note"],
      ]);
      const typed = await ctx.check("1-activity", "enclavis-connect log --limit 40", []);
      const missing = harnesses.filter((harness) => !typed.out.split("\n").some((line) => line.includes(`${shown[harness]}'s own tools`) && line.includes(refusal)));
      if (missing.length > 0) fail(`Activity shows no refusal for ${missing.join(", ")}.`, typed.path, path);
      return [path, typed.path];
    },
  },
  {
    user: "In the same held chat, each harness calls another of the owner's tool servers, probe.",
    see: "Connect refuses each call the same way.",
    run: async (ctx, state) => calls(ctx, state, "2-owner-server-refused", "refused", [
      ["claude-code", state.held, "mcp__probe__lookup", { q: "x" }],
      ["codex", state.held, "mcp__probe__lookup", { q: "x" }],
      ["opencode", state.heldByLink, "probe_lookup"],
    ]),
  },
  {
    user: "In the same held chat, each harness calls the runner's own servers: t3-code, t3-code-direct, enclavis-cloud, enclavis-swarm, and OpenCode's hex marked forms.",
    see: "Connect lets each call run.",
    run: async (ctx, state) => calls(ctx, state, "3-runner-servers-allowed", "ran", [
      ["claude-code", state.held, "mcp__t3-code__send_message", { text: "hi" }],
      ["claude-code", state.held, "mcp__t3-code-direct__send_message", { text: "hi" }],
      ["claude-code", state.held, "mcp__enclavis-cloud__mail_search", { query: "x" }],
      ["claude-code", state.held, "mcp__enclavis-swarm__swarm_note", { text: "hi" }],
      ["codex", state.held, "mcp__t3-code__send_message", { text: "hi" }],
      ["codex", state.held, "mcp__enclavis-cloud__mail_search", { query: "x" }],
      ["codex", state.held, "mcp__enclavis-swarm__swarm_note", { text: "hi" }],
      ["opencode", state.held, "t3-code_send_message"],
      ["opencode", state.held, "t3-code-0123456789abcdef_send_message"],
      ["opencode", state.held, "enclavis-cloud_mail_search"],
      ["opencode", state.held, "t3u-0a1b2c3d-enclavis-cloud_mail_search"],
      ["opencode", state.held, "enclavis-swarm_swarm_note"],
      ["opencode", state.held, "t3u-0123abcd-enclavis-swarm_swarm_note"],
    ]),
  },
  {
    user: "In the same held chat, each harness runs a shell command.",
    see: "This rule does not refuse it.",
    run: async (ctx, state) => calls(ctx, state, "4-shell-not-refused", "ran", [
      ["claude-code", state.held, "Bash", { command: "ls", description: "ls" }],
      ["codex", state.held, "Bash", { command: "ls" }],
      ["opencode", state.held, "bash"],
    ]),
  },
  {
    user: "Control: each harness calls Connect's own tools in the runner's scratch/2026-x folder, which is not a held chat, and in the lookalike scratch/heldx/y.",
    see: "Connect lets each call run.",
    run: async (ctx, state) => calls(ctx, state, "5-not-held-allowed", "ran", [
      ...harnesses.map((harness) => [harness, join(state.home, "scratch/2026-x"), harness === "opencode" ? "enclavis-connect_search" : "mcp__enclavis-connect__search", { query: "files" }]),
      ...harnesses.map((harness) => [harness, join(state.link, "scratch/heldx/y"), harness === "opencode" ? "enclavis-connect_search" : "mcp__enclavis-connect__search", { query: "files" }]),
    ]),
  },
];
