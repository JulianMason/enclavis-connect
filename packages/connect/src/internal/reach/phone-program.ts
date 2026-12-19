/*
 * A program's ask the Connect window shows, a model delegation or the set up plan, as the phone shows
 * it while the phone remote is on: one session with one permission request, in Connect's own words.
 * The phone answers it, Approve or Decline, only with a fresh passkey assertion bound to this ask and
 * its plan digest, as Allow once is. The first answer wins, from the window or the phone, and the
 * other side clears. Nothing a program on this Mac can send reaches this path. See
 * docs/design/phone-remote.md.
 */
import type { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { answerProgramAsk, programWaiting } from "../control/browser-access.js";
import { pairedDeviceName } from "../persistence/paired-device-store.js";
import type { PhonePresence } from "./phone-presence.js";
import { PhoneRefusal, type PhoneDriver, type WireItem } from "./phone-wire.js";

const prefix = "ses_prog";
const requestPrefix = "per_prog";
const zero = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
const titles: Readonly<Record<string, string>> = { change: "Change a Connect setting", delegation: "Delegate your models", setup: "Set up Connect" };
const refused = (): never => { throw new PhoneRefusal(403, "phone_not_allowed", "Answer this ask with Approve or Decline."); };

type Asked = NonNullable<ReturnType<typeof programWaiting>>;
interface Shown { readonly ask: Asked; archived?: number }

export const createProgramDriver = (database: DatabaseSync, presence: PhonePresence): PhoneDriver => {
  /** The asks seen, so an answered one still opens; it moves to the archive once it no longer waits. */
  const seen = new Map<string, Shown>();
  const read = (): Shown[] => {
    const waiting = programWaiting();
    if (waiting !== undefined && !seen.has(waiting.askId)) seen.set(waiting.askId, { ask: waiting });
    for (const shown of seen.values()) if (shown.ask.askId !== waiting?.askId) shown.archived ??= Date.now();
    // ponytail: the newest ten asks stay to open; older ones go.
    for (const askId of [...seen.keys()].slice(0, -10)) seen.delete(askId);
    return [...seen.values()];
  };
  const sessionOf = (ask: Asked): string => `${prefix}${ask.askId}`;
  const requestOf = (ask: Asked): string => `${requestPrefix}${ask.askId}.${ask.digest}`;
  const found = (sessionId: string): Shown => {
    const shown = read().find((each) => sessionOf(each.ask) === sessionId);
    if (shown === undefined) throw new PhoneRefusal(404, "phone_not_found", "That ask is not on this Mac.");
    return shown;
  };
  const sessionInfo = ({ ask, archived }: Shown): WireItem => ({
    id: sessionOf(ask), projectID: "global", cost: 0, tokens: zero, title: titles[ask.what] ?? "A program asks", metadata: { harness: "connect" }, location: { directory: homedir() },
    time: { created: ask.at, updated: archived ?? ask.at, ...(archived === undefined ? {} : { archived }) },
  });
  /** The lines Connect named go in metadata, so the phone shows them as the window does and offers Approve and Decline. */
  const permissionOf = ({ ask }: Shown): WireItem => ({
    id: requestOf(ask), sessionID: sessionOf(ask), action: "program", resources: [], save: [],
    message: "On Approve, Connect does only this, once.",
    metadata: { harness: "connect", program: ask.lines },
  });

  return {
    harness: "program",
    owns: (id) => id.startsWith(prefix),
    holds: (requestId) => requestId.startsWith(requestPrefix),
    projects: async () => [],
    sessions: async () => read().map(sessionInfo),
    active: async () => [],
    session: async (sessionId) => sessionInfo(found(sessionId)),
    messages: async () => [],
    create: refused, prompt: refused, interrupt: async () => undefined, busy: async () => false, revert: refused,
    diff: async () => [],
    permissions: async () => read().filter((shown) => shown.archived === undefined).map((shown) => ({ directory: homedir(), item: permissionOf(shown) })),
    reply: refused,
    decide: async (deviceId, sessionId, requestId, decision, answered) => {
      if (decision === "always") refused();
      const waiting = programWaiting();
      // The request names the ask and the plan digest the phone saw; any other is not this ask.
      if (waiting === undefined || sessionId !== sessionOf(waiting) || requestId !== requestOf(waiting)) throw new PhoneRefusal(409, "phone_not_waiting", "That ask no longer waits. It was answered or it ended.");
      // Approve and Decline each need a fresh passkey answer, bound to this ask and its digest.
      if (answered === undefined) {
        const asked = presence.ask(deviceId, waiting.askId, waiting.digest);
        if (asked === undefined) throw new PhoneRefusal(403, "phone_passkey_missing", "This phone has no passkey on this Mac. Pair it again.");
        return [428, { error: { code: "phone_presence_required", message: "Confirm it's you with Face ID on the phone." }, presence: asked }];
      }
      let assertion: unknown;
      try { assertion = JSON.parse(Buffer.from(answered, "base64url").toString("utf8")); } catch { assertion = undefined; }
      if (!presence.check(deviceId, waiting.askId, waiting.digest, assertion)) throw new PhoneRefusal(403, "phone_presence_refused", "That Face ID answer does not check. Try again.");
      const by = `on your phone “${pairedDeviceName(database, deviceId) ?? "Phone"}”`;
      if (!answerProgramAsk(waiting.askId, waiting.digest, decision === "once", by)) throw new PhoneRefusal(409, "phone_not_waiting", "That ask no longer waits. It was answered or it ended.");
      return [204];
    },
    forms: async () => [],
    answer: refused,
    catalog: async () => ({ models: [], model: null, providers: [], agents: [] }),
    /** Looks each second while a phone listens: a new ask shows at once, one answered anywhere leaves. */
    events: async (emit, signal) => {
      const told = new Set<string>();
      while (!signal.aborted) {
        for (const shown of read()) {
          const id = sessionOf(shown.ask);
          if (shown.archived === undefined && !told.has(id)) {
            told.add(id);
            const session = sessionInfo(shown);
            emit("session.created", { sessionID: id, projectID: "global", location: session.location as WireItem, slug: "", version: "", title: session.title, metadata: session.metadata as WireItem }, homedir());
            emit("permission.asked", permissionOf(shown), homedir());
          } else if (shown.archived !== undefined && told.delete(id)) {
            emit("permission.replied", { sessionID: id, requestID: requestOf(shown.ask) }, homedir());
            emit("session.archived", { sessionID: id }, homedir());
          }
        }
        await delay(1_000, undefined, { signal }).catch(() => undefined);
      }
    },
  };
};
