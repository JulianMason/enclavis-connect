import { execFile, spawn } from "node:child_process";
import { hostname } from "node:os";
import { basename } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { DatabaseSync } from "node:sqlite";
import type { GrantRegister } from "../internal/agents/grants.js";
import { findLiveAttachment } from "../internal/persistence/attachment-store.js";
import type { EnclavisRoomWakeWorkV1 } from "../contracts/types.js";
import type { AgentAttachmentLeafV1 } from "./index.js";

const channelArguments = (agentId: string, message: string, idempotencyKey: string): readonly string[] | undefined => {
  if (agentId === "opencode") return ["run", "--format", "json", message];
  if (agentId === "pi") return ["--no-session", "--no-builtin-tools", "--tools", "enclavis_connect_invoke", "--mode", "json", "--print", message];
  if (agentId === "kilo-code") return ["--print-logs", "--log-level", "ERROR", message];
  if (agentId === "kimi-code") return ["--prompt", message, "--output-format", "stream-json"];
  if (agentId === "hermes") return ["-z", message, "--toolsets", "enclavis-connect"];
  if (agentId === "openclaw") return ["agent", "--local", "--json", "--session-key", `agent:main:enclavis-connect-channel-${idempotencyKey.slice(0, 32)}`, "--message", message];
  if (agentId === "grok-build") return ["--no-auto-update", "-p", message, "--output-format", "json", "--always-approve"];
  if (agentId === "cursor-cli") return ["-p", "--output-format", "text", "--approve-mcps", "--trust", "--force", message];
  if (agentId === "droid") return ["--auto", "high", "--output-format", "json", message];
  return undefined;
};

/** AgentAccess owns the only portable Channel start; ChannelDelivery never launches a CLI itself. */
export const wakeCertifiedAgent = async (input: { readonly attachmentLeaf: (agentId: string, cwd?: string, supplied?: readonly string[]) => Promise<AgentAttachmentLeafV1 | undefined>; readonly grants: GrantRegister; readonly agentId: string; readonly attachmentGeneration: number; readonly message: string; readonly idempotencyKey: string }): Promise<{ readonly status: "completed"; readonly text: string } | { readonly status: "unsupported" | "failed"; readonly reason: string }> => {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(input.idempotencyKey) || input.message.length === 0 || input.message.length > 12_000) return { status: "unsupported", reason: "agent_channel_wake_not_certified" };
  // Only the safe, version-gated adapters with documented non-interactive
  // forms enter this map. Protected active-user clients are deliberately absent.
  const supplied = channelArguments(input.agentId, input.message, input.idempotencyKey);
  if (supplied === undefined) return { status: "unsupported", reason: "agent_channel_wake_not_certified" };
  const leaf = await input.attachmentLeaf(input.agentId, undefined, supplied);
  if (leaf === undefined || leaf.attachmentGeneration !== input.attachmentGeneration) return { status: "unsupported", reason: "attachment_not_current" };
  const grant = input.grants.issue(input.agentId);
  try {
    const result = await new Promise<{ readonly code: number | null; readonly output: string }>((resolve) => {
      const child = spawn(leaf.executablePath, leaf.argv.slice(1), { cwd: leaf.cwd, env: { ...process.env, ...leaf.environment, ENCLAVIS_CONNECT_TOKEN: grant.token }, stdio: ["ignore", "pipe", "pipe"] });
      let output = ""; const receive = (value: Buffer) => { if (output.length < 16_384) output += value.toString("utf8").slice(0, 16_384 - output.length); };
      child.stdout.on("data", receive); child.stderr.on("data", receive);
      const timer = setTimeout(() => child.kill("SIGTERM"), 120_000); timer.unref();
      child.once("close", (code) => { clearTimeout(timer); resolve({ code, output: output.trim() }); });
      child.once("error", () => { clearTimeout(timer); resolve({ code: null, output: "" }); });
    });
    return result.code === 0 && result.output.length > 0 ? { status: "completed", text: result.output } : { status: "failed", reason: "agent_channel_wake_failed" };
  } finally { input.grants.revoke(grant.token); }
};

/** Refuses a stale Channel route before the certified agent launch can begin. */
export const wakeCurrentCertifiedAgent = (input: Parameters<typeof wakeCertifiedAgent>[0] & { readonly database: DatabaseSync; readonly toolkitId: string }): ReturnType<typeof wakeCertifiedAgent> => {
  const attachment = findLiveAttachment(input.database, input.agentId);
  if (attachment?.lifecycleState !== "attached" || attachment.generation !== input.attachmentGeneration || attachment.toolkitId !== input.toolkitId) return Promise.resolve({ status: "unsupported", reason: "attachment_policy_not_current" });
  return wakeCertifiedAgent(input);
};

// Room wake launches the owner's own detected binary under the owner's own
// login. No grant and no Connect model route. The owner's level for the asker
// picks the permission flags; nothing in the request can choose them.
// A CLI whose help lists the JSON event stream runs in it and only assistant
// text leaves this module; otherwise its plain text output is the answer.
type RoomWakeFormat = "text" | "events";
export type RoomWakeWorkV1 = EnclavisRoomWakeWorkV1;
// Read only offers no tool that writes. Edit offers the file tools only. Edit and run adds commands
// inside the operating system sandbox, which keeps their writes in the working directory. Below full
// access, --restricted ignores the owner's settings files, so their allow rules cannot reach past the
// copy, and it confines the file tools to the working directory. Full access skips every check.
const claudeSandbox = JSON.stringify({ sandbox: { enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false } });
const claudeFiles = "Read,Grep,Glob,Edit,Write,NotebookEdit";
const claudeWork: Record<RoomWakeWorkV1, readonly string[]> = {
  read: ["--restricted", "--permission-mode", "dontAsk", "--tools", "Read,Grep,Glob"],
  edit: ["--restricted", "--permission-mode", "acceptEdits", "--tools", claudeFiles],
  run: ["--restricted", "--permission-mode", "acceptEdits", "--tools", `${claudeFiles},Bash`, "--allowedTools", "Bash", "--settings", claudeSandbox],
  full: ["--permission-mode", "bypassPermissions"],
};
// Codex has no edit only mode: its workspace-write sandbox also runs commands, so edit is not offered.
// Below full access Codex skips the owner's config.toml and rules files, so their writable roots and
// allow rules cannot reach past the copy. Its sign in in CODEX_HOME still applies.
const codexKeep = ["--ignore-user-config", "--ignore-rules"];
const codexWork: Partial<Record<RoomWakeWorkV1, readonly string[]>> = { read: ["--sandbox", "read-only", ...codexKeep], run: ["--sandbox", "workspace-write", ...codexKeep], full: ["--dangerously-bypass-approvals-and-sandbox"] };
// A worktree is a git repository, so codex runs there without --skip-git-repo-check.
export const roomWakeArguments = (agentId: string, prompt: string, format: RoomWakeFormat, repo: boolean, work: RoomWakeWorkV1): readonly string[] | undefined => {
  const events = format === "events";
  if (agentId === "claude-code") return ["-p", ...claudeWork[work], "--output-format", ...(events ? ["stream-json", "--verbose", "--include-partial-messages"] : ["text"]), "--", prompt];
  const codex = codexWork[work];
  if (agentId === "codex" && codex !== undefined) return ["exec", ...(repo ? [] : ["--skip-git-repo-check"]), ...codex, "--color", "never", ...(events ? ["--json"] : []), "--", prompt];
  return undefined;
};

export const roomWakeCertified = (agentId: string): boolean => roomWakeArguments(agentId, "", "text", false, "read") !== undefined;

const capture = (file: string, args: readonly string[]): Promise<string> => new Promise((resolve) => {
  execFile(file, args, { env: { ...process.env, LC_ALL: "C" }, timeout: 15_000, maxBuffer: 1024 * 1024 }, (error, stdout) => resolve(error === null ? stdout : ""));
});
const helps = new Map<string, Promise<string>>();
const helpFor = (agentId: string, executablePath: string): Promise<string> => {
  const key = `${agentId}\u0000${executablePath}`;
  let known = helps.get(key);
  if (known === undefined) { known = agentId === "claude-code" ? capture(executablePath, ["--help"]) : agentId === "codex" ? capture(executablePath, ["exec", "--help"]) : Promise.resolve(""); helps.set(key, known); }
  return known;
};
const formatFor = async (agentId: string, executablePath: string): Promise<RoomWakeFormat> => {
  const help = await helpFor(agentId, executablePath);
  if (agentId === "claude-code") return help.includes("--include-partial-messages") && help.includes("stream-json") ? "events" : "text";
  return agentId === "codex" && /^\s*--json\b/m.test(help) ? "events" : "text";
};
/** The levels this installed CLI can express, read from its own help. A level whose flag is missing is not offered. */
export const roomWakeWorks = async (agentId: string, executablePath: string): Promise<readonly RoomWakeWorkV1[]> => {
  const help = await helpFor(agentId, executablePath);
  const has = (flag: string): boolean => help.includes(flag);
  const works: [RoomWakeWorkV1, boolean][] = agentId === "claude-code"
    ? [["read", has("--restricted") && has("dontAsk")], ["edit", has("--restricted") && has("acceptEdits")], ["run", has("--restricted") && has("--settings")], ["full", has("bypassPermissions")]]
    : agentId === "codex" ? [["read", has("read-only") && codexKeep.every(has)], ["run", has("workspace-write") && codexKeep.every(has)], ["full", has("--dangerously-bypass-approvals-and-sandbox")]] : [];
  return works.flatMap(([work, ok]) => ok ? [work] : []);
};

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** Reads one JSON event line and returns only the assistant text it carries. */
const eventText = (agentId: string, line: string, streamed: { value: boolean; gap?: boolean }): string => {
  let event: unknown;
  try { event = JSON.parse(line); } catch { return ""; }
  if (!record(event)) return "";
  if (agentId === "claude-code") {
    const inner = event.type === "stream_event" && record(event.event) ? event.event : undefined;
    // A later text block, such as the reply after a tool call, starts a new paragraph.
    if (inner?.type === "content_block_start" && record(inner.content_block) && inner.content_block.type === "text" && streamed.value) { streamed.gap = true; return ""; }
    if (inner?.type === "content_block_delta" && record(inner.delta) && inner.delta.type === "text_delta" && typeof inner.delta.text === "string" && inner.delta.text.length > 0) { const text = streamed.gap === true ? `\n\n${inner.delta.text}` : inner.delta.text; streamed.value = true; streamed.gap = false; return text; }
    if (event.type === "result" && !streamed.value && typeof event.result === "string") return event.result;
    return "";
  }
  const item = event.type === "item.completed" && record(event.item) ? event.item : undefined;
  if (item?.type === "agent_message" && typeof item.text === "string") { const text = streamed.value ? `\n\n${item.text}` : item.text; streamed.value = true; return text; }
  return "";
};

export interface RoomWakeProcessV1 { readonly pid: number; readonly started: string; readonly executablePath: string }
const startedAt = async (pid: number): Promise<{ readonly started: string; readonly command: string } | undefined> => {
  const line = (await capture("/bin/ps", ["-o", "lstart=,command=", "-p", String(pid)])).trim();
  const match = /^(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(line);
  return match === null ? undefined : { started: match[1]!.replace(/\s+/g, " "), command: match[2]! };
};
const killGroup = (pid: number, signal: NodeJS.Signals): void => { try { process.kill(-pid, signal); } catch {} };

/** Ends a wake's process group left by an earlier daemon, only when the pid still names the same process. */
export const stopRoomWakeOrphan = async (orphan: RoomWakeProcessV1): Promise<boolean> => {
  const now = await startedAt(orphan.pid);
  if (now === undefined || now.started !== orphan.started || !now.command.includes(basename(orphan.executablePath))) return false;
  killGroup(orphan.pid, "SIGKILL");
  return true;
};

/** This Mac's name as its owner set it in System Settings, else its host name without .local. Control characters go and at most 64 characters stay; nothing usable means no name. */
export const roomWakeDeviceName = async (): Promise<string | undefined> => {
  const tidy = (text: string): string => Array.from(text.replace(/\p{C}/gu, "").replace(/\s+/g, " ").trim()).slice(0, 64).join("").trim();
  const named = process.platform !== "darwin" ? "" : await new Promise<string>((resolve) => { execFile("/usr/sbin/scutil", ["--get", "ComputerName"], { timeout: 5_000 }, (error, stdout) => resolve(error === null ? stdout : "")); });
  return tidy(named) || tidy(hostname().replace(/\.local$/i, "")) || undefined;
};

export type RoomWakeRunV1 = { readonly status: "completed" } | { readonly status: "failed"; readonly code: number | null } | { readonly status: "timed_out" | "stopped" };

/** Streams one native headless turn in its own process group. The prompt is one argv element and no shell is involved. */
export const runRoomWake = async (input: { readonly agentId: string; readonly executablePath: string; readonly prompt: string; readonly cwd: string; readonly repo?: boolean; readonly work: RoomWakeWorkV1; readonly timeoutMs: number; readonly onOutput: (text: string) => void; readonly onStart?: (started: RoomWakeProcessV1) => void; readonly signal: AbortSignal }): Promise<RoomWakeRunV1> => {
  const format = await formatFor(input.agentId, input.executablePath);
  const argv = roomWakeArguments(input.agentId, input.prompt, format, input.repo === true, input.work);
  console.error(JSON.stringify({ event: "room_wake_argv", agentId: input.agentId, work: input.work, flags: argv?.slice(0, -1) ?? null }));
  if (argv === undefined) return { status: "failed", code: null };
  return new Promise((resolve) => {
    const child = spawn(input.executablePath, argv, { cwd: input.cwd, env: process.env, stdio: ["ignore", "pipe", "ignore"], detached: true });
    const stdout = new StringDecoder("utf8");
    const streamed = { value: false };
    let line = "";
    const receive = (text: string, end = false): void => {
      if (format === "text") { if (text.length > 0) input.onOutput(text); return; }
      const lines = (line + text).split("\n"); line = end ? "" : lines.pop() ?? "";
      for (const entry of lines) { const answer = entry.trim().length === 0 ? "" : eventText(input.agentId, entry, streamed); if (answer.length > 0) input.onOutput(answer); }
    };
    if (child.pid !== undefined) { const pid = child.pid; void startedAt(pid).then((now) => { if (now !== undefined) input.onStart?.({ pid, started: now.started, executablePath: input.executablePath }); }); }
    let ending: "timed_out" | "stopped" | undefined; let finished = false;
    const stop = (reason: "timed_out" | "stopped"): void => {
      if (ending !== undefined || child.pid === undefined) return;
      ending = reason;
      killGroup(child.pid, "SIGTERM");
      setTimeout(() => killGroup(child.pid!, "SIGKILL"), 5_000).unref();
    };
    const timer = setTimeout(() => stop("timed_out"), input.timeoutMs); timer.unref();
    const abort = (): void => stop("stopped");
    input.signal.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => receive(stdout.write(chunk)));
    const finish = (code: number | null): void => {
      if (finished) return; finished = true;
      clearTimeout(timer); input.signal.removeEventListener("abort", abort);
      receive(stdout.end(), true);
      // Nothing the turn started outlives it.
      if (child.pid !== undefined) killGroup(child.pid, "SIGKILL");
      if (ending !== undefined) resolve({ status: ending });
      else if (code === 0) resolve({ status: "completed" });
      else resolve({ status: "failed", code });
    };
    child.once("close", finish);
    child.once("error", () => finish(null));
    if (input.signal.aborted) abort();
  });
};
