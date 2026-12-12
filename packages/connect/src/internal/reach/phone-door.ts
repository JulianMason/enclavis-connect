/*
 * The phone door: what a paired phone may ask of this Mac. The phone app's /api calls go to the phone
 * wire, the one harness neutral API; a Connect control envelope goes to the phone's own list. Every
 * other path stays in the Connect window. See docs/design/phone-remote.md.
 */
import type { DatabaseSync } from "node:sqlite";
import type { OpenCodeServe } from "../agents/opencode-serve.js";
import type { PhonePresence } from "./phone-presence.js";
import { createOpenCodeDriver } from "./phone-opencode.js";
import { createPhoneWire, type PhoneReply } from "./phone-wire.js";
import { phoneRemoteOn, recordPhoneAction, setPhoneRemote, type PhoneActionV1 } from "../persistence/phone-action-store.js";

export type { PhoneReply } from "./phone-wire.js";

export interface PhoneDoor {
  on(): boolean;
  /** Turns the remote on or off. Off stops Connect's OpenCode server; the link ends the phone links. */
  set(on: boolean): void;
  /** One request from a paired phone, its body whole, with the passkey answer when the phone sent one. Gives back a stop for a request still answering. */
  request(deviceId: string, method: string, target: URL, body: Buffer, reply: PhoneReply, presence?: string): () => void;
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

const json = (value: unknown): Buffer => Buffer.from(JSON.stringify(value));

export const createPhoneDoor = (options: PhoneDoorOptions): PhoneDoor => {
  const { database, serve } = options;
  const wire = createPhoneWire({ database, presence: options.presence, drivers: [createOpenCodeDriver(serve)] });

  /** Answers, and writes the answered row with the status the phone got. */
  const answering = (action: PhoneActionV1, reply: PhoneReply) => (status: number, value?: unknown): void => {
    recordPhoneAction(database, action, "answered", status);
    reply.head(status, "application/json");
    if (value !== undefined) reply.body(json(value));
    reply.end();
  };

  return {
    on: () => phoneRemoteOn(database),
    set: (on) => { setPhoneRemote(database, on, new Date().toISOString()); if (!on) { wire.close(); serve.stop(); } },
    request: (deviceId, method, target, body, reply, presence) => {
      const path = target.pathname;
      const refuse = (status: number, code: string, message: string): () => void => {
        const action = { deviceId, operation: "refused", target: `${method} ${path}`, body };
        recordPhoneAction(database, action, "asked");
        answering(action, reply)(status, { error: { code, message }, message });
        return () => undefined;
      };
      if (!path.startsWith("/phone/") && !path.startsWith("/api/")) return refuse(403, "connect_window_required", "This needs the Connect window on your Mac. A phone reaches the phone remote only.");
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
      if (path.startsWith("/api/")) return wire.request(deviceId, method, target, body, reply, presence);
      return refuse(403, "phone_not_allowed", "A phone cannot reach that. It stays in Connect on your Mac.");
    },
    close: () => { wire.close(); serve.stop(); },
  };
};
