// Hand made past sessions in the scratch HOME, shaped like each harness writes them. No real content.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const folderKey = (folder) => folder.replace(/[^a-zA-Z0-9]/g, "-");

/** A Claude Code transcript in ~/.claude/projects/<folder key>/<id>.jsonl. */
export const claudeCodeSession = (home, folder, id, ask, answer) => {
  const dir = join(home, ".claude", "projects", folderKey(folder));
  mkdirSync(dir, { recursive: true });
  let parent = null;
  const row = (index, type, message, timestamp) => {
    const uuid = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
    const line = JSON.stringify({ parentUuid: parent, isSidechain: false, userType: "external", cwd: folder, sessionId: id, version: "2.1.323", gitBranch: "main", type, message, uuid, timestamp });
    parent = uuid; return line;
  };
  const assistant = (content) => ({ id: "msg_a1", type: "message", role: "assistant", model: "claude-opus-4-8", content, stop_reason: "end_turn", usage: {} });
  const lines = [
    row(1, "user", { role: "user", content: ask }, "2026-12-11T09:00:00.000Z"),
    row(2, "assistant", assistant([{ type: "text", text: "I will check the totals module first." }]), "2026-12-11T09:00:06.000Z"),
    row(3, "assistant", assistant([{ type: "text", text: answer }]), "2026-12-11T09:00:10.000Z"),
  ];
  writeFileSync(join(dir, `${id}.jsonl`), `${lines.join("\n")}\n`);
};

/** An OpenCode export file, loaded with `opencode import` so OpenCode's own database holds it. */
export const openCodeExport = (path, folder, id, title, ask, answer) => {
  const at = Date.parse("2026-12-11T11:00:00.000Z");
  const user = "msg_b3a0e0000001UalUser0000001"; const reply = "msg_b3a0e0000002UalReply000001";
  const model = { providerID: "anthropic", modelID: "claude-sonnet-4-5" };
  writeFileSync(path, JSON.stringify({
    info: { id, slug: "ual-source", projectID: "global", directory: folder, title, version: "1.18.30", time: { created: at, updated: at + 9000 } },
    messages: [
      { info: { id: user, sessionID: id, role: "user", time: { created: at }, agent: "build", model }, parts: [{ id: "prt_b3a0e0000001UalPart000001", sessionID: id, messageID: user, type: "text", text: ask }] },
      { info: { id: reply, sessionID: id, role: "assistant", time: { created: at + 1000, completed: at + 9000 }, parentID: user, ...model, mode: "build", agent: "build", path: { cwd: folder, root: folder }, cost: 0, tokens: { input: 1, output: 1, reasoning: 1, cache: { read: 0, write: 0 } }, finish: "stop" },
        parts: [{ id: "prt_b3a0e0000002UalPart000002", sessionID: id, messageID: reply, type: "text", text: answer }] },
    ],
  }));
};
