/*
 * The phone wire's OpenCode 2.x driver. OpenCode 2.x already speaks the phone wire's shapes, so this
 * passes its sessions, messages, asks and events through, with each session id named for its harness
 * (ses.opencode.<id>). A session the phone made keeps the id the phone gave it, stored in the
 * session's metadata. See docs/design/phone-remote.md.
 */
import type { OpenCodeServe } from "../agents/opencode-serve.js";
import { OutboundTransportError, sendOutbound, type OutboundRequest } from "../upstream/http-request.js";
import { request, type IncomingMessage } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import type { OpenCodeSetting } from "./phone-opencode.js";
import { historyBytes, oversizedMessage, PhoneRefusal, readFolders, shareInventory, type PhoneDriver, type PhoneEmit, type WireItem } from "./phone-wire.js";

type V2 = Record<string, any>;
const prefix = "ses.opencode.";
/** How long the phone's catalog waits on a folder still loading its models: under the phone wire's bound on a harness read. */
const catalogLoadMs = 8_000;
/** The events the phone follows. A folder's catalog loads in stages, and its update events make the phone read it again. The others are OpenCode's own housekeeping. */
const followed = /^(session|permission|form)\.|^(provider|model|agent)\.updated$/;

// Both generations send JSON events. Don't keep flattening an unfinished event
// on every read. Account for split UTF-8 characters and CRLF boundaries.
export const openCodeEvents = async function* (response: IncomingMessage): AsyncGenerator<V2> {
  let pending = "";
  let bytes = 0;
  const lines: string[] = [];
  for await (const chunk of response.setEncoding("utf8")) {
    const parts = String(chunk).split("\n");
    for (const [index, part] of parts.entries()) {
      const complete = index < parts.length - 1;
      bytes += Buffer.byteLength(part) + Number(complete);
      if (bytes > 12 * 1024 * 1024 || lines.length > 8192) throw new Error("OpenCode event too large");
      pending += part;
      if (!complete) continue;
      const line = pending.replace(/\r$/, "");
      pending = "";
      if (line.startsWith("data:")) lines.push(line.slice(5));
      if (line) continue;
      bytes = 0;
      if (!lines.length) continue;
      const data = lines.join("\n");
      lines.length = 0;
      let event: V2;
      try { event = JSON.parse(data) as V2; } catch { continue; }
      if (event && typeof event === "object") yield event;
    }
  }
};

// A model can refuse the full conversation after the phone's short prompt was admitted.
const modelFailure = (item: V2): V2 => item.error?.status === 413 ? {
  ...item, error: { type: "unknown", status: 413, message: "The model request was too large (413). Compact the session on your Mac or start a new one." },
} : item;

export const createOpenCode2Driver = (serve: OpenCodeServe, setting?: OpenCodeSetting): PhoneDriver => {
  const phoneIds = new Map<string, string>();
  const wireIds = new Map<string, string>();
  const folders = new Map<string, string>();
  const wireOf = (native: string): string => wireIds.get(native) ?? `${prefix}${native}`;

  /** One call to Connect's OpenCode, in a project folder when named. Gives back the answer's data. */
  const call = async (path: string, signal: AbortSignal, directory?: string, method: OutboundRequest["method"] = "GET", body?: unknown, maximumBytes = 64 * 1024 * 1024): Promise<any> => {
    signal.throwIfAborted();
    const held = await serve.hold();
    if (held === undefined) throw new PhoneRefusal(503, "agent_unavailable", "Connect could not start OpenCode on this Mac. Check that OpenCode is installed and up to date.");
    try {
      signal.throwIfAborted();
      const query = directory === undefined ? "" : `${path.includes("?") ? "&" : "?"}${new URLSearchParams({ "location[directory]": directory })}`;
      // The core client, not fetch: the packaged daemon runs --jitless, where fetch has no WebAssembly to parse with.
      const response = await sendOutbound({ url: `${held.server.origin}${path}${query}`, method, headers: { authorization: held.server.authorization, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), timeoutMs: 120_000, maximumBytes, stop: signal, proxy: "direct", quiet: true });
      if (response.status === 404) throw new PhoneRefusal(404, "phone_not_found", "That is no longer on this Mac.");
      if (response.status === 400 && path.includes("/message?")) throw new PhoneRefusal(400, "phone_bad_request", "OpenCode could not read this page. Reopen the session and try again.");
      if (response.status === 413) throw new PhoneRefusal(502, "agent_request_too_large", "OpenCode on your Mac refused an oversized request (413).");
      if (response.status === 409 && path.endsWith("/prompt")) throw new PhoneRefusal(409, "phone_conflict", "That message id has already been used.");
      if (response.status < 200 || response.status > 299) throw new PhoneRefusal(502, "agent_unavailable", "OpenCode on this Mac did not answer.");
      return response.body === "" ? undefined : JSON.parse(response.body);
    } finally { held.release(); }
  };
  const data = async (path: string, signal: AbortSignal, directory?: string): Promise<any> => (await call(path, signal, directory))?.data;

  const learn = (session: V2): void => {
    folders.set(session.id, session.location?.directory);
    const phoneId = session.metadata?.phoneID;
    if (typeof phoneId === "string") { phoneIds.set(phoneId, session.id); wireIds.set(session.id, phoneId); }
  };
  const sessionInfo = (session: V2): WireItem => ({ ...session, id: wireOf(session.id), ...(session.parentID ? { parentID: wireOf(session.parentID) } : {}), metadata: { ...session.metadata, harness: "opencode" } });
  // ponytail: the newest 1000, page with its cursor when that falls short.
  const listed = shareInventory(async (signal): Promise<V2[]> => {
    const sessions = (await data("/api/session?limit=1000", signal)) as V2[] ?? [];
    for (const session of sessions) learn(session);
    return sessions;
  });
  // OpenCode 2.x makes a project of any folder it runs in, Connect's server's home too. The phone reaches version controlled ones only, as on 1.x.
  const projects = async (signal: AbortSignal): Promise<V2[]> => ((await call("/api/project", signal)) as V2[] ?? []).filter((project) => typeof project.canonical === "string" && project.canonical !== "/" && typeof project.vcs === "string");
  const displayProjects = shareInventory(projects);
  /** Each project folder, and each folder outside git that holds a session: where OpenCode answers permissions and forms. */
  const everyFolder = async (signal: AbortSignal): Promise<string[]> => {
    const [found, sessions] = await Promise.all([displayProjects(signal), listed(signal)]);
    return [...new Set([...found.map((project) => String(project.canonical)), ...sessions.map((session) => String(session.location?.directory ?? "")).filter((folder) => folder !== "")])];
  };

  /** The OpenCode id and folder of a wire session id, or a 404 when this Mac has no such session. */
  const native = async (wireId: string, signal: AbortSignal): Promise<{ readonly id: string; readonly directory: string }> => {
    const idOf = (): string | undefined => wireId.startsWith(prefix) ? wireId.slice(prefix.length) : phoneIds.get(wireId);
    let id = idOf();
    if (id === undefined || !folders.has(id)) { await listed(signal); id = idOf(); }
    const directory = id === undefined ? undefined : folders.get(id);
    if (id === undefined || directory === undefined) throw new PhoneRefusal(404, "phone_not_found", "That session is not on this Mac.");
    return { id, directory };
  };
  const perFolder = async (path: string, signal: AbortSignal, session?: string): Promise<{ readonly directory: string; readonly item: V2 }[]> => (await readFolders(session === undefined ? await everyFolder(signal) : [(await native(session, signal)).directory], signal, async (directory) => ((await call(path, signal, directory, "GET", undefined, 16 * 1024 * 1024))?.data as V2[] ?? []).map((item) => ({ directory, item })))).flat();
  const withWireSession = (item: V2): WireItem => ({ ...item, sessionID: wireOf(item.sessionID) });

  /** The call behind one of OpenCode's asks, read from its message: the tool and what it was given. */
  const askOf = async (asked: V2, directory: string, signal: AbortSignal): Promise<Parameters<OpenCodeSetting["allows"]>[0] | undefined> => {
    if (asked.source?.type !== "tool") return undefined;
    // An oversized tool result must leave the ask with the person. bySetting fails closed.
    const message = (await call(`/api/session/${asked.sessionID}/message/${asked.source.messageID}`, signal, directory, "GET", undefined, historyBytes))?.data as V2 | undefined;
    const part = (message?.content as V2[] | undefined)?.find((each) => each.type === "tool" && each.id === asked.source.id);
    if (part === undefined) return undefined;
    return { permission: String(asked.action), session: String(asked.sessionID), folder: directory, tool: String(part.name), input: part.state?.input ?? {}, callId: String(asked.source.id) };
  };
  /** Each ask's answer by the owner's setting, asked once however many phones look. */
  const settled = new Map<string, Promise<boolean>>();
  /** Answers once an ask the owner's setting allows, so it never reaches the phone. False sends it to the person. */
  const bySetting = (asked: V2, given: string): Promise<boolean> => {
    const directory = given || folders.get(asked.sessionID) || "";
    if (setting === undefined || typeof asked.id !== "string") return Promise.resolve(false);
    const known = settled.get(asked.id);
    if (known !== undefined) return known;
    const answering = (async () => {
      const signal = AbortSignal.timeout(30_000);
      const ask = await askOf(asked, directory, signal);
      if (ask === undefined || !setting.allows(ask)) return false;
      await call(`/api/session/${asked.sessionID}/permission/${asked.id}/reply`, signal, directory, "POST", { decision: "once" });
      setting.answered(ask);
      return true;
    })().catch(() => false);
    settled.set(asked.id, answering);
    if (settled.size > 500) settled.delete(settled.keys().next().value!);
    return answering;
  };

  /** Follows OpenCode's event stream, sending each session, permission and form event on, until the signal stops it. */
  const follow = async (emit: PhoneEmit, signal: AbortSignal): Promise<void> => {
    signal.throwIfAborted();
    const held = await serve.hold();
    if (held === undefined) throw new Error("unavailable");
    const handle = (type: string, given: V2, located: string, event: V2): void => {
      if (!followed.test(type)) return;
      const stamp = typeof event.id === "string" && event.id.startsWith("evt_") && Number.isFinite(event.created) ? { id: event.id, created: event.created } : undefined;
      if (type === "session.created" || type === "session.updated") learn({ ...given, id: given.sessionID });
      // Some events name no folder; the session's own is known.
      const directory = located || folders.get(given.sessionID) || "";
      const item: V2 = { ...given, ...(typeof given.sessionID === "string" ? { sessionID: wireOf(given.sessionID) } : {}), ...(typeof given.parentID === "string" ? { parentID: wireOf(given.parentID) } : {}), ...(given.form?.sessionID ? { form: withWireSession(given.form) } : {}) };
      if (type === "session.created") item.metadata = { ...given.metadata, harness: "opencode" };
      if (type === "permission.asked") { void bySetting(given, directory).then((answered) => { if (!answered && !signal.aborted) emit(type, item, directory, stamp); }); return; }
      emit(type, type === "session.step.failed" || type === "session.execution.failed" ? modelFailure(item) : item, directory, stamp);
    };
    try {
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const asked = request(`${held.server.origin}/api/event`, { agent: false, signal, headers: { authorization: held.server.authorization, accept: "text/event-stream" } }, resolve);
        asked.on("error", reject);
        asked.end();
      });
      for await (const event of openCodeEvents(response)) {
        if (typeof event.type === "string" && typeof event.data === "object" && event.data !== null) handle(event.type, event.data as V2, String(event.location?.directory ?? ""), event);
      }
    } finally { held.release(); }
  };

  return {
    harness: "opencode",
    owns: (id) => id.startsWith(prefix) || phoneIds.has(id),
    promptSession: async (wireId, signal) => {
      const { id } = await native(wireId, signal);
      return { canonical: `${prefix}${id}`, alias: wireIds.get(id) };
    },
    projects: async (signal, purpose) => (await (purpose === "display" ? displayProjects : projects)(signal)).map(({ id, canonical, vcs, time }) => ({ id, canonical, vcs, time, sandboxes: [] })),
    sessions: async (signal) => (await listed(signal)).map(sessionInfo),
    active: async (signal) => Object.keys((await data("/api/session/active", signal)) ?? {}).map(wireOf),
    session: async (wireId, signal) => { const { id } = await native(wireId, signal); const session = (await data(`/api/session/${id}`, signal)) as V2; learn(session); return sessionInfo(session); },
    view: async (wireId, idle, signal) => {
      const { id, directory } = await native(wireId, signal);
      const time = (await data(`/api/session/${id}`, signal, directory))?.time;
      // Never advance the watermark past a completion the Mac knows about.
      if (!Number.isSafeInteger(time?.idle) || idle > time.idle) throw new PhoneRefusal(400, "phone_bad_request", "Unknown completion time.");
      if (time.viewed >= idle) return;
      await call(`/api/session/${id}/view`, signal, directory, "POST", { idle });
    },
    messages: async (wireId, signal, need) => {
      const { id, directory } = await native(wireId, signal);
      if ("messageID" in need) {
        if (!/^msg_[\w-]{1,128}$/.test(need.messageID)) return [];
        const item = (await call(`/api/session/${id}/message/${encodeURIComponent(need.messageID)}`, signal, directory, "GET", undefined, historyBytes).catch(error => {
          if (error instanceof OutboundTransportError && error.code === "answer_too_large") throw oversizedMessage();
          throw error;
        }))?.data;
        return item ? [modelFailure(item)] : [];
      }
      // Keep bounded offset replay for old clients. Native pages never reread skipped rows.
      const { native: paged, ascending, from, type } = need;
      if (!paged && from >= 1000) return { data: [], cursor: {} };
      const prefix = ascending ? "asc:" : "desc:";
      let cursor = paged ? need.cursor.slice(prefix.length) : "";
      let skip = paged ? 0 : from;
      let size = 200;
      for (;;) {
        signal.throwIfAborted();
        const limit = Math.min(size, skip || (paged ? need.limit : Math.min(need.limit, 1000 - from)));
        const query = new URLSearchParams({ limit: String(limit) });
        if (cursor) query.set("cursor", cursor); else query.set("order", ascending ? "asc" : "desc");
        if (type !== null) query.set("type", type);
        let page: V2;
        try {
          page = await call(`/api/session/${id}/message?${query}`, signal, directory, "GET", undefined, historyBytes);
        } catch (error) {
          // Retry only this read, at the same cursor. Never split or resize an original.
          if (!(error instanceof OutboundTransportError) || error.code !== "answer_too_large") throw error;
          if (limit === 1) throw oversizedMessage();
          size = Math.floor(limit / 2);
          continue;
        }
        const rows = page.data as V2[];
        const next = page.cursor?.next;
        if (skip) {
          if (!next || !rows.length) return { data: [], cursor: {} };
          skip -= rows.length;
          cursor = next;
          continue;
        }
        const data = rows.map(modelFailure);
        const previous = page.cursor?.previous;
        return { data, cursor: paged ? {
          previous: previous ? prefix + previous : undefined, next: next ? prefix + next : undefined,
        } : {
          previous: from ? String(Math.max(0, from - need.limit)) : undefined,
          next: next && data.length && from + data.length < 1000 ? String(from + data.length) : undefined,
        } };
      }
    },
    create: async (wireId, directory, choice, signal) => {
      const session = (await call("/api/session", signal, undefined, "POST", { location: { directory }, metadata: { phoneID: wireId }, ...(choice.agent === undefined ? {} : { agent: choice.agent }), ...(choice.model === undefined ? {} : { model: choice.model }) }))?.data as V2;
      learn(session);
      return sessionInfo(session);
    },
    prompt: async (wireId, messageId, text, choice, files, signal) => {
      const { id, directory } = await native(wireId, signal);
      if (choice.agent !== undefined) await call(`/api/session/${id}/agent`, signal, directory, "POST", { agent: choice.agent });
      if (choice.model !== undefined) await call(`/api/session/${id}/model`, signal, directory, "POST", { model: choice.model });
      const admitted = (await call(`/api/session/${id}/prompt`, signal, directory, "POST", {
        id: messageId,
        text,
        files: files.length ? files.map((file) => ({
          uri: file.url, name: file.name, source: file.mime ? { type: "inline" } : undefined,
        })) : undefined,
      }))?.data;
      // 2.5.1 returns the original inbox item on ID reuse. Check that item, not a
      // reconstruction from the phone request. The wire already required canonical base64.
      const stored = admitted?.payload?.files ?? [];
      if (admitted?.id !== messageId || admitted.sessionID !== id || admitted.type !== "user" || admitted.payload?.text !== text) {
        throw new PhoneRefusal(409, "phone_conflict", "OpenCode returned a different message. Check the session on your Mac before sending again.");
      }
      if (!Array.isArray(stored) || stored.length !== files.length) {
        throw new PhoneRefusal(502, "agent_image_changed", "OpenCode accepted the message with a different attachment count. Check the session on your Mac before sending again.");
      }
      for (const [index, file] of files.entries()) {
        const received = stored[index];
        if (!file.mime) {
          if (received?.source?.type !== "uri" || received.source.uri !== file.url) throw new PhoneRefusal(409, "phone_conflict", "OpenCode returned a different file. Check the session on your Mac before sending again.");
          continue;
        }
        if (received?.mime !== file.mime || received.data !== file.url.slice(file.url.indexOf(",") + 1)) {
          throw new PhoneRefusal(502, "agent_image_changed", `OpenCode accepted the message but attachment ${index + 1} differs from the original. Check the session on your Mac before sending again.`);
        }
      }
    },
    update: async (wireId, change, signal) => { const { id, directory } = await native(wireId, signal); await call(`/api/session/${id}`, signal, directory, "PATCH", change); },
    find: async (directory, query, type, limit, signal) => (await data(`/api/fs/find?${new URLSearchParams({ query, limit: String(limit), ...(type === undefined ? {} : { type }) })}`, signal, directory)) as WireItem[] ?? [],
    interrupt: async (wireId, signal) => { const { id, directory } = await native(wireId, signal); await call(`/api/session/${id}/interrupt`, signal, directory, "POST"); },
    busy: async (wireId, signal) => { const { id } = await native(wireId, signal); return id in ((await data("/api/session/active", signal)) ?? {}); },
    revert: async (wireId, messageId, signal) => {
      const { id, directory } = await native(wireId, signal);
      if (messageId === undefined) await call(`/api/session/${id}/revert`, signal, directory, "DELETE");
      else await call(`/api/session/${id}/revert/stage`, signal, directory, "POST", { messageID: messageId, files: true });
    },
    diff: async (wireId, signal) => { const { id, directory } = await native(wireId, signal); return (await data(`/api/session/${id}/diff`, signal, directory)) as WireItem[] ?? []; },
    permissions: async (signal, session) => (await Promise.all((await perFolder("/api/permission/request", signal, session)).map(async ({ directory, item }) => await bySetting(item, directory) ? [] : [{ directory, item: withWireSession(item) }]))).flat(),
    reply: async (wireId, requestId, decision, message, signal) => {
      const { id, directory } = await native(wireId, signal);
      await call(`/api/session/${id}/permission/${requestId}/reply`, signal, directory, "POST", { decision, ...(message === undefined ? {} : { message }) });
    },
    forms: async (signal, session) => (await perFolder("/api/form", signal, session)).map(({ directory, item }) => ({ directory, item: withWireSession(item) })),
    answer: async (wireId, formId, answer, signal) => {
      const { id, directory } = await native(wireId, signal);
      if (answer === undefined) await call(`/api/session/${id}/form/${formId}`, signal, directory, "DELETE");
      else await call(`/api/session/${id}/form/${formId}/reply`, signal, directory, "POST", { answer });
    },
    catalog: async (directory, signal) => {
      // OpenCode 2.x loads a folder's models in stages: none, then its own, then the ones the settings add. The
      // phone takes its first answer as final, and a held Send then finds no model, so this waits a few seconds for
      // the model the folder's settings name, or for any model when they name none.
      const settings = ((await call("/api/config", signal, directory)) as V2[] ?? []).filter((entry) => entry.type === "document" && entry.info?.model !== undefined).at(-1)?.info.model;
      const named = settings === undefined ? undefined : typeof settings === "string" ? settings : `${settings.providerID}/${settings.model}`;
      const loaded = (found: V2[]): boolean => found.length > 0 && (named === undefined || found.some((each) => `${each.providerID}/${each.id}` === named));
      const deadline = Date.now() + catalogLoadMs;
      let models: V2[];
      for (;;) {
        models = (await data("/api/model", signal, directory)) ?? [];
        if (loaded(models) || Date.now() >= deadline) break;
        await delay(250, undefined, { signal });
      }
      const [model, providers, agents] = await Promise.all(["/api/model/default", "/api/provider", "/api/agent"].map((path) => data(path, signal, directory)));
      // Provider settings and request headers can hold keys, and never leave this file.
      const bare = (item: V2): WireItem => ({ ...item, settings: {} });
      return { models: models.map(bare), model: model ? bare(model) : null, providers: (providers as V2[] ?? []).map(bare), agents: (agents as V2[] ?? []).map((agent) => ({ ...agent, request: { settings: {}, headers: {}, body: {} } })) };
    },
    events: follow,
  };
};
