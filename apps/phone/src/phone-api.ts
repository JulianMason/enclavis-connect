/*
 * Everything the phone may ask the Mac for, and nothing else: the OpenCode routes and Connect actions
 * of the phone allow list. The Mac's phone door checks each one again and rebuilds every body.
 */
import { isRecord, isText, parseJson, type Json, type JsonRecord, type PhoneLink } from "./link-web.js";
import { confirmPresence, type PresenceAsk } from "./passkey.js";

/** The phone door paths in docs/design/phone-remote.md. */
export const OPENCODE_PREFIX = "/phone/oc";
export const CONTROL_PATH = "/phone/control";
export const EVENTS_PATH = `${OPENCODE_PREFIX}/events`;
const promptLetters = 65_536;

/** The only prompt body the phone sends; the Mac builds OpenCode's parts body from these fields. */
type PromptBody = { readonly text: string; model?: { readonly providerID: string; readonly modelID: string }; agent?: string };
export type PermissionReply = "once" | "always" | "reject";
export interface ModelChoice { readonly providerID: string; readonly modelID: string }
export interface InvocationTarget { readonly authorityId?: "local" | "enclavis"; readonly invocationId: string; readonly continuationId: string }
export interface ResumeAnswer extends InvocationTarget { readonly decision: "approve" | "deny" }
/** ToolCallLogQueryV1 in packages/connect/src/contracts/tool-call-types.ts. */
export interface ToolCallsQuery { readonly limit?: number; readonly offset?: number; readonly tool?: string; readonly failed?: boolean; readonly waiting?: boolean }

export class MacRefused extends Error { constructor(readonly status: number, readonly answer: Json | undefined) { super(`The Mac answered ${status}.`); } }
/** The Face ID answer for a yes did not check on the Mac. Calling resume again asks for a new one. */
export class PresenceRefused extends MacRefused {}
/** The Mac holds no passkey for this phone, so it cannot check a yes. Pair the phone again. */
export class PasskeyMissing extends MacRefused {}

const id = (value: string): string => encodeURIComponent(value);
const refusal = (status: number, answer: Json | undefined): MacRefused => {
  const code = isRecord(answer) && isRecord(answer.error) ? answer.error.code : undefined;
  if (status === 403 && code === "phone_presence_refused") return new PresenceRefused(status, answer);
  if (status === 403 && code === "phone_passkey_missing") return new PasskeyMissing(status, answer);
  return new MacRefused(status, answer);
};
/** The challenge in a 428 phone_presence_required answer, or undefined for any other answer. */
const presenceAsk = (refused: unknown): PresenceAsk | undefined => {
  if (!(refused instanceof MacRefused) || refused.status !== 428 || !isRecord(refused.answer)) return undefined;
  const { error, presence } = refused.answer;
  if (!isRecord(error) || error.code !== "phone_presence_required" || !isRecord(presence)) return undefined;
  const { challenge, rpId, credentialId } = presence;
  return isText(challenge) && isText(rpId) && isText(credentialId) ? { challenge, rpId, credentialId } : undefined;
};

export const phoneApi = (link: PhoneLink) => {
  const call = async (method: "GET" | "POST", path: string, body?: Json): Promise<Json | undefined> => {
    const answer = await link.request(method, path, body);
    const read = answer.body.length === 0 ? undefined : parseJson(new TextDecoder().decode(answer.body));
    if (answer.status < 200 || answer.status > 299) throw refusal(answer.status, read);
    return read;
  };
  const oc = (method: "GET" | "POST", path: string, body?: Json): Promise<Json | undefined> => call(method, `${OPENCODE_PREFIX}${path}`, body);
  const action = (actionId: string, operation: string, input: JsonRecord, extra: JsonRecord = {}): Promise<Json | undefined> =>
    call("POST", CONTROL_PATH, { schema: "connect.control.v1", actionId, operation, input, ...extra });
  const target = (input: InvocationTarget): JsonRecord => ({ ...input });

  return {
    projects: () => oc("GET", "/project"),
    /** directory is a project worktree from projects(); the Mac refuses any other folder. */
    sessions: (directory: string) => oc("GET", `/session?directory=${id(directory)}`),
    messages: (directory: string, sessionId: string) => oc("GET", `/session/${id(sessionId)}/message?directory=${id(directory)}`),
    createSession: (directory: string, title?: string) => oc("POST", `/session?directory=${id(directory)}`, title === undefined ? {} : { title }),
    prompt: (directory: string, sessionId: string, text: string, model?: ModelChoice, agent?: string) => {
      if (text.length < 1 || text.length > promptLetters) return Promise.reject(new Error("Write a message of 1 to 65 536 letters."));
      const body: PromptBody = { text };
      if (model !== undefined) body.model = { providerID: model.providerID, modelID: model.modelID };
      if (agent !== undefined) body.agent = agent;
      return oc("POST", `/session/${id(sessionId)}/prompt_async?directory=${id(directory)}`, body);
    },
    abort: (directory: string, sessionId: string) => oc("POST", `/session/${id(sessionId)}/abort?directory=${id(directory)}`),
    permissions: (directory: string) => oc("GET", `/permission?directory=${id(directory)}`),
    reply: (directory: string, permissionId: string, reply: PermissionReply) => oc("POST", `/permission/${id(permissionId)}/reply?directory=${id(directory)}`, { reply }),
    /** OpenCode events for the 1 to 32 sessions the phone has open. onLinked fires on every new link: reload messages then. */
    events: (sessionIds: readonly string[], onEvent: (event: JsonRecord) => void, onLinked?: () => void) =>
      link.events(`${EVENTS_PATH}?${sessionIds.map((sessionId) => `session=${id(sessionId)}`).join("&")}`, (event) => { if (isRecord(event)) onEvent(event); }, onLinked),

    toolCalls: (query: ToolCallsQuery = {}) => action("invocations.tool_calls", "query", { ...query }),
    inspect: (input: InvocationTarget) => action("invocations.inspect", "inspect", target(input)),
    /**
     * One answer to one call; the phone never sends remember. When the Mac asks for Face ID before a
     * yes (428), the passkey answers its challenge and the same request goes again once. A deny never
     * asks. Throws PresenceRefused or PasskeyMissing when the Mac refuses the check.
     */
    resume: async (input: ResumeAnswer): Promise<Json | undefined> => {
      const answer = { ...target(input), decision: input.decision };
      try { return await action("invocations.resume", "resume", answer); } catch (refused) {
        const ask = input.decision === "approve" ? presenceAsk(refused) : undefined;
        if (ask === undefined) throw refused;
        return action("invocations.resume", "resume", answer, { presence: await confirmPresence(ask) });
      }
    },
    cancel: (input: InvocationTarget) => action("invocations.cancel", "cancel", target(input)),
    notices: () => action("notices.read", "query", {}),
  };
};
export type PhoneApi = ReturnType<typeof phoneApi>;
