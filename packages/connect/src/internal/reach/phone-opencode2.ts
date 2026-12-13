/*
 * The phone wire's OpenCode 2.x driver. OpenCode 2.x already speaks the phone wire's shapes, so this
 * passes its sessions, messages, asks and events through, with each session id named for its harness
 * (ses.opencode.<id>). A session the phone made keeps the id the phone gave it, stored in the
 * session's metadata. See docs/design/phone-remote.md.
 */
import type { OpenCodeServe } from "../agents/opencode-serve.js";
import { sendOutbound, type OutboundRequest } from "../upstream/http-request.js";
import { request, type IncomingMessage } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import type { OpenCodeSetting } from "./phone-opencode.js";
import { PhoneRefusal, type PhoneDriver, type PhoneEmit, type WireItem } from "./phone-wire.js";

type V2 = Record<string, any>;
const prefix = "ses.opencode.";
/** How long the phone's catalog waits on a folder still loading its models: under the phone wire's bound on a harness read. */
const catalogLoadMs = 8_000;
/** The events the phone follows. A folder's catalog loads in stages, and its update events make the phone read it again. The others are OpenCode's own housekeeping. */
const followed = /^(session|permission|form)\.|^(provider|model|agent)\.updated$/;

export const createOpenCode2Driver = (serve: OpenCodeServe, setting?: OpenCodeSetting): PhoneDriver => {
  const phoneIds = new Map<string, string>();
  const wireIds = new Map<string, string>();
  const folders = new Map<string, string>();
  const wireOf = (native: string): string => wireIds.get(native) ?? `${prefix}${native}`;

  /** One call to Connect's OpenCode, in a project folder when named. Gives back the answer's data. */
  const call = async (path: string, signal: AbortSignal, directory?: string, method: OutboundRequest["method"] = "GET", body?: unknown): Promise<any> => {
    const held = await serve.hold();
    if (held === undefined) throw new PhoneRefusal(503, "agent_unavailable", "Connect could not start OpenCode on this Mac. Check that OpenCode is installed and up to date.");
    try {
      const query = directory === undefined ? "" : `${path.includes("?") ? "&" : "?"}${new URLSearchParams({ "location[directory]": directory })}`;
      // The core client, not fetch: the packaged daemon runs --jitless, where fetch has no WebAssembly to parse with.
      const response = await sendOutbound({ url: `${held.server.origin}${path}${query}`, method, headers: { authorization: held.server.authorization, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), timeoutMs: 120_000, maximumBytes: 64 * 1024 * 1024, stop: signal, proxy: "direct", quiet: true });
      if (response.status === 404) throw new PhoneRefusal(404, "phone_not_found", "That is no longer on this Mac.");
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
  const listed = async (signal: AbortSignal): Promise<V2[]> => ((await data("/api/session?limit=1000", signal)) as V2[] ?? []).map((session) => { learn(session); return session; });
  // OpenCode 2.x makes a project of any folder it runs in, Connect's server's home too. The phone reaches version controlled ones only, as on 1.x.
  const projects = async (signal: AbortSignal): Promise<V2[]> => ((await call("/api/project", signal)) as V2[] ?? []).filter((project) => typeof project.canonical === "string" && project.canonical !== "/" && typeof project.vcs === "string");
  /** Each project folder, and each folder outside git that holds a session: where OpenCode answers permissions and forms. */
  const everyFolder = async (signal: AbortSignal): Promise<string[]> => {
    const [found, sessions] = await Promise.all([projects(signal), listed(signal)]);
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
  const perFolder = async (path: string, signal: AbortSignal): Promise<{ readonly directory: string; readonly item: V2 }[]> => (await Promise.all((await everyFolder(signal)).map(async (directory) => ((await data(path, signal, directory)) as V2[] ?? []).map((item) => ({ directory, item }))))).flat();
  const withWireSession = (item: V2): WireItem => ({ ...item, sessionID: wireOf(item.sessionID) });

  /** The call behind one of OpenCode's asks, read from its message: the tool and what it was given. */
  const askOf = async (asked: V2, directory: string, signal: AbortSignal): Promise<Parameters<OpenCodeSetting["allows"]>[0] | undefined> => {
    if (asked.source?.type !== "tool") return undefined;
    const message = (await data(`/api/session/${asked.sessionID}/message/${asked.source.messageID}`, signal, directory)) as V2 | undefined;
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
    const held = await serve.hold();
    if (held === undefined) throw new Error("unavailable");
    const handle = (type: string, given: V2, located: string): void => {
      if (!followed.test(type)) return;
      if (type === "session.created" || type === "session.updated") learn({ ...given, id: given.sessionID });
      // Some events name no folder; the session's own is known.
      const directory = located || folders.get(given.sessionID) || "";
      const item: V2 = { ...given, ...(typeof given.sessionID === "string" ? { sessionID: wireOf(given.sessionID) } : {}), ...(typeof given.parentID === "string" ? { parentID: wireOf(given.parentID) } : {}), ...(given.form?.sessionID ? { form: withWireSession(given.form) } : {}) };
      if (type === "session.created") item.metadata = { ...given.metadata, harness: "opencode" };
      if (type === "permission.asked") { void bySetting(given, directory).then((answered) => { if (!answered && !signal.aborted) emit(type, item, directory); }); return; }
      emit(type, item, directory);
    };
    try {
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const asked = request(`${held.server.origin}/api/event`, { agent: false, signal, headers: { authorization: held.server.authorization, accept: "text/event-stream" } }, resolve);
        asked.on("error", reject);
        asked.end();
      });
      let pending = "";
      for await (const chunk of response) {
        pending += Buffer.from(chunk).toString("utf8");
        for (let end = pending.indexOf("\n\n"); end !== -1; end = pending.indexOf("\n\n")) {
          const frame = pending.slice(0, end);
          pending = pending.slice(end + 2);
          let event: V2;
          try { event = JSON.parse(frame.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5)).join("\n")) as V2; } catch { continue; }
          if (typeof event.type === "string" && typeof event.data === "object" && event.data !== null) handle(event.type, event.data as V2, String(event.location?.directory ?? ""));
        }
      }
    } finally { held.release(); }
  };

  return {
    harness: "opencode",
    owns: (id) => id.startsWith(prefix) || phoneIds.has(id),
    projects: async (signal) => (await projects(signal)).map(({ id, canonical, vcs, time }) => ({ id, canonical, vcs, time, sandboxes: [] })),
    sessions: async (signal) => (await listed(signal)).map(sessionInfo),
    active: async (signal) => Object.keys((await data("/api/session/active", signal)) ?? {}).map(wireOf),
    session: async (wireId, signal) => { const { id } = await native(wireId, signal); const session = (await data(`/api/session/${id}`, signal)) as V2; learn(session); return sessionInfo(session); },
    messages: async (wireId, signal) => {
      const { id, directory } = await native(wireId, signal);
      // ponytail: the newest 1000, as five pages of OpenCode's most.
      const items: WireItem[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 5; page += 1) {
        const answer = (await call(`/api/session/${id}/message?${new URLSearchParams(cursor === undefined ? { limit: "200", order: "desc" } : { limit: "200", cursor })}`, signal, directory)) as V2;
        items.push(...(answer?.data as WireItem[] ?? []));
        cursor = answer?.cursor?.next ?? undefined;
        if (cursor === undefined || (answer?.data ?? []).length === 0) break;
      }
      return items;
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
      await call(`/api/session/${id}/prompt`, signal, directory, "POST", { id: messageId, text, ...(files.length === 0 ? {} : { files: files.map((file) => ({ uri: file.url, name: file.name })) }) });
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
    permissions: async (signal) => (await Promise.all((await perFolder("/api/permission/request", signal)).map(async ({ directory, item }) => await bySetting(item, directory) ? [] : [{ directory, item: withWireSession(item) }]))).flat(),
    reply: async (wireId, requestId, decision, message, signal) => {
      const { id, directory } = await native(wireId, signal);
      await call(`/api/session/${id}/permission/${requestId}/reply`, signal, directory, "POST", { decision, ...(message === undefined ? {} : { message }) });
    },
    forms: async (signal) => (await perFolder("/api/form", signal)).map(({ directory, item }) => ({ directory, item: withWireSession(item) })),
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
      for (const deadline = Date.now() + catalogLoadMs; Date.now() < deadline && !loaded((await data("/api/model", signal, directory)) as V2[] ?? []);) await delay(250, undefined, { signal });
      const [models, model, providers, agents] = await Promise.all(["/api/model", "/api/model/default", "/api/provider", "/api/agent"].map((path) => data(path, signal, directory)));
      // Provider settings and request headers can hold keys, and never leave this file.
      const bare = (item: V2): WireItem => ({ ...item, settings: {} });
      return { models: (models as V2[] ?? []).map(bare), model: model ? bare(model) : null, providers: (providers as V2[] ?? []).map(bare), agents: (agents as V2[] ?? []).map((agent) => ({ ...agent, request: { settings: {}, headers: {}, body: {} } })) };
    },
    events: follow,
  };
};
