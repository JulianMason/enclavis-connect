import { statSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { brainScope, doctorAgentId, memoryAgentId, readMemorySession, setMemorySessionMode, sha256, touchMemorySession, type MemorySessionMode } from "../persistence/memory-store.js";
import { projectById, projectContaining } from "../persistence/project-store.js";
import { trustOn } from "../trust/trust-settings.js";
import { projectKeyOf, registeredMemoryKey } from "./memory-project.js";
import { eraseGeneration } from "./memory-quality.js";
import { isWireArray, isWireObject, isWireText, type WireObject, type WireValue } from "./wire-value.js";

/** on: Brain gives notes and learns. learn_only: no notes, still learns. private: neither. */
export type MemoryMode = "on" | MemorySessionMode;
const strictness: Readonly<Record<MemoryMode, number>> = { on: 0, learn_only: 1, private: 2 };
export const stricterMode = (one: MemoryMode, other: MemoryMode | null | undefined): MemoryMode => other == null || strictness[one] >= strictness[other] ? one : other;
/** The words a person or launcher uses for a mode. Anything else names no mode. */
export const memoryModeNamed = (value: unknown): MemorySessionMode | undefined => value === "private" ? "private" : value === "learn-only" || value === "learn_only" ? "learn_only" : undefined;

/* Text a harness adds to the person's message for the model, not said by the person. */
export const harnessNotes = /<(system-reminder|environment_context|user_instructions|command-message|local-command-stdout)>[\s\S]*?<\/\1>/g;
/*
 * Where each harness states this session's folder. Codex sends a text part that is wholly an
 * <environment_context> block, and a new one when the folder changes, so the latest counts. Codex
 * puts it before the person's prompt, with only its own developer notes and app context outputs
 * between; a block the person typed as a prompt is the last message of its own call and is
 * followed by the answer after it, so it never counts.
 * ponytail: a typed block whose turn left no answer in the history, such as one that failed, is
 * followed by the next prompt and still counts; closing that needs a harness signal Codex lacks.
 * OpenCode and Claude Code open an environment section in their system prompt ahead of any
 * project instructions, so the first counts. A path anywhere else is data.
 */
const contextPart = /^<environment_context>[\s\S]*<\/environment_context>$/;
/** What Codex adds between its environment block and the prompt: developer notes and app context outputs, never the model's answer. */
const harnessAdded = (turn: WireObject): boolean => turn.role === "developer" || turn.role === "system" || typeof turn.type === "string" && turn.type.endsWith("_output");
const contextFolder = /<cwd>\s*(\/[^<\n]*?)\s*<\/cwd>/;
const systemFolder = /(?:<env>\s*|following environment:\s*-\s*primary\s+)working directory:[ \t]*(\/[^<\n]*?)[ \t]*$/im;
export const sessionMarker = /\[(private|no memory) session\]/i;
export const promptMarker = /^\[(private|no memory)\]|\[(private|no memory)\]$/i;
const markerMode = (text: string, marker: RegExp): MemoryMode => {
  let mode: MemoryMode = "on";
  for (const [match] of text.matchAll(new RegExp(marker.source, "gi"))) {
    if (/private/i.test(match)) return "private";
    mode = "learn_only";
  }
  return mode;
};

/** Plain text parts only. Tool results, images, files and reasoning have other types and are left out. */
const textsOf = (content: WireValue | undefined): readonly string[] => isWireText(content) ? [content]
  : isWireArray(content) ? content.flatMap((part) => isWireObject(part) && (part.type === undefined || part.type === "text" || part.type === "input_text") && part.thought !== true && isWireText(part.text) ? [part.text] : [])
  : [];
const textOf = (content: WireValue | undefined): string => textsOf(content).join("\n");

export const privateAction = /(?:^|[^a-z0-9])(?:handoff_private|handoff_group|project_inbox|offline_send|offline_inbox|offline_revoke)\b/i;

// Inspect calls in the transcript, never the advertised tools or their returned data.
const privateCall = (call: WireObject): boolean =>
  privateAction.test(JSON.stringify([call.name, call.namespace, call.arguments, call.args, call.input]));
const linkedCall = (call: WireObject): boolean => call.name === "enclavis_shared_read";
const hasCall = (turn: WireObject, matches: (call: WireObject) => boolean): boolean => {
  const check = (value: WireValue | undefined) => isWireObject(value) && matches(isWireObject(value.function) ? value.function : value);
  if (turn.type === "function_call" || turn.type === "custom_tool_call" || turn.type === "mcp_call") return check(turn);
  if (turn.role !== "assistant" && turn.role !== "model") return false;
  if (check(turn.function_call) || (isWireArray(turn.tool_calls) && turn.tool_calls.some(check))) return true;
  const parts = turn.content ?? turn.parts;
  return isWireArray(parts) && parts.some(part => isWireObject(part) && (check(part.functionCall) ||
    ((part.type === "tool_use" || part.type === "mcp_tool_use" || part.type === "server_tool_use") && check(part))));
};

/**
 * The person's words in order and the folder the harness states, read straight from any dialect.
 */
const promptOf = (asked: WireObject) => {
  const listed: readonly WireValue[] = isWireArray(asked.messages) ? asked.messages : isWireArray(asked.input) ? asked.input : isWireText(asked.input) ? [{ role: "user", content: asked.input }] : isWireArray(asked.contents) ? asked.contents : [];
  const turns = listed.filter(isWireObject);
  const contentOf = (turn: WireObject): WireValue | undefined => turn.content ?? turn.parts;
  const said = turns.filter((turn) => turn.role === "user").map((turn) => textsOf(contentOf(turn)));
  const setting = [asked.system, asked.instructions, isWireObject(asked.systemInstruction) ? asked.systemInstruction.parts : undefined, ...turns.filter((turn) => turn.role === "system" || turn.role === "developer").map(contentOf)].map(textOf);
  const folder = setting.map((text) => systemFolder.exec(text)?.[1]).find((found) => found !== undefined)
    ?? turns.flatMap((turn, index) => turn.role === "user" && turns.find((next, at) => at > index && !harnessAdded(next))?.role === "user" ? textsOf(contentOf(turn)) : []).map((text) => text.trim()).filter((text) => contextPart.test(text)).map((text) => contextFolder.exec(text)?.[1]).filter((found) => found !== undefined).at(-1);
  let human = "";
  let promptMode: MemoryMode = "on";
  let sessionMode: MemoryMode = turns.some(turn => hasCall(turn, privateCall)) ? "private" : "on";
  const linked = turns.some(turn => hasCall(turn, linkedCall) || ((turn.role === "tool" || turn.role === "function") && linkedCall(turn)));
  for (const parts of said) {
    const text = parts.join("\n").replace(harnessNotes, "").trim();
    if (!text) continue;
    human = text;
    sessionMode = stricterMode(sessionMode, markerMode(text, sessionMarker));
    promptMode = markerMode(text, promptMarker);
    if (parts.length > 1) for (const part of parts) {
      promptMode = stricterMode(promptMode, markerMode(part.replace(harnessNotes, "").trim(), promptMarker));
    }
  }
  return { human, promptMode, sessionMode, folder, linked };
};

/** What Brain may do with one model call, worked out before it goes out. */
export interface MemoryCall {
  readonly at: string;
  readonly generation: number;
  readonly mode: MemoryMode;
  readonly sessionHash: string;
  readonly agentId: string;
  readonly human: string;
  readonly project: string | null;
  /** The brain the call reads and learns into: "own", else the workspace the launcher named. */
  readonly scope: string;
  /** A call with no tools is a harness side call, such as a title, and is never learned from. */
  readonly learns: boolean;
}

/**
 * The most restrictive of the harness's Trust choice, the launcher's mode, the
 * request header and the person's markers. A session marker sticks to the
 * session. Undefined when anything here fails, and the call goes out without memory.
 */
export const memoryCallFor = (database: DatabaseSync, call: { readonly asked: WireObject; readonly projectId?: string | undefined; readonly agentId: string; readonly sessionKey: string; readonly cacheKey?: string; readonly header: string | readonly string[] | undefined; readonly workspace?: string | readonly string[] | undefined; readonly linkedContext?: boolean; readonly launched: MemorySessionMode | undefined }): MemoryCall | undefined => {
  try {
    const { human, promptMode, sessionMode, folder, linked } = promptOf(call.asked);
    const sessionHash = sha256(call.sessionKey);
    const at = new Date().toISOString();
    const session = readMemorySession(database, sessionHash);
    if (session && session.agentId !== call.agentId) return undefined;
    // Preserve stricter choices saved before Brain preferred transcript IDs.
    const legacy = call.cacheKey && call.cacheKey !== call.sessionKey ? readMemorySession(database, sha256(call.cacheKey)) : undefined;
    const place = { agentId: call.agentId };
    let mode: MemoryMode = call.agentId === memoryAgentId || call.agentId === doctorAgentId || !trustOn(database, "memory_learn", place) ? "private" : trustOn(database, "memory_use", place) ? "on" : "learn_only";
    mode = stricterMode(mode, call.launched);
    mode = stricterMode(mode, memoryModeNamed(typeof call.header === "string" ? call.header.trim().toLowerCase() : undefined));
    const marked = stricterMode(stricterMode(mode === "private" ? "private" : sessionMode, legacy?.mode), session?.mode);
    // A refused scope must not erase the privacy signal used by later backfill.
    // Keep the last verified binding, never a folder claimed by this request.
    if (marked !== "on" && marked !== session?.mode) {
      touchMemorySession(database, sessionHash, call.agentId, session?.project ?? null, at);
      setMemorySessionMode(database, sessionHash, marked);
    }
    // A launcher grant outranks both prompt text and a reused cache/session key. Never
    // fall through to general learning on a removed project or conflicting folder.
    let project: string | null;
    if (call.projectId !== undefined) {
      const registered = projectById(database, call.projectId);
      if (!registered || projectKeyOf(registered.folder) === null || projectContaining(database, registered.folder)?.projectId !== call.projectId
        || folder !== undefined && projectContaining(database, folder)?.projectId !== call.projectId) return undefined;
      project = registeredMemoryKey(registered);
    } else {
      // A cache key is not a project grant. Never recover a scoped session from
      // it, or treat a registered folder claimed by an unscoped caller as general.
      if (folder === undefined ? session?.project != null || legacy?.project != null : !statSync(folder).isDirectory() || projectContaining(database, folder) !== undefined) return undefined;
      project = folder === undefined ? null : projectKeyOf(folder);
    }
    // Linked data excludes only this call. Persisting that exclusion would hide the session from its own readers.
    mode = call.linkedContext || linked ? "private" : stricterMode(stricterMode(mode, marked), promptMode);
    const learns = mode !== "private" && human.length > 0 && isWireArray(call.asked.tools) && call.asked.tools.length > 0;
    // Record moves at request time, even for learn-only calls that skip injection.
    if (learns && session?.project !== project) touchMemorySession(database, sessionHash, call.agentId, project, at);
    return { mode, sessionHash, agentId: call.agentId, human, project, scope: brainScope(call.workspace) ?? "own", learns, at, generation: eraseGeneration(database) };
  } catch { return undefined; }
};
