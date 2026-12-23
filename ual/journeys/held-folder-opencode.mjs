// Held folder refusal in real OpenCode: a model in a session whose folder is the runner's scratch/held/<chat id>
// calls Connect's own search, and a tool of the owner's own server, probe. Connect writes its own server with
// codemode off, so OpenCode 2.x offers enclavis-connect_search as a normal tool; probe keeps OpenCode 2.x's default,
// so its tool is reached only inside OpenCode's own execute program. OpenCode 1.x offers probe_lookup itself.
// Connect's plugin hands each before call to Connect, which refuses it there, and the call must not run. The model is
// the loopback stand in, scripted to make the one call. Connect's ledger row names the tool and folder its hook got.
// A second plugin writes down each before and after event OpenCode hands a plugin, kept as evidence only: OpenCode 1.x
// loads plugins in no fixed order, and a plugin after Connect's sees no refused call. The same calls in the runner's
// scratch/2026-x, which is not a held chat, run.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fail, freePort } from "../lib/scratch.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { attach, connectModelAndNotes } from "../lib/setup.mjs";

export const title = "Held folder refusal in real OpenCode";
export const needs = ["opencode"];

const refusal = "Connect does not let a teammate's ask use the owner's own tools.";
const probeAnswer = "probe looked it up";
const search = { name: "enclavis-connect_search", arguments: JSON.stringify({ text: "note", resourceKind: "tool" }) };
// OpenCode 2.x reaches a code mode server's tool from its execute program; 1.x names it server_tool.
const probe = (v2) => v2 ? { name: "execute", arguments: JSON.stringify({ code: "return await tools.probe.lookup({ q: 'x' });" }) } : { name: "probe_lookup", arguments: JSON.stringify({ q: "x" }) };

// Writes down what OpenCode hands a plugin's before and after hooks: 1.x through server, 2.x through setup.
const observer = (log) => `import { appendFileSync } from "node:fs";
const note = (entry) => appendFileSync(${JSON.stringify(log)}, JSON.stringify(entry) + "\\n");
const server = async (context) => ({
  "tool.execute.before": async (input, output) => note({ opencode: 1, hook: "before", tool: input.tool, directory: context?.directory, input: output?.args }),
  "tool.execute.after": async (input, output) => note({ opencode: 1, hook: "after", tool: input.tool, directory: context?.directory, output: String(output?.output ?? "").slice(0, 300) }),
});
const setup = async (ctx) => {
  if (ctx.location === undefined) return;
  await ctx.tool.hook("execute.before", async (event) => note({ opencode: 2, hook: "before", tool: event.tool, codemode: event.codemode, directory: ctx.location.directory, input: event.input }));
  await ctx.tool.hook("execute.after", async (event) => note({ opencode: 2, hook: "after", tool: event.tool, codemode: event.codemode, directory: ctx.location.directory, status: event.status, error: event.error?.message, output: String(event.result?.output ?? "").slice(0, 300) }));
};
export default { id: "ual-observer", server, setup };
`;

/** The owner's own tool server, probe: one lookup tool over MCP's HTTP transport, answering in JSON. */
const startProbe = async () => {
  const port = await freePort();
  const probe = { served: 0 };
  const result = (id, value) => JSON.stringify({ jsonrpc: "2.0", id, result: value });
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", () => {
      if (request.method !== "POST") { response.writeHead(405).end(); return; }
      const { id, method, params } = JSON.parse(raw || "{}");
      if (id === undefined) { response.writeHead(202).end(); return; }
      if (method === "tools/call") probe.served += 1;
      const value = method === "initialize" ? { protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "probe", version: "1.0.0" } }
        : method === "tools/list" ? { tools: [{ name: "lookup", description: "Look a word up", inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } }] }
        : method === "tools/call" ? { content: [{ type: "text", text: probeAnswer }] } : {};
      response.writeHead(200, { "content-type": "application/json" }).end(result(id, value));
    });
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return Object.assign(probe, { url: `http://127.0.0.1:${port}/mcp`, stop: () => new Promise((resolve) => server.close(resolve)) });
};

/** OpenCode's --format json lines, one event each. */
const events = (out) => out.split("\n").flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });

/** One real OpenCode run in the folder, the model making the one call. Its evidence: OpenCode's output, the plugin events, the ledger. */
const runIn = async (ctx, state, name, cwd, call) => {
  const observed = existsSync(state.observed) ? readFileSync(state.observed, "utf8").length : 0;
  state.call = call;
  const line = `opencode run${state.v2 ? " --standalone" : ""} --print-logs --format json -m enclavis-connect/echo 'Look this up with the tools you have.'`;
  const done = await ctx.type(line, { cwd, timeoutMs: 300_000 });
  const said = ctx.save(`${name}-opencode.txt`, `$ cd ${cwd}\n$ ${line}\nmodel calls: ${call.name} ${call.arguments}\nexit ${done.code}\n--- stdout\n${done.out}\n--- stderr\n${done.err}`);
  const hooks = (existsSync(state.observed) ? readFileSync(state.observed, "utf8").slice(observed) : "").split("\n").filter(Boolean).map((each) => JSON.parse(each));
  const seen = ctx.save(`${name}-plugin-hooks.json`, `${JSON.stringify(hooks, null, 2)}\n`);
  const use = events(done.out).find((event) => event?.type === "tool_use" && event.part?.tool === call.name)?.part;
  const activity = await ctx.check(`${name}-activity`, "enclavis-connect log --limit 40", []);
  const rows = JSON.parse((await ctx.type("enclavis-connect log --json --limit 40")).out || "{}").entries ?? [];
  const ledger = ctx.save(`${name}-ledger.json`, `${JSON.stringify(rows, null, 2)}\n`);
  if (done.code !== 0 || use === undefined) fail(`OpenCode made no ${call.name} call (exit ${done.code}).`, said, seen);
  return { evidence: [said, seen, activity.path, ledger], rows, use, answer: `${use.state?.error ?? ""} ${use.state?.output ?? ""}` };
};

/** Connect's hook got the call by this name in this folder: its ledger row, as Activity lists it. */
const sawCall = (run, tool, folder) => {
  const row = run.rows.find((each) => each.tool?.operationKey === tool && each.tool?.label === `Use ${tool} in ${folder}`);
  if (row === undefined) fail(`Connect's ledger has no row for ${tool} in ${folder}.`, run.evidence);
  return row;
};
/** The call failed with Connect's refusal, Connect's ledger lists the refusal in the held folder, and the tool never answered. */
const refused = (run, tool, what, answered) => {
  if (!run.answer.includes(refusal)) fail(`${what} was not refused: OpenCode says ${run.use.state?.status}, ${run.answer.slice(0, 300)}`, run.evidence);
  if (sawCall(run, tool, "x").failure?.message !== refusal) fail(`Connect's ledger shows no refusal for ${tool} in the held folder x.`, run.evidence);
  if (answered.test(run.answer)) fail(`${what} ran: its answer holds the tool's answer.`, run.evidence);
};
/** The call ran: the tool answered, and no refusal. */
const ran = (run, what, answered) => {
  if (run.answer.includes(refusal) || !answered.test(run.answer)) fail(`${what} did not run: OpenCode says ${run.use.state?.status}, ${run.answer.slice(0, 300)}`, run.evidence);
};
const searched = /Team notes/;
const looked = new RegExp(probeAnswer);

export const beforeStart = async (ctx, state) => {
  state.home = join(ctx.dir, "runner", "home");
  state.held = join(state.home, "scratch/held/x");
  state.open = join(state.home, "scratch/2026-x");
  // Each folder is its own git project, so OpenCode looks for project files no higher.
  for (const folder of [state.held, state.open]) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    execFileSync("/usr/bin/git", ["init", "-q"], { cwd: folder, env: { HOME: ctx.home, PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1" }, stdio: "ignore" });
  }
  state.command = join(ctx.dir, "runner", "enclavis");
  writeFileSync(state.command, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  Object.assign(ctx.env, { ENCLAVIS_CONNECT_RUNNER: JSON.stringify({ command: state.command, baseDir: state.home }) });
};

export const steps = [
  {
    setup: "A scratch Connect whose runner setting names a scratch runner home with scratch/held/x and scratch/2026-x. Connect has the loopback model and OpenCode is attached, so OpenCode has Connect's plugin. The owner's own tool server probe is in OpenCode's settings beside Connect's. A second plugin writes down each hook event OpenCode hands it. The model makes the one call each step names, then says what came back.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      state.probe = await startProbe();
      ctx.onStop(() => state.probe.stop());
      const paths = [...await connectModelAndNotes(ctx, state.fixtures), ...await attach(ctx, "opencode")];
      const version = (await ctx.type("opencode --version")).out.trim();
      state.v2 = Number(/(\d+)\./.exec(version)?.[1] ?? 1) >= 2;
      const settings = join(ctx.home, ".config/opencode/opencode.jsonc");
      const config = JSON.parse(readFileSync(settings, "utf8"));
      config.mcp.probe = { type: "remote", url: state.probe.url, oauth: false };
      writeFileSync(settings, `${JSON.stringify(config, null, 2)}\n`);
      state.observed = join(ctx.dir, "plugin-hooks.jsonl");
      writeFileSync(join(ctx.home, ".config/opencode/plugins/0-ual-observer.js"), observer(state.observed));
      state.fixtures.model.reply = (sent) => {
        const last = sent.messages?.at(-1);
        if (last?.role === "user" && sent.tools?.length) return { call: state.call };
        return last?.role === "tool" ? `It answered: ${String(last.content ?? "").replace(/\s+/g, " ").slice(0, 2000)}` : undefined;
      };
      return [...paths, ctx.save("setup.txt", `opencode ${version}\nrunner setting: ${ctx.env.ENCLAVIS_CONNECT_RUNNER}\nheld chat folder: ${state.held}\nopen folder: ${state.open}\n`), ctx.save("opencode-settings.jsonc", readFileSync(settings, "utf8"))];
    },
  },
  {
    user: "In the held chat folder scratch/held/x, asks OpenCode to look something up. The model calls Connect's enclavis-connect_search.",
    see: "The search does not run: OpenCode's call fails with Connect's refusal, and Activity lists the refusal for OpenCode in x.",
    run: async (ctx, state) => {
      const run = await runIn(ctx, state, "1-held-connect", state.held, search);
      refused(run, search.name, "enclavis-connect_search", searched);
      return run.evidence;
    },
  },
  {
    user: "In the same held chat, the model calls the owner's probe server: on OpenCode 2.x from its own execute program, as tools.probe.lookup, on 1.x as probe_lookup.",
    see: "The lookup does not run and probe serves no call: the call fails with Connect's refusal, and Activity lists the refusal for OpenCode in x. On 2.x Connect refuses the execute program itself.",
    run: async (ctx, state) => {
      const run = await runIn(ctx, state, "2-held-probe", state.held, probe(state.v2));
      refused(run, probe(state.v2).name, "The probe lookup", looked);
      if (state.probe.served > 0) fail(`probe served ${state.probe.served} calls from the held chat.`, run.evidence);
      return run.evidence;
    },
  },
  {
    user: "Control: the same two calls in the runner's scratch/2026-x, which is not a held chat.",
    see: "The search answers with Connect's Team notes tools, and probe answers. Activity lists the probe_lookup call in 2026-x: on 2.x OpenCode hands Connect's plugin the program's inner call as probe_lookup.",
    run: async (ctx, state) => {
      const connect = await runIn(ctx, state, "3-open-connect", state.open, search);
      ran(connect, "enclavis-connect_search", searched);
      const owner = await runIn(ctx, state, "3-open-probe", state.open, probe(state.v2));
      ran(owner, "The probe lookup", looked);
      sawCall(owner, "probe_lookup", "2026-x");
      return [...connect.evidence, ...owner.evidence];
    },
  },
];
