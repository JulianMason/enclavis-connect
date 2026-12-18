import { spawn } from "node:child_process";
import { join } from "node:path";

const eventClasses = new Set(["step_start", "step_finish", "tool_use", "text", "reasoning", "error"]);

// Keep only the last eight known classes and one completion per permitted tool.
// The normal assertions still parse the full output after the child closes.
function noteProgress(line, permission, events, completed) {
  let event;
  try { event = JSON.parse(line); } catch { return; }
  if (!eventClasses.has(event?.type)) return;
  events.push(event.type);
  if (events.length > 8) events.shift();
  const tool = event.part?.tool ?? event.part?.name;
  if (event.type === "tool_use" && event.part?.state?.status === "completed" &&
      typeof tool === "string" && Object.hasOwn(permission, tool) && permission[tool] === "allow") completed.add(tool);
}

// ctx.type has no cancellation handle. A launcher can also have a native child.
export const openCodeRunner = ({ model, v2 }) => function runOpenCode(ctx, group, label, cwd, env, session, prompt, permission, progress, expectFailure = false) {
  const { signal } = group;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const args = ["run", ...(v2 ? ["--standalone"] : []), "--print-logs", "--format", "json", "-m", model];
    if (session) args.push("--session", session);
    else args.push("--title", label);
    const child = spawn(join(ctx.bin, "opencode"), [...args, prompt], {
      cwd, env: { ...ctx.env, ...env }, detached: true, stdio: ["ignore", "pipe", "pipe"],
    });
    const kill = () => {
      if (!child.pid) return;
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* already exited */ }
    };
    signal.addEventListener("abort", kill, { once: true });
    const events = [], completed = new Set();
    const row = { started: performance.now(), events, completed, stages: {} };
    progress.set(label, row);
    child.stderr.on("error", () => group.abort(new Error(`${label}: diagnostic stream interrupted`)));
    let tail = "";
    child.stderr.setEncoding("utf8").on("data", chunk => {
      const log = tail + chunk;
      tail = log.slice(-128);
      for (const stage of ["mcp", "llm", "permission", "snapshot", "session.retry"]) {
        if (log.includes(`service=${stage} `)) row.stages[stage] ??= Math.round(performance.now() - row.started);
      }
      if (/service=permission [^\n]{0,256}\bconnect_claim_work\b/.test(log)) row.stages.claimPermissionMention ??= Math.round(performance.now() - row.started);
    });
    const timer = setTimeout(() => {
      const now = performance.now();
      const active = Array.from(progress, ([roleStep, row]) => ({
        roleStep, elapsedMs: Math.round(now - row.started), stages: row.stages, events: row.events, completed: [...row.completed],
      }));
      group.abort(new Error(`${label}: OpenCode timed out; active: ${JSON.stringify(active)}`));
    }, 420_000);
    let out = "", lineStart = 0;
    child.on("error", () => group.abort(new Error(`${label}: OpenCode failed to start`)));
    child.stdout?.on("error", () => group.abort(new Error(`${label}: OpenCode output interrupted`)));
    child.stdout?.setEncoding("utf8").on("data", chunk => {
      const offset = out.length;
      if (offset + chunk.length > 2_097_152) return group.abort(new Error(`${label}: excessive OpenCode output`));
      out += chunk;
      for (let i = chunk.indexOf("\n"); i !== -1; i = chunk.indexOf("\n", i + 1)) {
        const end = offset + i;
        if (end - lineStart <= 65_536) noteProgress(out.slice(lineStart, end), permission, events, completed);
        lineStart = end + 1;
      }
    });
    child.on("close", (code, reason) => {
      clearTimeout(timer);
      progress.delete(label);
      try {
        ctx.save(`${label.replace(": ", "-")}-progress.json`, JSON.stringify({ elapsedMs: Math.round(performance.now() - row.started), code, reason, stages: row.stages, events, completed: [...completed] }));
      } catch { group.abort(new Error(`${label}: failed to save progress`)); }
      signal.removeEventListener("abort", kill);
      if (signal.aborted) reject(signal.reason);
      else if (code !== (expectFailure ? 1 : 0)) reject(new Error(`${label}: unexpected OpenCode exit (${reason ?? code})`));
      else resolve(out);
    });
  });
}

// A failed role cancels its peers. Drain them before the runner tears down scratch Connect.
export async function together(group, participants, work) {
  const pending = participants.map(work);
  try {
    const results = await Promise.all(pending);
    group.signal.throwIfAborted();
    return results;
  } catch (error) {
    group.abort(error);
    await Promise.allSettled(pending);
    throw group.signal.reason;
  }
}
