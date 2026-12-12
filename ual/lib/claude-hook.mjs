// Claude Code's hooks, as Connect's carrier runs them. Claude Code is never run here: each call feeds
// the hook the JSON Claude Code documents for that event, through the exact command the carrier
// runs, and gives back what Claude Code would read.
import { join } from "node:path";

/** The Claude Code session every hook call comes from. */
export const session = "ual-claude-session";

/** What Claude Code's carrier runs for one hook event, with the event's JSON on stdin. */
export const hook = (ctx, event, { socket } = {}) => {
  const started = Date.now();
  const line = `"$ENCLAVIS_CONNECT_SIDECAR" hook --harness claude-code --socket "${socket ?? join(ctx.data, "connectd.sock")}"`;
  return ctx.type(line, { input: JSON.stringify({ session_id: session, transcript_path: join(ctx.home, "transcript.jsonl"), cwd: ctx.work, permission_mode: "default", ...event }), timeoutMs: 70_000 })
    .then((result) => ({ ...result, ms: Date.now() - started }));
};

/** Keeps one hook run as evidence: what went in, and what Claude Code read back. */
export const saved = (ctx, name, event, result) => ctx.save(name, `$ echo '${JSON.stringify(event)}' | connectd hook --harness claude-code\nexit ${result.code} after ${result.ms} ms\n--- stdout\n${result.out}\n--- stderr\n${result.err}`);

/** Claude Code's own Bash tool, asked to run one command. */
export const bash = (command) => ({ tool_name: "Bash", tool_input: { command, description: command } });

/** The decision the hook gave Claude Code, if any. */
export const behavior = (result) => { try { return JSON.parse(result.out || "{}").hookSpecificOutput?.decision?.behavior; } catch { return undefined; } };
