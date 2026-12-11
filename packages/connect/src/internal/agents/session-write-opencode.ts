import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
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

/** An OpenCode export file, loaded with the harness's own `opencode import` from the project folder. */
export const writeOpenCodeSession = async (record: ImportedSession): Promise<WrittenSession> => {
  const binary = onPath("opencode", process.env.PATH ?? "");
  if (binary === undefined) throw new Error("opencode_missing");
  const now = Date.now();
  const sessionID = idOf("ses", now, true);
  const model = { providerID: "imported", modelID: record.from };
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
    await writeFile(file, JSON.stringify({ info, messages }));
    const env = { ...probeEnvironment(), ...Object.fromEntries(["XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"].flatMap((key) => process.env[key] ? [[key, process.env[key]]] : [])) };
    // --pure keeps plugins out of the import.
    const printed = await new Promise<string>((done, fail) => execFile(binary, ["import", file, "--pure"], { cwd: record.folder, env, timeout: 60_000, maxBuffer: 1024 * 1024 }, (error, stdout) => error ? fail(error) : done(stdout)));
    if (!printed.includes(`Imported session: ${sessionID}`)) throw new Error("opencode_import");
  } finally { await rm(scratch, { recursive: true, force: true }); }
  return { session: sessionID, path: pastHomes().opencode, resume: `opencode --session ${sessionID}` };
};
