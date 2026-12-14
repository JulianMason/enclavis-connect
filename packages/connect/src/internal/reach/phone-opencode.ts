/*
 * The phone wire's OpenCode driver: Connect's own OpenCode server. A 1.x server is read and driven
 * here in OpenCode's 2.x shapes; a 2.x server goes to phone-opencode2.ts. A session's wire id carries the harness (ses.opencode.<id>); a session the phone made
 * keeps the id the phone gave it, stored in the session's metadata. Provider settings and keys never
 * leave this file. See docs/design/phone-remote.md.
 */
import { stat } from "node:fs/promises";
import { request, type IncomingMessage } from "node:http";
import type { OpenCodeAsk } from "../agents/harness-tool-gate.js";
import type { OpenCodeServe } from "../agents/opencode-serve.js";
import { sendOutbound, type OutboundRequest } from "../upstream/http-request.js";
import { createOpenCode2Driver, openCodeEvents } from "./phone-opencode2.js";
import { historyBytes, PhoneRefusal, readFolders, shareInventory, type PhoneDriver, type PhoneEmit, type PhoneFile, type WireItem } from "./phone-wire.js";

type V1 = Record<string, any>;
const prefix = "ses.opencode.";
const zero = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
const toolNames: Record<string, string> = { bash: "shell", task: "subagent", apply_patch: "patch" };
const toolName = (name: unknown): string => toolNames[String(name)] ?? String(name);
const toolInput = (input: unknown): WireItem => {
  const given = typeof input === "object" && input !== null ? input as V1 : {};
  const { filePath, ...rest } = given;
  return filePath === undefined ? rest : { path: filePath, ...rest };
};
const toolError = (message: unknown, metadata: V1 | undefined) => ({ type: metadata?.interrupted === true || /abort/i.test(String(message)) ? "aborted" : /reject/i.test(String(message)) ? "rejected" : "unknown", message: String(message ?? "The tool failed.") });
const stepError = (error: V1) => {
  if (error.name === "MessageAbortedError") return { type: "aborted", message: "Step interrupted" };
  // This is after admission. The model request includes the session, unlike the phone POST.
  if (error.data?.statusCode === 413) return { type: "unknown", message: "The model request was too large (413). Compact the session on your Mac or start a new one." };
  return { type: "unknown", message: String(error.data?.message ?? error.name ?? "The step failed.") };
};
const textOf = (parts: readonly V1[]): string => parts.filter((part) => part.type === "text" && part.synthetic !== true).map((part) => String(part.text ?? "")).join("\n");

/** A v1 tool part's state as a 2.x tool state. */
const toolState = (state: V1): WireItem => {
  const input = toolInput(state.input);
  if (state.status === "pending") return { status: "streaming", input: JSON.stringify(state.input ?? {}) };
  if (state.status === "running") return { status: "running", input, metadata: state.metadata ?? {} };
  if (state.status === "completed") return { status: "completed", input, content: [{ type: "text", text: String(state.output ?? "") }], metadata: state.metadata ?? {} };
  return { status: "error", input, error: toolError(state.error, state.metadata), metadata: state.metadata ?? {} };
};

/** One v1 message, its parts with it, as 2.x transcript items. */
const transcriptItem = (info: V1, parts: readonly V1[]): WireItem => {
  if (info.role === "user") return { id: info.id, type: "user", text: textOf(parts), time: { created: info.time.created } };
  const content = parts.flatMap((part): WireItem[] => {
    if (part.type === "text" && part.synthetic !== true) return [{ type: "text", text: String(part.text ?? "") }];
    if (part.type === "reasoning") return [{ type: "reasoning", text: String(part.text ?? ""), time: { created: part.time?.start ?? info.time.created, ...(part.time?.end === undefined ? {} : { completed: part.time.end }) } }];
    if (part.type !== "tool") return [];
    const times = part.state?.time ?? {};
    return [{ type: "tool", id: part.callID, name: toolName(part.tool), executed: false, state: toolState(part.state ?? {}), time: { created: times.start ?? info.time.created, ...(times.start === undefined ? {} : { ran: times.start }), ...(times.end === undefined ? {} : { completed: times.end }) } }];
  });
  const finish = [...parts].reverse().find((part) => part.type === "step-finish");
  return {
    id: info.id, type: "assistant", agent: info.agent ?? info.mode ?? "build", model: { id: info.modelID, providerID: info.providerID, variant: info.variant ?? "default" }, content,
    time: { created: info.time.created, ...(info.time.completed === undefined ? {} : { completed: info.time.completed }) },
    ...(finish === undefined ? {} : { finish: finish.reason, rawFinish: finish.reason }), cost: info.cost ?? 0, tokens: info.tokens ?? zero,
    ...(info.error === undefined ? {} : { error: stepError(info.error) }),
  };
};

/** A v1 question as a 2.x form: one field for each question. */
const formOf = (question: V1, sessionID: string): WireItem => ({
  id: question.id, sessionID, title: String(question.questions?.[0]?.header ?? "A question"),
  fields: (question.questions ?? []).map((asked: V1, index: number) => ({
    key: `q${index}`, title: asked.header, description: asked.question, type: asked.multiple === true ? "multiselect" : "string", required: true,
    options: (asked.options ?? []).map((option: V1) => ({ value: option.label, label: option.label, ...(option.description ? { description: option.description } : {}) })),
    custom: asked.custom !== false,
  })),
});

/** The owner's trust setting for OpenCode's own prompts: whether it answers one, and the ledger note once it has. */
export interface OpenCodeSetting { allows(ask: OpenCodeAsk): boolean; answered(ask: OpenCodeAsk): void }

const createOpenCode1Driver = (serve: OpenCodeServe, setting?: OpenCodeSetting): PhoneDriver => {
  const phoneIds = new Map<string, string>();
  const wireIds = new Map<string, string>();
  const folders = new Map<string, string>();
  let currentInputs: Map<string, WireItem> | undefined;
  /** The sessions last seen archived, so a change shows on the phone as it happens. */
  const archived = new Set<string>();
  const wireOf = (native: string): string => wireIds.get(native) ?? `${prefix}${native}`;

  /** One call to Connect's OpenCode, in a project folder when named. */
  const call = async (path: string, signal: AbortSignal, directory?: string, method: OutboundRequest["method"] = "GET", body?: unknown, maximumBytes = 64 * 1024 * 1024): Promise<any> => {
    signal.throwIfAborted();
    const held = await serve.hold();
    if (held === undefined) throw new PhoneRefusal(503, "agent_unavailable", "Connect could not start OpenCode on this Mac. Check that OpenCode is installed and up to date.");
    try {
      signal.throwIfAborted();
      const query = directory === undefined ? "" : `${path.includes("?") ? "&" : "?"}${new URLSearchParams({ directory })}`;
      // The core client, not fetch: the packaged daemon runs --jitless, where fetch has no WebAssembly to parse with.
      const response = await sendOutbound({ url: `${held.server.origin}${path}${query}`, method, headers: { authorization: held.server.authorization, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), timeoutMs: 120_000, maximumBytes, stop: signal, proxy: "direct", quiet: true });
      if (response.status === 404) throw new PhoneRefusal(404, "phone_not_found", "That is no longer on this Mac.");
      if (response.status === 413) throw new PhoneRefusal(502, "agent_request_too_large", "OpenCode on your Mac refused an oversized request (413).");
      if (response.status < 200 || response.status > 299) throw new PhoneRefusal(502, "agent_unavailable", "OpenCode on this Mac did not answer.");
      return response.body === "" ? undefined : JSON.parse(response.body);
    } finally { held.release(); }
  };

  const projects = async (signal: AbortSignal): Promise<V1[]> => ((await call("/project", signal)) as V1[]).filter((project) => typeof project.worktree === "string" && project.worktree !== "/");
  const displayProjects = shareInventory(projects);
  const learn = (session: V1): void => {
    folders.set(session.id, session.directory);
    const phoneId = session.metadata?.phoneID;
    if (typeof phoneId === "string") { phoneIds.set(phoneId, session.id); wireIds.set(session.id, phoneId); }
  };
  const sessionInfo = (session: V1): WireItem => ({
    id: wireOf(session.id), ...(session.parentID ? { parentID: wireOf(session.parentID) } : {}), projectID: session.projectID,
    ...(session.agent ? { agent: session.agent } : {}), ...(session.model ? { model: session.model } : {}), cost: session.cost ?? 0, tokens: session.tokens ?? zero,
    time: { created: session.time.created, updated: session.time.updated, ...(session.time.archived ? { archived: session.time.archived } : {}) },
    ...(session.title ? { title: session.title } : {}), metadata: { ...session.metadata, harness: "opencode" }, location: { directory: session.directory },
  });
  // Every session in every folder, a folder outside git included. An OpenCode without that list gives each project's.
  // ponytail: the newest 1000, page with its cursor when that falls short.
  const everySession = async (signal: AbortSignal): Promise<V1[]> => {
    try { return (await call("/experimental/session?limit=1000&archived=true", signal)) as V1[]; }
    catch (error) { if (!(error instanceof PhoneRefusal && error.status === 404)) throw error; }
    return (await readFolders((await displayProjects(signal)).map((project) => project.worktree), signal, (directory) => call("/session", signal, directory, "GET", undefined, 16 * 1024 * 1024) as Promise<V1[]>)).flat();
  };
  const listed = shareInventory(async (signal): Promise<V1[]> => (await everySession(signal)).map((session) => {
    learn(session);
    if (session.time?.archived) archived.add(session.id); else archived.delete(session.id);
    return session;
  }));
  /** Each project folder, and each folder outside git that holds a session: where OpenCode answers status, permissions and forms. */
  const everyFolder = async (signal: AbortSignal): Promise<string[]> => {
    const [found, sessions] = await Promise.all([displayProjects(signal), listed(signal)]);
    return [...new Set([...found.map((project) => String(project.worktree)), ...sessions.filter((session) => session.projectID === "global").map((session) => String(session.directory))])];
  };

  /** The OpenCode id and folder of a wire session id, or a 404 when this Mac has no such session. */
  const native = async (wireId: string, signal: AbortSignal): Promise<{ readonly id: string; readonly directory: string }> => {
    let id = wireId.startsWith(prefix) ? wireId.slice(prefix.length) : phoneIds.get(wireId);
    if (id === undefined || !folders.has(id)) { await listed(signal); id = wireId.startsWith(prefix) ? wireId.slice(prefix.length) : phoneIds.get(wireId); }
    const directory = id === undefined ? undefined : folders.get(id);
    if (id === undefined || directory === undefined) throw new PhoneRefusal(404, "phone_not_found", "That session is not on this Mac.");
    return { id, directory };
  };
  const perFolder = async (path: string, signal: AbortSignal, session?: string): Promise<{ readonly directory: string; readonly item: V1 }[]> => (await readFolders(session === undefined ? await everyFolder(signal) : [(await native(session, signal)).directory], signal, async (directory) => ((await call(path, signal, directory, "GET", undefined, 16 * 1024 * 1024)) as V1[] ?? []).map((item) => ({ directory, item })))).flat();
  /** OpenCode asks each time for a folder outside the project, so the phone offers no Allow always there. */
  const outside = (request: V1): boolean => request.permission === "external_directory";
  const permissionOf = (request: V1): WireItem => ({
    id: request.id, sessionID: wireOf(request.sessionID), action: toolName(request.permission), resources: request.patterns ?? [], save: outside(request) ? [] : request.always ?? [],
    metadata: { ...request.metadata, ...(request.tool?.callID && currentInputs?.has(request.tool.callID) ? { input: currentInputs.get(request.tool.callID)! } : {}) },
    ...(request.tool ? { source: { type: "tool", messageID: request.tool.messageID, id: request.tool.callID } } : {}),
  });

  /** The call behind one of OpenCode's prompts, read from its message: the tool and what it was given. */
  const askOf = async (request: V1, directory: string | undefined, signal: AbortSignal): Promise<OpenCodeAsk | undefined> => {
    const callId = request.tool?.callID; const messageId = request.tool?.messageID;
    if (typeof callId !== "string" || typeof messageId !== "string") return undefined;
    const message = (await call(`/session/${request.sessionID}/message/${messageId}`, signal, directory, "GET", undefined, historyBytes)) as { parts?: V1[] } | undefined;
    const part = message?.parts?.find((each) => each.type === "tool" && each.callID === callId);
    if (part === undefined) return undefined;
    return { permission: String(request.permission), session: String(request.sessionID), folder: directory ?? "", tool: String(part.tool), input: part.state?.input ?? {}, callId };
  };
  /** Each prompt's answer by the owner's setting, asked once however many phones look. */
  const settled = new Map<string, Promise<boolean>>();
  /** Answers once a prompt the owner's setting allows, so it never reaches the phone. False sends it to the person. */
  const bySetting = (request: V1, given: string): Promise<boolean> => {
    const directory = given || folders.get(request.sessionID);
    if (setting === undefined || typeof request.id !== "string") return Promise.resolve(false);
    const known = settled.get(request.id);
    if (known !== undefined) return known;
    const answering = (async () => {
      const signal = AbortSignal.timeout(30_000);
      const ask = await askOf(request, directory, signal);
      if (ask === undefined || !setting.allows(ask)) return false;
      await call(`/permission/${request.id}/reply`, signal, directory, "POST", { reply: "once" });
      setting.answered(ask);
      return true;
    })().catch(() => false);
    settled.set(request.id, answering);
    if (settled.size > 500) settled.delete(settled.keys().next().value!);
    return answering;
  };

  /** Follows OpenCode's event stream, sending each event on in 2.x shape, until the signal stops it. */
  const follow = async (emit: PhoneEmit, signal: AbortSignal): Promise<void> => {
    signal.throwIfAborted();
    const held = await serve.hold();
    if (held === undefined) throw new Error("unavailable");
    // A disconnected stream can miss tool completion. Its cleanup must not clear a newer stream.
    const inputs = new Map<string, WireItem>();
    const assistants = new Map<string, { readonly session: string; readonly directory: string; ended: boolean; readonly counts: Record<string, number>; readonly parts: Map<string, { kind: string; ordinal: number; text: string; ended: boolean; status: string }> }>();
    const users = new Map<string, { session: string; delivered: boolean }>();
    const busy = new Set<string>();
    const aborted = new Set<string>();
    const failed = new Map<string, WireItem>();
    const titles = new Map<string, string>();
    const step = (message: string, type: string, data: WireItem): void => {
      const known = assistants.get(message);
      if (known !== undefined) emit(type, { sessionID: wireOf(known.session), assistantMessageID: message, ...data }, known.directory);
    };
    const part = (directory: string, value: V1): void => {
      const user = users.get(value.messageID);
      if (user) {
        if (value.type !== "text" || value.synthetic === true || user.delivered) return;
        user.delivered = true;
        const sessionID = wireOf(value.sessionID);
        emit("session.inbox.enqueued", { sessionID, inboxID: value.messageID, item: { type: "user", payload: { text: String(value.text ?? ""), files: [], agents: [], metadata: {} }, delivery: "steer" } }, directory);
        emit("session.inbox.delivered", { sessionID, inboxID: value.messageID }, directory);
        return;
      }
      const message = assistants.get(value.messageID);
      if (message === undefined) return;
      if (value.type === "step-finish") { step(value.messageID, "session.step.ended", { finish: value.reason, rawFinish: value.reason, cost: value.cost ?? 0, tokens: value.tokens ?? zero }); message.ended = true; return; }
      if (value.type === "text" || value.type === "reasoning") {
        if (value.synthetic === true) return;
        let known = message.parts.get(value.id);
        if (known === undefined) {
          known = { kind: value.type, ordinal: message.counts[value.type] ?? 0, text: "", ended: false, status: "" };
          message.counts[value.type] = known.ordinal + 1;
          message.parts.set(value.id, known);
          step(value.messageID, `session.${value.type}.started`, { ordinal: known.ordinal });
        }
        if (known.ended) return;
        const text = String(value.text ?? "");
        if (text.length > known.text.length && text.startsWith(known.text)) { step(value.messageID, `session.${value.type}.delta`, { ordinal: known.ordinal, delta: text.slice(known.text.length) }); known.text = text; }
        if (value.time?.end !== undefined) { known.ended = true; known.text = ""; step(value.messageID, `session.${value.type}.ended`, { ordinal: known.ordinal, text }); }
        return;
      }
      if (value.type !== "tool") return;
      const id = value.callID as string;
      const state = value.state ?? {};
      let known = message.parts.get(id);
      if (known === undefined) { known = { kind: "tool", ordinal: 0, text: "", ended: false, status: "pending" }; message.parts.set(id, known); step(value.messageID, "session.tool.input.started", { id, name: toolName(value.tool) }); }
      const called = (): void => {
        if (known!.status !== "pending") return;
        known!.status = "running";
        const input = toolInput(state.input);
        inputs.set(id, input);
        step(value.messageID, "session.tool.called", { id, input, executed: false });
      };
      if (state.status === "running") { if (known.status === "pending") called(); else step(value.messageID, "session.tool.progress", { id, metadata: state.metadata ?? {} }); return; }
      if (known.ended) return;
      if (state.status === "completed") { called(); known.ended = true; step(value.messageID, "session.tool.success", { id, content: [{ type: "text", text: String(state.output ?? "") }], metadata: state.metadata ?? {}, executed: false }); }
      if (state.status === "error") { known.ended = true; step(value.messageID, "session.tool.failed", { id, error: toolError(state.error, state.metadata), metadata: state.metadata ?? {} }); }
      if (known.ended) inputs.delete(id);
    };
    const settle = (session: string, directory: string): void => {
      for (const [id, user] of users) if (user.session === session) users.delete(id);
      for (const [id, message] of assistants) if (message.session === session) {
        for (const key of message.parts.keys()) inputs.delete(key);
        assistants.delete(id);
      }
      if (!busy.delete(session)) return;
      const sessionID = wireOf(session);
      if (aborted.delete(session)) emit("session.execution.interrupted", { sessionID, reason: "user" }, directory);
      else if (failed.has(session)) emit("session.execution.failed", { sessionID, error: failed.get(session)! }, directory);
      else emit("session.execution.succeeded", { sessionID }, directory);
      failed.delete(session);
    };
    const handle = (directory: string, type: string, properties: V1): void => {
      if (type === "message.updated") {
        const info = properties.info as V1;
        if (info.role === "user") { if (!users.has(info.id)) users.set(info.id, { session: info.sessionID, delivered: false }); return; }
        let message = assistants.get(info.id);
        if (message === undefined) {
          message = { session: info.sessionID, directory, ended: false, counts: {}, parts: new Map() };
          assistants.set(info.id, message);
          emit("session.step.started", { sessionID: wireOf(info.sessionID), assistantMessageID: info.id, agent: info.agent ?? info.mode ?? "build", model: { id: info.modelID, providerID: info.providerID, variant: info.variant ?? "default" }, started: info.time.created }, directory);
        }
        if (info.error !== undefined && !message.ended) {
          message.ended = true;
          if (info.error.name === "MessageAbortedError") aborted.add(info.sessionID); else failed.set(info.sessionID, stepError(info.error));
          step(info.id, "session.step.failed", { error: stepError(info.error) });
        }
        return;
      }
      if (type === "message.part.updated") { part(directory, properties.part as V1); return; }
      if (type === "message.part.delta") {
        if (properties.field !== "text") return;
        const known = assistants.get(properties.messageID)?.parts.get(properties.partID);
        if (known === undefined || known.kind === "tool" || known.ended) return;
        const delta = String(properties.delta ?? "");
        if (known.text.length + delta.length > 12 * 1024 * 1024) throw new Error("OpenCode text too large");
        known.text += delta;
        step(properties.messageID, `session.${known.kind}.delta`, { ordinal: known.ordinal, delta: String(properties.delta ?? "") });
        return;
      }
      if (type === "session.status") {
        if (properties.status?.type === "idle") { settle(properties.sessionID, directory); return; }
        if (!busy.has(properties.sessionID)) { busy.add(properties.sessionID); emit("session.execution.started", { sessionID: wireOf(properties.sessionID) }, directory); }
        return;
      }
      if (type === "session.idle") { settle(properties.sessionID, directory); return; }
      if (type === "session.error" && properties.sessionID !== undefined) { if (properties.error?.name === "MessageAbortedError") aborted.add(properties.sessionID); else if (properties.error !== undefined) failed.set(properties.sessionID, stepError(properties.error)); return; }
      if (type === "session.created" || type === "session.updated") {
        const info = properties.info as V1;
        learn(info);
        if (type === "session.created") { titles.set(info.id, info.title ?? ""); emit("session.created", { sessionID: wireOf(info.id), projectID: info.projectID, location: { directory: info.directory }, slug: info.slug ?? "", version: info.version ?? "", ...(info.title ? { title: info.title } : {}), metadata: { ...info.metadata, harness: "opencode" }, ...(info.parentID ? { parentID: wireOf(info.parentID) } : {}) }, directory); return; }
        if (titles.get(info.id) !== info.title && typeof info.title === "string") { titles.set(info.id, info.title); emit("session.renamed", { sessionID: wireOf(info.id), title: info.title }, directory); }
        if (info.time?.archived && !archived.has(info.id)) { archived.add(info.id); emit("session.archived", { sessionID: wireOf(info.id) }, directory); }
        if (!info.time?.archived && archived.delete(info.id)) emit("session.unarchived", { sessionID: wireOf(info.id) }, directory);
        return;
      }
      if (type === "session.deleted") { emit("session.deleted", { sessionID: wireOf((properties.info as V1)?.id ?? properties.sessionID) }, directory); return; }
      if (type === "permission.asked") { void bySetting(properties, directory).then((answered) => { if (!answered && !signal.aborted) emit("permission.asked", permissionOf(properties), directory); }); return; }
      if (type === "permission.replied") { emit("permission.replied", { sessionID: wireOf(properties.sessionID), requestID: properties.requestID }, directory); return; }
      if (type === "question.asked") { emit("form.created", { form: formOf(properties, wireOf(properties.sessionID)) }, directory); return; }
      if (type === "question.replied") { emit("form.replied", { id: properties.requestID, sessionID: wireOf(properties.sessionID), answer: {} }, directory); return; }
      if (type === "question.rejected") emit("form.cancelled", { id: properties.requestID, sessionID: wireOf(properties.sessionID) }, directory);
    };
    try {
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const asked = request(`${held.server.origin}/global/event`, { agent: false, signal, headers: { authorization: held.server.authorization, accept: "text/event-stream" } }, resolve);
        asked.on("error", reject);
        asked.end();
      });
      signal.throwIfAborted();
      currentInputs = inputs;
      for await (const event of openCodeEvents(response)) {
        if (signal.aborted) break;
        const payload = event.payload as V1 | undefined;
        if (!payload || typeof payload.type !== "string" || payload.type === "sync") continue;
        handle(typeof event.directory === "string" ? event.directory : "", payload.type, payload.properties ?? {});
      }
    } finally {
      if (currentInputs === inputs) currentInputs = undefined;
      inputs.clear();
      held.release();
    }
  };

  return {
    harness: "opencode",
    owns: (id) => id.startsWith(prefix) || phoneIds.has(id),
    promptSession: async (wireId, signal) => {
      const { id } = await native(wireId, signal);
      return { canonical: `${prefix}${id}`, alias: wireIds.get(id) };
    },
    projects: async (signal, purpose) => (await (purpose === "display" ? displayProjects : projects)(signal)).map((project) => ({ id: project.id, canonical: project.worktree, time: { created: project.time.created, updated: project.time.updated, active: project.time.updated }, sandboxes: [] })),
    sessions: async (signal) => (await listed(signal)).map(sessionInfo),
    active: async (signal) => (await readFolders(await everyFolder(signal), signal, (directory) => call("/session/status", signal, directory, "GET", undefined, 16 * 1024 * 1024) as Promise<V1>)).flatMap((statuses) => Object.entries(statuses ?? {}).filter(([, status]) => (status as V1).type !== "idle").map(([id]) => wireOf(id))),
    messages: async (wireId, signal) => {
      const { id, directory } = await native(wireId, signal);
      const listedMessages = (await call(`/session/${id}/message`, signal, directory)) as { info: V1; parts: V1[] }[];
      const session = (await call(`/session/${id}`, signal, directory)) as V1;
      const status = ((await call("/session/status", signal, directory)) as V1)[id];
      const boundary = session.revert?.messageID as string | undefined;
      const cut = boundary === undefined ? -1 : listedMessages.findIndex((message) => message.info.id === boundary);
      const kept = cut === -1 ? listedMessages : listedMessages.slice(0, cut);
      const items: WireItem[] = [];
      kept.forEach((message, index) => {
        items.push(transcriptItem(message.info, message.parts));
        const next = kept[index + 1];
        const last = next === undefined;
        if (message.info.role !== "assistant" || (!last && next.info.role === "assistant") || (last && status !== undefined && status.type !== "idle")) return;
        const error = message.info.error as V1 | undefined;
        items.push({ id: `${String(message.info.id).slice(0, 16)}zzzzzz${String(message.info.id).slice(16, 24)}`, type: "idle", outcome: error === undefined ? "succeeded" : error.name === "MessageAbortedError" ? "interrupted" : "failed", time: { created: message.info.time.completed ?? message.info.time.created } });
      });
      return items.reverse();
    },
    session: async (wireId, signal) => { const { id, directory } = await native(wireId, signal); const session = (await call(`/session/${id}`, signal, directory)) as V1; learn(session); return sessionInfo(session); },
    create: async (wireId, directory, choice, signal) => {
      const session = (await call("/session", signal, directory, "POST", { metadata: { phoneID: wireId }, ...(choice.agent === undefined ? {} : { agent: choice.agent }), ...(choice.model === undefined ? {} : { model: { id: choice.model.id, providerID: choice.model.providerID } }) })) as V1;
      learn({ ...session, metadata: { ...session.metadata, phoneID: wireId } });
      return sessionInfo({ ...session, metadata: { ...session.metadata, phoneID: wireId } });
    },
    prompt: async (wireId, messageId, text, choice, files, signal) => {
      const { id, directory } = await native(wireId, signal);
      // OpenCode reads a mentioned file or lists a mentioned folder into the prompt itself, so it needs to know which.
      const mentioned = await Promise.all(files.map(async (file: PhoneFile) => ({ type: "file", mime: file.mime ?? ((await stat(file.path!).catch(() => undefined))?.isDirectory() === true ? "application/x-directory" : "text/plain"), url: file.url, filename: file.name })));
      await call(`/session/${id}/prompt_async`, signal, directory, "POST", { messageID: messageId, parts: [{ type: "text", text }, ...mentioned], ...(choice.agent === undefined ? {} : { agent: choice.agent }), ...(choice.model === undefined ? {} : { model: { providerID: choice.model.providerID, modelID: choice.model.id } }) });
    },
    update: async (wireId, change, signal) => {
      const { id, directory } = await native(wireId, signal);
      // OpenCode 1.x cannot clear an archive time, so a restore sets it to zero: not archived here, still out of OpenCode's own recent list.
      await call(`/session/${id}`, signal, directory, "PATCH", { ...(change.title === undefined ? {} : { title: change.title }), ...(change.archived === undefined ? {} : { time: { archived: change.archived ? Date.now() : 0 } }) });
    },
    find: async (directory, query, type, limit, signal) => ((await call(`/find/file?${new URLSearchParams({ query, dirs: type === "file" ? "false" : "true", limit: String(limit) })}`, signal, directory)) as string[] ?? [])
      .filter((path) => path !== "/" && path !== "")
      .map((path) => path.endsWith("/") ? { path: path.slice(0, -1), type: "directory" } : { path, type: "file" }),
    interrupt: async (wireId, signal) => { const { id, directory } = await native(wireId, signal); await call(`/session/${id}/abort`, signal, directory, "POST"); },
    busy: async (wireId, signal) => { const { id, directory } = await native(wireId, signal); const status = ((await call("/session/status", signal, directory)) as V1)[id]; return status !== undefined && status.type !== "idle"; },
    revert: async (wireId, messageId, signal) => {
      const { id, directory } = await native(wireId, signal);
      if (messageId === undefined) await call(`/session/${id}/unrevert`, signal, directory, "POST");
      else await call(`/session/${id}/revert`, signal, directory, "POST", { messageID: messageId });
    },
    diff: async (wireId, signal) => { const { id, directory } = await native(wireId, signal); return ((await call(`/session/${id}/diff`, signal, directory)) as V1[] ?? []).map(({ file, patch, additions, deletions, status }) => ({ file, patch, additions, deletions, status })); },
    permissions: async (signal, session) => (await Promise.all((await perFolder("/permission", signal, session)).map(async ({ directory, item }) => await bySetting(item, directory) ? [] : [{ directory, item: permissionOf(item) }]))).flat(),
    reply: async (wireId, requestId, decision, message, signal) => {
      const { directory } = await native(wireId, signal);
      if (decision === "always" && ((await call("/permission", signal, directory)) as V1[] ?? []).some((request) => request.id === requestId && outside(request))) throw new PhoneRefusal(409, "phone_not_allowed", "A folder outside the project is asked each time. Answer with Allow once or Deny.");
      await call(`/permission/${requestId}/reply`, signal, directory, "POST", { reply: decision, ...(message === undefined ? {} : { message }) });
    },
    forms: async (signal, session) => (await perFolder("/question", signal, session)).map(({ directory, item }) => ({ directory, item: formOf(item, wireOf(item.sessionID)) })),
    answer: async (wireId, formId, answer, signal) => {
      const { directory } = await native(wireId, signal);
      if (answer === undefined) { await call(`/question/${formId}/reject`, signal, directory, "POST"); return; }
      const keys = Object.keys(answer).filter((key) => /^q\d+$/.test(key)).sort((left, right) => Number(left.slice(1)) - Number(right.slice(1)));
      await call(`/question/${formId}/reply`, signal, directory, "POST", { answers: keys.map((key) => { const value = answer[key]; return Array.isArray(value) ? value.map(String) : [String(value)]; }) });
    },
    catalog: async (directory, signal) => {
      const [config, providers, agents] = await Promise.all([call("/config", signal, directory) as Promise<V1>, call("/config/providers", signal, directory) as Promise<V1>, call("/agent", signal, directory) as Promise<V1[]>]);
      const models = (providers.providers as V1[] ?? []).flatMap((provider) => (Object.values(provider.models ?? {}) as V1[]).map((model) => ({
        id: model.id, modelID: model.id, providerID: provider.id, type: "chat", family: model.family ?? model.id, name: model.name ?? model.id, package: model.api?.npm ?? "", settings: {},
        capabilities: { tools: model.capabilities?.toolcall === true, input: Object.keys(model.capabilities?.input ?? { text: true }).filter((kind) => model.capabilities?.input?.[kind] !== false), output: Object.keys(model.capabilities?.output ?? { text: true }).filter((kind) => model.capabilities?.output?.[kind] !== false), temperature: model.capabilities?.temperature === true },
        variants: Object.keys(model.variants ?? {}).map((variant) => ({ id: variant, settings: {} })), time: { released: Date.parse(model.release_date ?? "") || 0 },
        cost: [{ input: model.cost?.input ?? 0, output: model.cost?.output ?? 0, cache: { read: model.cost?.cache?.read ?? 0, write: model.cost?.cache?.write ?? 0 } }], status: "active", enabled: true, limit: { context: model.limit?.context ?? 0, output: model.limit?.output ?? 0 },
      })));
      const fallback = Object.entries((providers.default ?? {}) as Record<string, string>)[0];
      const [providerID, ...rest] = String(config.model ?? (fallback === undefined ? "" : fallback.join("/"))).split("/");
      return {
        models,
        model: models.find((model) => model.providerID === providerID && model.id === rest.join("/")) ?? null,
        providers: (providers.providers as V1[] ?? []).map((provider) => ({ id: provider.id, integrationID: provider.id, name: provider.name ?? provider.id, activation: "enabled", package: "", settings: {} })),
        agents: (agents ?? []).map((agent) => ({ id: agent.name, name: String(agent.name).charAt(0).toUpperCase() + String(agent.name).slice(1), request: { settings: {}, headers: {}, body: {} }, description: agent.description ?? "", mode: agent.mode ?? "primary", hidden: agent.hidden === true, permissions: [] })),
      };
    },
    events: follow,
  };
};

/** The driver for the OpenCode on this Mac: each call goes to the one for the API its server speaks, 1.x or 2.x. */
export const createOpenCodeDriver = (serve: OpenCodeServe, setting?: OpenCodeSetting): PhoneDriver => {
  const drivers = [createOpenCode1Driver(serve, setting), createOpenCode2Driver(serve, setting)] as const;
  const current = async (): Promise<PhoneDriver> => {
    const held = await serve.hold();
    if (held === undefined) return drivers[0];
    held.release();
    return drivers[held.server.major >= 2 ? 1 : 0];
  };
  const on = <Name extends Exclude<keyof PhoneDriver, "harness" | "owns" | "holds" | "decide">>(name: Name): PhoneDriver[Name] => (async (...args: unknown[]) => ((await current())[name] as (...given: unknown[]) => unknown)(...args)) as PhoneDriver[Name];
  return {
    harness: "opencode",
    owns: (id) => drivers.some((driver) => driver.owns(id)),
    promptSession: on("promptSession"),
    view: async (id, idle, signal) => { await (await current()).view?.(id, idle, signal); },
    projects: on("projects"), sessions: on("sessions"), active: on("active"), session: on("session"), messages: on("messages"), create: on("create"), prompt: on("prompt"), update: on("update"),
    interrupt: on("interrupt"), busy: on("busy"), revert: on("revert"), diff: on("diff"), permissions: on("permissions"), reply: on("reply"), forms: on("forms"), answer: on("answer"), catalog: on("catalog"), find: on("find"), events: on("events"),
  };
};
