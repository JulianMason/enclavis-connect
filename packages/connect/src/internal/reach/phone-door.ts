/*
 * The phone door: what a paired phone may ask of this Mac. The phone app's /api calls go to the phone
 * wire, the one harness neutral API; a Connect control envelope goes to the phone's own list. Every
 * other path stays in the Connect window. See docs/design/phone-remote.md.
 */
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { noteOpenCodeAllowed, openCodeAskAllowed } from "../agents/harness-tool-gate.js";
import type { OpenCodeServe } from "../agents/opencode-serve.js";
import type { PhonePresence } from "./phone-presence.js";
import { createPhoneAwake } from "./phone-awake.js";
import { createClaudeDriver } from "./phone-claude.js";
import { createCodexDriver } from "./phone-codex.js";
import { createOpenCodeDriver } from "./phone-opencode.js";
import { createPiDriver } from "./phone-pi.js";
import { createProgramDriver } from "./phone-program.js";
import { createWaitingDriver } from "./phone-waiting.js";
import { createPhoneWire, withinBound, type PhoneReply, type WireItem } from "./phone-wire.js";
import { watchPhone } from "../control/browser-access.js";
import { linkedToEnclavis } from "../persistence/paired-device-store.js";
import { phoneCanAnswer, phoneKeepAwake, phoneRemoteOn, phoneWantsAwake, recordPhoneAction, setPhoneKeepAwake, setPhoneRemote, type PhoneActionV1 } from "../persistence/phone-action-store.js";

export type { PhoneReply } from "./phone-wire.js";

export interface PhoneDoor {
  on(): boolean;
  /** Turns the remote on or off. Off stops the harnesses Connect runs for the phone; the link ends the phone links. */
  set(on: boolean): void;
  /** Whether this Mac stays awake on power while the remote is on and a phone is paired. */
  awake(): boolean;
  setAwake(on: boolean): void;
  /** One request from a paired phone, its body whole, with the passkey answer when the phone sent one. Gives back a stop for a request still answering. */
  request(deviceId: string, method: string, target: URL, body: Buffer, reply: PhoneReply, presence?: string): () => void;
  /** Done once every harness Connect runs for the phone has ended. */
  close(): Promise<void>;
}

export interface PhoneDoorOptions {
  readonly database: DatabaseSync;
  readonly serve: OpenCodeServe;
  /** Where the harnesses Connect runs for the phone are written down. */
  readonly dataDirectory: string;
  /** A Connect control envelope from a phone, checked against the phone's own list, with the paired device that sent it. */
  readonly control: (deviceId: string, raw: string) => Promise<{ readonly status: number; readonly body: string }>;
  /** The owner's re-check, a fresh passkey assertion, for a yes the window would ask Touch ID for. */
  readonly presence: PhonePresence;
}

const json = (value: unknown): Buffer => Buffer.from(JSON.stringify(value));

export const createPhoneDoor = (options: PhoneDoorOptions): PhoneDoor => {
  const { database, serve } = options;

  /**
   * A Connect control envelope from the phone, from its own list or a reply to a waiting ask. A yes
   * the window would ask Touch ID or the owner's press for needs a fresh passkey answer first, and a
   * harness's own ask is no different; the action itself never sees it.
   */
  const control = async (deviceId: string, body: Buffer, sent: WireItem): Promise<{ readonly status: number; readonly body: string }> => {
    const input = (typeof sent.input === "object" && sent.input !== null ? sent.input : {}) as { invocationId?: unknown; continuationId?: unknown; decision?: unknown };
    const actionId = String(sent.actionId ?? "").slice(0, 100);
    const invocationId = typeof input.invocationId === "string" ? input.invocationId.slice(0, 64) : "";
    const continuationId = typeof input.continuationId === "string" ? input.continuationId : "";
    const action = { deviceId, operation: `control:${actionId}${sent.presence === undefined ? "" : " with passkey"}`, target: invocationId === "" ? actionId : `${actionId} ${invocationId}`, body };
    const answered = (status: number, value: unknown): { readonly status: number; readonly body: string } => { recordPhoneAction(database, action, "answered", status); return { status, body: JSON.stringify(value) }; };
    recordPhoneAction(database, action, "asked");
    // A saved login changed over the Enclavis link needs the same fresh passkey, bound to exactly what it changes.
    const bound = actionId === "invocations.resume" && input.decision === "approve" && options.presence.needed(invocationId) ? [invocationId, continuationId] as const
      : actionId === "logins.change" && linkedToEnclavis(database, deviceId) ? [actionId, createHash("sha256").update(JSON.stringify(sent.input ?? null)).digest("hex")] as const : undefined;
    if (bound !== undefined) {
      if (sent.presence === undefined) {
        const asked = options.presence.ask(deviceId, ...bound);
        if (asked === undefined) return answered(403, { error: { code: "phone_passkey_missing", message: "This phone has no passkey on this Mac. Pair it again." } });
        return answered(428, { error: { code: "phone_presence_required", message: "Confirm it's you with Face ID on the phone." }, presence: asked });
      }
      if (!options.presence.check(deviceId, ...bound, sent.presence)) return answered(403, { error: { code: "phone_presence_refused", message: "That Face ID answer does not check. Try again." } });
    }
    try {
      // The assertion is for the door only: the control action gets the envelope without it.
      const answer = await options.control(deviceId, JSON.stringify({ ...sent, presence: undefined }));
      recordPhoneAction(database, action, "answered", answer.status);
      return answer;
    } catch { return answered(500, { error: { code: "control_failed", message: "Connect could not do that." } }); }
  };

  // OpenCode's own prompt that the owner's trust setting allows is answered once here, as its hook asks are.
  const opencode = createOpenCodeDriver(serve, { allows: (ask) => openCodeAskAllowed(database, ask), answered: (ask) => noteOpenCodeAllowed(database, ask) });
  const others = [createCodexDriver(options.dataDirectory), createClaudeDriver(options.dataDirectory), createPiDriver(options.dataDirectory)];
  const harnesses = [opencode, ...others];
  // A held ask is placed and named from the harnesses, each within its own bound, so a stuck one never holds the asks list.
  const allProjects = async (signal: AbortSignal): Promise<WireItem[]> => (await Promise.allSettled(harnesses.map((driver) => withinBound(signal, (bounded) => driver.projects(bounded, "display"))))).flatMap((result) => result.status === "fulfilled" ? result.value : []);
  const sessionName = async (wireId: string, signal: AbortSignal): Promise<string | undefined> => {
    const driver = harnesses.find((each) => each.owns(wireId));
    const title = driver === undefined ? undefined : (await withinBound(signal, (bounded) => driver.session(wireId, bounded)))?.title;
    return typeof title === "string" ? title : undefined;
  };
  const waiting = createWaitingDriver(database, allProjects, (deviceId, envelope) => control(deviceId, Buffer.from(JSON.stringify(envelope)), envelope), sessionName);
  const wire = createPhoneWire({ database, presence: options.presence, drivers: [...harnesses, waiting, createProgramDriver(database, options.presence)] });
  // A program's ask says a phone may answer it while the remote is on and a phone with its passkey is paired.
  watchPhone(() => phoneCanAnswer(database));
  const stopHarnesses = async (): Promise<void> => { await Promise.all([serve.stop(), ...others.map((driver) => driver.close())]); };

  /** Answers, and writes the answered row with the status the phone got. */
  const answering = (action: PhoneActionV1, reply: PhoneReply) => (status: number, value?: unknown): void => {
    recordPhoneAction(database, action, "answered", status);
    reply.head(status, "application/json");
    if (value !== undefined) reply.body(json(value));
    reply.end();
  };

  // Checked when a switch changes, and every 10 seconds, so pairing or removing a phone anywhere is followed.
  const keepAwake = createPhoneAwake();
  const awakeNow = (): void => keepAwake.sync(phoneWantsAwake(database));
  awakeNow();
  const awakeTimer = setInterval(awakeNow, 10_000);
  awakeTimer.unref();

  return {
    on: () => phoneRemoteOn(database),
    set: (on) => { setPhoneRemote(database, on, new Date().toISOString()); awakeNow(); if (!on) { wire.close(); void stopHarnesses(); } },
    awake: () => phoneKeepAwake(database),
    setAwake: (on) => { setPhoneKeepAwake(database, on, new Date().toISOString()); awakeNow(); },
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
        let sent: WireItem = {};
        try { const parsed = JSON.parse(body.toString("utf8")) as unknown; if (typeof parsed === "object" && parsed !== null) sent = parsed as WireItem; } catch { /* the list refuses it */ }
        void control(deviceId, body, sent).then((answer) => { reply.head(answer.status, "application/json"); reply.body(Buffer.from(answer.body)); reply.end(); });
        return () => undefined;
      }
      if (path.startsWith("/api/")) return wire.request(deviceId, method, target, body, reply, presence);
      return refuse(403, "phone_not_allowed", "A phone cannot reach that. It stays in Connect on your Mac.");
    },
    close: () => { clearInterval(awakeTimer); keepAwake.close(); wire.close(); return stopHarnesses(); },
  };
};
