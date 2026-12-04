import type { DatabaseSync } from "node:sqlite";
import { memoryAgentId, readMemorySession, setMemorySessionMode, sha256, touchMemorySession, type MemorySessionMode } from "../persistence/memory-store.js";
import { trustOn } from "../trust/trust-settings.js";
import { projectKeyOf } from "./memory-project.js";
import { isWireArray, isWireObject, isWireText, type WireObject, type WireValue } from "./wire-value.js";

/** on: Brain gives notes and learns. learn_only: no notes, still learns. private: neither. */
export type MemoryMode = "on" | MemorySessionMode;
const strictness: Readonly<Record<MemoryMode, number>> = { on: 0, learn_only: 1, private: 2 };
export const stricterMode = (one: MemoryMode, other: MemoryMode | null | undefined): MemoryMode => other == null || strictness[one] >= strictness[other] ? one : other;
/** The words a person or launcher uses for a mode. Anything else names no mode. */
export const memoryModeNamed = (value: unknown): MemorySessionMode | undefined => value === "private" ? "private" : value === "learn-only" || value === "learn_only" ? "learn_only" : undefined;

/* Text a harness adds to the person's message for the model, not said by the person. */
export const harnessNotes = /<(system-reminder|environment_context|user_instructions|command-message|local-command-stdout)>[\s\S]*?<\/\1>/g;
const folderNamed = /(?:working directory:\s*|<cwd>\s*)(\/[^\s<>"'`]+)/i;
export const sessionMarker = /\[(private|no memory) session\]/i;
export const promptMarker = /^\[(private|no memory)\]|\[(private|no memory)\]$/i;
const markerMode = (found: RegExpExecArray | null): MemorySessionMode | undefined => found === null ? undefined : /private/i.test(found[0]) ? "private" : "learn_only";

/** Plain text parts only. Tool results, images, files and reasoning have other types and are left out. */
const textOf = (content: WireValue | undefined): string => isWireText(content) ? content
  : isWireArray(content) ? content.flatMap((part) => isWireObject(part) && (part.type === undefined || part.type === "text" || part.type === "input_text") && part.thought !== true && isWireText(part.text) ? [part.text] : []).join("\n")
  : "";

/** The person's words in order and the project of the folder the harness names, read straight from any of the four dialects. */
const promptOf = (asked: WireObject): { readonly humans: readonly string[]; readonly project: string | null } => {
  const listed: readonly WireValue[] = isWireArray(asked.messages) ? asked.messages : isWireArray(asked.input) ? asked.input : isWireText(asked.input) ? [{ role: "user", content: asked.input }] : isWireArray(asked.contents) ? asked.contents : [];
  const turns = listed.filter(isWireObject);
  const contentOf = (turn: WireObject): WireValue | undefined => turn.content ?? turn.parts;
  const said = turns.filter((turn) => turn.role === "user").map((turn) => textOf(contentOf(turn)));
  const setting = [asked.system, asked.instructions, isWireObject(asked.systemInstruction) ? asked.systemInstruction.parts : undefined, ...turns.filter((turn) => turn.role === "system" || turn.role === "developer").map(contentOf)].map(textOf);
  const folder = [...setting, ...said].map((text) => folderNamed.exec(text)?.[1]).find((found) => found !== undefined)?.replace(/\/+$/, "");
  return { humans: said.map((text) => text.replace(harnessNotes, "").trim()).filter((text) => text.length > 0), project: folder === undefined || folder.length === 0 ? null : projectKeyOf(folder) };
};

/** What Brain may do with one model call, worked out before it goes out. */
export interface MemoryCall {
  readonly mode: MemoryMode;
  readonly sessionHash: string;
  readonly agentId: string;
  readonly human: string;
  readonly project: string | null;
  /** A call with no tools is a harness side call, such as a title, and is never learned from. */
  readonly learns: boolean;
}

/**
 * The most restrictive of the harness's Trust choice, the launcher's mode, the
 * request header and the person's markers. A session marker sticks to the
 * session. Undefined when anything here fails, and the call goes out without memory.
 */
export const memoryCallFor = (database: DatabaseSync, call: { readonly asked: WireObject; readonly agentId: string; readonly sessionKey: string; readonly header: string | readonly string[] | undefined; readonly launched: MemorySessionMode | undefined }): MemoryCall | undefined => {
  try {
    const { humans, project } = promptOf(call.asked);
    const sessionHash = sha256(call.sessionKey);
    const place = { agentId: call.agentId };
    let mode: MemoryMode = call.agentId === memoryAgentId || !trustOn(database, "memory_learn", place) ? "private" : trustOn(database, "memory_use", place) ? "on" : "learn_only";
    mode = stricterMode(mode, call.launched);
    mode = stricterMode(mode, memoryModeNamed(typeof call.header === "string" ? call.header.trim().toLowerCase() : undefined));
    const marked = humans.map((text) => markerMode(sessionMarker.exec(text))).reduce<MemoryMode>((most, found) => stricterMode(most, found), "on");
    const stuck = readMemorySession(database, sessionHash)?.mode;
    if (marked !== "on" && stricterMode(marked, stuck) !== stuck) {
      touchMemorySession(database, sessionHash, call.agentId, project, new Date().toISOString());
      setMemorySessionMode(database, sessionHash, marked);
    }
    const human = humans.at(-1) ?? "";
    mode = stricterMode(stricterMode(stricterMode(mode, stuck), marked), markerMode(promptMarker.exec(human)));
    return { mode, sessionHash, agentId: call.agentId, human, project, learns: mode !== "private" && human.length > 0 && isWireArray(call.asked.tools) && call.asked.tools.length > 0 };
  } catch { return undefined; }
};
