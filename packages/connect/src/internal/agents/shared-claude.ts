import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "../persistence/memory-store.js";
import { pastHomes } from "./memory-backfill-read.js";
import { harnessNotes, privateAction, promptMarker, sessionMarker } from "./memory-mode.js";
import { redactSecrets } from "./memory-redact.js";
import type { ResumeBinding } from "./resume-binding.js";
import { isWireArray, isWireObject, parseWireObject } from "./wire-value.js";

type Message = { role: "user" | "assistant"; text: string; at: number };
const unavailable = () => new Error("This session is unavailable in your project.");

function snapshot(folder: string, session: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(session) || session.startsWith("agent-")
    || realpathSync(folder) !== folder || !statSync(folder).isDirectory()) throw unavailable();
  const path = join(pastHomes().claude, "projects", folder.replace(/[^a-zA-Z0-9]/g, "-"), `${session}.jsonl`);
  if (realpathSync(path) !== path || !lstatSync(path).isFile()) throw unavailable();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd, { bigint: true });
    if (!file.isFile() || file.nlink !== 1n || file.size > 32n * 1024n * 1024n) throw unavailable();
    const bytes = readFileSync(fd);
    const after = lstatSync(path, { bigint: true });
    if (file.dev !== after.dev || file.ino !== after.ino || file.ctimeNs !== after.ctimeNs
      || file.size !== BigInt(bytes.length) || realpathSync(path) !== path) throw unavailable();
    const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!source.endsWith("\n")) throw unavailable();
    const identity = `${path}:${file.dev}:${file.ino}`;
    return { source, identity, digest: sha256(`${identity}:${file.ctimeNs}:${source}`) };
  } finally { closeSync(fd); }
}

function transcript(source: string, folder: string, session: string, evidence = false) {
  const messages: Message[] = [];
  const seen = new Set<string>();
  const tools = new Set<string>();
  let parent: string | null = null;
  let lastAnswer: string | undefined;
  let pending: Message | undefined;
  let responding = false;
  for (const line of source.slice(0, -1).split("\n")) {
    const row = parseWireObject(JSON.parse(line));
    if (!row || (row.sessionId !== undefined && row.sessionId !== session) || (row.cwd !== undefined && row.cwd !== folder)
      || row.agentId != null || row.parentSessionId != null || row.sourceToolAssistantUUID != null && row.type !== "user"
      || [row.isSidechain, row.isMeta, row.isCompactSummary, row.isSynthetic, row.isApiErrorMessage, row.isSubagent]
        .some(flag => flag !== undefined && flag !== false)
      || (row.origin !== undefined && (!isWireObject(row.origin) || row.origin.kind !== "human"))) throw unavailable();
    const { type, message, timestamp, uuid } = row;
    // Claude appends a session mode record on resume. It is not a conversation turn.
    if (type === "mode" && row.sessionId === session && typeof row.mode === "string" && Object.keys(row).length === 3) continue;
    if (uuid === undefined && row.parentUuid === undefined && typeof type === "string" && ["api-request-route", "queue-operation", "atis-latch", "api-request-shape", "api-request-blob", "api-request", "last-prompt", "cost-state"].includes(type)) continue;
    if (message === undefined) {
      if (type === "file-history-snapshot" && isWireObject(row.snapshot) && typeof row.messageId === "string") continue;
      if (type === "custom-title" && row.sessionId === session && typeof row.customTitle === "string") continue;
    }
    // A resumed user turn may point to the final assistant instead of the
    // trailing turn-duration or attachment rows. Never skip another turn.
    const resumed = type === "user" && !pending && lastAnswer !== undefined && row.parentUuid === lastAnswer;
    if (row.sessionId !== session || row.cwd !== folder || typeof uuid !== "string" || !uuid || seen.has(uuid)
      || (row.parentUuid !== parent && !resumed) || typeof timestamp !== "string") throw unavailable();
    seen.add(uuid);
    parent = uuid;
    if (type === "attachment" && message === undefined && isWireObject(row.attachment) && ["environment", "model", "session_context", "date", "prompt_snapshot"].includes(String(row.attachment.type))) continue;
    const at = Date.parse(timestamp);
    if (!Number.isSafeInteger(at) || at <= 0 || new Date(at).toISOString() !== timestamp.replace(/(\d\d:\d\d:\d\d)Z$/, "$1.000Z")) throw unavailable();
    if (type === "system" && message === undefined && row.subtype === "turn_duration") continue;
    if ((type !== "user" && type !== "assistant") || !isWireObject(message) || message.role !== type
      || message.model === "<synthetic>" || message.error != null) throw unavailable();

    const parts: string[] = [];
    let tool = false;
    if (type === "user" && typeof message.content === "string") parts.push(message.content);
    else {
      if (!isWireArray(message.content) || !message.content.length) throw unavailable();
      for (const part of message.content) {
        if (!isWireObject(part)) throw unavailable();
        if (part.type === "text" && typeof part.text === "string" && !part.thought) parts.push(part.text);
        else if (type === "assistant" && ((part.type === "thinking" && typeof part.thinking === "string")
          || (part.type === "redacted_thinking" && typeof part.data === "string"))) continue;
        else if (type === "assistant" && part.type === "tool_use" && typeof part.id === "string" && part.id && !tools.has(part.id)) {
          if (privateAction.test(String(part.name)) || privateAction.test(JSON.stringify(part.input ?? {}))) throw unavailable();
          tools.add(part.id);
          tool = true;
        } else if (type === "user" && part.type === "tool_result" && typeof part.tool_use_id === "string" && tools.delete(part.tool_use_id)) tool = true;
        else throw unavailable();
      }
    }
    const raw = parts.join("\n").trim();
    if (/\[truncated\]|<truncated(?:_content)?\s*\/?>/i.test(raw)) throw unavailable();
    if (type === "user") {
      if (tool && pending && !parts.length) continue;
      const text = raw.replace(harnessNotes, "").trim();
      if (tool || row.sourceToolAssistantUUID != null || row.toolUseResult != null || pending || !text || sessionMarker.test(raw) || sessionMarker.test(text) || promptMarker.test(text)
        || parts.some(part => promptMarker.test(part.trim()) || promptMarker.test(part.replace(harnessNotes, "").trim()))) throw unavailable();
      if (evidence && messages.length && at < messages.at(-1)!.at) throw unavailable();
      pending = { role: type, text: evidence ? sha256(text) : redactSecrets(text), at };
    } else {
      if (!pending) throw unavailable();
      responding = true;
      if (message.stop_reason == null || (tool && message.stop_reason === "tool_use")) continue;
      if (tools.size || message.stop_reason !== "end_turn" || !raw) throw unavailable();
      if (evidence && (at < pending.at || message.model === "imported" || message.incomplete_details != null
        || (message.status != null && message.status !== "completed") || sessionMarker.test(raw) || promptMarker.test(raw))) throw unavailable();
      messages.push(pending, { role: type, text: evidence ? sha256(raw) : redactSecrets(raw), at });
      lastAnswer = uuid;
      pending = undefined;
      responding = false;
    }
  }
  if (!messages.length) throw unavailable();
  return { messages, pending, responding };
}

export function sharedClaude(folder: string, session: string) {
  try {
    const { source, digest } = snapshot(folder, session);
    const { messages } = transcript(source, folder, session);
    return { messages, current: (): boolean => {
      try { return snapshot(folder, session).digest === digest; } catch { return false; }
    } };
  } catch { throw unavailable(); }
}

type Prefix = { readonly length: number; readonly digest: string };

// Pin the file and all prior records, including a prompt already flushed before dispatch.
// Appending changes ctime, so the ordinary current() digest cannot serve as a prefix.
function resumeSnapshot({ agent, projectId, folder, session }: ResumeBinding) {
  if (agent !== "claude-code" || !projectId || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(session)) throw unavailable();
  const { source, identity } = snapshot(folder, session);
  const { messages, pending, responding } = transcript(source, folder, session, true);
  if (responding) throw unavailable();
  const digest = (length: number, count: number, promptDigest: string) =>
    sha256(JSON.stringify([agent, projectId, folder, session, identity, count, promptDigest, sha256(source.slice(0, length))]));
  return { length: source.length, messages, pending, digest };
}

/** Before dispatch, pass SHA-256 of the trimmed human prompt without harness notes. */
export function claudeResumePrefix(binding: ResumeBinding, promptDigest: string): Prefix | undefined {
  try {
    if (!/^[a-f0-9]{64}$/.test(promptDigest)) return;
    const { length, messages, pending, digest } = resumeSnapshot(binding);
    if (pending?.text !== promptDigest) return;
    return { length, digest: digest(length, messages.length, promptDigest) };
  } catch { return; }
}

/** Exactly one new end_turn pair. An optional answer digest covers trimmed native text. */
export function claudeResumeSettled(binding: ResumeBinding, prefix: Prefix, answerDigest: string, nextPrompt: string): boolean {
  try {
    const { length, messages, pending, digest } = resumeSnapshot(binding);
    return pending?.text === nextPrompt && length > prefix.length && messages.length >= 4
      && messages.at(-1)!.text === answerDigest
      && digest(prefix.length, messages.length - 2, messages.at(-2)!.text) === prefix.digest;
  } catch { return false; }
}
