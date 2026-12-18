/*
 * The phone wire's Pi driver. Pi keeps each session as a JSON lines file under its agent folder, so
 * the list and the transcript are read from those files. To send, Connect runs Pi in RPC mode on
 * that session file and streams its events in OpenCode's 2.x shapes. A session's wire id carries the
 * harness (ses.pi.<session id>). Pi asks nothing itself; Connect's own Pi extension asks, and those
 * asks reach the phone as held asks. See docs/design/phone-remote.md.
 */
import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { onPath } from "../agents/adapters/agent-binary.js";
import { createStdioServe, sweepLeftOver, type JsonRecord, type StdioLink, type StdioServe } from "../agents/stdio-serve.js";
import { PhoneRefusal, type PhoneDriver, type PhoneEmit, type WireItem } from "./phone-wire.js";
import { createTranscriptScan, readEnds } from "./transcript-scan.js";

type V = Record<string, any>;
const prefix = "ses.pi.";
const zero = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
const toolNames: Record<string, string> = { bash: "shell" };
const toolName = (name: unknown): string => toolNames[String(name)] ?? String(name);
const wireOf = (sessionId: string): string => `${prefix}${sessionId}`;
const refused = (message: string) => async (): Promise<never> => { throw new PhoneRefusal(403, "phone_not_allowed", message); };
const textOf = (content: unknown): string => typeof content === "string" ? content : Array.isArray(content) ? content.filter((part: V) => part.type === "text").map((part: V) => String(part.text ?? "")).join("") : "";
const outcomeOf = (stop: unknown): string => stop === "aborted" ? "interrupted" : stop === "error" ? "failed" : "succeeded";
const errorOf = (message: V): WireItem | undefined => message.stopReason === "aborted" ? { type: "aborted", message: "Step interrupted" } : message.stopReason === "error" ? { type: "unknown", message: String(message.errorMessage ?? "The step failed.") } : undefined;
const modelOf = (message: V | undefined): WireItem => ({ id: String(message?.model ?? ""), providerID: String(message?.provider ?? ""), variant: "default" });

interface Known { readonly id: string; readonly file: string; readonly cwd: string; readonly created: number; readonly updated: number; readonly title: string; readonly model?: string }

/** The list reads a session's first and last entries; the phone's transcript shows its most recent entries. */
const listEdge = 1024 * 1024;
const transcriptTail = 8 * 1024 * 1024;

/** One session file: its header, and its name or first words, from its first and last entries. */
const readSession = async (file: string): Promise<{ readonly known: Known } | undefined> => {
  const [lines, facts] = await Promise.all([readEnds(file, listEdge, listEdge), stat(file).catch(() => undefined)]);
  if (lines === undefined || facts === undefined) return undefined;
  const header = lines[0];
  if (header?.type !== "session" || typeof header.id !== "string") return undefined;
  const entries = lines.slice(1);
  const named = entries.filter((entry) => entry.type === "session_info").at(-1)?.name;
  const first = entries.find((entry) => entry.type === "message" && entry.message?.role === "user");
  const title = (typeof named === "string" && named !== "" ? named : textOf(first?.message?.content) || "Pi session").slice(0, 200);
  // The model Pi is on: its last model change, or the model of its last answer.
  const picked = entries.filter((entry) => (entry.type === "model_change" && typeof entry.modelId === "string") || (entry.type === "message" && entry.message?.role === "assistant" && typeof entry.message.model === "string")).at(-1);
  // Cache only the label, never the assistant message and its attachments.
  const model = picked?.type === "model_change" ? picked.modelId : picked?.message.model;
  return { known: { id: header.id, file, cwd: String(header.cwd ?? homedir()), created: Date.parse(header.timestamp) || Math.floor(facts.birthtimeMs), updated: Math.floor(facts.mtimeMs), title, model } };
};

/** The entries on the branch Pi is on now: from the last entry back to the root. */
const branchOf = (entries: readonly V[]): V[] => {
  const byId = new Map(entries.filter((entry) => typeof entry.id === "string").map((entry) => [entry.id as string, entry]));
  const path: V[] = [];
  for (let entry = [...entries].reverse().find((each) => typeof each.id === "string"); entry !== undefined; entry = entry.parentId ? byId.get(entry.parentId) : undefined) {
    path.push(entry);
    if (path.length > byId.size) break;
  }
  return path.reverse();
};

const toolPart = (call: V, result: V | undefined, at: number): WireItem => ({
  type: "tool", id: call.id, name: toolName(call.name), executed: false,
  state: result === undefined ? { status: "running", input: call.arguments ?? {}, metadata: {} }
    : result.isError ? { status: "error", input: call.arguments ?? {}, error: { type: "unknown", message: textOf(result.content) || "The tool failed." }, metadata: {} }
    : { status: "completed", input: call.arguments ?? {}, content: [{ type: "text", text: textOf(result.content) }], metadata: {} },
  time: { created: at, ran: at, ...(result === undefined ? {} : { completed: Number(result.timestamp ?? at) }) },
});

/** A Pi session's branch as 2.x transcript items, oldest first. */
const transcript = (entries: readonly V[]): WireItem[] => {
  const messages = branchOf(entries).filter((entry) => entry.type === "message" && entry.message);
  const results = new Map(messages.filter((entry) => entry.message.role === "toolResult").map((entry) => [String(entry.message.toolCallId), entry.message as V]));
  const items: WireItem[] = [];
  messages.forEach((entry, index) => {
    const message = entry.message as V;
    const at = Number(message.timestamp ?? Date.parse(entry.timestamp));
    if (message.role === "user") { items.push({ id: `msg_pi${entry.id}`, type: "user", text: textOf(message.content), time: { created: at } }); return; }
    if (message.role !== "assistant") return;
    const content = (Array.isArray(message.content) ? message.content : []).flatMap((part: V): WireItem[] =>
      part.type === "text" ? (part.text ? [{ type: "text", text: part.text }] : [])
      : part.type === "thinking" ? (part.thinking ? [{ type: "reasoning", text: part.thinking, time: { created: at, completed: at } }] : [])
      : part.type === "toolCall" ? [toolPart(part, results.get(String(part.id)), at)] : []);
    const error = errorOf(message);
    items.push({ id: `msg_pi${entry.id}`, type: "assistant", agent: "pi", model: modelOf(message), content, time: { created: at, completed: at }, finish: message.stopReason === "toolUse" ? "tool-calls" : "stop", rawFinish: String(message.stopReason ?? "stop"), cost: Number(message.usage?.cost?.total ?? 0), tokens: zero, ...(error === undefined ? {} : { error }) });
    // A run ends at an answer that calls no tool: the next message, if any, is the person's.
    const next = messages.slice(index + 1).find((each) => each.message.role !== "toolResult");
    if (message.stopReason !== "toolUse" && (next === undefined || next.message.role === "user")) items.push({ id: `msg_pi${entry.id}z`, type: "idle", outcome: outcomeOf(message.stopReason), time: { created: at } });
  });
  return items;
};

interface Live {
  running: boolean;
  release?: () => void;
  readonly inbox: string[];
  assistant?: { readonly id: string; readonly parts: Map<number, { readonly kind: string; readonly ordinal: number }>; readonly counts: Record<string, number>; message?: V };
  last?: V;
}

export const createPiDriver = (dataDirectory: string): PhoneDriver & { close(): Promise<void> } => {
  const agentDirectory = (): string => process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
  const known = new Map<string, Known>();
  const scanFolder = createTranscriptScan(async (file) => (await readSession(file))?.known);
  const children = new Map<string, StdioServe>();
  const live = new Map<string, Live>();
  const listeners = new Set<PhoneEmit>();
  let counter = 0;
  const swept = sweepLeftOver(dataDirectory, "phone-pi-");
  const emit = (type: string, data: WireItem, sessionId: string): void => { for (const listener of listeners) listener(type, data, known.get(sessionId)?.cwd ?? homedir()); };
  const next = (kind: string): string => { counter += 1; return `${kind}_pi${Date.now().toString(36)}${counter}`; };

  const scan = async (signal: AbortSignal, fresh = false): Promise<Known[]> => {
    const found = await scanFolder(join(agentDirectory(), "sessions"), signal, fresh);
    for (const each of found) known.set(each.id, each);
    return found;
  };
  const native = async (wireId: string, signal: AbortSignal): Promise<Known> => {
    signal.throwIfAborted();
    const id = wireId.startsWith(prefix) ? wireId.slice(prefix.length) : undefined;
    if (id !== undefined && !known.has(id)) await scan(signal);
    const found = id === undefined ? undefined : known.get(id);
    if (found === undefined) throw new PhoneRefusal(404, "phone_not_found", "That session is not on this Mac.");
    return found;
  };
  const sessionInfo = (each: Known): WireItem => ({
    id: wireOf(each.id), projectID: "global", cost: 0, tokens: zero, time: { created: each.created, updated: each.updated },
    title: each.title, metadata: { harness: "pi", ...(each.model ? { model: each.model } : {}) }, location: { directory: each.cwd },
  });

  const step = (sessionId: string, type: string, data: WireItem): void => {
    const assistant = live.get(sessionId)?.assistant;
    if (assistant !== undefined) emit(type, { sessionID: wireOf(sessionId), assistantMessageID: assistant.id, ...data }, sessionId);
  };
  const stepEnded = (sessionId: string): void => {
    const state = live.get(sessionId);
    if (state?.assistant === undefined) return;
    const error = state.assistant.message === undefined ? undefined : errorOf(state.assistant.message);
    step(sessionId, error === undefined ? "session.step.ended" : "session.step.failed", error === undefined ? { finish: "stop", rawFinish: String(state.assistant.message?.stopReason ?? "stop"), cost: 0, tokens: zero } : { error });
    state.assistant = undefined;
  };
  const settled = (sessionId: string): void => {
    const state = live.get(sessionId);
    if (state === undefined || !state.running) return;
    stepEnded(sessionId);
    state.running = false;
    state.inbox.length = 0;
    state.release?.();
    state.release = undefined;
    const sessionID = wireOf(sessionId);
    const outcome = outcomeOf(state.last?.stopReason);
    if (outcome === "succeeded") emit("session.execution.succeeded", { sessionID }, sessionId);
    else if (outcome === "interrupted") emit("session.execution.interrupted", { sessionID, reason: "user" }, sessionId);
    else emit("session.execution.failed", { sessionID, error: errorOf(state.last ?? {}) ?? { type: "unknown", message: "The run failed." } }, sessionId);
    state.last = undefined;
  };

  /** One event from a Pi child, as the phone's 2.x events. */
  const heard = (sessionId: string, record: JsonRecord, link: StdioLink): void => {
    const state: Live = live.get(sessionId) ?? { running: false, inbox: [] };
    live.set(sessionId, state);
    const sessionID = wireOf(sessionId);
    const message = record.message as V | undefined;
    if (record.type === "agent_start" && !state.running) {
      state.running = true;
      state.release = link.retain();
      emit("session.execution.started", { sessionID }, sessionId);
      return;
    }
    if (record.type === "message_start" && message?.role === "user") {
      const inboxID = state.inbox.shift() ?? next("msg");
      emit("session.inbox.enqueued", { sessionID, inboxID, item: { type: "user", payload: { text: textOf(message.content), files: [], agents: [], metadata: {} }, delivery: "steer" } }, sessionId);
      emit("session.inbox.delivered", { sessionID, inboxID }, sessionId);
      return;
    }
    if (record.type === "message_start" && message?.role === "assistant") {
      stepEnded(sessionId);
      state.assistant = { id: next("msg"), parts: new Map(), counts: {} };
      emit("session.step.started", { sessionID, assistantMessageID: state.assistant.id, agent: "pi", model: modelOf(message), started: Date.now() }, sessionId);
      return;
    }
    if (record.type === "message_update" && state.assistant !== undefined) {
      const update = record.assistantMessageEvent as V;
      const kind = String(update.type).startsWith("text_") ? "text" : String(update.type).startsWith("thinking_") ? "reasoning" : undefined;
      const index = Number(update.contentIndex);
      if (kind !== undefined && update.type.endsWith("_start")) {
        const ordinal = state.assistant.counts[kind] ?? 0;
        state.assistant.counts[kind] = ordinal + 1;
        state.assistant.parts.set(index, { kind, ordinal });
        step(sessionId, `session.${kind}.started`, { ordinal });
      }
      const part = state.assistant.parts.get(index);
      if (kind !== undefined && part !== undefined && update.type.endsWith("_delta")) step(sessionId, `session.${kind}.delta`, { ordinal: part.ordinal, delta: String(update.delta ?? "") });
      if (kind !== undefined && part !== undefined && update.type.endsWith("_end")) step(sessionId, `session.${kind}.ended`, { ordinal: part.ordinal, text: String(update.content ?? "") });
      if (update.type === "toolcall_end") {
        const call = update.toolCall as V;
        step(sessionId, "session.tool.input.started", { id: call.id, name: toolName(call.name) });
        step(sessionId, "session.tool.called", { id: call.id, input: call.arguments ?? {}, executed: false });
      }
      return;
    }
    if (record.type === "message_end" && message?.role === "assistant") {
      // Neither completion nor settlement needs the transcript, images or tool inputs.
      const result = { stopReason: message.stopReason, errorMessage: message.errorMessage };
      if (state.assistant !== undefined) state.assistant.message = result;
      state.last = result;
      return;
    }
    if (record.type === "tool_execution_update") { step(sessionId, "session.tool.progress", { id: record.toolCallId, metadata: { output: textOf(record.partialResult?.content).slice(-8192) } }); return; }
    if (record.type === "tool_execution_end") {
      if (record.isError) step(sessionId, "session.tool.failed", { id: record.toolCallId, error: { type: "unknown", message: textOf(record.result?.content) || "The tool failed." }, metadata: {} });
      else step(sessionId, "session.tool.success", { id: record.toolCallId, content: [{ type: "text", text: textOf(record.result?.content) }], metadata: {}, executed: false });
      return;
    }
    if (record.type === "turn_end") { stepEnded(sessionId); return; }
    if (record.type === "agent_settled") { settled(sessionId); return; }
    if (record.type === "session_info_changed") {
      const found = known.get(sessionId);
      if (found !== undefined && typeof record.name === "string") known.set(sessionId, { ...found, title: structuredClone(record.name.slice(0, 200)) });
      if (typeof record.name === "string") emit("session.renamed", { sessionID, title: record.name }, sessionId);
    }
  };

  /** The Pi child for one session, started on that session's file in its own folder. */
  const childOf = (session: Known): StdioServe => {
    let child = children.get(session.id);
    if (child !== undefined) return child;
    const name = createHash("sha256").update(session.id).digest("hex").slice(0, 16);
    child = createStdioServe({
      file: join(dataDirectory, `phone-pi-${name}.json`),
      launch: async () => {
        const binary = onPath("pi", process.env.PATH ?? "");
        return binary === undefined ? undefined : { binary, args: ["--mode", "rpc", "--session", session.file], cwd: session.cwd, ...(process.env.PI_CODING_AGENT_DIR ? { env: { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR } } : {}) };
      },
      answers: (record) => record.type === "response",
      heard: (record, link) => heard(session.id, record, link),
      ended: () => {
        const state = live.get(session.id);
        if (state?.running) { state.last = { stopReason: "aborted" }; settled(session.id); }
        live.delete(session.id);
      },
    });
    children.set(session.id, child);
    return child;
  };
  /** One command to the Pi child for a session. */
  const command = async (session: Known, record: V, signal: AbortSignal): Promise<void> => {
    await swept;
    signal.throwIfAborted();
    const held = await childOf(session).hold();
    if (held === undefined) throw new PhoneRefusal(503, "agent_unavailable", "Connect could not start Pi on this Mac. Check that Pi is installed and up to date.");
    try {
      const answer = await held.link.ask(record, signal);
      if (answer.success !== true) throw new PhoneRefusal(502, "agent_unavailable", "Pi on this Mac did not take that.");
    } finally { held.release(); }
  };

  return {
    harness: "pi",
    owns: (id) => id.startsWith(prefix),
    projects: async (signal, purpose) => {
      const folders = new Map<string, number>();
      for (const each of await scan(signal, purpose !== "display")) if (each.cwd !== "/") folders.set(each.cwd, Math.max(folders.get(each.cwd) ?? 0, each.updated));
      return [...folders].map(([folder, updated]) => ({ id: `pi_${createHash("sha256").update(folder).digest("hex").slice(0, 16)}`, canonical: folder, time: { created: updated, updated, active: updated }, sandboxes: [] }));
    },
    sessions: async (signal) => (await scan(signal)).map(sessionInfo),
    active: async () => [...live].filter(([, state]) => state.running).map(([id]) => wireOf(id)),
    session: async (wireId, signal) => {
      const found = await native(wireId, signal);
      const read = structuredClone(await readSession(found.file));
      if (read !== undefined) known.set(found.id, read.known);
      return sessionInfo(read?.known ?? found);
    },
    messages: async (wireId, signal) => {
      const found = await native(wireId, signal);
      const entries = await readEnds(found.file, 0, transcriptTail);
      if (entries === undefined) throw new PhoneRefusal(404, "phone_not_found", "That session is not on this Mac.");
      return transcript(entries.filter((entry) => entry.type !== "session")).reverse();
    },
    create: refused("Start a Pi session in Pi on your Mac."),
    prompt: async (wireId, messageId, text, _choice, files, signal) => {
      const session = await native(wireId, signal);
      const state: Live = live.get(session.id) ?? { running: false, inbox: [] };
      live.set(session.id, state);
      // Pi reads a named file by its path, so a mentioned file goes in as its path.
      const message = [text, ...files.map((file) => `@${file.path}`)].join(" ");
      state.inbox.push(messageId);
      try {
        await command(session, { type: "prompt", message, ...(state.running ? { streamingBehavior: "steer" } : {}) }, signal);
      } catch (error) {
        const index = state.inbox.indexOf(messageId);
        if (index !== -1) state.inbox.splice(index, 1);
        throw error;
      }
    },
    update: async (wireId, change, signal) => {
      const session = await native(wireId, signal);
      if (change.archived !== undefined) throw new PhoneRefusal(403, "phone_not_allowed", "Pi does not archive sessions.");
      if (change.title !== undefined) await command(session, { type: "set_session_name", name: change.title }, signal);
    },
    interrupt: async (wireId, signal) => {
      const session = await native(wireId, signal);
      if (live.get(session.id)?.running) await command(session, { type: "abort" }, signal);
    },
    busy: async (wireId, signal) => live.get((await native(wireId, signal)).id)?.running === true,
    revert: refused("Go back in a Pi session in Pi on your Mac."),
    diff: async () => [],
    permissions: async () => [],
    reply: refused("That request was already answered."),
    forms: async () => [],
    answer: refused("Answer this in Pi on your Mac."),
    catalog: async () => ({ models: [], model: null, providers: [], agents: [] }),
    events: async (emitTo, signal) => {
      listeners.add(emitTo);
      try { await new Promise<void>((resolve) => { if (signal.aborted) resolve(); else signal.addEventListener("abort", () => resolve(), { once: true }); }); }
      finally { listeners.delete(emitTo); }
    },
    close: async () => { await Promise.all([...children.values()].map((child) => child.stop())); },
  };
};
