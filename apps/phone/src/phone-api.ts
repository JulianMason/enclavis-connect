/*
 * Everything the phone may ask the Mac for, and nothing else: the OpenCode routes and Connect actions
 * of the phone allow list. The Mac's phone door checks each one again and rebuilds every body.
 */
import { isRecord, parseJson, type Json, type JsonRecord, type PhoneLink } from "./link-web.js";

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

const id = (value: string): string => encodeURIComponent(value);

export const phoneApi = (link: PhoneLink) => {
  const call = async (method: "GET" | "POST", path: string, body?: Json): Promise<Json | undefined> => {
    const answer = await link.request(method, path, body);
    const read = answer.body.length === 0 ? undefined : parseJson(new TextDecoder().decode(answer.body));
    if (answer.status < 200 || answer.status > 299) throw new MacRefused(answer.status, read);
    return read;
  };
  const oc = (method: "GET" | "POST", path: string, body?: Json): Promise<Json | undefined> => call(method, `${OPENCODE_PREFIX}${path}`, body);
  const action = (actionId: string, operation: string, input: JsonRecord): Promise<Json | undefined> =>
    call("POST", CONTROL_PATH, { schema: "connect.control.v1", actionId, operation, input });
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
    /** One answer to one call; the phone never sends remember. */
    resume: (input: ResumeAnswer) => action("invocations.resume", "resume", { ...target(input), decision: input.decision }),
    cancel: (input: InvocationTarget) => action("invocations.cancel", "cancel", target(input)),
    notices: () => action("notices.read", "query", {}),
  };
};
export type PhoneApi = ReturnType<typeof phoneApi>;
