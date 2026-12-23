import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { controlSocketPath } from "../control/control-client.js";
import { packagedHelperCommand, shellArg } from "./attachment-credentials.js";
import { readOwnedFile, replaceOwnedFile } from "./adapters/owned-file.js";

/*
 * The carriers that let Connect see a harness's own tools: one hook per harness, which runs
 * `connectd hook` over the owner's socket. Connect's lines sit beside the person's own hooks,
 * never over them, and come out alone on detach. Nothing here decides: the gate does.
 */

/** A harness's own ask waits for an answer in Connect for up to 45 seconds, so its hook gets a minute. */
const askSeconds = 60;
const watchSeconds = 10;
export const hookEvents = [["PreToolUse", watchSeconds], ["PostToolUse", watchSeconds], ["PermissionRequest", askSeconds]] as const;
type Hooks = Record<string, unknown>;
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The one command line every carrier for this harness runs. It names no generation, so a trusted hook stays trusted. */
export const hookCommand = (harness: string): string | undefined => {
  const helper = packagedHelperCommand();
  return helper === undefined ? undefined : [helper, "hook", "--harness", harness, "--socket", controlSocketPath()].map(shellArg).join(" ");
};
/** Connect's one group for an event, exactly as it writes it. */
export const connectHookGroup = (harness: string, timeout: number): Hooks | undefined => { const command = hookCommand(harness); return command === undefined ? undefined : { matcher: "*", hooks: [{ type: "command", command, timeout }] }; };
const ours = (harness: string) => (group: unknown): boolean => record(group) && Array.isArray(group.hooks) && group.hooks.some((hook) => record(hook) && typeof hook.command === "string" && hook.command.includes(` hook --harness ${harness} `));

/** The hooks with Connect's groups taken out, or undefined when nothing else is left. */
export const withoutConnectHooks = (hooks: unknown, harness: string): Hooks | undefined => {
  if (!record(hooks)) return hooks === undefined ? undefined : hooks as Hooks;
  const kept = Object.fromEntries(Object.entries(hooks).flatMap(([event, groups]) => {
    if (!Array.isArray(groups)) return [[event, groups]];
    const left = groups.filter((group) => !ours(harness)(group));
    return left.length === 0 ? [] : [[event, left]];
  }));
  return Object.keys(kept).length === 0 ? undefined : kept;
};

/** The person's hooks with Connect's group for each event Connect watches: where it was, or after theirs when new. */
export const withConnectHooks = (hooks: unknown, harness: string): Hooks | undefined => {
  // A hooks value Connect cannot read as events stays exactly as the person wrote it.
  if (hooks !== undefined && !record(hooks)) return hooks as Hooks;
  const kept = withoutConnectHooks(hooks, harness) ?? {};
  if (hookCommand(harness) === undefined) return Object.keys(kept).length === 0 ? undefined : kept;
  // Codex keys each trusted hook by its place in the list, so Connect's group never moves, and no trust is left pointing at another group.
  return { ...kept, ...Object.fromEntries(hookEvents.map(([event, timeout]) => {
    const others = Array.isArray(kept[event]) ? kept[event] : [];
    const at = record(hooks) && Array.isArray(hooks[event]) ? hooks[event].findIndex(ours(harness)) : -1;
    const group = connectHookGroup(harness, timeout);
    return [event, at < 0 ? [...others, group] : [...others.slice(0, at), group, ...others.slice(at)]];
  })) };
};

/** Claude Code: Connect's hooks go in the same settings file as its other lines. */
export const claudeHooks = (held: Record<string, unknown>): { readonly hooks?: Hooks } => { const hooks = withConnectHooks(held.hooks, "claude-code"); return hooks === undefined ? {} : { hooks }; };
/** Claude Code, attached before Connect had its hooks: Connect's hooks go into the settings file beside its other lines. */
export const followClaudeHooks = (configPath: string): void => {
  const before = text(configPath);
  let held: unknown;
  try { held = JSON.parse(before ?? "") as unknown; } catch { return; }
  if (!record(held)) return;
  const after = `${JSON.stringify({ ...held, ...claudeHooks(held) }, null, /\n([ \t]+)"/.exec(before!)?.[1] ?? "  ")}${before!.endsWith("\n") ? "\n" : ""}`;
  if (after !== before) replaceOwnedFile(configPath, after, before);
};
export const claudeWithoutHooks = (kept: Record<string, unknown>): void => { const hooks = withoutConnectHooks(kept.hooks, "claude-code"); if (hooks === undefined) delete kept.hooks; else kept.hooks = hooks; };

const text = (path: string): string | undefined => { try { return readOwnedFile(path); } catch { return undefined; } };
export const codexHooksPath = (configPath: string): string => join(dirname(configPath), "hooks.json");
export const codexHooksText = (configPath: string): string | undefined => text(codexHooksPath(configPath));

/** Codex: Connect's hooks go in hooks.json beside config.toml while Connect is attached, and come out with it. */
export const followCodexHooks = (configPath: string, attached: boolean): void => {
  const path = codexHooksPath(configPath);
  const before = text(path);
  let held: unknown = {};
  try { held = before === undefined ? {} : JSON.parse(before) as unknown; } catch { return; }
  if (!record(held)) return;
  const hooks = attached ? withConnectHooks(held.hooks, "codex") : withoutConnectHooks(held.hooks, "codex");
  const { hooks: _hooks, ...rest } = held;
  const next = hooks === undefined ? rest : { ...rest, hooks };
  const after = Object.keys(next).length === 0 ? undefined : `${JSON.stringify(next, null, 2)}\n`;
  if (after !== before) replaceOwnedFile(path, after, before);
};

/** A Connect update may write its Codex hook another way. While Connect's hook is in place, it is kept as this Connect writes it. */
export const refreshCodexHooks = (configPath: string): void => {
  let hooks: unknown;
  try { hooks = (JSON.parse(text(codexHooksPath(configPath)) ?? "{}") as { hooks?: unknown }).hooks; } catch { return; }
  if (!record(hooks) || !Array.isArray(hooks.PreToolUse) || !hooks.PreToolUse.some(ours("codex"))) return;
  const current = hookEvents.every(([event, timeout]) => { const groups = hooks[event]; const mine = Array.isArray(groups) ? groups.filter(ours("codex")) : []; return mine.length === 1 && isDeepStrictEqual(mine[0], connectHookGroup("codex", timeout)); });
  if (!current) followCodexHooks(configPath, true);
};

/** The plan line for each harness Connect hooks into. */
export const ownToolsStep = "Adds a hook, so Connect sees the harness's own shell, file and web tools and lists each call in Activity. While the phone remote is on, you answer the harness's own asks in Connect or on your phone.";

/** The plan line for Codex: it runs a new hook only once it is trusted, and Connect trusts its own. */
export const codexTrustStep = "Codex runs a new hook only once it is trusted, so Connect trusts its own hook in Codex for you. It trusts nothing else.";

/**
 * OpenCode: the one line of plugin source that hands a hook event to Connect. It waits for Connect, and
 * fails a call only when Connect refuses it.
 */
export const openCodeHookSender = (command: string): string => {
  const args = JSON.stringify(["hook", "--harness", "opencode", "--socket", controlSocketPath()]);
  return `const hook = async (payload) => { let answer = ""; try { const { spawn } = await import("node:child_process"); await new Promise((resolve) => { const child = spawn(${command}, ${args}, { stdio: ["pipe", "pipe", "ignore"] }); child.stdout.on("data", (chunk) => { answer += chunk; }); child.once("error", resolve); child.once("close", resolve); child.stdin.on("error", () => {}); child.stdin.end(JSON.stringify(payload)); }); } catch {} let said; try { said = JSON.parse(answer).hookSpecificOutput; } catch {} if (said?.permissionDecision === "deny") throw new Error(said.permissionDecisionReason); };`;
};

/**
 * OpenCode 1.x: the hooks the plugin's server adds. The folder is the session's project, which OpenCode
 * gives the plugin: a server Connect starts runs from home. A call that throws, as one the person denied
 * in OpenCode's prompt does, never reaches the after hook, so its failed tool part ends it.
 */
export const openCodeHookSource = (): string => {
  const cwd = "cwd: context?.directory ?? process.cwd()";
  const common = `session_id: input.sessionID, ${cwd}, tool_name: input.tool, tool_use_id: input.callID`;
  return `, "tool.execute.before": async (input, output) => { await hook({ hook_event_name: "PreToolUse", ${common}, tool_input: output.args }); }, "tool.execute.after": async (input, output) => { await hook({ hook_event_name: "PostToolUse", ${common}, tool_input: input.args, tool_response: output?.output }); }, event: async ({ event }) => { const part = event?.type === "message.part.updated" ? event.properties?.part : undefined; if (part?.type !== "tool" || part.state?.status !== "error") return; await hook({ hook_event_name: "PostToolUseFailure", session_id: part.sessionID, ${cwd}, tool_name: part.tool, tool_use_id: part.callID, tool_input: part.state.input, error: part.state.error }); }`;
};

/**
 * OpenCode 2.x: the same hooks from the plugin's setup, with the same events for Connect. A tool error
 * reaches the after hook. A call the person declined in OpenCode's prompt never does, so its
 * session.tool.failed event ends it, with the call the before hook saw.
 *
 * OpenCode's own permission settings decide whether a call outside the project asks. Connect does not
 * change that answer.
 */
export const openCodeSetupHookSource = (): string => {
  const common = "session_id: event.sessionID, cwd: ctx.location.directory, tool_name: event.tool, tool_use_id: event.id, tool_input: event.input";
  return ` const calls = new Map(); await ctx.tool.hook("execute.before", async (event) => { calls.set(event.id, event); await hook({ hook_event_name: "PreToolUse", ${common} }); }); await ctx.tool.hook("execute.after", async (event) => { calls.delete(event.id); await hook(event.status === "error" ? { hook_event_name: "PostToolUseFailure", ${common}, error: event.error?.message ?? String(event.error) } : { hook_event_name: "PostToolUse", ${common}, tool_response: event.result?.output }); }); void (async () => { for await (const failed of ctx.event.subscribe({ types: ["session.tool.failed"] })) { const event = calls.get(failed.data?.id); if (event === undefined) continue; calls.delete(event.id); await hook({ hook_event_name: "PostToolUseFailure", ${common}, error: failed.data.error?.message ?? "The tool failed." }); } })().catch(() => {});`;
};

/**
 * Whether the carrier is in place now: "watched", "removed" when the person took it out, or
 * "needs_trust" when Codex holds it but the person has not trusted it yet. Undefined when Connect
 * has no carrier for this harness.
 */
export const carrierState = (agentId: string, configPath: string): "watched" | "removed" | "needs_trust" | undefined => {
  if (agentId === "claude-code") return text(configPath)?.includes(` hook --harness claude-code `) ? "watched" : "removed";
  if (agentId === "opencode") return text(join(dirname(configPath), "plugins", "enclavis-connect.js"))?.includes("tool.execute.before") ? "watched" : "removed";
  if (agentId !== "codex") return undefined;
  const path = codexHooksPath(configPath);
  let hooks: unknown;
  try { hooks = (JSON.parse(text(path) ?? "{}") as { hooks?: unknown }).hooks; } catch { return "removed"; }
  if (!record(hooks)) return "removed";
  const at = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse.findIndex(ours("codex")) : -1;
  if (at < 0) return "removed";
  // Codex keeps each trusted hook under its own key in config.toml: file, event, group, handler.
  return text(configPath)?.includes(`${path}:pre_tool_use:${at}:0`) ? "watched" : "needs_trust";
};
