/*
 * The phone door: what a paired phone may ask of this Mac. Every OpenCode path the phone reaches is
 * in the one table below, and every body sent on is built here from checked fields, never passed
 * through. Each request writes an asked row before the Mac acts and an answered row after.
 * See docs/design/phone-remote.md.
 */
import type { DatabaseSync } from "node:sqlite";
import type { OpenCodeServe } from "../agents/opencode-serve.js";
import type { PhonePresence } from "./phone-presence.js";
import { phoneRemoteOn, recordPhoneAction, setPhoneRemote, type PhoneActionV1 } from "../persistence/phone-action-store.js";

export interface PhoneReply { head(status: number, contentType: string): void; body(chunk: Buffer): void; end(): void; reset(): void }

export interface PhoneDoor {
  on(): boolean;
  /** Turns the remote on or off. Off stops Connect's OpenCode server; the link ends the phone links. */
  set(on: boolean): void;
  /** One request from a paired phone, its body whole. Gives back a stop for a request still answering. */
  request(deviceId: string, method: string, target: URL, body: Buffer, reply: PhoneReply): () => void;
  close(): void;
}

export interface PhoneDoorOptions {
  readonly database: DatabaseSync;
  readonly serve: OpenCodeServe;
  /** A Connect control envelope from a phone, checked against the phone's own list. */
  readonly control: (raw: string) => Promise<{ readonly status: number; readonly body: string }>;
  /** The owner's re-check, a fresh passkey assertion, for a yes the window would ask Touch ID for. */
  readonly presence: PhonePresence;
}

type Input = Record<string, unknown>;
type Body = (input: Input) => Input | undefined;
const text = (value: unknown, maximum: number): value is string => typeof value === "string" && value.length >= 1 && value.length <= maximum;
const only = (input: Input, keys: readonly string[]): boolean => Object.keys(input).every((key) => keys.includes(key));
const session = "ses[A-Za-z0-9_]{1,64}";
const permission = "per[A-Za-z0-9_]{1,64}";

/** The OpenCode paths a phone reaches. Each mirrors the OpenCode path under /phone/oc, in the project folder the phone names. */
const routes: readonly { readonly name: string; readonly method: string; readonly path: RegExp; readonly folder: boolean; readonly body?: Body; readonly shown?: (answer: unknown) => unknown }[] = [
  // The global project is the whole disk, not a project folder: the phone does not see it.
  { name: "project.list", method: "GET", path: /^\/project$/, folder: false, shown: (listed) => Array.isArray(listed) ? listed.filter((project: { worktree?: unknown }) => project.worktree !== "/") : listed },
  { name: "session.list", method: "GET", path: /^\/session$/, folder: true },
  { name: "session.messages", method: "GET", path: new RegExp(`^/session/${session}/message$`), folder: true },
  { name: "session.create", method: "POST", path: /^\/session$/, folder: true, body: (input) => only(input, ["title"]) && (input.title === undefined || text(input.title, 200)) ? (input.title === undefined ? {} : { title: input.title }) : undefined },
  {
    name: "session.prompt", method: "POST", path: new RegExp(`^/session/${session}/prompt_async$`), folder: true, body: (input) => {
      const model = input.model as Input | undefined;
      if (!only(input, ["text", "model", "agent"]) || !text(input.text, 65_536) || (input.agent !== undefined && !text(input.agent, 128))) return undefined;
      if (model !== undefined && (typeof model !== "object" || model === null || !only(model, ["providerID", "modelID"]) || !text(model.providerID, 128) || !text(model.modelID, 128))) return undefined;
      return { parts: [{ type: "text", text: input.text }], ...(model === undefined ? {} : { model: { providerID: model.providerID, modelID: model.modelID } }), ...(input.agent === undefined ? {} : { agent: input.agent }) };
    },
  },
  { name: "session.abort", method: "POST", path: new RegExp(`^/session/${session}/abort$`), folder: true, body: (input) => only(input, []) ? {} : undefined },
  { name: "permission.list", method: "GET", path: /^\/permission$/, folder: true },
  { name: "permission.reply", method: "POST", path: new RegExp(`^/permission/${permission}/reply$`), folder: true, body: (input) => only(input, ["reply"]) && ["once", "always", "reject"].includes(String(input.reply)) ? { reply: input.reply } : undefined },
];

const json = (value: unknown): Buffer => Buffer.from(JSON.stringify(value));
const parse = (body: Buffer): Input | undefined => {
  if (body.length === 0) return {};
  try { const value = JSON.parse(body.toString("utf8")) as unknown; return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Input : undefined; } catch { return undefined; }
};

export const createPhoneDoor = (options: PhoneDoorOptions): PhoneDoor => {
  const { database, serve } = options;

  /** Answers, and writes the answered row with the status the phone got. */
  const answering = (action: PhoneActionV1, reply: PhoneReply) => (status: number, value?: unknown): void => {
    recordPhoneAction(database, action, "answered", status);
    reply.head(status, "application/json");
    if (value !== undefined) reply.body(json(value));
    reply.end();
  };

  /** The project folders OpenCode knows now. The global project, the whole disk, is not one of them. */
  const folders = async (origin: string, authorization: string, signal: AbortSignal): Promise<Set<string>> => {
    const listed = await (await fetch(`${origin}/project`, { headers: { authorization }, signal })).json() as unknown;
    return new Set((Array.isArray(listed) ? listed : []).map((project: { worktree?: unknown }) => project.worktree).filter((worktree): worktree is string => typeof worktree === "string" && worktree !== "/"));
  };

  /** Sends one checked request to Connect's own OpenCode. A folder, when named, must be a project there now. Events pass only for the named sessions. */
  const openCode = (action: PhoneActionV1, method: string, path: string, directory: string | undefined, sent: Input | undefined, reply: PhoneReply, stop: AbortController, sessions?: ReadonlySet<string>, shown?: (answer: unknown) => unknown): void => {
    const answer = answering(action, reply);
    void (async () => {
      const held = await serve.hold();
      if (held === undefined) { answer(503, { error: { code: "opencode_unavailable", message: "Connect could not start OpenCode on this Mac. Check that OpenCode is installed and up to date." } }); return; }
      let headed = false;
      try {
        const { origin, authorization } = held.server;
        if (directory !== undefined && !(await folders(origin, authorization, stop.signal)).has(directory)) { answer(403, { error: { code: "phone_not_allowed", message: "That folder is not an OpenCode project on this Mac." } }); return; }
        const upstream = `${origin}${path}${directory === undefined ? "" : `?${new URLSearchParams({ directory })}`}`;
        const response = await fetch(upstream, { method, headers: { authorization, ...(sent === undefined ? {} : { "content-type": "application/json" }) }, ...(sent === undefined ? {} : { body: JSON.stringify(sent) }), signal: stop.signal });
        recordPhoneAction(database, action, "answered", response.status);
        headed = true;
        reply.head(response.status, response.headers.get("content-type") ?? "application/json");
        if (shown !== undefined) { reply.body(json(shown(await response.json()))); reply.end(); return; }
        if (sessions === undefined) { for await (const chunk of response.body ?? []) reply.body(Buffer.from(chunk)); reply.end(); return; }
        let pending = "";
        for await (const chunk of response.body ?? []) {
          pending += Buffer.from(chunk).toString("utf8");
          for (let end = pending.indexOf("\n\n"); end !== -1; end = pending.indexOf("\n\n")) {
            const event = pending.slice(0, end);
            pending = pending.slice(end + 2);
            let named: unknown;
            try { named = (JSON.parse(event.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5)).join("\n")) as { payload?: { properties?: { sessionID?: unknown } } }).payload?.properties?.sessionID; } catch { continue; }
            if (typeof named === "string" && sessions.has(named)) reply.body(Buffer.from(`${event}\n\n`));
          }
        }
        reply.end();
      } catch {
        if (stop.signal.aborted) return;
        if (headed) reply.reset(); else answer(502, { error: { code: "opencode_unavailable", message: "OpenCode on this Mac did not answer." } });
      } finally {
        held.release();
      }
    })();
  };

  return {
    on: () => phoneRemoteOn(database),
    set: (on) => { setPhoneRemote(database, on, new Date().toISOString()); if (!on) serve.stop(); },
    request: (deviceId, method, target, body, reply) => {
      const stop = new AbortController();
      const path = target.pathname;
      const refuse = (status: number, code: string, message: string): () => void => {
        const action = { deviceId, operation: "refused", target: `${method} ${path}`, body };
        recordPhoneAction(database, action, "asked");
        answering(action, reply)(status, { error: { code, message } });
        return () => undefined;
      };
      if (!path.startsWith("/phone/")) return refuse(403, "connect_window_required", "This needs the Connect window on your Mac. A phone reaches the phone remote only.");
      if (!phoneRemoteOn(database)) return refuse(409, "phone_remote_off", "The phone remote is off on this Mac.");
      if (path === "/phone/control" && method === "POST") {
        let sent: { actionId?: unknown; input?: { invocationId?: unknown; continuationId?: unknown; decision?: unknown }; presence?: unknown } = {};
        try { const parsed = JSON.parse(body.toString("utf8")) as unknown; if (typeof parsed === "object" && parsed !== null) sent = parsed as typeof sent; } catch { /* the list refuses it */ }
        const actionId = String(sent.actionId ?? "").slice(0, 100);
        const invocationId = typeof sent.input?.invocationId === "string" ? sent.input.invocationId.slice(0, 64) : "";
        const continuationId = typeof sent.input?.continuationId === "string" ? sent.input.continuationId : "";
        const action = { deviceId, operation: `control:${actionId}${sent.presence === undefined ? "" : " with passkey"}`, target: invocationId === "" ? actionId : `${actionId} ${invocationId}`, body };
        recordPhoneAction(database, action, "asked");
        if (actionId === "invocations.resume" && sent.input?.decision === "approve" && options.presence.needed(invocationId)) {
          if (sent.presence === undefined) {
            const asked = options.presence.ask(deviceId, invocationId, continuationId);
            if (asked === undefined) answering(action, reply)(403, { error: { code: "phone_passkey_missing", message: "This phone has no passkey on this Mac. Pair it again." } });
            else answering(action, reply)(428, { error: { code: "phone_presence_required", message: "Confirm it's you with Face ID on the phone." }, presence: asked });
            return () => undefined;
          }
          if (!options.presence.check(deviceId, invocationId, continuationId, sent.presence)) { answering(action, reply)(403, { error: { code: "phone_presence_refused", message: "That Face ID answer does not check. Try again." } }); return () => undefined; }
        }
        // The assertion is for the door only: the control action gets the envelope without it.
        void options.control(sent.presence === undefined ? body.toString("utf8") : JSON.stringify({ ...sent, presence: undefined })).then((answer) => {
          recordPhoneAction(database, action, "answered", answer.status);
          reply.head(answer.status, "application/json");
          reply.body(Buffer.from(answer.body));
          reply.end();
        }, () => answering(action, reply)(500, { error: { code: "control_failed", message: "Connect could not do that." } }));
        return () => undefined;
      }
      if (path === "/phone/oc/events" && method === "GET") {
        const sessions = target.searchParams.getAll("session");
        if (sessions.length < 1 || sessions.length > 32 || !sessions.every((name) => new RegExp(`^${session}$`).test(name))) return refuse(400, "phone_bad_request", "Name 1 to 32 sessions.");
        const action = { deviceId, operation: "events", target: sessions.join(",").slice(0, 512), body };
        recordPhoneAction(database, action, "asked");
        openCode(action, "GET", "/global/event", undefined, undefined, reply, stop, new Set(sessions));
        return () => stop.abort();
      }
      const upstream = path.startsWith("/phone/oc/") ? path.slice("/phone/oc".length) : "";
      const route = routes.find((candidate) => candidate.method === method && candidate.path.test(upstream));
      if (route === undefined) return refuse(403, "phone_not_allowed", "A phone cannot reach that. It stays in Connect on your Mac.");
      const input = parse(body);
      const sent = route.body === undefined ? undefined : input === undefined ? undefined : route.body(input);
      if (route.body !== undefined && sent === undefined) return refuse(400, "phone_bad_request", "That request is not one Connect can send on.");
      const action = { deviceId, operation: route.name, target: `${upstream}${route.folder ? ` ${target.searchParams.get("directory") ?? ""}` : ""}`, body };
      recordPhoneAction(database, action, "asked");
      openCode(action, method, upstream, route.folder ? target.searchParams.get("directory") ?? "" : undefined, sent, reply, stop, undefined, route.shown);
      return () => stop.abort();
    },
    close: () => serve.stop(),
  };
};
