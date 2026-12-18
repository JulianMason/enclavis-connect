import { closeSync, constants, fstatSync, lstatSync, opendirSync, openSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { sha256 } from "../persistence/memory-store.js";
import { pastHomes } from "./memory-backfill-read.js";
import { harnessNotes, privateAction, promptMarker, sessionMarker } from "./memory-mode.js";
import { redactSecrets } from "./memory-redact.js";
import type { ResumeBinding } from "./resume-binding.js";

type Message = { role: "user" | "assistant"; text: string; at: number };
const unavailable = () => new Error("This session is unavailable in your project.");

function rollout(folder: string, session: string) {
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(session)
    || realpathSync(folder) !== folder || !lstatSync(folder).isDirectory()) throw unavailable();
  const root = resolve(pastHomes().codex, "sessions");
  // A partial scan cannot prove uniqueness, even after finding a native rollout.
  let entries = 16_384, directories = 1_024;
  let path: string | undefined;
  const scan = (directory: string, depth: number): void => {
    if (depth > 8 || --directories < 0) throw unavailable();
    const before = lstatSync(directory, { bigint: true });
    if (!before.isDirectory() || realpathSync(directory) !== directory) throw unavailable();
    const dir = opendirSync(directory);
    try {
      for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
        if (--entries < 0 || entry.isSymbolicLink()) throw unavailable();
        if (entry.name.startsWith("rollout-") && entry.name.replace(/\.zst$/, "").endsWith(`-${session}.jsonl`)) {
          if (path || !entry.isFile() || entry.name.endsWith(".zst")) throw unavailable();
          path = join(directory, entry.name);
        } else if (entry.isDirectory()) scan(join(directory, entry.name), depth + 1);
      }
    } finally { dir.closeSync(); }
    const after = lstatSync(directory, { bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs) throw unavailable();
  };
  scan(root, 0);
  if (!path || realpathSync(path) !== path) throw unavailable();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > 32n * 1024n * 1024n) throw unavailable();
    const bytes = readFileSync(fd);
    const after = lstatSync(path, { bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs
      || before.size !== BigInt(bytes.length) || realpathSync(path) !== path) throw unavailable();
    const data = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const identity = `${path}:${before.dev}:${before.ino}`;
    return { data, identity, digest: `${identity}:${before.ctimeNs}:${sha256(data)}` };
  } finally { closeSync(fd); }
}

function checked(text: unknown): string {
  if (typeof text !== "string" || sessionMarker.test(text) || promptMarker.test(text.trim())
    || /\[truncated\]|<truncated(?:_content)?\s*\/?>/i.test(text)) throw unavailable();
  return text;
}

const promptText = (text: unknown) => checked(checked(text).replace(harnessNotes, "").trim());

function transcript(data: string, folder: string, session: string, evidence = false, fail?: (reason: "codex_turn" | "codex_record" | "codex_part") => void) {
  if (!data.endsWith("\n")) throw unavailable();
  const messages: Message[] = [];
  const turns = new Set<string>();
  let user: Message | undefined, answer: Message | undefined, turn: string | undefined;
  let taskBoundary = -Infinity;
  for (const [index, line] of data.slice(0, -1).split("\n").entries()) {
    const { timestamp, type, payload: p } = JSON.parse(line);
    if (privateAction.test(JSON.stringify([p?.name, p?.invocation, p?.arguments, p?.input, p?.namespace]))) throw unavailable();
    const at = typeof timestamp === "string" && /^\d{4}-\d\d-\d\dT/.test(timestamp) ? Date.parse(timestamp) : NaN;
    if (!Number.isFinite(at) || !p || typeof p !== "object" || Array.isArray(p)
      || ("cwd" in p && p.cwd !== folder) || ("session_id" in p && p.session_id !== session)
      || ("thread_id" in p && p.thread_id !== session)) throw unavailable();
    if (!index || type === "session_meta") {
      // A resumed rollout can restate its root between completed tasks. Never
      // reset the turn IDs or accept a second root, fork, or change of folder.
      if (index && (turn || user || !turns.size || !messages.length || p.turn_id != null)) throw unavailable();
      if (type !== "session_meta" || p.id !== session || p.cwd !== folder || p.forked_from_id != null || p.subagent != null
        || p.parent_thread_id != null || p.parent_id != null || p.agent_role != null || p.agent_nickname != null
        || !["cli", "vscode", "exec", "appServer", "app_server"].includes(p.source)) throw unavailable();
      continue;
    }
    if ("turn_id" in p && p.turn_id !== turn && !(type === "event_msg" && p.type === "task_started")) { fail?.("codex_turn"); throw unavailable(); }
    // Codex emits context and usage metadata alongside the canonical response items.
    if (type === "world_state" && turn && typeof p.full === "boolean" && p.state && typeof p.state === "object") continue;
    if (type === "token_usage_record" && turn && p.turn_id === turn && p.session_id === session && p.thread_id === session) continue;
    if (type === "turn_context") {
      if (p.cwd !== folder) throw unavailable();
      continue;
    }
    if (typeof p.type !== "string" || !p.type) throw unavailable();
    if (type === "event_msg") {
      if (p.type === "task_started") {
        if (turn || user || (!turns.size && messages.length) || typeof p.turn_id !== "string" || !p.turn_id || turns.has(p.turn_id)) throw unavailable();
        if (evidence && (at < taskBoundary || !p.turn_id.trim())) throw unavailable();
        taskBoundary = at;
        turns.add(p.turn_id);
        turn = p.turn_id;
      } else if (p.type === "thread_settings_applied" && p.thread_id === session) continue;
      else if (p.type === "item_completed" && turn && p.turn_id === turn && p.thread_id === session && ["UserMessage", "AgentMessage"].includes(p.item?.type)) {
        // The event mirror can arrive before the canonical response item.
        // Check its privacy markers too, but never publish its text.
        if (p.item.type === "UserMessage" && Array.isArray(p.item.content)) {
          promptText(p.item.content.map((part: { text: unknown }) => promptText(part.text)).join("\n"));
        }
      } else if (p.type === "item_completed" && turn && p.turn_id === turn && p.thread_id === session
        && p.item && typeof p.item === "object" && !Array.isArray(p.item) && p.item.type === "Reasoning"
        && Object.keys(p.item).sort().join() === "id,raw_content,summary_text,type"
        && typeof p.item.id === "string" && p.item.id.length > 0
        && Array.isArray(p.item.summary_text) && !p.item.summary_text.length
        && Array.isArray(p.item.raw_content) && !p.item.raw_content.length) {
        // Empty reasoning mirror: nothing to publish or check.
      } else if (p.type === "user_message") {
        promptText(p.message);
      } else if (p.type === "task_complete") {
        if (!turn || turn !== p.turn_id || !user || !answer || at < answer.at || p.error != null
          || (evidence && p.incomplete_details != null)
          || (p.status != null && p.status !== "completed")
          || ("last_agent_message" in p && checked(p.last_agent_message).trim() !== answer.text)) throw unavailable();
        taskBoundary = at;
        messages.push(user, answer);
        turn = user = answer = undefined;
      } else if (p.type === "agent_message") {
        checked(p.message);
      } else if (!["token_count", "agent_reasoning", "agent_reasoning_raw_content", "exec_command_begin",
        "exec_command_end", "patch_apply_begin", "patch_apply_end", "turn_diff", "plan_update",
        "mcp_tool_call_begin", "mcp_tool_call_end", "web_search_begin", "web_search_end"].includes(p.type)) { fail?.("codex_record"); throw unavailable(); }
      continue;
    }
    if (type !== "response_item") { fail?.("codex_record"); throw unavailable(); }
    if (p.type === "additional_tools") {
      // Tool declarations for the open turn: validate strictly, never publish.
      const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
      const exact = (value: Record<string, unknown>, keys: string): boolean => Object.keys(value).sort().join() === keys;
      const named = (value: Record<string, unknown>): boolean => typeof value.name === "string" && !!value.name
        && typeof value.description === "string" && !privateAction.test(JSON.stringify([value.name]));
      const declaration = (tool: unknown): boolean => plain(tool) && named(tool) && (tool.type === "function"
        ? exact(tool, "description,name,parameters,strict,type") && typeof tool.strict === "boolean" && plain(tool.parameters)
        : tool.type === "custom" && exact(tool, "description,format,name,type") && plain(tool.format));
      const namespace = (entry: unknown): boolean => plain(entry) && exact(entry, "description,name,tools,type")
        && entry.type === "namespace" && named(entry) && Array.isArray(entry.tools) && entry.tools.length > 0
        && (entry.tools as unknown[]).every(declaration);
      const record: unknown = p;
      if (!turn || user || answer || !plain(record) || !exact(record, "id,role,tools,type") || record.role !== "developer"
        || typeof record.id !== "string" || !/^at_[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(record.id)
        || !Array.isArray(record.tools) || !record.tools.length || !(record.tools as unknown[]).every(namespace)) {
        fail?.("codex_record"); throw unavailable();
      }
      continue;
    }
    if (p.type !== "message") {
      if (!["reasoning", "function_call", "function_call_output", "custom_tool_call", "custom_tool_call_output",
        "web_search_call", "local_shell_call", "image_generation_call"].includes(p.type)) throw unavailable();
      continue;
    }
    if (p.role === "developer" || p.role === "system") continue;
    if ((p.role !== "user" && p.role !== "assistant") || !Array.isArray(p.content) || !p.content.length
      || (p.status != null && p.status !== "completed") || p.error != null || p.incomplete_details != null) throw unavailable();
    const text = checked(p.content.map((part: { type: string; text: unknown }, index: number) => {
      if (part.type !== (p.role === "user" ? "input_text" : "output_text")) throw unavailable();
      if (p.role === "user") {
        try { promptText(part.text); } catch (error) { if (index > 0) fail?.("codex_part"); throw error; }
      }
      return checked(part.text);
    }).join("\n").trim());
    if (!text) throw unavailable();
    if (p.role === "user") {
      const prompt = promptText(text);
      if (!prompt || /^#\s*AGENTS\.md instructions\b/i.test(prompt)) continue;
      if (user || (turns.size && !turn) || (evidence && at < taskBoundary)) throw unavailable();
      user = { role: "user", text: prompt, at };
    } else {
      if (!user || answer || at < user.at) throw unavailable();
      if (p.phase === "commentary") continue;
      if (p.phase !== "final_answer" && !(p.phase == null && (turn || p.status === "completed"))) throw unavailable();
      answer = { role: "assistant", text, at };
      if (!turn) {
        // Legacy untracked pairs are readable but never evidence of task completion.
        if (evidence) throw unavailable();
        messages.push(user, answer);
        user = answer = undefined;
      }
    }
  }
  // An active task owns its pending pair until task_complete. All lines,
  // including its prompt, have still passed the privacy and identity checks.
  if (!messages.length || (user && !turn)) throw unavailable();
  return { messages: messages.map(message => ({ ...message, text: evidence ? sha256(message.text) : redactSecrets(message.text) })),
    turn, pending: evidence && user ? sha256(user.text) : undefined, answering: !!answer };
}

export function sharedCodex(folder: string, session: string, fail?: (reason: "codex_turn" | "codex_record" | "codex_part") => void) {
  try {
    const { data, digest } = rollout(folder, session);
    const { messages } = transcript(data, folder, session, false, fail);
    return { messages, current: (): boolean => {
      try { return rollout(folder, session).digest === digest; } catch { return false; }
    } };
  } catch { throw unavailable(); }
}

type Prefix = { readonly length: number; readonly digest: string };

// The completed message count and the entire observed rollout prefix must agree.
// Pin any active task ID and prompt already on disk along with the settled history.
function resumeSnapshot({ agent, projectId, folder, session }: ResumeBinding) {
  if (agent !== "codex" || !projectId) throw unavailable();
  const { data, identity } = rollout(folder, session);
  const { messages, turn, pending, answering } = transcript(data, folder, session, true);
  if (answering) throw unavailable();
  const digest = (length: number, count: number, promptDigest: string) =>
    sha256(JSON.stringify([agent, projectId, folder, session, identity, count, promptDigest, sha256(data.slice(0, length))]));
  return { length: data.length, messages, turn, pending, digest };
}

/** Before dispatch, pass SHA-256 of the trimmed human prompt without harness notes. */
export function codexResumePrefix(binding: ResumeBinding, promptDigest: string): Prefix | undefined {
  try {
    if (!/^[a-f0-9]{64}$/.test(promptDigest)) return;
    const { length, messages, pending, digest } = resumeSnapshot(binding);
    if (pending !== promptDigest) return;
    return { length, digest: digest(length, messages.length, promptDigest) };
  } catch { return; }
}

/** Exactly one new tracked task_complete pair. An optional answer digest covers trimmed native text. */
export function codexResumeSettled(binding: ResumeBinding, prefix: Prefix, answerDigest: string, nextPrompt: string): boolean {
  try {
    const { length, messages, turn, pending, digest } = resumeSnapshot(binding);
    return !!turn && pending === nextPrompt && length > prefix.length && messages.length >= 4
      && messages.at(-1)!.text === answerDigest
      && digest(prefix.length, messages.length - 2, messages.at(-2)!.text) === prefix.digest;
  } catch { return false; }
}
