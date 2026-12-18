/*
 * The phone wire's Codex driver: Connect's own Codex app-server, read and driven in OpenCode's 2.x
 * shapes. It runs under the owner's Codex home with the owner's own settings, so a thread the phone
 * opens is the same thread Codex shows on the Mac. A session's wire id carries the harness
 * (ses.codex.<thread id>). Codex's own approvals reach the phone as permission requests; a yes needs
 * the passkey, as any harness permission from the phone does. See docs/design/phone-remote.md.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { onPath } from "../agents/adapters/agent-binary.js";
import { createStdioServe, sweepLeftOver, type JsonRecord, type StdioLink } from "../agents/stdio-serve.js";
import { PhoneRefusal, shareInventory, type PhoneDriver, type PhoneEmit, type WireItem } from "./phone-wire.js";

type V = Record<string, any>;
const prefix = "ses.codex.";
const zero = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
const wireOf = (threadId: string): string => `${prefix}${threadId}`;
const assistantOf = (turnId: string): string => `asst_${turnId}`;
const ms = (seconds: unknown): number => Number(seconds ?? 0) * 1000;
const refused = (message: string) => async (): Promise<never> => { throw new PhoneRefusal(403, "phone_not_allowed", message); };
const userText = (content: readonly V[] | undefined): string => (content ?? []).map((input) => input.type === "text" ? String(input.text ?? "") : input.type === "mention" ? `@${String(input.name ?? input.path ?? "")}` : "").filter(Boolean).join(" ");
const outcomeOf = (status: unknown): string => status === "completed" ? "succeeded" : status === "interrupted" ? "interrupted" : "failed";
const turnError = (turn: V): WireItem | undefined => turn.status === "failed" ? { type: "unknown", message: String(turn.error?.message ?? "The turn failed.") } : turn.status === "interrupted" ? { type: "aborted", message: "Step interrupted" } : undefined;

/** A Codex tool item as the phone's tool name and input. Undefined for an item that is not a tool. */
const toolOf = (item: V): { readonly name: string; readonly input: WireItem } | undefined => {
  if (item.type === "commandExecution") return { name: "shell", input: { command: item.commandActions?.[0]?.command ?? item.command, ...(item.cwd ? { cwd: item.cwd } : {}) } };
  if (item.type === "fileChange") return { name: "patch", input: { files: (item.changes ?? []).map((change: V) => change.path) } };
  if (item.type === "mcpToolCall") return { name: `${item.server}_${item.tool}`, input: typeof item.arguments === "object" && item.arguments !== null ? item.arguments : {} };
  if (item.type === "dynamicToolCall") return { name: String(item.tool ?? "tool"), input: typeof item.arguments === "object" && item.arguments !== null ? item.arguments : {} };
  if (item.type === "webSearch") return { name: "websearch", input: { query: item.query ?? "" } };
  return undefined;
};
const toolOutput = (item: V): string => {
  if (item.type === "commandExecution") return String(item.aggregatedOutput ?? "");
  if (item.type === "fileChange") return (item.changes ?? []).map((change: V) => `${change.kind?.type ?? change.kind ?? "update"} ${change.path}`).join("\n");
  if (item.type === "mcpToolCall") return item.error ? String(item.error.message ?? "") : (item.result?.content ?? []).map((part: V) => part.text ?? JSON.stringify(part)).join("\n");
  return "";
};
const toolFailed = (item: V): boolean => ["failed", "declined"].includes(String(item.status)) || (item.type === "commandExecution" && item.exitCode !== null && item.exitCode !== undefined && item.exitCode !== 0);
const toolErrorOf = (item: V): WireItem => ({ type: item.status === "declined" ? "rejected" : "unknown", message: item.status === "declined" ? "The owner said no." : toolOutput(item) || "The tool failed." });
const toolState = (item: V): WireItem => {
  const { input } = toolOf(item)!;
  if (item.status === "inProgress") return { status: "running", input, metadata: {} };
  if (toolFailed(item)) return { status: "error", input, error: toolErrorOf(item), metadata: {} };
  return { status: "completed", input, content: [{ type: "text", text: toolOutput(item) }], metadata: {} };
};

/** One Codex item as the parts of a phone assistant message. */
const partsOf = (item: V, at: number): WireItem[] => {
  if (item.type === "agentMessage") return item.text ? [{ type: "text", text: String(item.text) }] : [];
  if (item.type === "reasoning") {
    const text = [...(item.summary ?? []), ...(item.summary?.length ? [] : item.content ?? [])].join("\n");
    return text ? [{ type: "reasoning", text, time: { created: item.startedAtMs ?? at, ...(item.completedAtMs ? { completed: item.completedAtMs } : {}) } }] : [];
  }
  if (toolOf(item) === undefined) return [];
  return [{ type: "tool", id: item.id, name: toolOf(item)!.name, executed: false, state: toolState(item), time: { created: item.startedAtMs ?? at, ...(item.startedAtMs ? { ran: item.startedAtMs } : {}), ...(item.completedAtMs ? { completed: item.completedAtMs } : {}) } }];
};

/** One Codex thread, its turns with it, as 2.x transcript items, oldest first. */
const transcript = (thread: V): WireItem[] => (thread.turns ?? []).flatMap((turn: V): WireItem[] => {
  const at = ms(turn.startedAt ?? thread.createdAt);
  const user = (turn.items ?? []).find((item: V) => item.type === "userMessage");
  const content = (turn.items ?? []).flatMap((item: V) => partsOf(item, at));
  const done = turn.status !== "inProgress";
  const error = turnError(turn);
  return [
    ...(user === undefined ? [] : [{ id: user.clientId ?? user.id, type: "user", text: userText(user.content), time: { created: user.startedAtMs ?? at } }]),
    ...(content.length === 0 && !done ? [] : [{
      id: assistantOf(turn.id), type: "assistant", agent: "codex", model: { id: String(thread.model ?? ""), providerID: String(thread.modelProvider ?? ""), variant: "default" }, content,
      time: { created: at, ...(turn.completedAt ? { completed: ms(turn.completedAt) } : {}) }, ...(done ? { finish: "stop", rawFinish: "stop" } : {}), cost: 0, tokens: zero, ...(error === undefined ? {} : { error }),
    }]),
    ...(done ? [{ id: `idle_${turn.id}`, type: "idle", outcome: outcomeOf(turn.status), time: { created: ms(turn.completedAt ?? turn.startedAt) } }] : []),
  ];
});

interface Asked { readonly key: string; readonly rpcId: unknown; readonly method: string; readonly params: V; readonly link: StdioLink }
interface Live { readonly threadId: string; started: boolean; readonly release: () => void; readonly counts: Record<string, number>; readonly parts: Map<string, { readonly kind: string; readonly ordinal: number; text: string; overflow?: boolean; ended?: boolean }> }

export const createCodexDriver = (dataDirectory: string): PhoneDriver & { close(): Promise<void> } => {
  // Resume and started can carry the entire transcript. Only live events need this cache.
  const threads = new Map<string, { cwd?: string; model?: string; modelProvider?: string }>();
  const remember = (thread: V): void => {
    const before = threads.get(thread.id);
    threads.set(thread.id, {
      cwd: typeof thread.cwd === "string" ? thread.cwd : before?.cwd,
      model: typeof thread.model === "string" ? thread.model : before?.model,
      modelProvider: typeof thread.modelProvider === "string" ? thread.modelProvider : before?.modelProvider,
    });
  };
  const archived = new Set<string>();
  const loaded = new Set<string>();
  const turns = new Map<string, string>();
  const asked = new Map<string, Asked>();
  const live = new Map<string, Live>();
  const listeners = new Set<PhoneEmit>();
  let counter = 0;
  const directoryOf = (threadId: string): string => String(threads.get(threadId)?.cwd ?? homedir());
  const emit = (type: string, data: WireItem, threadId: string): void => { for (const listener of listeners) listener(type, data, directoryOf(threadId)); };

  const permissionOf = ({ key, method, params }: Asked): WireItem => {
    const command = method === "item/commandExecution/requestApproval" ? String(params.commandActions?.[0]?.command ?? params.command ?? "") : undefined;
    return {
      id: key, sessionID: wireOf(params.threadId), action: command !== undefined ? "shell" : method === "item/fileChange/requestApproval" ? "patch" : "permissions",
      resources: command !== undefined ? [command] : params.grantRoot ? [params.grantRoot] : [], save: [],
      metadata: { ...(command !== undefined ? { input: { command } } : {}), ...(params.reason ? { reason: params.reason } : {}) },
      ...(params.itemId ? { source: { type: "tool", messageID: assistantOf(params.turnId), id: params.itemId } } : {}),
    };
  };

  /** A Codex step: the phone's assistant message for this turn, started once something but the person's own words shows. */
  const step = (turnId: string, type: string, data: WireItem): void => {
    const known = live.get(turnId);
    if (known === undefined) return;
    if (!known.started) {
      known.started = true;
      const thread = threads.get(known.threadId);
      emit("session.step.started", { sessionID: wireOf(known.threadId), assistantMessageID: assistantOf(turnId), agent: "codex", model: { id: String(thread?.model ?? ""), providerID: String(thread?.modelProvider ?? ""), variant: "default" }, started: Date.now() }, known.threadId);
    }
    emit(type, { sessionID: wireOf(known.threadId), assistantMessageID: assistantOf(turnId), ...data }, known.threadId);
  };
  const itemStarted = (turnId: string, item: V): void => {
    const known = live.get(turnId);
    if (known === undefined) return;
    if (item.type === "userMessage") {
      if (known.parts.has(item.id)) return;
      known.parts.set(item.id, { kind: "user", ordinal: 0, text: "", ended: true });
      const inboxID = String(item.clientId ?? item.id);
      emit("session.inbox.enqueued", { sessionID: wireOf(known.threadId), inboxID, item: { type: "user", payload: { text: userText(item.content), files: [], agents: [], metadata: {} }, delivery: "steer" } }, known.threadId);
      emit("session.inbox.delivered", { sessionID: wireOf(known.threadId), inboxID }, known.threadId);
      return;
    }
    const kind = item.type === "agentMessage" ? "text" : item.type === "reasoning" ? "reasoning" : toolOf(item) === undefined ? undefined : "tool";
    if (kind === undefined || known.parts.has(item.id)) return;
    const ordinal = known.counts[kind] ?? 0;
    known.counts[kind] = ordinal + 1;
    known.parts.set(item.id, { kind, ordinal, text: "" });
    if (kind !== "tool") { step(turnId, `session.${kind}.started`, { ordinal }); return; }
    step(turnId, "session.tool.input.started", { id: item.id, name: toolOf(item)!.name });
    step(turnId, "session.tool.called", { id: item.id, input: toolOf(item)!.input, executed: false });
  };
  const itemDelta = (turnId: string, itemId: string, delta: string): void => {
    const part = live.get(turnId)?.parts.get(itemId);
    if (!part || part.ended) return;
    if (part.kind === "tool") {
      // The completed item supplies the full output. Retain only the live preview.
      part.text = structuredClone((part.text + delta).slice(-8192));
      step(turnId, "session.tool.progress", { id: itemId, metadata: { output: part.text } });
    } else {
      // A completed text item carries the authoritative text, even if a very long
      // stream outgrew the prefix used for filling in a missing final delta.
      if (part.text.length + delta.length > 6 * 1024 * 1024) part.overflow = true;
      if (!part.overflow) part.text += delta;
      step(turnId, `session.${part.kind}.delta`, { ordinal: part.ordinal, delta });
    }
  };
  const itemCompleted = (turnId: string, item: V): void => {
    itemStarted(turnId, item);
    const part = live.get(turnId)?.parts.get(item.id);
    if (!part || part.ended) return;
    part.ended = true;
    if (part.kind === "text") {
      const text = String(item.text ?? "");
      if (!part.overflow && text.length > part.text.length && text.startsWith(part.text)) step(turnId, "session.text.delta", { ordinal: part.ordinal, delta: text.slice(part.text.length) });
      step(turnId, "session.text.ended", { ordinal: part.ordinal, text });
    } else if (part.kind === "reasoning") step(turnId, "session.reasoning.ended", { ordinal: part.ordinal, text: [...(item.summary ?? []), ...(item.content ?? [])].join("\n") || part.text });
    else if (toolFailed(item)) step(turnId, "session.tool.failed", { id: item.id, error: toolErrorOf(item), metadata: {} });
    else step(turnId, "session.tool.success", { id: item.id, content: [{ type: "text", text: toolOutput(item) }], metadata: {}, executed: false });
    part.text = "";
  };
  const turnEnded = (threadId: string, turn: V): void => {
    const known = live.get(turn.id);
    const error = turnError(turn);
    if (known?.started) step(turn.id, error === undefined ? "session.step.ended" : "session.step.failed", error === undefined ? { finish: "stop", rawFinish: "stop", cost: 0, tokens: zero } : { error });
    live.delete(turn.id);
    known?.release();
    if (turns.get(threadId) !== turn.id) return;
    turns.delete(threadId);
    const sessionID = wireOf(threadId);
    if (turn.status === "completed") emit("session.execution.succeeded", { sessionID }, threadId);
    else if (turn.status === "interrupted") emit("session.execution.interrupted", { sessionID, reason: "user" }, threadId);
    else emit("session.execution.failed", { sessionID, error: error ?? { type: "unknown", message: "The turn failed." } }, threadId);
  };

  const heard = (record: JsonRecord, link: StdioLink): void => {
    const method = String(record.method ?? "");
    const params = (record.params ?? {}) as V;
    if (record.id !== undefined && method !== "") {
      // Codex asks the person: a command or a file change waits for the owner; any other ask Connect does not offer is declined.
      if (["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval"].includes(method)) {
        counter += 1;
        const ask: Asked = { key: `per_codex${Date.now().toString(36)}${counter}`, rpcId: record.id, method, params, link };
        asked.set(ask.key, ask);
        emit("permission.asked", permissionOf(ask), params.threadId);
      } else link.send({ jsonrpc: "2.0", id: record.id, error: { code: -32601, message: "Enclavis Connect does not answer this request from the phone." } });
      return;
    }
    if (method === "thread/started") { const thread = params.thread as V; const known = threads.has(thread.id); remember(thread); loaded.add(thread.id); if (!known) emit("session.created", { sessionID: wireOf(thread.id), projectID: "global", location: { directory: thread.cwd }, slug: "", version: "", ...(thread.name ? { title: thread.name } : {}), metadata: { harness: "codex", ...(thread.model ? { model: String(thread.model) } : {}) }, ...(thread.parentThreadId ? { parentID: wireOf(thread.parentThreadId) } : {}) }, thread.id); return; }
    if (method === "thread/name/updated") { if (typeof params.threadName === "string") emit("session.renamed", { sessionID: wireOf(params.threadId), title: params.threadName }, params.threadId); return; }
    if (method === "thread/archived") { archived.add(params.threadId); emit("session.archived", { sessionID: wireOf(params.threadId) }, params.threadId); return; }
    if (method === "thread/unarchived") { archived.delete(params.threadId); emit("session.unarchived", { sessionID: wireOf(params.threadId) }, params.threadId); return; }
    if (method === "turn/started") {
      const id = params.turn.id as string;
      if (live.has(id)) return;
      // Completion can precede the start RPC reply, even in the same pipe read.
      const turn: Live = { threadId: params.threadId, started: false, counts: {}, parts: new Map(), release: link.retain() };
      turns.set(turn.threadId, id);
      live.set(id, turn);
      emit("session.execution.started", { sessionID: wireOf(turn.threadId) }, turn.threadId);
      return;
    }
    if (method === "item/started") { itemStarted(params.turnId, params.item); return; }
    if (method === "item/completed") { itemCompleted(params.turnId, params.item); return; }
    if (["item/agentMessage/delta", "item/reasoning/summaryTextDelta", "item/reasoning/textDelta", "item/commandExecution/outputDelta"].includes(method)) { itemDelta(params.turnId, params.itemId, String(params.delta ?? "")); return; }
    if (method === "turn/completed") { turnEnded(params.threadId, params.turn); return; }
    if (method === "serverRequest/resolved") {
      const found = [...asked.values()].find((each) => each.link === link && each.rpcId === params.requestId);
      if (found !== undefined) { asked.delete(found.key); emit("permission.replied", { sessionID: wireOf(found.params.threadId), requestID: found.key }, found.params.threadId); }
    }
  };

  const serve = createStdioServe({
    file: join(dataDirectory, "phone-codex.json"),
    launch: async () => { const binary = onPath("codex", process.env.PATH ?? ""); return binary === undefined ? undefined : { binary, args: ["app-server"], cwd: homedir() }; },
    answers: (record) => record.method === undefined,
    ready: async (link) => {
      const answer = await link.ask({ jsonrpc: "2.0", method: "initialize", params: { clientInfo: { name: "enclavis_connect", title: "Enclavis Connect", version: "1.0.0" }, capabilities: { experimentalApi: false, requestAttestation: false } } }, AbortSignal.timeout(20_000));
      if (answer.error !== undefined) throw new Error("initialize");
      link.send({ jsonrpc: "2.0", method: "initialized" });
    },
    heard,
    ended: (link) => {
      loaded.clear();
      for (const [key, each] of asked) if (each.link === link) { asked.delete(key); emit("permission.replied", { sessionID: wireOf(each.params.threadId), requestID: key }, each.params.threadId); }
      for (const [id, turn] of live) turnEnded(turn.threadId, { id, status: "interrupted" });
    },
  });
  const swept = sweepLeftOver(dataDirectory, "phone-codex");

  /** One request to Connect's Codex app-server. */
  const call = async (method: string, params: V, signal: AbortSignal): Promise<any> => {
    await swept;
    signal.throwIfAborted();
    const held = await serve.hold();
    if (held === undefined) throw new PhoneRefusal(503, "agent_unavailable", "Connect could not start Codex on this Mac. Check that Codex is installed and up to date.");
    try {
      const answer = await held.link.ask({ jsonrpc: "2.0", method, params }, signal);
      if (answer.error !== undefined) throw /not found|no rollout|unknown thread/i.test(String(answer.error.message)) ? new PhoneRefusal(404, "phone_not_found", "That session is not on this Mac.") : new PhoneRefusal(502, "agent_unavailable", "Codex on this Mac did not answer.");
      return answer.result;
    } finally { held.release(); }
  };
  const listPage = async (archived: boolean, signal: AbortSignal, exec = false): Promise<V[]> => {
    const params = { limit: 200, sortKey: "updated_at", archived, modelProviders: [], ...(exec ? { sourceKinds: ["exec"] } : {}) };
    const { data } = await call("thread/list", params, signal) as { data: V[] };
    // Discard long previews and unrelated thread fields before waiting for the other pages.
    return structuredClone(data.map(({ id, parentThreadId, createdAt, updatedAt, name, preview, cwd, model, modelProvider, source }) => ({
      id, parentThreadId, createdAt, updatedAt, name: String(name || preview || "Codex session").slice(0, 200), cwd, model, modelProvider, source: source === "exec" ? source : undefined,
    })));
  };
  const currentPage = shareInventory(signal => listPage(false, signal));
  const archivedPage = shareInventory(signal => listPage(true, signal));
  const list = async (signal: AbortSignal, scope: "projects" | "sessions" | "authorize"): Promise<V[]> => {
    const page = async (archived: boolean): Promise<V[]> => {
      // Project folders authorize file access. An exec working directory alone must not grant it.
      if (scope === "authorize") return listPage(archived, signal);
      const interactive = (archived ? archivedPage : currentPage)(signal);
      if (scope === "projects") return interactive;
      // sourceKinds replaces Codex's interactive defaults, which include custom clients. Add only exec.
      const exec = listPage(archived, signal, true);
      // A server rejecting the extra filter must not hide interactive sessions.
      const [usual, extra] = await Promise.all([interactive, exec.catch(() => {
        signal.throwIfAborted();
        return [];
      })]);
      const byId = new Map(usual.map(thread => [thread.id, thread]));
      for (const thread of extra) if (thread.source === "exec" && !byId.has(thread.id)) byId.set(thread.id, thread);
      return [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 200);
    };
    const [open, closed] = await Promise.all([page(false), page(true)]);
    for (const thread of open) { archived.delete(thread.id); remember(thread); }
    for (const thread of closed) { archived.add(thread.id); remember(thread); }
    return [...open, ...closed];
  };
  const sessionInfo = (thread: V): WireItem => ({
    id: wireOf(thread.id), ...(thread.parentThreadId ? { parentID: wireOf(thread.parentThreadId) } : {}), projectID: "global", cost: 0, tokens: zero,
    time: { created: ms(thread.createdAt), updated: ms(thread.updatedAt), ...(archived.has(thread.id) ? { archived: ms(thread.updatedAt) } : {}) },
    title: String(thread.name || thread.preview || "Codex session").slice(0, 200), metadata: { harness: "codex", ...(thread.model ? { model: String(thread.model) } : {}) }, location: { directory: String(thread.cwd ?? homedir()) },
  });
  const native = (wireId: string): string => {
    if (!wireId.startsWith(prefix)) throw new PhoneRefusal(404, "phone_not_found", "That session is not on this Mac.");
    return wireId.slice(prefix.length);
  };
  /** Loads a thread into Connect's app-server, so a turn can start on it. */
  const open = async (threadId: string, signal: AbortSignal): Promise<void> => {
    if (loaded.has(threadId)) return;
    const { thread } = await call("thread/resume", { threadId }, signal) as { thread: V };
    remember(thread);
    loaded.add(threadId);
  };
  const busy = async (threadId: string, signal: AbortSignal): Promise<boolean> => {
    if (turns.has(threadId)) return true;
    const { thread } = await call("thread/read", { threadId, includeTurns: false }, signal) as { thread: V };
    return thread.status?.type === "active";
  };

  return {
    harness: "codex",
    owns: (id) => id.startsWith(prefix),
    projects: async (signal, purpose) => {
      const folders = new Map<string, number>();
      for (const thread of await list(signal, purpose === "display" ? "projects" : "authorize")) if (thread.source !== "exec" && thread.cwd && thread.cwd !== "/" && !thread.parentThreadId) folders.set(thread.cwd, Math.max(folders.get(thread.cwd) ?? 0, ms(thread.updatedAt)));
      return [...folders].map(([folder, updated]) => ({ id: `codex_${Buffer.from(folder).toString("base64url").slice(-24)}`, canonical: folder, time: { created: updated, updated, active: updated }, sandboxes: [] }));
    },
    sessions: async (signal) => (await list(signal, "sessions")).map(sessionInfo),
    active: async () => [...turns.keys()].map(wireOf),
    session: async (wireId, signal) => {
      const { thread } = await call("thread/read", { threadId: native(wireId), includeTurns: false }, signal) as { thread: V };
      remember(thread);
      return sessionInfo(thread);
    },
    messages: async (wireId, signal) => {
      const { thread } = await call("thread/read", { threadId: native(wireId), includeTurns: true }, signal) as { thread: V };
      remember(thread);
      return transcript(thread).reverse();
    },
    create: refused("Start a Codex session in Codex on your Mac."),
    prompt: async (wireId, messageId, text, _choice, files, signal) => {
      const threadId = native(wireId);
      await open(threadId, signal);
      const input = [{ type: "text", text, text_elements: [] }, ...files.map((file) => ({ type: "mention", name: file.name, path: file.path }))];
      const running = turns.get(threadId);
      if (running !== undefined) { await call("turn/steer", { threadId, clientUserMessageId: messageId, input, expectedTurnId: running }, signal); return; }
      await call("turn/start", { threadId, clientUserMessageId: messageId, input }, signal);
    },
    update: async (wireId, change, signal) => {
      const threadId = native(wireId);
      if (change.title !== undefined) await call("thread/name/set", { threadId, name: change.title }, signal);
      if (change.archived === true) await call("thread/archive", { threadId }, signal);
      if (change.archived === false) await call("thread/unarchive", { threadId }, signal);
    },
    interrupt: async (wireId, signal) => {
      const threadId = native(wireId);
      let turnId = turns.get(threadId);
      if (turnId === undefined) {
        const { thread } = await call("thread/read", { threadId, includeTurns: true }, signal) as { thread: V };
        turnId = [...(thread.turns as V[] ?? [])].reverse().find((turn) => turn.status === "inProgress")?.id;
      }
      if (turnId !== undefined) await call("turn/interrupt", { threadId, turnId }, signal);
    },
    busy: async (wireId, signal) => busy(native(wireId), signal),
    revert: refused("Go back in a Codex session in Codex on your Mac."),
    diff: async () => [],
    permissions: async () => [...asked.values()].map((each) => ({ directory: directoryOf(each.params.threadId), item: permissionOf(each) })),
    reply: async (wireId, requestId, decision) => {
      const found = asked.get(requestId);
      if (found === undefined || wireOf(found.params.threadId) !== wireId) throw new PhoneRefusal(404, "phone_not_found", "That request was already answered.");
      asked.delete(requestId);
      const result = found.method === "item/permissions/requestApproval"
        ? { permissions: decision === "reject" ? {} : { ...(found.params.permissions?.network ? { network: found.params.permissions.network } : {}), ...(found.params.permissions?.fileSystem ? { fileSystem: found.params.permissions.fileSystem } : {}) }, scope: decision === "always" ? "session" : "turn" }
        : { decision: decision === "reject" ? "decline" : decision === "always" ? "acceptForSession" : "accept" };
      found.link.send({ jsonrpc: "2.0", id: found.rpcId, result });
      emit("permission.replied", { sessionID: wireId, requestID: requestId }, found.params.threadId);
    },
    forms: async () => [],
    answer: refused("Answer this in Codex on your Mac."),
    catalog: async () => ({ models: [], model: null, providers: [], agents: [] }),
    events: async (emitTo, signal) => {
      await swept;
      signal.throwIfAborted();
      // A phone that listens keeps the app-server, so a turn the phone starts streams to it.
      const held = await serve.hold();
      if (held === undefined) throw new Error("unavailable");
      listeners.add(emitTo);
      try { await new Promise<void>((resolve) => { if (signal.aborted) resolve(); else signal.addEventListener("abort", () => resolve(), { once: true }); }); }
      finally { listeners.delete(emitTo); held.release(); }
    },
    close: () => serve.stop(),
  } as PhoneDriver & { close(): Promise<void> };
};
