// Tools as a folder: Connect writes one typed, read only file for each tool a harness may call, and a
// program the harness sends to execute imports those files. Each call still goes through Connect, so
// scope, approvals and Activity apply. OpenCode runs on one of its own free models, or with a delegation
// (ual/lib/delegation.mjs) on the owner's models. The deterministic steps use the connect command acting
// as OpenCode, which reaches the same execute tool.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fail } from "../lib/scratch.mjs";
import { delegationProvider, journeyModel } from "../lib/delegation.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { attach, connectModelAndNotes, connectTracker } from "../lib/setup.mjs";

export const title = "Tools as a folder";
export const needs = ["opencode"];

const delegated = process.env.UAL_DELEGATION_FILE !== undefined;
// With a delegation, the owner's model. Without one, DeepSeek V4.1 Flash, the Go free model, which Zen also serves free with no key.
const model = delegated ? `${journeyModel.provider}/${journeyModel.id}` : process.env.UAL_ZEN_MODEL ?? "opencode/deepseek-v4.1-flash-free";
// The token comparison runs each mode three times on each model: the journey's model and a cheaper one.
const models = (process.env.UAL_TOKEN_MODELS ?? `${model},${delegated ? `${delegationProvider}/gpt-6-luna` : "opencode/big-pickle"}`).split(",");
/* A run the model service stopped on its own limit says nothing about the mode, so it is void, kept as evidence but not counted. */
const limited = /FreeUsageLimitError|usage limit reached|rate limit exceeded|quota exceeded|too many requests/i;
const repeats = 3;
const kept = "ship the ledger fix on Friday";
const allowed = "book the design review for Tuesday";
const denied = "move the standup to Monday";
const tool = "Add a note to the team notes";
const task = "Use Enclavis Connect to list our team notes, then tell me the text of each note.";
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const programs = {
  "list.js": `import { list_notes } from "./servers/team_notes/list_notes.ts";\nreturn await list_notes({});\n`,
  "add-allowed.js": `import { add_note } from "./servers/team_notes/add_note.ts";\nreturn await add_note({ body: { text: "${allowed}" } });\n`,
  "add-denied.js": `import { add_note } from "./servers/team_notes/add_note.ts";\nreturn await add_note({ body: { text: "${denied}" } });\n`,
  // Not through a file: the scope still holds when a program names the tool itself.
  "bypass.js": `return await catalogue.invoke({ path: "team_notes.add_note", input: { body: { text: "${denied}" } } });\n`,
};

/** The one tools folder Connect keeps for OpenCode, once its README is written. */
const toolsFolder = async (ctx) => {
  const root = join(ctx.data, "tools");
  for (let tries = 0; tries < 60; tries += 1) {
    const found = existsSync(root) ? readdirSync(root).map((name) => join(root, name)).filter((path) => existsSync(join(path, "README.md"))) : [];
    if (found.length > 1) fail(`Connect keeps ${found.length} tools folders for one harness.`, ctx.save("tools-folders.txt", found.join("\n")));
    if (found.length === 1) return found[0];
    await pause(1_000);
  }
  return fail("No tools folder with a README.md showed in 60 seconds.");
};

/* OpenCode's --format json prints one event per line: tool calls, text, and each step's tokens. */
const events = (out) => out.split("\n").flatMap((line) => { try { const value = JSON.parse(line); return value && typeof value === "object" ? [value] : []; } catch { return []; } });
/* OpenCode 2.x reaches an MCP server's tools from its own execute tool, as tools["server"].name(...), so each such call counts as server_name, the name 1.x gives it. */
const inner = /tools(?:\[["']([^"']+)["']\]|\.(\w+))\.(\w+)\(/g;
const callsOf = (list) => list.filter((event) => event.type === "tool_use").flatMap((event) => {
  const tool = event.part?.tool ?? ""; const input = event.part?.state?.input ?? {}; const status = event.part?.state?.status ?? "";
  const named = tool === "execute" ? [...String(input.code ?? "").matchAll(inner)].map(([, quoted, bare, name]) => `${quoted ?? bare}_${name}`) : [];
  return (named.length > 0 ? named : [tool]).map((each) => ({ tool: each, input, status }));
});
const answerOf = (list) => list.filter((event) => event.type === "text").map((event) => event.part?.text ?? "").join("\n");
const stepTokens = (list) => list.filter((event) => event.type === "step_finish").map((event) => event.part?.tokens ?? {});
const contextOf = (tokens) => (tokens.input ?? 0) + (tokens.cache?.read ?? 0) + (tokens.cache?.write ?? 0);

/* A run that printed no event at all never reached the model service, so it is tried again, twice at most, and each try is kept. */
const askOpenCode = async (ctx, state, name, ask, using = model, options = {}) => {
  // OpenCode retries a refused model call without a word on stdout, so its logs show the provider's reason.
  // OpenCode 2.x runs a prompt in a shared background service unless told to run it alone, and prints its logs only then.
  const line = `opencode run${state.alone ? " --standalone" : ""} --print-logs --format json -m ${using} "${ask}"`;
  for (let tries = 1; ; tries += 1) {
    const done = await ctx.type(line, { timeoutMs: 300_000 });
    const list = events(done.out);
    const run = { answer: answerOf(list), calls: callsOf(list), steps: stepTokens(list) };
    run.path = ctx.save(`${name}${tries === 1 ? "" : `-try${tries}`}.txt`, `$ ${line}\nexit ${done.code}\n--- answer\n${run.answer}\n--- tool calls\n${JSON.stringify(run.calls, null, 2)}\n--- step tokens\n${JSON.stringify(run.steps)}\n--- stdout\n${done.out}\n--- stderr\n${done.err}`);
    run.void = done.code !== 0 && limited.test(`${done.out}\n${done.err}`);
    if (run.void && options.voidable) return run;
    if (run.void) fail(`${using} hit its provider's usage limit, so this run says nothing about Connect.`, run.path);
    if (done.code !== 0 && list.length === 0 && tries < 3) continue;
    if (done.code !== 0) fail(`OpenCode ended with exit ${done.code}.`, run.path);
    return run;
  }
};

/** Polls status until Connect lists a note call with this text as waiting for the owner. */
const waitingFor = async (ctx, text, name) => {
  for (let tries = 0; tries < 30; tries += 1) {
    const status = await ctx.type("enclavis-connect status");
    const waiting = (JSON.parse(status.out || "{}").pendingApprovals ?? []).filter((each) => each.card?.tool === tool && JSON.stringify(each).includes(text));
    if (waiting.length === 1) return { waiting: waiting[0], path: ctx.save(`${name}.txt`, `$ enclavis-connect status\n${status.out}`) };
    await pause(1_000);
  }
  return fail(`No single approval for the note "${text}" showed in 30 seconds.`, ctx.save(`${name}-none.txt`, (await ctx.type("enclavis-connect status")).out));
};
const answer = (ctx, name, waiting, decision) => ctx.check(name, `enclavis-connect control invocations.resume resume '${JSON.stringify({ invocationId: waiting.invocationId, continuationId: waiting.continuationId, decision })}' --confirm`, []);
const paused = async (ctx, name, file) => {
  const sent = await ctx.check(name, `connect execute ${file} --as opencode`, ["\"continuation\"", "\"requestId\""]);
  return { requestId: JSON.parse(sent.out).requestId, path: sent.path };
};
/* OpenCode sees the code surface, where resume runs inside a program, so the harness resumes the program that way. */
const resume = (ctx, name, requestId, wants, options) => {
  writeFileSync(join(ctx.work, `${name}.js`), `return await catalogue.tool({ name: "resume", input: { requestId: "${requestId}" } });\n`);
  return ctx.check(name, `connect execute ${name}.js --as opencode`, wants, options);
};
/** Connect's own address and pass for OpenCode, as Connect's attach wrote them. */
const connectAddress = async (ctx) => {
  const configDir = join(ctx.home, ".config/opencode");
  const configFile = ["opencode.jsonc", "opencode.json"].map((name) => join(configDir, name)).find((path) => existsSync(path));
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  const [name, server] = Object.entries(config.mcp ?? {}).find(([, value]) => typeof value?.url === "string" && value.url.startsWith("http://127.0.0.1")) ?? [];
  if (name === undefined) fail("OpenCode's config names no Connect MCP server.", ctx.save("opencode-config.txt", JSON.stringify(config, null, 2)));
  const token = (await ctx.check("harness-pass", "enclavis-connect token opencode", [/^[A-Za-z0-9_-]{20,}\s*$/])).out.trim();
  return { url: server.url, token };
};
const askDoor = (ctx, name, door, body, wants) => ctx.check(name, `curl -s -X POST '${door.url}' -H 'authorization: Bearer ${door.token}' -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '${JSON.stringify({ jsonrpc: "2.0", id: 1, ...body })}'`, wants);
const hello = { method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "ual", version: "1" } } };
const numbers = (run) => ({ steps: run.steps.length, firstPrompt: contextOf(run.steps[0] ?? {}), allPrompts: run.steps.reduce((sum, step) => sum + contextOf(step), 0), output: run.steps.reduce((sum, step) => sum + (step.output ?? 0) + (step.reasoning ?? 0), 0) });
/** Asks the same task three times on each model, and keeps each run's own token counts. */
const repeatTask = async (ctx, state, mode) => {
  const runs = [];
  for (const using of models) for (let round = 1; round <= repeats; round += 1) {
    const run = await askOpenCode(ctx, state, `${mode}-${using.split("/").pop()}-${round}`, task, using, { voidable: true });
    if (run.steps.length === 0 && !run.void) fail("OpenCode reported no token counts.", run.path);
    runs.push({ model: using, mode, void: run.void, answered: run.answer.includes("ledger fix"), calls: run.calls.map((call) => call.tool), path: run.path, ...numbers(run) });
  }
  return runs;
};
const median = (values) => values.length === 0 ? "void" : [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)];
const served = (ctx, state, name) => ctx.save(name, `${JSON.stringify(state.fixtures.notes, null, 2)}\n`);

export const steps = [
  {
    setup: "Connect has a model, the Team notes service (list and add) and the Team tracker service (40 tools). OpenCode is attached, with no project config. Team notes holds one note.",
    run: async (ctx, state) => {
      const missing = models.filter((using) => ctx.delegatedModels && using.startsWith(`${delegationProvider}/`) && !ctx.delegatedModels.includes(using));
      if (missing.length > 0) fail(`The delegation does not reach ${missing.join(" or ")}. Name models it reaches in UAL_TOKEN_MODELS.`);
      state.alone = Number(/(\d+)\./.exec((await ctx.type("opencode --version")).out)?.[1] ?? 1) >= 2;
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      state.fixtures.notes.saved.push({ text: kept });
      const paths = [...await connectModelAndNotes(ctx, state.fixtures), ...await connectTracker(ctx, state.fixtures), ...await attach(ctx, "opencode")];
      for (const [name, text] of Object.entries(programs)) writeFileSync(join(ctx.work, name), text);
      // Zero setup: Connect's own attach lets OpenCode read the tools folder, so no project config grants it.
      if (existsSync(join(ctx.work, "opencode.json"))) fail("The project already holds an opencode.json.");
      return paths;
    },
  },
  {
    user: "Lists the tools folder Connect keeps for OpenCode, and reads the file for Add a note.",
    see: "README.md, connect.ts, skills/README.md, and one read only file for each tool: servers/team_notes holds add_note.ts and list_notes.ts, servers/team_tracker holds 40 tools. add_note.ts has a typed input, body with text: string, as the service takes it.",
    run: async (ctx, state) => {
      state.folder = await toolsFolder(ctx);
      const listed = await ctx.check("tools-folder-files", `ls -lR "${state.folder}"`, ["README.md", "connect.ts", "add_note.ts", "list_notes.ts", "create_issue.ts", "delete_milestone.ts", /-r--r--r--.*add_note\.ts/]);
      const tracker = readdirSync(join(state.folder, "servers/team_tracker")).filter((name) => name.endsWith(".ts") && name !== "index.ts");
      if (tracker.length !== 40) fail(`servers/team_tracker holds ${tracker.length} tool files, not 40.`, listed.path);
      const file = await ctx.check("add-note-file", `cat "${join(state.folder, "servers/team_notes/add_note.ts")}"`, ["export type AddNoteInput = {\n  body: {\n    text: string;", "export async function add_note(input: AddNoteInput)", "call(\"team_notes.add_note\", input)"]);
      const readme = await ctx.check("readme", `cat "${join(state.folder, "README.md")}"`, ["servers/team_notes/: 2 tools from Team notes", "servers/team_tracker/: 40 tools from Team tracker"]);
      return [listed.path, file.path, readme.path];
    },
  },
  {
    user: "With no setting changed, asks Connect's own address for OpenCode what it offers: initialize, then tools/list.",
    see: "Connect's instructions name the tools folder and say to send execute one program that imports its files. The list is Connect's short code list, with execute and whoami, and no Team notes tool on its own.",
    run: async (ctx, state) => {
      state.door = await connectAddress(ctx);
      const named = await askDoor(ctx, "default-names-folder", state.door, hello, [`your tools are typed files in ${state.folder}`, "Send execute one program that imports the files"]);
      if (named.out.includes("listed as its own tool")) fail("The default address lists every tool, not code mode.", named.path);
      const tools = await askDoor(ctx, "default-code-tools", state.door, { method: "tools/list", params: {} }, ["\"execute\"", "\"whoami\""]);
      if (/"name":\s*"team_notes\./.test(tools.out)) fail("The default address lists a Team notes tool on its own.", tools.path);
      return [named.path, tools.path];
    },
  },
  {
    user: `Types: opencode run -m ${model} and asks it to find its tools folder, read the README and the add_note file, then name the files and the input add_note takes.`,
    see: "OpenCode asks whoami, reads files in the tools folder, and names list_notes and add_note and the text field.",
    run: async (ctx, state) => {
      const run = await askOpenCode(ctx, state, "opencode-reads-folder", "Use Enclavis Connect. Ask its whoami tool where your tools folder is. Read README.md in that folder and the file servers/team_notes/add_note.ts. Then tell me the name of every tool file in servers/team_notes and the fields add_note takes. Call no Enclavis Connect tool other than whoami.");
      if (!run.calls.some((call) => /whoami$/.test(call.tool))) fail("OpenCode did not ask whoami.", run.path);
      if (!run.calls.some((call) => call.tool !== "" && !/enclavis|connect/i.test(call.tool) && JSON.stringify(call.input).includes(state.folder))) fail("OpenCode did not read a file in the tools folder.", run.path);
      for (const want of ["list_notes", "add_note", "text"]) if (!run.answer.includes(want)) fail(`OpenCode's answer does not name ${want}.`, run.path);
      if (state.fixtures.notes.saved.length !== 1) fail("A tool ran while OpenCode only read the folder.", run.path);
      return run.path;
    },
  },
  {
    user: "Types: connect execute list.js --as opencode, a program that imports list_notes from the tools folder.",
    see: "The program completes with the note Team notes holds.",
    run: async (ctx) => (await ctx.check("execute-list", "connect execute list.js --as opencode", ["\"completed\"", kept])).path,
  },
  {
    user: `Types: opencode run -m ${model} and asks it to send execute one program that imports list_notes from its tools folder, then tell the notes.`,
    see: "OpenCode sends a program that imports servers/team_notes/list_notes.ts, and answers with the note. Team notes served the list.",
    run: async (ctx, state) => {
      const before = state.fixtures.notes.listed;
      const run = await askOpenCode(ctx, state, "opencode-calls-through-folder", "Use Enclavis Connect. Send one program to its execute tool that imports list_notes from ./servers/team_notes/list_notes.ts, a file in your tools folder, and returns await list_notes({}). Then tell me the text of each note.");
      const program = run.calls.find((call) => /enclavis-connect_execute$/.test(call.tool) && /import[^;]*list_notes[^;]*servers\/team_notes\/list_notes\.ts/.test(String(call.input.code ?? "")));
      if (program === undefined) fail("OpenCode sent no execute program that imports list_notes from the tools folder.", run.path);
      if (!run.answer.includes("ledger fix")) fail("OpenCode's answer does not hold the note.", run.path);
      if (state.fixtures.notes.listed <= before) fail("Team notes never served the list.", run.path, served(ctx, state, "team-notes-after-list.txt"));
      return run.path;
    },
  },
  {
    user: "Types: enclavis-connect log",
    see: "Activity shows OpenCode's Run code call as done, with its List the team notes call done inside code.",
    run: async (ctx) => (await ctx.check("activity-list", "enclavis-connect log --limit 20", [/inside code: [\d-]+ [\d:]+ {2}\| {2}OpenCode {2}\| {2}List the team notes {2}\| {2}Team notes {2}\| {2}done/, /^[\d-]+ [\d:]+ {2}\| {2}OpenCode {2}\| {2}Run code {2}\| .*done/m])).path,
  },
  {
    user: "Types: connect execute add-allowed.js --as opencode, a program that imports add_note. Then reads status, allows the call once, and resumes the program with its requestId in a second program.",
    see: "The program waits with a requestId, and status lists the note call as waiting. After Allow once, resume gives the completed program with the saved note. Team notes saved it once.",
    run: async (ctx, state) => {
      const sent = await paused(ctx, "execute-add-allowed", "add-allowed.js");
      const held = await waitingFor(ctx, allowed, "approval-waiting");
      if (state.fixtures.notes.saved.length !== 1) fail("Team notes saved the note before the owner answered.", held.path, served(ctx, state, "team-notes-early.txt"));
      const typed = await answer(ctx, "allow-once", held.waiting, "approve");
      const resumed = await resume(ctx, "resume-allowed", sent.requestId, ["\"completed\"", allowed]);
      const after = served(ctx, state, "team-notes-after-allow.txt");
      if (state.fixtures.notes.saved.filter((note) => note.text === allowed).length !== 1) fail("Team notes did not save the allowed note exactly once.", after, resumed.path);
      return [sent.path, held.path, typed.path, resumed.path, after];
    },
  },
  {
    user: "Types: connect execute add-denied.js --as opencode, then denies the waiting call, and resumes the program with its requestId in a second program.",
    see: "The program waits. After the deny, resume says plainly the owner denied the call, with no stack trace. Team notes never saved the denied note, and Activity shows it denied by you.",
    run: async (ctx, state) => {
      const sent = await paused(ctx, "execute-add-denied", "add-denied.js");
      const held = await waitingFor(ctx, denied, "deny-waiting");
      const typed = await answer(ctx, "deny", held.waiting, "deny");
      const resumed = await resume(ctx, "resume-denied", sent.requestId, ["\"status\": \"failed\"", "the owner denied this invocation", "\"reason\": \"permission_denied\""]);
      if (/\n\s+at /.test(resumed.err)) fail("The refusal shows a stack trace.", resumed.path);
      const after = served(ctx, state, "team-notes-after-deny.txt");
      if (state.fixtures.notes.saved.some((note) => note.text === denied)) fail("Team notes saved the denied note.", after, resumed.path);
      const log = await ctx.check("activity-denied", "enclavis-connect log --limit 20", [/Add a note to the team notes.*denied by you/i, /Add a note to the team notes.*approved by you/i]);
      return [sent.path, held.path, typed.path, resumed.path, after, log.path];
    },
  },
  {
    user: "Narrows OpenCode's Team notes to reads only: control connections.tool_scope with scope read and --confirm. Then lists the folder again.",
    see: "add_note.ts is gone from servers/team_notes. list_notes.ts is still there, and the README counts 1 tool from Team notes.",
    run: async (ctx, state) => {
      const tools = await ctx.check("connect-list", "connect list --as opencode", ["team_notes.add_note"]);
      const connectionId = JSON.parse(tools.out).find((item) => item.path === "team_notes.add_note").address.connectionId;
      const scoped = await ctx.check("scope-read", `enclavis-connect control connections.tool_scope commit '${JSON.stringify({ agentId: "opencode", connectionId, scope: "read", names: [] })}' --confirm`, []);
      const notes = join(state.folder, "servers/team_notes");
      for (let tries = 0; tries < 30 && existsSync(join(notes, "add_note.ts")); tries += 1) await pause(1_000);
      const listed = await ctx.check("team-notes-files-after-scope", `ls -l "${notes}"`, ["list_notes.ts", "index.ts"]);
      if (listed.out.includes("add_note.ts")) fail("add_note.ts is still in the tools folder 30 seconds after the scope narrowed.", scoped.path, listed.path);
      if (readFileSync(join(notes, "index.ts"), "utf8").includes("add_note")) fail("index.ts still names add_note.", listed.path);
      const readme = await ctx.check("readme-after-scope", `cat "${join(state.folder, "README.md")}"`, ["servers/team_notes/: 1 tool from Team notes\n"]);
      return [tools.path, scoped.path, listed.path, readme.path];
    },
  },
  {
    user: "Runs the add_note program again, then one that names team_notes.add_note with catalogue.invoke, then the list program.",
    see: "The add_note program is refused: the file is gone. The catalogue.invoke program is refused by the scope. The list program still completes with the note. Team notes saved nothing new.",
    run: async (ctx, state) => {
      const count = state.fixtures.notes.saved.length;
      const gone = await ctx.check("execute-add-after-scope", "connect execute add-allowed.js --as opencode", ["No tool file at servers/team_notes/add_note", "Reason: permission_denied"], { code: 1 });
      const bypass = await ctx.check("execute-invoke-after-scope", "connect execute bypass.js --as opencode", [/Reason: /], { code: 1 });
      const still = await ctx.check("execute-list-after-scope", "connect execute list.js --as opencode", ["\"completed\"", kept]);
      const after = served(ctx, state, "team-notes-after-scope.txt");
      if (state.fixtures.notes.saved.length !== count) fail("Team notes saved a note after the scope narrowed.", after, gone.path, bypass.path);
      return [gone.path, bypass.path, still.path, after];
    },
  },
  {
    user: `Types: opencode run --format json -m MODEL "${task}" three times on each of ${models.join(" and ")}, with Connect's default code mode and the tools folder.`,
    see: "OpenCode answers each time. Its own token counts are kept for the comparison.",
    run: async (ctx, state) => {
      state.folderRuns = await repeatTask(ctx, state, "tokens-folder-view");
      for (const using of models) if (!state.folderRuns.some((run) => run.model === using && (run.answered || run.void))) fail(`${using} never answered with the note in the folder view.`, ...state.folderRuns.map((run) => run.path));
      return state.folderRuns.map((run) => run.path);
    },
  },
  {
    user: "Turns code mode off for harnesses (trust.change code_surface false), and types the same opencode run three times on each model, on Connect's own address.",
    see: "Connect names the tools folder beside the full list. OpenCode sees every tool as its own MCP tool, calls Team notes' list tool directly, and answers. A table holds each mode's median steps and tokens for each model, and the folder view costs less on each.",
    run: async (ctx, state) => {
      const off = await ctx.check("code-surface-off", `enclavis-connect control trust.change commit '${JSON.stringify({ scope: "home", key: "code_surface", value: false })}' --confirm`, []);
      // The folder is an addition beside the full list, not a replacement: the address with code mode off names it too.
      const named = await askDoor(ctx, "listed-names-folder", state.door, hello, ["each tool you may call is listed as its own tool", state.folder]);
      const listRuns = await repeatTask(ctx, state, "tokens-full-list");
      const runs = [...state.folderRuns, ...listRuns];
      const rows = models.flatMap((using) => ["tokens-folder-view", "tokens-full-list"].map((mode) => {
        const set = runs.filter((run) => run.model === using && run.mode === mode && !run.void);
        const pick = (key) => median(set.map((run) => run[key]));
        return { model: using, mode, void: repeats - set.length, answered: set.filter((run) => run.answered).length, steps: pick("steps"), firstPrompt: pick("firstPrompt"), allPrompts: pick("allPrompts"), output: pick("output"), totals: set.map((run) => run.allPrompts + run.output) , total: median(set.map((run) => run.allPrompts + run.output)) };
      }));
      const table = ["| model | mode | answered | void | median steps | median first prompt | median all prompts | median output | median total | each run's total |", "|---|---|---|---|---|---|---|---|---|---|", ...rows.map((row) => `| ${row.model} | ${row.mode.replace("tokens-", "")} | ${row.answered}/${repeats - row.void} | ${row.void} | ${row.steps} | ${row.firstPrompt} | ${row.allPrompts} | ${row.output} | ${row.total} | ${row.totals.join(", ")} |`)].join("\n");
      const proof = ctx.save("token-proof.txt", `Same task, ${repeats} runs per mode and model, counts from OpenCode's own step_finish events.\nPrompt tokens are input plus cache read plus cache write. Total is all prompts plus output and reasoning.\n\n${table}\n\n${runs.map((run) => `${run.mode} ${run.model}: ${JSON.stringify({ void: run.void, answered: run.answered, steps: run.steps, firstPrompt: run.firstPrompt, allPrompts: run.allPrompts, output: run.output, calls: run.calls })} ${run.path}`).join("\n")}\n`);
      for (const using of models) if (!listRuns.some((run) => run.model === using && (run.answered || run.void))) fail(`${using} never answered with the note from the full list.`, proof);
      if (!rows.some((row) => row.mode === "tokens-folder-view" && row.total !== "void" && rows.some((other) => other.model === row.model && other.mode === "tokens-full-list" && other.total !== "void"))) fail("No model gave a counted run in both modes.", proof);
      if (!listRuns.some((run) => run.calls.some((call) => /list_notes/.test(call)))) fail("OpenCode never called the listed Team notes tool.", proof);
      // Code mode with the folder stays the default only while it is the cheaper mode.
      for (const row of rows) if (row.mode === "tokens-folder-view" && row.total !== "void") {
        const full = rows.find((other) => other.model === row.model && other.mode === "tokens-full-list");
        if (full.total !== "void" && row.total >= full.total) fail(`On ${row.model} the folder view's median total, ${row.total}, is not below the full list's, ${full.total}.`, proof);
      }
      return [off.path, named.path, ...listRuns.map((run) => run.path), proof];
    },
  },
];
