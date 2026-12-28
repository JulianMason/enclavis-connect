import type { DatabaseSync } from "node:sqlite";
import type { InvocationOutputV1 } from "../../contracts/types.js";
import type { ArtifactStore } from "../artifacts/local-owner.js";
import { keepMemoryTurn, memoryLearningSince, sha256 } from "../persistence/memory-store.js";
import { createIncrementalModelEventParser } from "./model-contract.js";
import type { MemoryCall } from "./memory-mode.js";
import { currentMemoryProject } from "./memory-project.js";
import { eraseGeneration, forgottenEvidence, remainingEvidence, retiredEvidence } from "./memory-quality.js";
import { redactSecrets } from "./memory-redact.js";
import { isWireArray, isWireObject, isWireText, parseWireObject, type WireObject, type WireValue } from "./wire-value.js";

/** One settled call Brain may learn from, read after the answer went out. */
export interface MemoryTurnRef {
  readonly database: DatabaseSync;
  readonly artifacts: ArtifactStore | undefined;
  /** The door the harness called and whether it was answered in Gemini's shape. */
  readonly path: string;
  readonly answeredGemini: boolean;
  readonly output: InvocationOutputV1;
  readonly memory: MemoryCall;
}

const textOf = (content: WireValue | undefined): string => isWireText(content) ? content
  : isWireArray(content) ? content.flatMap((part) => isWireObject(part) && (part.type === "text" || part.type === "output_text") && isWireText(part.text) ? [part.text] : []).join("\n")
  : "";

/** Answer text in one record of the harness's dialect. Reasoning, tool calls and images are left out. */
const answerIn = (dialect: "chat" | "messages" | "responses" | "gemini", record: WireObject): string => {
  if (dialect === "chat") return (isWireArray(record.choices) ? record.choices : []).flatMap((choice) => isWireObject(choice) ? [textOf(isWireObject(choice.message) ? choice.message.content : undefined), isWireObject(choice.delta) && isWireText(choice.delta.content) ? choice.delta.content : ""] : []).join("");
  if (dialect === "messages") return record.type === "message" ? textOf(record.content) : record.type === "content_block_delta" && isWireObject(record.delta) && record.delta.type === "text_delta" && isWireText(record.delta.text) ? record.delta.text : "";
  if (dialect === "responses") return record.type === "response.output_text.delta" && isWireText(record.delta) ? record.delta
    : record.object === "response" && isWireArray(record.output) ? record.output.flatMap((item) => isWireObject(item) && item.type === "message" ? [textOf(item.content)] : []).join("\n") : "";
  const candidate = isWireArray(record.candidates) ? record.candidates[0] : undefined;
  const parts = isWireObject(candidate) && isWireObject(candidate.content) && isWireArray(candidate.content.parts) ? candidate.content.parts : [];
  return parts.flatMap((part) => isWireObject(part) && part.thought !== true && isWireText(part.text) ? [part.text] : []).join("");
};

// Intermediate tool requests can precede the first transcript carrying a private call.
// Wait for the final answer rather than queuing its prompt during that gap.
const requestsTool = (record: WireObject): boolean => {
  if (record.stop_reason === "tool_use" || (isWireObject(record.delta) && record.delta.stop_reason === "tool_use") ||
    (isWireText(record.type) && /^response\.(?:function_call_arguments|custom_tool_call_input|mcp_call_arguments)\.(?:delta|done)$/.test(record.type))) return true;
  if (isWireArray(record.choices) && record.choices.some(choice => isWireObject(choice) &&
    (choice.finish_reason === "tool_calls" || choice.finish_reason === "function_call" ||
      [choice.delta, choice.message].some(message => isWireObject(message) && (message.function_call != null ||
        (isWireArray(message.tool_calls) && message.tool_calls.length > 0)))))) return true;
  const tool = (item: WireValue | undefined) => isWireObject(item) && isWireText(item.type) && /(?:^|_)(?:tool_use|call)$/.test(item.type);
  if (tool(record.content_block) || tool(record.item) || (isWireArray(record.content) && record.content.some(tool)) ||
    (isWireArray(record.output) && record.output.some(tool))) return true;
  return isWireArray(record.candidates) && record.candidates.some(candidate => isWireObject(candidate) && isWireObject(candidate.content) &&
    isWireArray(candidate.content.parts) && candidate.content.parts.some(part => isWireObject(part) && part.functionCall != null));
};

export const answerOf = (ref: Pick<MemoryTurnRef, "path" | "answeredGemini" | "artifacts" | "output">): string | undefined => {
  const dialect = ref.answeredGemini ? "gemini" : ref.path === "/v1/chat/completions" ? "chat" : ref.path === "/v1/messages" ? "messages" : "responses";
  const stored = ref.output.kind === "inline_json" ? { bytes: Buffer.from(ref.output.canonicalJson), mediaType: "application/json" } : ref.artifacts?.read(ref.output.artifactId);
  if (stored === undefined) return undefined;
  if (!stored.mediaType.includes("event-stream")) {
    const whole = parseWireObject(JSON.parse(stored.bytes.toString("utf8")));
    return whole === undefined || requestsTool(whole) ? undefined : answerIn(dialect, whole);
  }
  let text = "", terminalText = "", intermediate = false;
  const parser = createIncrementalModelEventParser((event) => {
    if (intermediate) return;
    if (event.kind === "malformed") { intermediate = true; return; }
    // Responses may report a tool only in the terminal output. Never append
    // the terminal copy of answer text already received in deltas.
    if (event.kind === "terminal" && event.event === "response.completed" && isWireObject(event.payload?.response)) {
      intermediate = requestsTool(event.payload.response);
      if (!intermediate && !text.trim()) terminalText = answerIn(dialect, event.payload.response);
      return;
    }
    if (event.kind !== "data") return;
    intermediate = requestsTool(event.payload);
    if (!intermediate) text += answerIn(dialect, event.payload);
  });
  parser.push(stored.bytes);
  parser.finish();
  return intermediate ? undefined : text.trim() ? text : terminalText;
};

const keep = (ref: MemoryTurnRef): void => {
  const { memory } = ref;
  if (memory.generation !== eraseGeneration(ref.database) || !currentMemoryProject(ref.database, memory.project)) return;
  const since = memoryLearningSince(ref.database, memory.agentId);
  // A response from before a private interval cannot enter the new queue.
  if (since === undefined || memory.at <= since) return;
  const answer = answerOf(ref);
  if (!answer?.trim()) return;
  const userText = redactSecrets(memory.human), assistantText = redactSecrets(answer.trim());
  // Forget may have committed while the model was answering or the queue waited.
  const excluded = forgottenEvidence(ref.database, memory.project, true);
  const retired = retiredEvidence(ref.database, memory.project, true);
  const kept = remainingEvidence(userText, assistantText, text => excluded(text, true) || retired(text, memory.at));
  if (kept) keepMemoryTurn(ref.database, { sessionHash: memory.sessionHash, agentId: memory.agentId, project: memory.project, at: memory.at, humanDigest: sha256(kept.user), userText: kept.user, assistantText: kept.assistant, scope: memory.scope });
};

const queue: MemoryTurnRef[] = [];
const drain = (): void => {
  const ref = queue.shift();
  if (ref === undefined) return;
  try { keep(ref); } catch (error) { console.error(JSON.stringify({ event: "memory_capture_failed", kind: error instanceof Error ? error.name : "unknown" })); }
  if (queue.length > 0) setImmediate(drain);
};

/** Queues one settled call and returns at once. Nothing on the call path waits for it or sees it fail. */
export const captureMemoryTurn = (ref: MemoryTurnRef): void => {
  try {
    if (!ref.memory.learns) return;
    queue.push(ref);
    if (queue.length === 1) setImmediate(drain);
  } catch { /* memory never fails a call */ }
};
