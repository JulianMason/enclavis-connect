import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";

export interface ResumeBinding {
  readonly agent: "claude-code" | "codex";
  readonly session: string;
  readonly folder: string;
  readonly projectId: string;
}

export interface ResumeLaunch {
  readonly folder: string;
  readonly args: readonly string[];
}

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

// Match the whole supplied argv, before the adapter adds its managed options.
// Never search arbitrary arguments for a resume flag: a prompt can contain one.
export function resumeBinding(agent: string, projectId: string, { folder, args }: ResumeLaunch): ResumeBinding | undefined {
  if (agent !== "claude-code" && agent !== "codex") return;
  const claude = agent === "claude-code";
  const batch = claude ? args[0] === "--print" || args[0] === "-p" : args[0] === "exec";
  let i = batch ? 1 : 0;
  if (batch && claude) {
    if (args[i] === "--output-format" && args[i + 1] === "json") i += 2;
  } else if (batch) {
    if (args[i] === "--skip-git-repo-check") i++;
    if (args[i] === "--sandbox" && args[i + 1] === "read-only") i += 2;
    if (args[i] === "--json") i++;
  }
  if (args[i++] !== (claude ? "--resume" : "resume")) return;
  const session = args[i++];
  if (!session || !uuid.test(session)) return;
  // A batch prompt can also come on stdin. No second selector or trailing options.
  if (batch && args[i] === "--" && i + 1 < args.length) i++;
  const prompt = args[i]?.trim();
  if (batch && prompt && !prompt.startsWith("-") && !uuid.test(prompt) && !prompt.includes("\0") && !/\[private(?: session)?\]/i.test(prompt)) i++;
  if (i !== args.length || !projectId || !isAbsolute(folder)) return;
  try { if (realpathSync.native(folder) !== folder) return; } catch { return; }
  return Object.freeze({ agent, session, folder, projectId });
}
