// Tools as a folder: Connect writes one typed, read only file for each tool a harness may call, and a
// program the harness sends to execute imports those files. Each call still goes through Connect, so
// scope, approvals and Activity apply. OpenCode runs on one of its own free models. The deterministic
// steps use the connect command acting as OpenCode, which reaches the same execute tool.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fail } from "../lib/scratch.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { attach, connectModelAndNotes, connectTracker } from "../lib/setup.mjs";

export const title = "Tools as a folder";
export const needs = ["opencode"];

const model = process.env.UAL_ZEN_MODEL ?? "opencode/big-pickle";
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
const callsOf = (list) => list.filter((event) => event.type === "tool_use").map((event) => ({ tool: event.part?.tool ?? "", input: event.part?.state?.input ?? {}, status: event.part?.state?.status ?? "" }));
const answerOf = (list) => list.filter((event) => event.type === "text").map((event) => event.part?.text ?? "").join("\n");
const stepTokens = (list) => list.filter((event) => event.type === "step_finish").map((event) => event.part?.tokens ?? {});
const contextOf = (tokens) => (tokens.input ?? 0) + (tokens.cache?.read ?? 0) + (tokens.cache?.write ?? 0);

const askOpenCode = async (ctx, name, ask) => {
  const line = `opencode run --format json -m ${model} "${ask}"`;
  const done = await ctx.type(line, { timeoutMs: 600_000 });
  const list = events(done.out);
  const run = { answer: answerOf(list), calls: callsOf(list), steps: stepTokens(list) };
  run.path = ctx.save(`${name}.txt`, `$ ${line}\nexit ${done.code}\n--- answer\n${run.answer}\n--- tool calls\n${JSON.stringify(run.calls, null, 2)}\n--- step tokens\n${JSON.stringify(run.steps)}\n--- stdout\n${done.out}\n--- stderr\n${done.err}`);
  if (done.code !== 0) fail(`OpenCode ended with exit ${done.code}.`, run.path);
  return run;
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
const served = (ctx, state, name) => ctx.save(name, `${JSON.stringify(state.fixtures.notes, null, 2)}\n`);

export const steps = [
  {
    setup: "Connect has a model, the Team notes service (list and add) and the Team tracker service (40 tools). OpenCode is attached. Team notes holds one note. The project lets OpenCode read Connect's tools folder.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      state.fixtures.notes.saved.push({ text: kept });
      const paths = [...await connectModelAndNotes(ctx, state.fixtures), ...await connectTracker(ctx, state.fixtures), ...await attach(ctx, "opencode")];
      for (const [name, text] of Object.entries(programs)) writeFileSync(join(ctx.work, name), text);
      // opencode run refuses any read outside the project unless the project allows it.
      state.project = { $schema: "https://opencode.ai/config.json", permission: { external_directory: { [`${join(ctx.data, "tools")}/**`]: "allow" } } };
      writeFileSync(join(ctx.work, "opencode.json"), JSON.stringify(state.project, null, 2));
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
    user: `Types: opencode run -m ${model} and asks it to find its tools folder, read the README and the add_note file, then name the files and the input add_note takes.`,
    see: "OpenCode asks whoami, reads files in the tools folder, and names list_notes and add_note and the text field.",
    run: async (ctx, state) => {
      const run = await askOpenCode(ctx, "opencode-reads-folder", "Use Enclavis Connect. Ask its whoami tool where your tools folder is. Read README.md in that folder and the file servers/team_notes/add_note.ts. Then tell me the name of every tool file in servers/team_notes and the fields add_note takes. Do not call any tool other than whoami.");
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
      const run = await askOpenCode(ctx, "opencode-calls-through-folder", "Use Enclavis Connect. Send one program to its execute tool that imports list_notes from ./servers/team_notes/list_notes.ts, a file in your tools folder, and returns await list_notes({}). Then tell me the text of each note.");
      const program = run.calls.find((call) => /execute$/.test(call.tool) && /import[^;]*list_notes[^;]*servers\/team_notes\/list_notes\.ts/.test(String(call.input.code ?? "")));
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
    user: `Types: opencode run --format json -m ${model} "${task}" with Connect's default code mode and the tools folder.`,
    see: "OpenCode answers with the note. Its own token counts are kept for the comparison.",
    run: async (ctx, state) => {
      state.folderRun = await askOpenCode(ctx, "tokens-folder-view", task);
      if (!state.folderRun.answer.includes("ledger fix")) fail("OpenCode's answer does not hold the note.", state.folderRun.path);
      if (state.folderRun.steps.length === 0) fail("OpenCode reported no token counts.", state.folderRun.path);
      return state.folderRun.path;
    },
  },
  {
    user: `Turns code mode off for harnesses (trust.change code_surface false), gives OpenCode Connect's address with every tool listed (?tools=listed), and types the same opencode run.`,
    see: "OpenCode sees every tool as its own MCP tool, calls Team notes' list tool directly, and answers with the note. The folder view's first prompt is smaller than the full list's.",
    run: async (ctx, state) => {
      const off = await ctx.check("code-surface-off", `enclavis-connect control trust.change commit '${JSON.stringify({ scope: "home", key: "code_surface", value: false })}' --confirm`, []);
      const configDir = join(ctx.home, ".config/opencode");
      const configFile = ["opencode.jsonc", "opencode.json"].map((name) => join(configDir, name)).find((path) => existsSync(path));
      const config = JSON.parse(readFileSync(configFile, "utf8"));
      const [name, server] = Object.entries(config.mcp ?? {}).find(([, value]) => typeof value?.url === "string" && value.url.startsWith("http://127.0.0.1")) ?? [];
      if (name === undefined) fail("OpenCode's config names no Connect MCP server.", ctx.save("opencode-config.txt", JSON.stringify(config, null, 2)));
      const token = (await ctx.check("harness-pass", "enclavis-connect token opencode", [/^[A-Za-z0-9_-]{20,}\s*$/])).out.trim();
      const listedUrl = `${server.url}${server.url.includes("?") ? "&" : "?"}tools=listed`;
      writeFileSync(join(ctx.work, "opencode.json"), JSON.stringify({ ...state.project, mcp: { [name]: { type: "remote", url: server.url, oauth: false, enabled: false }, connect_listed: { type: "remote", url: listedUrl, oauth: false, headers: { Authorization: `Bearer ${token}` } } } }, null, 2));
      const run = await askOpenCode(ctx, "tokens-full-list", task);
      if (!run.answer.includes("ledger fix")) fail("OpenCode's answer does not hold the note.", run.path);
      if (!run.calls.some((call) => /list_notes/.test(call.tool))) fail("OpenCode did not call the listed Team notes tool.", run.path);
      const numbers = (each) => ({ steps: each.steps.length, firstPrompt: contextOf(each.steps[0] ?? {}), allPrompts: each.steps.reduce((sum, step) => sum + contextOf(step), 0), output: each.steps.reduce((sum, step) => sum + (step.output ?? 0) + (step.reasoning ?? 0), 0) });
      const folderView = numbers(state.folderRun); const fullList = numbers(run);
      const proof = ctx.save("token-proof.txt", `Same task, same model (${model}), counts from OpenCode's own step_finish events.\nPrompt tokens are input plus cache read plus cache write.\n\nfolder view: ${JSON.stringify(folderView)}\nfull tool list: ${JSON.stringify(fullList)}\n\nfolder view run: ${state.folderRun.path}\nfull tool list run: ${run.path}\n`);
      if (!(folderView.firstPrompt > 0 && fullList.firstPrompt > folderView.firstPrompt)) fail("The folder view's first prompt is not smaller than the full list's.", proof);
      return [off.path, run.path, proof];
    },
  },
];
