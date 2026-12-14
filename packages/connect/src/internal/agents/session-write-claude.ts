import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pastHomes } from "./memory-backfill-read.js";
import type { ImportedSession, WrittenSession } from "./session-import.js";

/** A Claude Code transcript in the folder Claude Code keeps for this project. Why notes stay plain text:
 *  a thinking block is only valid with Anthropic's own signature, and Connect never makes one. */
export const writeClaudeSession = async (record: ImportedSession): Promise<WrittenSession> => {
  const session = randomUUID();
  const folder = join(pastHomes().claude, "projects", record.folder.replace(/[^a-zA-Z0-9]/g, "-"));
  const rows: object[] = [];
  let parentUuid: string | null = null;
  const row = (type: "user" | "assistant", message: object, timestamp: string): void => {
    const uuid = randomUUID();
    rows.push({ parentUuid, isSidechain: false, userType: "external", cwd: record.folder, sessionId: session, type, message, uuid, timestamp });
    parentUuid = uuid;
  };
  for (const step of record.steps) {
    if (step.who === "person") { row("user", { role: "user", content: step.texts.join("\n\n") }, step.at); continue; }
    const content = [...step.texts.map((text) => ({ type: "text", text })), ...step.tools.map((tool) => ({ type: "tool_use", id: tool.id, name: tool.name, input: tool.args }))];
    row("assistant", { id: `msg_${randomUUID().replaceAll("-", "")}`, type: "message", role: "assistant", model: "imported", content, stop_reason: step.tools.length ? "tool_use" : "end_turn", stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } }, step.at);
    if (step.tools.length) row("user", { role: "user", content: step.tools.map((tool) => ({ type: "tool_result", tool_use_id: tool.id, content: tool.result })) }, step.at);
  }
  rows.push({ type: "custom-title", customTitle: `Imported: ${record.title}`, sessionId: session });
  await mkdir(folder, { recursive: true });
  const path = join(folder, `${session}.jsonl`);
  record.checkAccess();
  await writeFile(path, `${rows.map((item) => JSON.stringify(item)).join("\n")}\n`, { flag: "wx" });
  return { session, path, resume: `claude --resume ${session}` };
};
