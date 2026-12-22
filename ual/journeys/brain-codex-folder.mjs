// Brain learns from Codex in the folder Codex works in. An app drives the real Codex app server, the way the
// Enclavis app does, and gives each turn its own app context, which Codex sends between its environment block
// and the person's prompt. The person asks once in a git folder and once in a plain folder that is not a git
// folder. Each Codex session gets its project: the git
// folder's repository and the plain folder's own path. Brain keeps each turn under that project and cites it
// from what it learns. Codex runs on the loopback stand in through Connect, and the stand in also writes
// Brain's notes, one per turn, citing its label. The journey saves only the shape of what Codex sent:
// roles, item and part types and tag names, never their words.
import { spawn } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startFixtures } from "../lib/fixtures.mjs";
import { fail } from "../lib/scratch.mjs";
import { attach, connectModelAndNotes } from "../lib/setup.mjs";

export const title = "Brain learns from Codex in the folder Codex works in";
export const needs = ["codex"];
export const loopbackOnly = true;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const readDb = (ctx, sql, ...args) => {
  const database = new DatabaseSync(join(ctx.data, "connect.sqlite"), { readOnly: true });
  try { return database.prepare(sql).all(...args); } finally { database.close(); }
};
const words = (content) => Array.isArray(content) ? content.map((part) => part.text ?? "").join(" ") : content ?? "";
/** The stand in's observer: one [project] note per person's turn, its first sentence, citing the turn's label. */
const standIn = (sent) => {
  const system = words(sent.messages?.[0]?.content), prompt = words(sent.messages?.at(-1)?.content);
  if (!prompt.endsWith("Write the new notes.")) return undefined;
  const scope = system.includes("Project session.") ? "project" : "general";
  const bullets = [...prompt.matchAll(/\(T(\d+)\)\n\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2})\] person to [^:\n]+: ([^\n]*)/g)]
    .map(([, label, stamp, text]) => `* high (${stamp}) [${scope}] {Team facts} ${text.replace(/^"/, "").split(". ")[0].replace(/\.$/, "")} (T${label})`);
  return `<observations>\n${bullets.join("\n")}\n</observations>`;
};
/** Where a request states things: each input item's role and type, each part's type and the tags it opens with. Never the words. */
const shapeOf = (sent) => ({
  instructionsTags: [...new Set(String(sent.instructions ?? "").match(/<[a-z_]+>/g) ?? [])],
  input: (Array.isArray(sent.input) ? sent.input : []).map((item) => ({
    type: item.type, role: item.role,
    parts: (Array.isArray(item.content) ? item.content : []).map((part) => ({ type: part.type, tags: [...new Set(String(part.text ?? "").match(/<[a-z_]+>/g) ?? [])] })),
  })),
});

/** One turn through `codex app-server` over stdio, with app context as the Enclavis app sends it. Returns the protocol messages' methods and the turn's status. */
const appServerTurn = (ctx, cwd, text) => new Promise((resolve, reject) => {
  const child = spawn("codex", ["app-server"], { cwd, env: ctx.env, stdio: ["pipe", "pipe", "pipe"] });
  const methods = [];
  let buffer = "", err = "", status;
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const timer = setTimeout(() => { err += "\n[stopped after 240 seconds]"; child.kill("SIGKILL"); }, 240_000);
  child.stderr.on("data", (chunk) => { err += chunk; });
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
      let message; try { message = JSON.parse(line); } catch { continue; }
      methods.push(message.method ?? `answer ${message.id}${message.error ? ` error: ${message.error.message}` : ""}`);
      if (message.id === 1) { send({ method: "initialized" }); send({ id: 2, method: "thread/start", params: { cwd, approvalPolicy: "never", sandbox: "read-only" } }); }
      else if (message.id === 2 && message.result) send({ id: 3, method: "turn/start", params: { threadId: message.result.thread.id, input: [{ type: "text", text, text_elements: [] }], additionalContext: { ual_app: { kind: "application", value: "This chat runs inside a team app." }, ual_views: { kind: "untrusted", name: "ual_views", value: "Replies may hold a table." } } } });
      else if (message.error || message.method === "turn/completed") { status = message.params?.turn?.status ?? "error"; child.stdin.end(); }
    }
  });
  child.once("error", reject);
  child.once("close", (code) => { clearTimeout(timer); resolve({ code, methods, status, err }); });
  send({ id: 1, method: "initialize", params: { clientInfo: { name: "ual", title: null, version: "1" }, capabilities: { experimentalApi: true } } });
});

const folders = [
  { name: "git", say: "Our staging deploys leave from the blue runner on Tuesdays. Reply only OK.", key: (ctx) => realpathSync(join(ctx.work, ".git")) },
  { name: "plain", say: "Our plain folder backups rotate every Friday at noon. Reply only OK.", key: (ctx) => realpathSync(join(ctx.home, "plain")) },
];

export const steps = [
  {
    setup: "Connect has the loopback stand in model and Team notes, Brain writes its notes with the stand in, and Codex is attached. The work folder is a git folder; plain is a folder with no git.",
    run: async (ctx, state) => {
      mkdirSync(join(ctx.home, "plain"), { mode: 0o700 });
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      state.fixtures.model.reply = standIn;
      state.fixtures.model.ids = ["gpt-4o-mini"];
      const added = await connectModelAndNotes(ctx, state.fixtures);
      const picked = await ctx.check("pick-model", `enclavis-connect control memory.change commit '${JSON.stringify({ op: "model", observer: "gpt-4o-mini", reflector: "gpt-4o-mini" })}' --confirm`, "MemoryChangedV1");
      return [...added, picked.path, ...await attach(ctx, "codex")];
    },
  },
  {
    user: `Asks Codex through the app, once in each folder: ${folders.map((folder) => `in ${folder.name}, "${folder.say}"`).join("; ")}`,
    see: "Codex answers each time. Brain records each Codex session under its folder's project, not under no project.",
    run: async (ctx, state) => {
      const paths = [], wrong = [];
      for (const folder of folders) {
        const before = new Set(readDb(ctx, "SELECT session_hash FROM memory_sessions").map((row) => row.session_hash));
        const from = state.fixtures.model.calls.length;
        const turn = await appServerTurn(ctx, folder.name === "git" ? ctx.work : join(ctx.home, "plain"), folder.say);
        const run = ctx.save(`codex-app-server-${folder.name}.txt`, `$ codex app-server (in the ${folder.name} folder)\nexit ${turn.code}\nturn ${turn.status}\n--- methods\n${turn.methods.join("\n")}\n--- stderr\n${turn.err}`);
        if (turn.status !== "completed") fail(`The Codex turn in ${folder.name} ended ${turn.status}.`, run);
        const sent = state.fixtures.model.calls.slice(from).filter((call) => Array.isArray(call.input) && Array.isArray(call.tools) && call.tools.length > 0);
        const shape = ctx.save(`codex-request-shape-${folder.name}.json`, JSON.stringify(sent.map(shapeOf), null, 2));
        const sessions = readDb(ctx, "SELECT session_hash, project FROM memory_sessions WHERE agent_id = 'codex'").filter((row) => !before.has(row.session_hash));
        const rows = ctx.save(`memory-sessions-${folder.name}.json`, JSON.stringify(sessions, null, 2));
        paths.push(run, shape, rows);
        if (!sent.length) fail(`Codex sent no tool-bearing request through Connect in ${folder.name}.`, paths);
        if (sessions.length !== 1) fail(`Expected one new Codex session in Brain for ${folder.name}, found ${sessions.length}.`, paths);
        const want = folder.key(ctx);
        if (sessions[0].project !== want) wrong.push(`${folder.name} with project ${sessions[0].project ?? "NULL"}, not ${want}`);
        state[folder.name] = { sessionHash: sessions[0].session_hash, project: want };
      }
      if (wrong.length) fail(`Brain stored the Codex session in ${wrong.join("; and in ")}.`, paths);
      return paths;
    },
  },
  {
    user: "Waits for Brain to read both quiet sessions, then reads memory.read.",
    see: "Brain keeps each Codex turn under its folder's project, and each item it learns cites a kept turn.",
    run: async (ctx, state) => {
      const kept = () => readDb(ctx, "SELECT turn_id, session_hash, project FROM memory_kept_turns WHERE agent_id = 'codex'");
      const done = () => folders.every((folder) => kept().some((turn) => turn.session_hash === state[folder.name].sessionHash && turn.project === state[folder.name].project));
      // Brain reads a short session after ten quiet minutes, one session per one-minute pass.
      for (const end = Date.now() + 16 * 60_000; Date.now() < end && !done(); await pause(15_000));
      const items = readDb(ctx, "SELECT id, project, sources_json FROM memory_items WHERE state = 'active'");
      const evidence = ctx.save("learned.json", JSON.stringify({ kept: kept(), items, state: readDb(ctx, "SELECT failures, last_error_kind FROM memory_state") }, null, 2));
      const read = await ctx.check("memory-read", "enclavis-connect control memory.read query", [], { code: "any" });
      if (!done()) fail("Brain did not keep a Codex turn under each folder's project.", evidence, read.path);
      for (const folder of folders) {
        const turns = kept().filter((turn) => turn.session_hash === state[folder.name].sessionHash);
        const cited = items.filter((item) => item.project === state[folder.name].project);
        if (cited.length && !cited.every((item) => turns.some((turn) => item.sources_json.includes(turn.turn_id)))) fail(`An item in the ${folder.name} project does not cite its kept turn.`, evidence);
        if (!cited.length) fail(`Brain kept no item for the ${folder.name} folder's turn.`, evidence);
      }
      return [evidence, read.path];
    },
  },
];
