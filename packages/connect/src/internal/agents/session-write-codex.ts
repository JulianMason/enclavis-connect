import { randomUUID } from "node:crypto";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pastHomes } from "./memory-backfill-read.js";
import type { ImportedSession, WrittenSession } from "./session-import.js";

/** A Codex rollout under sessions/YYYY/MM/DD, the layout `codex resume` lists. Codex reads it as a legacy rollout, and its name from session_index.jsonl. */
export const writeCodexSession = async (record: ImportedSession): Promise<WrittenSession> => {
  const session = randomUUID();
  const created = new Date().toISOString();
  const lines: object[] = [{ timestamp: created, type: "session_meta", payload: { id: session, timestamp: created, cwd: record.folder, originator: "codex_cli_rs", cli_version: "0.0.0", source: "cli" } }];
  const add = (timestamp: string, type: string, payload: object) => lines.push({ timestamp, type, payload });
  for (const step of record.steps) {
    const text = step.texts.join("\n\n");
    if (step.who === "person") {
      add(step.at, "response_item", { type: "message", role: "user", content: [{ type: "input_text", text }] });
      add(step.at, "event_msg", { type: "user_message", message: text, images: [] });
      continue;
    }
    if (text) {
      add(step.at, "response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text }] });
      add(step.at, "event_msg", { type: "agent_message", message: text });
    }
    for (const tool of step.tools) {
      add(step.at, "response_item", { type: "function_call", name: tool.name, arguments: JSON.stringify(tool.args), call_id: tool.id });
      add(step.at, "response_item", { type: "function_call_output", call_id: tool.id, output: tool.result });
    }
  }
  const [day, time] = created.split("T") as [string, string];
  const home = pastHomes().codex;
  const folder = join(home, "sessions", ...day.split("-"));
  await mkdir(folder, { recursive: true });
  const path = join(folder, `rollout-${day}T${time.slice(0, 8).replaceAll(":", "-")}-${session}.jsonl`);
  record.checkAccess();
  await writeFile(path, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, { flag: "wx" });
  await appendFile(join(home, "session_index.jsonl"), `${JSON.stringify({ id: session, thread_name: `Imported: ${record.title}`, updated_at: created })}\n`);
  return { session, path, resume: `codex resume ${session}` };
};
