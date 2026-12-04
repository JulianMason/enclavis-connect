import type { DatabaseSync } from "node:sqlite";
import type { InvocationOutputV1 } from "../../contracts/types.js";
import type { ArtifactStore } from "../artifacts/local-owner.js";
import { keepMemoryTurn, sha256 } from "../persistence/memory-store.js";
import { createIncrementalModelEventParser } from "./model-contract.js";
import { dialectOfPath, modelDialects } from "./model-dialects.js";
import { redactSecrets } from "./memory-redact.js";
import { isWireArray, isWireObject, isWireText, parseWireObject, type WireObject, type WireValue } from "./wire-value.js";

/** One settled call Brain may learn from, read after the answer went out. */
export interface MemoryTurnRef {
  readonly database: DatabaseSync;
  readonly artifacts: ArtifactStore | undefined;
  /** The door the harness called and whether it spoke Gemini, asking and answering. */
  readonly path: string;
  readonly askedGemini: boolean;
  readonly answeredGemini: boolean;
  readonly asked: WireObject;
  readonly output: InvocationOutputV1;
  readonly sessionKey: string;
  readonly agentId: string;
}

/* Text a harness adds to the person's message for the model, not said by the person. */
const harnessNotes = /<(system-reminder|environment_context|user_instructions|command-message|local-command-stdout)>[\s\S]*?<\/\1>/g;
const project = /(?:working directory:\s*|<cwd>\s*)(\/[^\s<>"'`]+)/i;

const textOf = (content: WireValue | undefined): string => isWireText(content) ? content
  : isWireArray(content) ? content.flatMap((part) => isWireObject(part) && (part.type === "text" || part.type === "input_text" || part.type === "output_text") && isWireText(part.text) ? [part.text] : []).join("\n")
  : "";

/** The person's latest words, the harness's own prompt text and the project folder it names. */
const humanOf = (chat: WireObject): { readonly human: string; readonly project: string | null } => {
  const messages = isWireArray(chat.messages) ? chat.messages.filter(isWireObject) : [];
  const said = messages.filter((message) => message.role === "user").map((message) => textOf(message.content).replace(harnessNotes, "").trim()).filter((text) => text.length > 0);
  const setting = messages.filter((message) => message.role === "system" || message.role === "developer").map((message) => textOf(message.content));
  const folder = [...setting, ...messages.filter((message) => message.role === "user").map((message) => textOf(message.content))].map((text) => project.exec(text)?.[1]).find((found) => found !== undefined);
  return { human: said.at(-1) ?? "", project: folder?.replace(/\/+$/, "") || null };
};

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

const answerOf = (ref: MemoryTurnRef): string => {
  const dialect = ref.answeredGemini ? "gemini" : ref.path === "/v1/chat/completions" ? "chat" : ref.path === "/v1/messages" ? "messages" : "responses";
  const stored = ref.output.kind === "inline_json" ? { bytes: Buffer.from(ref.output.canonicalJson), mediaType: "application/json" } : ref.artifacts?.read(ref.output.artifactId);
  if (stored === undefined) return "";
  if (!stored.mediaType.includes("event-stream")) { const whole = parseWireObject(JSON.parse(stored.bytes.toString("utf8"))); return whole === undefined ? "" : answerIn(dialect, whole); }
  let text = "";
  const parser = createIncrementalModelEventParser((event) => { if (event.kind === "data") text += answerIn(dialect, event.payload); });
  parser.push(stored.bytes);
  parser.finish();
  return text;
};

const keep = (ref: MemoryTurnRef): void => {
  const chat = ref.askedGemini ? modelDialects.gemini.toChat(ref.asked) : dialectOfPath(ref.path).toChat(ref.asked);
  const { human, project } = humanOf(chat);
  if (human.length === 0) return;
  keepMemoryTurn(ref.database, { sessionHash: sha256(ref.sessionKey), agentId: ref.agentId, project, at: new Date().toISOString(), humanDigest: sha256(human), userText: redactSecrets(human), assistantText: redactSecrets(answerOf(ref).trim()) });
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
    if (!Array.isArray(ref.asked.tools) || ref.asked.tools.length === 0) return;
    queue.push(ref);
    if (queue.length === 1) setImmediate(drain);
  } catch { /* memory never fails a call */ }
};
