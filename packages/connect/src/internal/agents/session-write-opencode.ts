import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { onPath, probeEnvironment } from "./adapters/agent-binary.js";
import { pastHomes } from "./memory-backfill-read.js";
import type { ImportedSession, WrittenSession } from "./session-import.js";

const base62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
let last = 0, counter = 0;
/** OpenCode's own id shape (packages/schema/src/identifier.ts): 12 hex of time and counter, then 14 base62. */
const idOf = (prefix: string, at: number, descending = false): string => {
  counter = at === last ? counter + 1 : 1; last = at;
  const value = BigInt(at) * 0x1000n + BigInt(counter);
  const time = (descending ? ~value : value) & 0xffffffffffffn;
  return `${prefix}_${time.toString(16).padStart(12, "0")}${Array.from(randomBytes(14), (byte) => base62[byte % 62]).join("")}`;
};

const priority = ["gpt-5", "claude-sonnet-4", "big-pickle", "gemini-3-pro"];
const rank = (id: string) => [-priority.findIndex((filter) => id.includes(filter)), id.includes("latest") ? 0 : 1];
/** The model OpenCode picks for a turn with no model given (Provider.defaultModel in provider.ts): its configured
 *  model, else a recent pick it still offers, else the top model of the first provider it may use. Resume falls back
 *  to the first user message's model, so imported messages carry this one. */
const defaultModel = async (run: (args: string[]) => Promise<string>) => {
  const config: { model?: unknown; provider?: object } = JSON.parse(await run(["debug", "config", "--pure"]));
  if (typeof config.model === "string") return config.model;
  const offered = (await run(["models", "--pure"])).split("\n").filter((line) => line.includes("/"));
  const state = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "opencode", "model.json");
  const recent: unknown = await readFile(state, "utf8").then((text) => JSON.parse(text).recent, () => []);
  for (const pick of Array.isArray(recent) ? recent : []) if (offered.includes(`${pick?.providerID}/${pick?.modelID}`)) return `${pick.providerID}/${pick.modelID}`;
  const allowed = Object.keys(config.provider ?? {});
  // ponytail: providers come in `opencode models` order (opencode first, then by name), not OpenCode's internal order.
  const provider = offered.map((line) => line.split("/")[0]!).find((id) => !allowed.length || allowed.includes(id));
  const [best] = offered.filter((line) => line.startsWith(`${provider}/`)).sort((a, b) => {
    const [x, y] = [rank(a.slice(a.indexOf("/") + 1)), rank(b.slice(b.indexOf("/") + 1))];
    return x[0]! - y[0]! || x[1]! - y[1]! || b.localeCompare(a);
  });
  if (!best) throw new Error("opencode_no_model");
  return best;
};

/** An OpenCode export file, loaded with the harness's own `opencode import` from the project folder. */
export const writeOpenCodeSession = async (record: ImportedSession): Promise<WrittenSession> => {
  const binary = onPath("opencode", process.env.PATH ?? "");
  if (binary === undefined) throw new Error("opencode_missing");
  const env = { ...probeEnvironment(), ...Object.fromEntries(["XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"].flatMap((key) => process.env[key] ? [[key, process.env[key]]] : [])) };
  // --pure keeps plugins out of every OpenCode call.
  const run = (args: string[]) => new Promise<string>((done, fail) => execFile(binary, args, { cwd: record.folder, env, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => error ? fail(error) : done(stdout)));
  const chosen = await defaultModel(run);
  const model = { providerID: chosen.slice(0, chosen.indexOf("/")), modelID: chosen.slice(chosen.indexOf("/") + 1) };
  const now = Date.now();
  const sessionID = idOf("ses", now, true);
  let at = 0, parentID = "";
  const messages = record.steps.map((step) => {
    at = Math.max(at, Date.parse(step.at) || now);
    const id = idOf("msg", at);
    const part = (fields: object) => ({ id: idOf("prt", at), sessionID, messageID: id, ...fields });
    const texts = step.texts.map((text) => part({ type: "text", text }));
    if (step.who === "person") { parentID = id; return { info: { id, sessionID, role: "user", time: { created: at }, agent: "build", model }, parts: texts }; }
    const tools = step.tools.map((tool) => part({ type: "tool", callID: tool.id, tool: tool.name, state: { status: "completed", input: tool.args, output: tool.result, title: tool.name, metadata: {}, time: { start: at, end: at } } }));
    return { info: { id, sessionID, role: "assistant", time: { created: at, completed: at }, parentID, ...model, mode: "build", agent: "build", path: { cwd: record.folder, root: record.folder }, cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, finish: tools.length ? "tool-calls" : "stop" }, parts: [...texts, ...tools] };
  });
  const info = { id: sessionID, slug: sessionID.slice(4, 16), projectID: "global", directory: record.folder, title: `Imported: ${record.title}`, version: "imported", time: { created: now, updated: now } };
  const scratch = await mkdtemp(join(tmpdir(), "connect-import-"));
  try {
    const file = join(scratch, "session.json");
    record.checkAccess();
    await writeFile(file, JSON.stringify({ info, messages }));
    record.checkAccess();
    if (!(await run(["import", file, "--pure"])).includes(`Imported session: ${sessionID}`)) throw new Error("opencode_import");
  } finally { await rm(scratch, { recursive: true, force: true }); }
  return { session: sessionID, path: pastHomes().opencode, resume: `opencode --session ${sessionID}` };
};
