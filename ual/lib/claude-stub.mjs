// A stand in `claude` for the phone journeys: the real one must not run here. It answers one headless
// turn (`claude -p --resume <id> --output-format stream-json`) as Claude Code does: it streams the
// partial message events on stdout and writes the turn into the session's transcript. A prompt that
// holds "slow" streams until it is stopped; SIGINT ends it with Claude Code's interrupted row.
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const script = String.raw`
const { appendFileSync, readdirSync, existsSync } = require("node:fs");
const { join } = require("node:path");
const args = process.argv.slice(2);
if (args.includes("--version")) { process.stdout.write("2.1.323 (Claude Code)\n"); process.exit(0); }
const id = args[args.indexOf("--resume") + 1];
const projects = join(process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME, ".claude"), "projects");
const folder = (existsSync(projects) ? readdirSync(projects) : []).find((each) => existsSync(join(projects, each, id + ".jsonl")));
if (!folder) { process.stderr.write("No conversation found with session ID: " + id + "\n"); process.exit(1); }
const file = join(projects, folder, id + ".jsonl");
const say = (record) => process.stdout.write(JSON.stringify(record) + "\n");
const row = (type, message) => appendFileSync(file, JSON.stringify({ isSidechain: false, userType: "external", cwd: process.cwd(), sessionId: id, type, message, uuid: crypto.randomUUID(), timestamp: new Date().toISOString() }) + "\n");
const message = "msg_stub" + Date.now();
let asked = "";
process.stdin.on("data", (chunk) => { asked += chunk; });
process.stdin.on("end", () => {
  row("user", { role: "user", content: asked });
  say({ type: "system", subtype: "init", session_id: id, cwd: process.cwd(), model: "claude-stub" });
  say({ type: "stream_event", event: { type: "message_start", message: { id: message, model: "claude-stub", role: "assistant" } } });
  say({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
  let said = "";
  const words = asked.includes("slow") ? Array.from({ length: 2000 }, (_, at) => "word" + at + " ") : ["The ", "phone ", "said ", "hello. ", "phone", "-ok"];
  let at = 0;
  const tick = setInterval(() => {
    if (at < words.length) { said += words[at]; say({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: words[at] } } }); at += 1; return; }
    clearInterval(tick);
    say({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
    say({ type: "stream_event", event: { type: "message_stop" } });
    const answer = { id: message, type: "message", role: "assistant", model: "claude-stub", content: [{ type: "text", text: said }], stop_reason: "end_turn", usage: {} };
    row("assistant", answer);
    say({ type: "assistant", message: answer, session_id: id });
    say({ type: "result", subtype: "success", is_error: false, result: said, session_id: id });
    process.exit(0);
  }, 300);
  process.on("SIGINT", () => {
    clearInterval(tick);
    if (said) row("assistant", { id: message, type: "message", role: "assistant", model: "claude-stub", content: [{ type: "text", text: said }], stop_reason: null, usage: {} });
    row("user", { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] });
    process.exit(130);
  });
});
`;

/** Writes the stand in as `claude` in the scratch bin folder, run by this Node. */
export const claudeStub = (bin) => {
  const path = join(bin, "claude");
  writeFileSync(path, `#!${process.execPath}\n${script}`);
  chmodSync(path, 0o755);
  return path;
};
