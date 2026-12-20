import { execFile, spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { basename, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { DatabaseSync } from "node:sqlite";
import type { GrantRegister } from "../internal/agents/grants.js";
import type { RoomWakeBindingV1 } from "@enclavis/connect-sdk/contracts";
import { PROJECT_SEAT_ENV, ROOM_TOKEN_ENV } from "../internal/control/control-client.js";
import { launchLeafIsSound, launchEnvironmentFor } from "../internal/agents/agent-adapter.js";
import { findLiveAttachment } from "../internal/persistence/attachment-store.js";
import { claudeConnectSettings, claudeConnectTools } from "../internal/agents/adapters/claude.js";
import { codexAppsOff, codexConnectOverrides, codexConnectTools } from "../internal/agents/adapters/codex.js";
import { versionOf } from "../internal/agents/adapters/agent-binary.js";
import { scheduledTurn, type ScheduledTurn } from "../internal/agents/scheduled-turn.js";
import { hasOpenCodeCanaryReply } from "../internal/agents/adapters/opencode.js";
import { harnessHook } from "../internal/agents/harness-tool-gate.js";
import { hostDroid } from "../internal/cli/droid-host.js";
import type { EnclavisRoomWakeWorkV1 } from "../contracts/types.js";
import type { AgentAccess, AgentAttachmentLeafV1 } from "./index.js";

const channelArguments = (agentId: string, message: string, idempotencyKey: string): readonly string[] | undefined => {
  if (agentId === "opencode") return ["run", "--format", "json", message];
  if (agentId === "pi") return ["--no-session", "--no-builtin-tools", "--tools", "enclavis_connect_invoke", "--mode", "json", "--print", message];
  if (agentId === "kilo-code") return ["--print-logs", "--log-level", "ERROR", message];
  if (agentId === "kimi-code") return ["--prompt", message, "--output-format", "stream-json"];
  if (agentId === "hermes") return ["-z", message, "--toolsets", "enclavis-connect"];
  if (agentId === "openclaw") return ["agent", "--local", "--json", "--session-key", `agent:main:enclavis-connect-channel-${idempotencyKey.slice(0, 32)}`, "--message", message];
  if (agentId === "grok-build") return ["--no-auto-update", "-p", message, "--output-format", "json", "--always-approve"];
  if (agentId === "cursor-cli") return ["-p", "--output-format", "text", "--approve-mcps", "--trust", "--force", message];
  // Connect hosts Droid with its own autonomy off, so each ask follows the owner's trust setting or waits for the person.
  if (agentId === "droid") return [message];
  return undefined;
};

/** AgentAccess owns the only portable Channel start; ChannelDelivery never launches a CLI itself. */
type ChannelWake = Omit<Parameters<NonNullable<AgentAccess["channelWake"]>>[0], "toolkitId">;
export const wakeCertifiedAgent = async (input: ChannelWake & { readonly attachmentLeaf: NonNullable<AgentAccess["attachmentLeaf"]>; readonly grants: GrantRegister; readonly database?: DatabaseSync }): Promise<{ readonly status: "completed"; readonly text: string } | { readonly status: "unsupported" | "failed"; readonly reason: string }> => {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(input.idempotencyKey) || input.message.length === 0 || input.message.length > 12_000) return { status: "unsupported", reason: "agent_channel_wake_not_certified" };
  // Only the safe, version-gated adapters with documented non-interactive
  // forms enter this map. Protected active-user clients are deliberately absent.
  const supplied = channelArguments(input.agentId, input.message, input.idempotencyKey);
  if (supplied === undefined) return { status: "unsupported", reason: "agent_channel_wake_not_certified" };
  const leaf = await input.attachmentLeaf(input.agentId, input.cwd, supplied);
  const signal = input.turn?.signal;
  if (signal?.aborted || input.turn?.canStart() === false) return { status: "unsupported", reason: "wake_withdrawn" };
  if (leaf === undefined || leaf.attachmentGeneration !== input.attachmentGeneration) return { status: "unsupported", reason: "attachment_not_current" };
  if (!launchLeafIsSound(leaf)) return { status: "unsupported", reason: "agent_channel_wake_not_certified" };
  const grant = input.grants.issue(input.agentId);
  const revoke = (): void => input.grants.revoke(grant.token);
  signal?.addEventListener("abort", revoke, { once: true });
  try {
    if (input.agentId === "droid") {
      if (input.database === undefined) return { status: "unsupported", reason: "agent_channel_wake_not_certified" };
      const result = await wakeHostedDroid(input.database, leaf, launchEnvironmentFor(leaf, grant.token), input);
      return result.code === 0 && result.output.length > 0 ? { status: "completed", text: result.output } : { status: "failed", reason: "agent_channel_wake_failed" };
    }
    const result = await new Promise<{ readonly code: number | null; readonly output: string }>((resolve) => {
      const args = leaf.argv.slice(1);
      // OpenCode 2 otherwise runs the turn in a shared background server beyond the child's lifetime.
      if (signal && input.agentId === "opencode" && (versionOf(leaf.installationVersion)?.[0] ?? 1) >= 2) args.splice(1, 0, "--standalone");
      const env = launchEnvironmentFor(leaf, grant.token);
      const turn = input.turn && scheduledTurn(input.turn, leaf.executablePath, args, leaf.cwd, env);
      const child = turn?.child ?? spawn(leaf.executablePath, args, { cwd: leaf.cwd, env, stdio: ["ignore", "pipe", "pipe"] });
      let output = ""; const receive = (value: Buffer) => { if (output.length < 16_384) output += value.toString("utf8").slice(0, 16_384 - output.length); };
      child.stdout!.on("data", receive);
      if (turn) child.stderr!.resume(); else child.stderr!.on("data", receive);
      const timer = setTimeout(() => turn ? turn.stop() : child.kill("SIGKILL"), 120_000); timer.unref();
      child.once("error", () => { output = ""; });
      child.once("close", (code) => {
        clearTimeout(timer);
        resolve({ code: turn ? turn.result() : code, output: output.trim() });
      });
    });
    const answered = signal && input.agentId === "opencode" ? hasOpenCodeCanaryReply(result.output) : result.output.length > 0;
    return result.code === 0 && answered ? { status: "completed", text: result.output } : { status: "failed", reason: "agent_channel_wake_failed" };
  } finally { signal?.removeEventListener("abort", revoke); revoke(); }
};

/**
 * A wake of Droid runs hosted, as `enclavis-connect run droid` does: each ask goes to Connect's gate in
 * this daemon. The two minutes a wake may take stop while an ask or a question waits for the person.
 */
const wakeHostedDroid = async (database: DatabaseSync, leaf: AgentAttachmentLeafV1, env: NodeJS.ProcessEnv, input: ChannelWake): Promise<{ readonly code: number; readonly output: string }> => {
  const ending = new AbortController();
  const signal = input.turn ? AbortSignal.any([input.turn.signal, ending.signal]) : ending.signal;
  let output = ""; let timer: NodeJS.Timeout | undefined;
  const receive = (text: string): void => { if (output.length < 16_384) output += `${text}\n`.slice(0, 16_384 - output.length); };
  const clock = (waiting: boolean): void => { clearTimeout(timer); if (!waiting) { timer = setTimeout(() => ending.abort(), 120_000); timer.unref(); } };
  clock(false);
  try {
    const code = await hostDroid(leaf.argv, env, leaf.cwd, { say: receive, tell: input.turn ? () => undefined : receive, hook: (body) => harnessHook(database, "droid", body, () => signal.aborted), signal, holding: clock, turn: input.turn });
    return { code, output: output.trim() };
  } finally { clearTimeout(timer); }
};

/** Refuses a stale Channel route before the certified agent launch can begin. */
export const wakeCurrentCertifiedAgent = (input: Parameters<typeof wakeCertifiedAgent>[0] & { readonly database: DatabaseSync; readonly toolkitId: string }): ReturnType<typeof wakeCertifiedAgent> => {
  const attachment = findLiveAttachment(input.database, input.agentId);
  if (attachment?.lifecycleState !== "attached" || attachment.generation !== input.attachmentGeneration || attachment.toolkitId !== input.toolkitId) return Promise.resolve({ status: "unsupported", reason: "attachment_policy_not_current" });
  return wakeCertifiedAgent(input);
};

// Room wake launches the owner's own detected binary under the owner's own
// login or the owner's attachment to Connect. The owner's level for
// the asker picks the permission flags; nothing in the request can choose them.
// A CLI whose help lists the JSON event stream runs in it and only assistant
// text leaves this module; otherwise its plain text output is the answer.
type RoomWakeFormat = "text" | "events";
export type RoomWakeWorkV1 = EnclavisRoomWakeWorkV1;
// Read only offers no tool that writes. Edit offers the file tools only. Edit and run adds commands
// inside the operating system sandbox, which keeps their writes in the working directory. Full access
// skips every check. These flags are where every wake starts.
const claudeSandbox = { sandbox: { enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false } };
const claudeFiles = "Read,Grep,Glob,Edit,Write,NotebookEdit";
const claudeWork: Record<RoomWakeWorkV1, readonly string[]> = {
  read: ["--permission-mode", "dontAsk", "--tools", "Read,Grep,Glob"],
  edit: ["--permission-mode", "acceptEdits", "--tools", claudeFiles],
  run: ["--permission-mode", "acceptEdits", "--tools", `${claudeFiles},Bash`, "--allowedTools", "Bash"],
  full: ["--permission-mode", "bypassPermissions"],
};
// Codex has no edit only mode: its workspace-write sandbox also runs commands, so edit is not offered.
const codexWork: Partial<Record<RoomWakeWorkV1, readonly string[]>> = { read: ["--sandbox", "read-only"], run: ["--sandbox", "workspace-write"], full: ["--dangerously-bypass-approvals-and-sandbox"] };
// A teammate's request below full access runs without the owner's own config: Claude Code skips its
// settings files and Codex its config.toml and rules, so their allow rules and writable roots cannot
// reach past the copy. The sign in stays. The owner's own requests run with all of the owner's config.
// A run kept to Connect's tool server gets no other server, since another server's tools act outside
// the read only level. Claude Code has a flag for that. Codex has none, so its run skips the owner's
// config.toml too, as a teammate's does.
const codexKeep = ["--ignore-user-config", "--ignore-rules"];
const roomTools = ["room_status", "room_inbox", "room_send", "room_reply"];
const keepOut = (agentId: string, work: RoomWakeWorkV1, own: boolean, onlyConnect = false): readonly string[] => work === "full" || (own && !(onlyConnect && agentId === "codex")) ? [] : agentId === "claude-code" ? ["--restricted"] : codexKeep;
/** The owner's attachment to Connect, read from Connect's own state. The helper fetches the pass, so no value here is a secret. */
export interface RoomWakeConnectV1 { readonly modelOrigin: string; readonly modelKey: string; readonly helper: readonly string[]; readonly toolUrl?: string; readonly roomHelper?: readonly string[] }
// Skipping the owner's config also skips an attachment to Connect written there, so Connect passes that attachment itself.
// A worktree is a git repository, so codex runs there without --skip-git-repo-check.
export const roomWakeArguments = (agentId: string, prompt: string, format: RoomWakeFormat, repo: boolean, work: RoomWakeWorkV1, own = false, connect?: RoomWakeConnectV1, onlyConnect = false): readonly string[] | undefined => {
  const events = format === "events";
  const kept = keepOut(agentId, work, own, onlyConnect);
  const attached = kept.length === 0 ? undefined : connect;
  const room = onlyConnect && attached?.roomHelper !== undefined;
  if (agentId === "claude-code") {
    const permissions = [...claudeWork[work]];
    if (room) {
      const allowed = roomTools.map(name => `mcp__enclavis-connect__${name}`).join(",");
      const index = permissions.indexOf("--allowedTools");
      if (index < 0) permissions.push("--allowedTools", allowed);
      else permissions[index + 1] += `,${allowed}`;
    }
    const settings = { ...(work === "run" ? claudeSandbox : {}), ...(attached === undefined ? {} : claudeConnectSettings(attached.modelOrigin, attached.helper)) };
    return ["-p", ...kept, ...permissions, ...(onlyConnect ? claudeConnectTools(connect?.toolUrl, connect?.roomHelper ?? connect?.helper ?? []) : []), ...(Object.keys(settings).length === 0 ? [] : ["--settings", JSON.stringify(settings)]), "--output-format", ...(events ? ["stream-json", "--verbose", "--include-partial-messages"] : ["text"]), "--", prompt];
  }
  const codex = codexWork[work];
  const provider = attached === undefined ? [] : codexConnectOverrides(attached.modelOrigin, attached.modelKey, attached.helper);
  // Codex clears the headers helper environment. Its bearer option reads the launch environment directly.
  const tools = !onlyConnect || attached?.toolUrl === undefined ? [] : !room ? codexConnectTools(attached.toolUrl, attached.helper) : [
    `url=${JSON.stringify(attached.toolUrl)}`, `bearer_token_env_var="${ROOM_TOKEN_ENV}"`, `enabled_tools=${JSON.stringify(roomTools)}`,
    `default_tools_approval_mode="approve"`, "required=true",
  ].flatMap(value => ["-c", `mcp_servers.enclavis-connect.${value}`]);
  if (agentId === "codex" && codex !== undefined && provider !== undefined && tools !== undefined) return ["exec", ...(repo ? [] : ["--skip-git-repo-check"]), ...codex, ...kept, ...provider, ...tools, ...codexAppsOff, "--color", "never", ...(events ? ["--json"] : []), "--", prompt];
  return undefined;
};
/** The argv as the log shows it: an override or settings value is named, never written out. */
const shownFlags = (flags: readonly string[]): readonly string[] => flags.map((flag, index) => flags[index - 1] === "-c" ? `${flag.split("=")[0]}=<set>` : flags[index - 1] === "--settings" || flags[index - 1] === "--mcp-config" ? `<${Object.keys(JSON.parse(flag) as object).join(",")}>` : flag);

export const roomWakeCertified = (agentId: string): boolean => roomWakeArguments(agentId, "", "text", false, "read") !== undefined;

const capture = (file: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env, failed = false): Promise<string> => new Promise((resolve) => {
  execFile(file, args, { env: { ...env, LC_ALL: "C" }, timeout: 15_000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => resolve(error === null ? stdout : failed ? `${stdout}${stderr}` : ""));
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
export interface RoomWakeWorksV1 { readonly teammates: readonly RoomWakeWorkV1[]; readonly own: readonly RoomWakeWorkV1[] }
/** The levels this installed CLI can express, read from its own help. A level whose flag is missing is not offered.
 * Teammates also need the flags that keep the owner's config out, below full access. */
export const roomWakeWorks = async (agentId: string, executablePath: string): Promise<RoomWakeWorksV1> => {
  const help = await helpFor(agentId, executablePath);
  const has = (flag: string): boolean => help.includes(flag);
  const works: [RoomWakeWorkV1, boolean][] = agentId === "claude-code"
    ? [["read", has("dontAsk")], ["edit", has("acceptEdits")], ["run", has("--settings")], ["full", has("bypassPermissions")]]
    : agentId === "codex" ? [["read", has("read-only")], ["run", has("workspace-write")], ["full", has("--dangerously-bypass-approvals-and-sandbox")]] : [];
  const own = works.flatMap(([work, ok]) => ok ? [work] : []);
  return { own, teammates: own.filter((work) => keepOut(agentId, work, false).every(has)) };
};

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
type Streamed = { value: boolean; gap?: boolean; signedOut?: boolean; stage?: (stage: RoomWakeStageV1) => void };
export type RoomWakeStageV1 = "started" | "reading" | "command" | "writing";
/** A shell command that only looks at files reads; any other runs a command. Only the stage leaves this Mac, never the command.
 * ponytail: the first word decides, so a reading command that pipes into a writing one reads; parse the whole line if that misleads. */
const readsOnly = (command: unknown): boolean => /^(?:\S*\/)?(?:cat|head|tail|less|nl|wc|ls|tree|find|rg|grep|sed\s+-n|stat|file|pwd|git\s+(?:show|log|diff|status|grep|ls-files|blame))\b/.test(String(Array.isArray(command) ? command.join(" ") : command ?? "").replace(/^\s*(?:\S*\/)?(?:ba|z)?sh\s+-l?c\s+['"]?/, "").replace(/^\s*cd\s+\S+\s*&&\s*/, ""));
const claudeReads = new Set(["Read", "Grep", "Glob", "LS", "NotebookRead", "WebFetch", "WebSearch"]);
const claudeWrites = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
/** What one harness event says the agent is doing now, if anything. */
const stageOf = (agentId: string, event: Record<string, unknown>): RoomWakeStageV1 | undefined => {
  if (agentId === "claude-code") {
    const inner = event.type === "stream_event" && record(event.event) ? event.event : undefined;
    if (inner?.type === "content_block_start" && record(inner.content_block) && inner.content_block.type === "text") return "writing";
    const tool = event.type === "assistant" && record(event.message) && Array.isArray(event.message.content) ? event.message.content.filter((part) => record(part) && part.type === "tool_use").at(-1) as Record<string, unknown> | undefined : undefined;
    const name = typeof tool?.name === "string" ? tool.name : "";
    return claudeReads.has(name) ? "reading" : claudeWrites.has(name) ? "writing" : name === "Bash" ? (readsOnly(record(tool?.input) ? tool.input.command : undefined) ? "reading" : "command") : undefined;
  }
  const item = record(event.item) ? event.item : undefined;
  if (event.type === "item.started" && item?.type === "command_execution") return readsOnly(item.command) ? "reading" : "command";
  return item?.type === "file_change" || (event.type === "item.completed" && item?.type === "agent_message") ? "writing" : undefined;
};
/** Reads one JSON event line and returns only the assistant text it carries. An error result never becomes the answer. */
const eventText = (agentId: string, line: string, streamed: Streamed): string => {
  let event: unknown;
  try { event = JSON.parse(line); } catch { return ""; }
  if (!record(event)) return "";
  const stage = streamed.stage === undefined ? undefined : stageOf(agentId, event);
  if (stage !== undefined) streamed.stage!(stage);
  if (agentId === "claude-code") {
    const inner = event.type === "stream_event" && record(event.event) ? event.event : undefined;
    // A later text block, such as the reply after a tool call, starts a new paragraph.
    if (inner?.type === "content_block_start" && record(inner.content_block) && inner.content_block.type === "text" && streamed.value) { streamed.gap = true; return ""; }
    if (inner?.type === "content_block_delta" && record(inner.delta) && inner.delta.type === "text_delta" && typeof inner.delta.text === "string" && inner.delta.text.length > 0) { const text = streamed.gap === true ? `\n\n${inner.delta.text}` : inner.delta.text; streamed.value = true; streamed.gap = false; return text; }
    if (event.type === "assistant" && event.error === "authentication_failed") streamed.signedOut = true;
    if (event.type === "result" && event.is_error !== true && !streamed.value && typeof event.result === "string") return event.result;
    return "";
  }
  const failure = event.type === "turn.failed" && record(event.error) ? event.error.message : event.type === "error" ? event.message : undefined;
  if (typeof failure === "string" && /\b401\b|unauthorized/i.test(failure)) streamed.signedOut = true;
  const item = event.type === "item.completed" && record(event.item) ? event.item : undefined;
  if (item?.type === "agent_message" && typeof item.text === "string") { const text = streamed.value ? `\n\n${item.text}` : item.text; streamed.value = true; return text; }
  return "";
};

export interface RoomWakeProcessV1 { readonly pid: number; readonly started: string; readonly executablePath: string }
const startedAt = async (pid: number): Promise<{ readonly started: string; readonly command: string } | undefined> => {
  if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
  const line = (await capture("/bin/ps", ["-ww", "-o", "pgid=,lstart=,command=", "-p", String(pid)])).trim();
  const match = /^(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+([\s\S]*)$/.exec(line);
  return match === null || Number(match[1]) !== pid ? undefined : { started: match[2]!.replace(/\s+/g, " "), command: match[3]! };
};
const killGroup = (pid: number, signal: NodeJS.Signals): boolean => { try { process.kill(-pid, signal); return true; } catch { return false; } };

/** Ends a wake's process group left by an earlier daemon, only when the pid still names the same process. */
export const stopRoomWakeOrphan = async (orphan: RoomWakeProcessV1): Promise<boolean> => {
  const now = await startedAt(orphan.pid);
  if (now === undefined || now.started !== orphan.started || !now.command.includes(basename(orphan.executablePath))) return false;
  return killGroup(orphan.pid, "SIGKILL");
};

/** This Mac's name as its owner set it in System Settings, else its host name without .local. Control characters go and at most 64 characters stay; nothing usable means no name. */
export const roomWakeDeviceName = async (): Promise<string | undefined> => {
  const tidy = (text: string): string => Array.from(text.replace(/\p{C}/gu, "").replace(/\s+/g, " ").trim()).slice(0, 64).join("").trim();
  const named = process.platform !== "darwin" ? "" : await new Promise<string>((resolve) => { execFile("/usr/sbin/scutil", ["--get", "ComputerName"], { timeout: 5_000 }, (error, stdout) => resolve(error === null ? stdout : "")); });
  return tidy(named) || tidy(hostname().replace(/\.local$/i, "")) || undefined;
};

export type RoomWakeRunV1 = { readonly status: "completed" } | { readonly status: "failed"; readonly code: number | null } | { readonly status: "timed_out" | "stopped" | "signed_out" };

// A teammate's request below full access skips the owner's settings files, and with them a sign in kept in
// their env block. Only these sign in, provider and model names pass from that block into the process, and
// only when the environment Connect starts with does not set them. Nothing here names a file, a command
// or a rule, so the pass cannot widen what the agent may touch. apiKeyHelper is not read: it runs a command.
const claudeAuthNames = new Set(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_MODEL", "ANTHROPIC_SMALL_FAST_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "ANTHROPIC_BEDROCK_BASE_URL", "ANTHROPIC_VERTEX_BASE_URL", "ANTHROPIC_VERTEX_PROJECT_ID", "ANTHROPIC_FOUNDRY_API_KEY", "ANTHROPIC_FOUNDRY_BASE_URL", "ANTHROPIC_FOUNDRY_RESOURCE", "AWS_REGION", "AWS_PROFILE", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_BEARER_TOKEN_BEDROCK", "CLOUD_ML_REGION"]);
const wakeEnvironment = async (agentId: string, work: RoomWakeWorkV1, own: boolean): Promise<NodeJS.ProcessEnv> => {
  if (agentId !== "claude-code" || keepOut(agentId, work, own).length === 0) return process.env;
  let settings: unknown;
  try { settings = JSON.parse(await readFile(join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "settings.json"), "utf8")); } catch { return process.env; }
  if (!record(settings) || !record(settings.env)) return process.env;
  const passed = Object.entries(settings.env).flatMap(([name, value]) => claudeAuthNames.has(name) && typeof value === "string" && process.env[name] === undefined ? [[name, value] as const] : []);
  return passed.length === 0 ? process.env : { ...process.env, ...Object.fromEntries(passed) };
};

// Below full access the owner's config is skipped, so a teammate's run reaches a model only by the harness's own sign in or by
// Connect. One with neither ends at once instead of after a full turn. Anything unclear counts as signed in: the turn then says.
const claudeKeyNames = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"];
const signedIn = async (agentId: string, executablePath: string, env: NodeJS.ProcessEnv): Promise<boolean> => {
  if (agentId === "codex") return env.CODEX_API_KEY !== undefined || !/^Not logged in/m.test(await capture(executablePath, ["login", "status"], env, true));
  if (agentId !== "claude-code" || claudeKeyNames.some((name) => env[name] !== undefined)) return true;
  try { return (JSON.parse(await capture(executablePath, ["auth", "status", "--json"], env)) as { loggedIn?: unknown }).loggedIn !== false; } catch { return true; }
};

// A wake without edit permission is told so before it starts, so its answer does not claim a change.
const answerOnly = "Connect note: for this request you can read files, but you cannot change, add or delete any file. Answer in words only. If the request asks for a change, say what you would change and say that nothing was changed.";

/** Streams one native headless turn in its own process group. The prompt is one argv element and no shell is involved. */
type WakeInput = { readonly agentId: string; readonly executablePath: string; readonly prompt: string; readonly cwd: string; readonly repo?: boolean; readonly work: RoomWakeWorkV1; readonly own?: boolean; readonly connect?: RoomWakeConnectV1; readonly onlyConnect?: boolean; readonly timeoutMs: number; readonly onOutput: (text: string) => void; readonly onStart?: (started: RoomWakeProcessV1) => void; readonly onStage?: (stage: RoomWakeStageV1) => void; readonly signal: AbortSignal; readonly turn?: ScheduledTurn };

// Only the authenticated hosted adapter supplies this binding. Never derive it from the prompt.
export const runHostedRoomWake = async (input: WakeInput & { readonly roomBinding?: RoomWakeBindingV1 }, grants: GrantRegister): Promise<RoomWakeRunV1> => {
  if (input.signal.aborted) return { status: "stopped" };
  if (input.roomBinding === undefined) {
    if (input.agentId === "codex" && input.own && input.work === "read" && input.connect) {
      const { modelOrigin, modelKey, helper } = input.connect;
      return runRoomWake({ ...input, onlyConnect: true, connect: { modelOrigin, modelKey, helper } });
    }
    return runRoomWake(input);
  }
  // The adapter sets repo only after validating the project claim and preparing its checkout.
  if (!input.connect || input.repo !== true) return { status: "failed", code: null };
  const connect = { ...input.connect, toolUrl: new URL("/mcp/room", input.connect.modelOrigin).href, roomHelper: [...input.connect.helper, "--room"] };
  const grant = grants.issueRoom(input.agentId, input.roomBinding);
  if (!grant) return { status: "failed", code: null };
  input.signal.addEventListener("abort", grant.release, { once: true });
  try {
    return await runRoomWake({ ...input, connect, onlyConnect: true }, grant.token);
  } finally {
    input.signal.removeEventListener("abort", grant.release);
    grant.release();
  }
};

export const runRoomWake = async (input: WakeInput, roomToken?: string): Promise<RoomWakeRunV1> => {
  const format = await formatFor(input.agentId, input.executablePath);
  const own = !roomToken && input.own === true;
  if (roomToken && input.work === "full") return { status: "failed", code: null };
  const argv = roomWakeArguments(input.agentId, input.work === "read" ? `${answerOnly}\n\n${input.prompt}` : input.prompt, format, input.repo === true, input.work, own, input.connect, input.onlyConnect === true);
  const restricted = keepOut(input.agentId, input.work, own, input.onlyConnect === true).length > 0;
  console.error(JSON.stringify({ event: "room_wake_argv", agentId: input.agentId, work: input.work, own, connect: restricted && input.connect !== undefined, flags: argv === undefined ? null : shownFlags(argv.slice(0, -1)) }));
  if (argv === undefined) return { status: "failed", code: null };
  const env = { ...await wakeEnvironment(input.agentId, input.work, own) };
  delete env[PROJECT_SEAT_ENV];
  delete env.ENCLAVIS_CONNECT_PROJECT_TOKEN;
  delete env[ROOM_TOKEN_ENV];
  if (roomToken) env[ROOM_TOKEN_ENV] = input.agentId === "codex" ? roomToken : `${input.agentId}:${roomToken}`;
  if (input.signal.aborted) return { status: "stopped" };
  const signedOut = restricted && input.connect === undefined && !await signedIn(input.agentId, input.executablePath, env);
  if (input.signal.aborted) return { status: "stopped" };
  if (signedOut) return { status: "signed_out" };
  if (input.turn?.canStart() === false) return { status: "stopped" };
  return new Promise((resolve) => {
    const turn = input.turn && scheduledTurn(input.turn, input.executablePath, argv, input.cwd, env);
    const child = turn?.child ?? spawn(input.executablePath, argv, { cwd: input.cwd, env, stdio: ["ignore", "pipe", "ignore"], detached: true });
    child.stderr?.resume();
    const stdout = new StringDecoder("utf8");
    const streamed: Streamed = { value: false, ...(input.onStage === undefined ? {} : { stage: input.onStage }) };
    let line = "";
    const receive = (text: string, end = false): void => {
      if (format === "text") { if (text.length > 0) input.onOutput(text); return; }
      const lines = (line + text).split("\n"); line = end ? "" : lines.pop() ?? "";
      for (const entry of lines) { const answer = entry.trim().length === 0 ? "" : eventText(input.agentId, entry, streamed); if (answer.length > 0) input.onOutput(answer); }
    };
    if (child.pid !== undefined) input.onStage?.("started");
    if (child.pid !== undefined && input.onStart) { const pid = child.pid; void startedAt(pid).then((now) => { if (now !== undefined) input.onStart?.({ pid, started: now.started, executablePath: input.executablePath }); }); }
    let ending: "timed_out" | "stopped" | undefined; let finished = false;
    let force: NodeJS.Timeout | undefined;
    const stop = (reason: "timed_out" | "stopped"): void => {
      if (ending !== undefined || child.pid === undefined) return;
      ending = reason;
      if (turn) return turn.stop();
      killGroup(child.pid, "SIGTERM");
      force = setTimeout(() => killGroup(child.pid!, "SIGKILL"), 5_000).unref();
    };
    const timer = setTimeout(() => stop("timed_out"), input.timeoutMs); timer.unref();
    const abort = (): void => stop("stopped");
    if (!turn) input.signal.addEventListener("abort", abort, { once: true });
    child.stdout!.on("data", (chunk: Buffer) => receive(stdout.write(chunk)));
    const finish = (code: number | null): void => {
      if (finished) return; finished = true;
      clearTimeout(timer); clearTimeout(force); input.signal.removeEventListener("abort", abort);
      receive(stdout.end(), true);
      // Nothing the turn started outlives it.
      if (!turn && child.pid !== undefined) killGroup(child.pid, "SIGKILL");
      if (turn) code = turn.result();
      if (ending !== undefined && (!turn || code !== 0)) resolve({ status: ending });
      else if (streamed.signedOut === true) resolve({ status: "signed_out" });
      else if (code === 0) resolve({ status: "completed" });
      else resolve({ status: "failed", code });
    };
    child.once("close", finish);
    if (!turn) child.once("error", () => finish(null));
    if (input.signal.aborted) abort();
  });
};
