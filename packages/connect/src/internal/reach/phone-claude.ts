/*
 * The phone wire's Claude Code driver. Claude Code keeps each session as a JSON lines transcript in
 * its projects folder, so the list and the transcript are read from there. To send, Connect runs
 * Claude Code headless on that session for one turn and streams its events in OpenCode's 2.x shapes;
 * to stop, it ends that run. A session's wire id carries the harness (ses.claude.<session id>).
 * Claude Code's asks go through Connect's PermissionRequest hook and reach the phone as held asks.
 * See docs/design/phone-remote.md.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { onPath, probeEnvironment } from "../agents/adapters/agent-binary.js";
import { pastHomes } from "../agents/memory-backfill-read.js";
import { end, seen } from "../agents/opencode-serve.js";
import { readJsonLines, sweepLeftOver } from "../agents/stdio-serve.js";
import { PhoneRefusal, type PhoneDriver, type PhoneEmit, type WireItem } from "./phone-wire.js";
import { createTranscriptScan, readEnds } from "./transcript-scan.js";

type V = Record<string, any>;
const prefix = "ses.claude.";
const zero = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
const toolNames: Record<string, string> = { Bash: "shell", Read: "read", Edit: "edit", MultiEdit: "edit", Write: "write", Glob: "glob", Grep: "grep", Task: "subagent", Agent: "subagent", WebFetch: "webfetch", WebSearch: "websearch", TodoWrite: "todowrite" };
const toolName = (name: unknown): string => toolNames[String(name)] ?? String(name);
/** Claude Code's tool input with its file path under the name OpenCode's tools use. */
const toolInput = (input: unknown): WireItem => {
  const value = typeof input === "object" && input !== null ? input as V : {};
  return typeof value.file_path === "string" ? { ...value, filePath: value.file_path } : value;
};
const wireOf = (sessionId: string): string => `${prefix}${sessionId}`;
const refused = (message: string) => async (): Promise<never> => { throw new PhoneRefusal(403, "phone_not_allowed", message); };
const textOf = (content: unknown, type = "text"): string => typeof content === "string" ? content : Array.isArray(content) ? content.filter((part: V) => part.type === type).map((part: V) => String(part.text ?? "")).join("") : "";
const stopped = /^\[Request interrupted by user/;
const byPerson = (row: V): boolean => row.type === "user" && row.message?.role === "user" && row.isMeta !== true && row.isCompactSummary !== true && row.isSidechain !== true
  && (typeof row.origin !== "object" || row.origin === null || row.origin.kind === "human") && !(Array.isArray(row.message.content) && row.message.content.some((part: V) => part.type === "tool_result"));
const modelOf = (message: V | undefined): WireItem => ({ id: String(message?.model ?? ""), providerID: "anthropic", variant: "default" });

interface Known { readonly id: string; readonly file: string; readonly cwd: string; readonly created: number; readonly updated: number; readonly title: string; readonly model?: string }

/** The list reads a session's first and last rows; the phone's transcript shows its most recent rows. */
const listEdge = 1024 * 1024;
const transcriptTail = 8 * 1024 * 1024;
const readSession = async (file: string): Promise<{ readonly known: Known } | undefined> => {
  const [rows, facts] = await Promise.all([readEnds(file, listEdge, listEdge), stat(file).catch(() => undefined)]);
  const first = rows?.find((row) => typeof row.sessionId === "string" && typeof row.cwd === "string");
  if (rows === undefined || facts === undefined || first === undefined || rows.every((row) => !byPerson(row))) return undefined;
  const named = rows.filter((row) => row.type === "custom-title" && typeof row.customTitle === "string").at(-1)?.customTitle ?? rows.find((row) => row.type === "summary" && typeof row.summary === "string")?.summary;
  const asked = textOf(rows.find((row) => byPerson(row) && !stopped.test(textOf(row.message.content)))?.message?.content);
  // Claude Code writes its own notes as "<synthetic>" answers; the model is the last one that answered.
  const model = rows.filter((row) => row.type === "assistant" && typeof row.message?.model === "string" && row.message.model !== "<synthetic>").at(-1)?.message.model as string | undefined;
  return { known: { id: String(first.sessionId), file, cwd: String(first.cwd), created: Date.parse(first.timestamp) || Math.floor(facts.birthtimeMs), updated: Math.floor(facts.mtimeMs), title: String(named ?? (asked || "Claude Code session")).slice(0, 200), model } };
};

/**
 * A Claude Code transcript as 2.x transcript items, oldest first. Rows of one answer share its message
 * id. Each finished answer ends with an idle marker, as the phone counts a turn from the last one.
 */
const transcript = (rows: readonly V[], running: boolean): WireItem[] => {
  const main = rows.filter((row) => row.isSidechain !== true && (row.type === "user" || row.type === "assistant") && typeof row.message === "object");
  const results = new Map<string, V>();
  for (const row of main) if (row.type === "user" && Array.isArray(row.message.content)) for (const part of row.message.content) if (part.type === "tool_result") results.set(String(part.tool_use_id), { ...part, at: Date.parse(row.timestamp) });
  const items: WireItem[] = [];
  let assistant: V | undefined;
  const idle = (outcome: string, at = assistant?.time.completed): void => { if (assistant !== undefined) items.push({ id: `${assistant.id}z`, type: "idle", outcome, time: { created: at } }); assistant = undefined; };
  for (const row of main) {
    const at = Date.parse(row.timestamp) || 0;
    if (byPerson(row)) {
      if (stopped.test(textOf(row.message.content))) { if (assistant !== undefined) assistant.error = { type: "aborted", message: "Step interrupted" }; idle("interrupted", at); continue; }
      idle("succeeded");
      items.push({ id: String(row.uuid), type: "user", text: textOf(row.message.content), time: { created: at } });
      continue;
    }
    if (row.type !== "assistant" || row.isApiErrorMessage === true || row.message.model === "<synthetic>") continue;
    const id = String(row.message.id ?? row.uuid);
    if (assistant?.id !== id) {
      assistant = { id, type: "assistant", agent: "claude", model: modelOf(row.message), content: [], time: { created: at, completed: at }, finish: "stop", rawFinish: "stop", cost: 0, tokens: zero };
      items.push(assistant);
    }
    assistant.time.completed = at;
    if (row.message.stop_reason === "tool_use") { assistant.finish = "tool-calls"; assistant.rawFinish = "tool_use"; }
    for (const part of Array.isArray(row.message.content) ? row.message.content : []) {
      if (part.type === "text" && part.text) assistant.content.push({ type: "text", text: part.text });
      if (part.type === "thinking" && part.thinking) assistant.content.push({ type: "reasoning", text: part.thinking, time: { created: at, completed: at } });
      if (part.type !== "tool_use") continue;
      const result = results.get(String(part.id));
      const input = toolInput(part.input);
      assistant.content.push({
        type: "tool", id: part.id, name: toolName(part.name), executed: false,
        state: result === undefined ? { status: "running", input, metadata: {} } : result.is_error ? { status: "error", input, error: { type: "unknown", message: textOf(result.content) || "The tool failed." }, metadata: {} } : { status: "completed", input, content: [{ type: "text", text: textOf(result.content) }], metadata: {} },
        time: { created: at, ran: at, ...(result === undefined ? {} : { completed: result.at || at }) },
      });
    }
  }
  if (!running) idle("succeeded");
  return items;
};

interface Run { readonly child: ChildProcess; readonly file: string; stopping: boolean; outcome?: string; step?: { readonly id: string; readonly blocks: Map<number, { readonly kind: string; readonly ordinal: number; text: string; readonly id?: string }>; readonly counts: Record<string, number> } }

export const createClaudeDriver = (dataDirectory: string): PhoneDriver & { close(): Promise<void> } => {
  const known = new Map<string, Known>();
  const scanFolder = createTranscriptScan(async (file) => (await readSession(file))?.known);
  const runs = new Map<string, Run>();
  const listeners = new Set<PhoneEmit>();
  const swept = sweepLeftOver(dataDirectory, "phone-claude-");
  const emit = (type: string, data: WireItem, sessionId: string): void => { for (const listener of listeners) listener(type, data, known.get(sessionId)?.cwd ?? homedir()); };

  const scan = async (signal: AbortSignal, fresh = false): Promise<Known[]> => {
    const found = await scanFolder(join(pastHomes().claude, "projects"), signal, fresh);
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
  const sessionInfo = (each: Known): WireItem => ({ id: wireOf(each.id), projectID: "global", cost: 0, tokens: zero, time: { created: each.created, updated: each.updated }, title: each.title, metadata: { harness: "claude", ...(each.model ? { model: each.model } : {}) }, location: { directory: each.cwd } });

  const step = (sessionId: string, type: string, data: WireItem): void => {
    const current = runs.get(sessionId)?.step;
    if (current !== undefined) emit(type, { sessionID: wireOf(sessionId), assistantMessageID: current.id, ...data }, sessionId);
  };
  const stepEnded = (sessionId: string, error?: WireItem): void => {
    const run = runs.get(sessionId);
    if (run?.step === undefined) return;
    step(sessionId, error === undefined ? "session.step.ended" : "session.step.failed", error === undefined ? { finish: "stop", rawFinish: "stop", cost: 0, tokens: zero } : { error });
    run.step = undefined;
  };
  /** One stream-json line from a headless Claude Code turn, as the phone's 2.x events. */
  const heard = (sessionId: string, run: Run, record: V): void => {
    const event = record.type === "stream_event" ? record.event as V : undefined;
    if (event?.type === "message_start") {
      stepEnded(sessionId);
      run.step = { id: String(event.message?.id ?? `msg_claude${Date.now()}`), blocks: new Map(), counts: {} };
      emit("session.step.started", { sessionID: wireOf(sessionId), assistantMessageID: run.step.id, agent: "claude", model: modelOf(event.message), started: Date.now() }, sessionId);
    } else if (event?.type === "content_block_start" && run.step !== undefined) {
      const block = event.content_block as V;
      const kind = block.type === "text" ? "text" : block.type === "thinking" ? "reasoning" : block.type === "tool_use" ? "tool" : undefined;
      if (kind === undefined) return;
      const ordinal = run.step.counts[kind] ?? 0;
      run.step.counts[kind] = ordinal + 1;
      run.step.blocks.set(Number(event.index), { kind, ordinal, text: "", ...(kind === "tool" ? { id: String(block.id) } : {}) });
      if (kind === "tool") step(sessionId, "session.tool.input.started", { id: block.id, name: toolName(block.name) });
      else step(sessionId, `session.${kind}.started`, { ordinal });
    } else if (event?.type === "content_block_delta") {
      const block = run.step?.blocks.get(Number(event.index));
      const delta = String(event.delta?.text ?? event.delta?.thinking ?? event.delta?.partial_json ?? "");
      if (block === undefined) return;
      if (block.text.length + delta.length > 6 * 1024 * 1024) {
        run.step?.blocks.delete(Number(event.index));
        void end(run.child);
        return;
      }
      block.text += delta;
      if (block.kind !== "tool") step(sessionId, `session.${block.kind}.delta`, { ordinal: block.ordinal, delta });
    } else if (event?.type === "content_block_stop") {
      const block = run.step?.blocks.get(Number(event.index));
      if (block === undefined) return;
      run.step?.blocks.delete(Number(event.index));
      if (block.kind !== "tool") { step(sessionId, `session.${block.kind}.ended`, { ordinal: block.ordinal, text: block.text }); return; }
      let input: unknown = {};
      try { input = JSON.parse(block.text || "{}"); } catch { /* the input stays empty */ }
      step(sessionId, "session.tool.called", { id: block.id, input: toolInput(input), executed: false });
    } else if (record.type === "user" && Array.isArray(record.message?.content)) {
      for (const part of record.message.content as V[]) {
        if (part.type !== "tool_result") continue;
        if (part.is_error) step(sessionId, "session.tool.failed", { id: part.tool_use_id, error: { type: "unknown", message: textOf(part.content) || "The tool failed." }, metadata: {} });
        else step(sessionId, "session.tool.success", { id: part.tool_use_id, content: [{ type: "text", text: textOf(part.content) }], metadata: {}, executed: false });
      }
    } else if (record.type === "result") run.outcome = record.is_error === true || record.subtype !== "success" ? "failed" : "succeeded";
  };
  const finished = (sessionId: string, run: Run): void => {
    const outcome = run.stopping ? "interrupted" : run.outcome ?? "failed";
    stepEnded(sessionId, outcome === "interrupted" ? { type: "aborted", message: "Step interrupted" } : undefined);
    runs.delete(sessionId);
    void rm(run.file, { force: true });
    const sessionID = wireOf(sessionId);
    if (outcome === "succeeded") emit("session.execution.succeeded", { sessionID }, sessionId);
    else if (outcome === "interrupted") emit("session.execution.interrupted", { sessionID, reason: "user" }, sessionId);
    else emit("session.execution.failed", { sessionID, error: { type: "unknown", message: "Claude Code stopped before it finished." } }, sessionId);
  };

  return {
    harness: "claude",
    owns: (id) => id.startsWith(prefix),
    projects: async (signal, purpose) => {
      const folders = new Map<string, number>();
      for (const each of await scan(signal, purpose !== "display")) if (each.cwd !== "/") folders.set(each.cwd, Math.max(folders.get(each.cwd) ?? 0, each.updated));
      return [...folders].map(([folder, updated]) => ({ id: `claude_${createHash("sha256").update(folder).digest("hex").slice(0, 16)}`, canonical: folder, time: { created: updated, updated, active: updated }, sandboxes: [] }));
    },
    sessions: async (signal) => (await scan(signal)).map(sessionInfo),
    active: async () => [...runs.keys()].map(wireOf),
    session: async (wireId, signal) => {
      const found = await native(wireId, signal);
      const read = structuredClone(await readSession(found.file));
      if (read !== undefined) known.set(found.id, read.known);
      return sessionInfo(read?.known ?? found);
    },
    messages: async (wireId, signal) => {
      const found = await native(wireId, signal);
      const rows = await readEnds(found.file, 0, transcriptTail);
      if (rows === undefined) throw new PhoneRefusal(404, "phone_not_found", "That session is not on this Mac.");
      return transcript(rows, runs.has(found.id)).reverse();
    },
    create: refused("Start a Claude Code session in Claude Code on your Mac."),
    prompt: async (wireId, messageId, text, _choice, files, signal) => {
      await swept;
      const session = await native(wireId, signal);
      signal.throwIfAborted();
      if (runs.has(session.id)) throw new PhoneRefusal(409, "phone_busy", "Claude Code is still working. Wait for it to finish, or stop it.");
      const binary = onPath("claude", process.env.PATH ?? "");
      if (binary === undefined) throw new PhoneRefusal(503, "agent_unavailable", "Connect could not start Claude Code on this Mac. Check that Claude Code is installed.");
      const environment = probeEnvironment();
      const child = spawn(binary, ["-p", "--resume", session.id, "--output-format", "stream-json", "--verbose", "--include-partial-messages"], {
        cwd: session.cwd, stdio: ["pipe", "pipe", "ignore"],
        env: { ...environment, ...(process.env.CLAUDE_CONFIG_DIR ? { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR } : {}), PATH: [dirname(binary), environment.PATH].join(delimiter) },
      });
      const run: Run = { child, file: join(dataDirectory, `phone-claude-${createHash("sha256").update(session.id).digest("hex").slice(0, 16)}.json`), stopping: false };
      runs.set(session.id, run);
      const started = await new Promise<boolean>((resolve) => { child.once("spawn", () => resolve(true)); child.once("error", () => resolve(false)); });
      if (!started) { runs.delete(session.id); throw new PhoneRefusal(503, "agent_unavailable", "Connect could not start Claude Code on this Mac. Check that Claude Code is installed."); }
      // The result record can still be draining on stdout at process exit.
      child.once("close", () => finished(session.id, run));
      child.stdin!.on("error", () => undefined);
      readJsonLines(child, (record) => {
        if (runs.get(session.id) !== run) return;
        try { heard(session.id, run, record); } catch { /* not a Claude record */ }
      });
      try {
        const identity = child.pid === undefined ? undefined : await seen(child.pid);
        if (identity !== undefined && runs.get(session.id) === run) await writeFile(run.file, JSON.stringify({ pid: child.pid, ...identity }), { mode: 0o600 });
        signal.throwIfAborted();
      } catch (error) { await end(child); throw error; }
      if (run.stopping || child.exitCode !== null || child.signalCode !== null || runs.get(session.id) !== run) throw new PhoneRefusal(502, "agent_unavailable", "Claude Code stopped before accepting the message.");
      // Claude Code reads a named file by its path, so a mentioned file goes in as its path.
      const message = [text, ...files.map((file) => `@${file.path}`)].join(" ");
      child.stdin!.end(message);
      const sessionID = wireOf(session.id);
      emit("session.execution.started", { sessionID }, session.id);
      emit("session.inbox.enqueued", { sessionID, inboxID: messageId, item: { type: "user", payload: { text: message, files: [], agents: [], metadata: {} }, delivery: "steer" } }, session.id);
      emit("session.inbox.delivered", { sessionID, inboxID: messageId }, session.id);
    },
    update: async (wireId, change, signal) => {
      const session = await native(wireId, signal);
      if (change.archived !== undefined) throw new PhoneRefusal(403, "phone_not_allowed", "Claude Code does not archive sessions.");
      if (change.title === undefined) return;
      // Claude Code names a session with a custom-title row, as its own rename does.
      await appendFile(session.file, `${JSON.stringify({ type: "custom-title", customTitle: change.title, sessionId: session.id })}\n`);
      known.set(session.id, { ...session, title: change.title });
      emit("session.renamed", { sessionID: wireOf(session.id), title: change.title }, session.id);
    },
    interrupt: async (wireId, signal) => {
      const run = runs.get((await native(wireId, signal)).id);
      if (run === undefined) return;
      run.stopping = true;
      run.child.kill("SIGINT");
    },
    busy: async (wireId, signal) => runs.has((await native(wireId, signal)).id),
    revert: refused("Go back in a Claude Code session in Claude Code on your Mac."),
    diff: async () => [],
    permissions: async () => [],
    reply: refused("That request was already answered."),
    forms: async () => [],
    answer: refused("Answer this in Claude Code on your Mac."),
    catalog: async () => ({ models: [], model: null, providers: [], agents: [] }),
    events: async (emitTo, signal) => {
      listeners.add(emitTo);
      try { await new Promise<void>((resolve) => { if (signal.aborted) resolve(); else signal.addEventListener("abort", () => resolve(), { once: true }); }); }
      finally { listeners.delete(emitTo); }
    },
    close: async () => {
      for (const run of runs.values()) run.stopping = true;
      await Promise.all([...runs.values()].map((run) => end(run.child)));
    },
  };
};
