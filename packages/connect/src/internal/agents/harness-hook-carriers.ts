import { dirname, join } from "node:path";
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
const events = [["PreToolUse", watchSeconds], ["PostToolUse", watchSeconds], ["PermissionRequest", askSeconds]] as const;
type Hooks = Record<string, unknown>;
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The one command line every carrier for this harness runs. It names no generation, so a trusted hook stays trusted. */
export const hookCommand = (harness: string): string | undefined => {
  const helper = packagedHelperCommand();
  return helper === undefined ? undefined : [helper, "hook", "--harness", harness, "--socket", controlSocketPath()].map(shellArg).join(" ");
};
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

/** The person's hooks with Connect's group added after theirs for each event Connect watches. */
export const withConnectHooks = (hooks: unknown, harness: string): Hooks | undefined => {
  const command = hookCommand(harness);
  // A hooks value Connect cannot read as events stays exactly as the person wrote it.
  if (hooks !== undefined && !record(hooks)) return hooks as Hooks;
  const kept = withoutConnectHooks(hooks, harness) ?? {};
  if (command === undefined) return Object.keys(kept).length === 0 ? undefined : kept;
  return { ...kept, ...Object.fromEntries(events.map(([event, timeout]) => [event, [...(Array.isArray(kept[event]) ? kept[event] : []), { matcher: "*", hooks: [{ type: "command", command, timeout }] }]])) };
};

/** Claude Code: Connect's hooks go in the same settings file as its other lines. */
export const claudeHooks = (held: Record<string, unknown>): { readonly hooks?: Hooks } => { const hooks = withConnectHooks(held.hooks, "claude-code"); return hooks === undefined ? {} : { hooks }; };
export const claudeWithoutHooks = (kept: Record<string, unknown>): void => { const hooks = withoutConnectHooks(kept.hooks, "claude-code"); if (hooks === undefined) delete kept.hooks; else kept.hooks = hooks; };

const text = (path: string): string | undefined => { try { return readOwnedFile(path); } catch { return undefined; } };
const codexHooksPath = (configPath: string): string => join(dirname(configPath), "hooks.json");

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

/** The plan line for each harness Connect hooks into. */
export const ownToolsStep = "Adds a hook, so Connect sees the harness's own shell, file and web tools and lists each call in Activity. When the harness asks you to allow one, you can answer in Connect.";

/** The plan line for Codex: it runs a new hook only once the person trusts it inside Codex. */
export const codexTrustStep = "Codex asks you once to trust Connect's hooks. Open Codex, type /hooks, and trust the Enclavis Connect hooks. Until then Connect does not see Codex's own tools.";

/** OpenCode: the two hooks the Connect plugin adds, as plugin source. They wait for Connect, and never fail a call. */
export const openCodeHookSource = (command: string): string => {
  const args = JSON.stringify(["hook", "--harness", "opencode", "--socket", controlSocketPath()]);
  const send = (payload: string): string => `try { const { spawn } = await import("node:child_process"); await new Promise((resolve) => { const child = spawn(${command}, ${args}, { stdio: ["pipe", "ignore", "ignore"] }); child.once("error", resolve); child.once("close", resolve); child.stdin.on("error", () => {}); child.stdin.end(JSON.stringify(${payload})); }); } catch {}`;
  const common = "session_id: input.sessionID, cwd: process.cwd(), tool_name: input.tool, tool_use_id: input.callID";
  return `, "tool.execute.before": async (input, output) => { ${send(`{ hook_event_name: "PreToolUse", ${common}, tool_input: output.args }`)} }, "tool.execute.after": async (input, output) => { ${send(`{ hook_event_name: "PostToolUse", ${common}, tool_input: input.args, tool_response: output?.output }`)} }`;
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
