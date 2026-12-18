import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ImportedSession, WrittenSession } from "./session-import.js";

const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

/** A Pi v3 session file where Pi looks for this folder's sessions (docs/session-format.md in pi-coding-agent). */
export const writePiSession = async (record: ImportedSession): Promise<WrittenSession> => {
  const session = randomUUID();
  const created = new Date().toISOString();
  const home = process.env.PI_CODING_AGENT_DIR?.replace(/^~(?=$|\/)/, homedir()) ?? join(homedir(), ".pi", "agent");
  const folder = join(resolve(home), "sessions", `--${resolve(record.folder).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
  const lines: object[] = [{ type: "session", version: 3, id: session, timestamp: created, cwd: record.folder }];
  let parentId: string | null = null;
  const add = (entry: object, timestamp: string): void => {
    const id = randomBytes(4).toString("hex");
    lines.push({ ...entry, id, parentId, timestamp });
    parentId = id;
  };
  for (const step of record.steps) {
    const timestamp = Date.parse(step.at);
    if (step.who === "person") { add({ type: "message", message: { role: "user", content: step.texts.join("\n\n"), timestamp } }, step.at); continue; }
    const content = [...step.texts.map((text) => ({ type: "text", text })), ...step.tools.map((tool) => ({ type: "toolCall", id: tool.id, name: tool.name, arguments: tool.args }))];
    add({ type: "message", message: { role: "assistant", content, api: "imported", provider: "imported", model: record.from, usage: zero, stopReason: step.tools.length ? "toolUse" : "stop", timestamp } }, step.at);
    for (const tool of step.tools) add({ type: "message", message: { role: "toolResult", toolCallId: tool.id, toolName: tool.name, content: [{ type: "text", text: tool.result }], isError: false, timestamp } }, step.at);
  }
  add({ type: "session_info", name: `Imported: ${record.title}` }, created);
  await mkdir(folder, { recursive: true });
  const path = join(folder, `${created.replace(/[:.]/g, "-")}_${session}.jsonl`);
  record.checkAccess();
  await writeFile(path, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, { flag: "wx" });
  return { session, path, resume: `pi --session ${session}` };
};
