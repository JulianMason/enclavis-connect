import type { AgentAccess } from "../../agent-access/index.js";
import type { AgentCommandV1, AgentPlanV1, AgentResultV1 } from "../../contracts/types.js";
import { createOwnerConfirmation } from "../../contracts/validation.js";
import type { CommandResponse } from "./connection-commands.js";
import { answerSignInRequest, isWaitingSignIn } from "../agents/oauth-server.js";

/**
 * The one request-to-command boundary for agents.
 *
 * It is the twin of the connection boundary and exists for the same reason: the
 * unix control socket and the loopback browser server both call this, so the two
 * transports cannot drift into two different notions of what a command is.
 *
 * Attaching edits a file the owner owns, so nothing here decides anything. A
 * shape this does not recognise is refused, and a shape it recognises is passed
 * on unjudged. Whether that agent is installed, whether its version can be
 * edited safely, and whether the change is allowed at all stay with AgentAccess.
 */
const json = (status: number, value: unknown): CommandResponse => ({ status, body: `${JSON.stringify(value)}\n` });
const invalid = (error: string): CommandResponse => json(400, { error });

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string";
const toolkitId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);

export const parseAgentCommand = (value: unknown): AgentCommandV1 | undefined => {
  if (!record(value) || !text(value.agentId)) return undefined;
  switch (value.kind) {
    case "attach":
    case "repair":
      if (value.toolkitId !== undefined && !toolkitId(value.toolkitId) || value.newPass !== undefined && (value.kind !== "repair" || value.newPass !== true)) return undefined;
      return { kind: value.kind, agentId: value.agentId, ...(value.toolkitId === undefined ? {} : { toolkitId: value.toolkitId }), ...(value.newPass === true ? { newPass: true as const } : {}) };
    case "acquire":
    case "update":
    case "attach_model":
    case "detach":
      if (value.toolkitId !== undefined) return undefined;
      return { kind: value.kind, agentId: value.agentId };
    default:
      return undefined;
  }
};

const parsed = (raw: string): unknown => {
  try { return JSON.parse(raw); } catch { return undefined; }
};

export const handleAgentPrepare = async (agents: AgentAccess, raw: string, session: string | undefined, extend?: (plan: AgentPlanV1) => Promise<AgentPlanV1>): Promise<CommandResponse> => {
  const command = parseAgentCommand(parsed(raw));
  if (command === undefined) return invalid("invalid_agent_command");
  const plan = await agents.prepare(command, session);
  return json(200, extend === undefined ? plan : await extend(plan));
};

/**
 * Applies a plan the owner confirmed.
 *
 * The caller returns the digest it displayed, not one the daemon looks up. So an
 * approval names the exact change the owner was shown; if the plan behind that
 * identifier is not the plan on screen, AgentAccess refuses it.
 */
export const handleAgentApply = async (agents: AgentAccess, raw: string, confirmationContext: string, approve?: (planId: string, planDigest: string, decision: "approve" | "deny", confirmationContext: string, apply: (planDigest: string) => Promise<AgentResultV1>) => Promise<AgentResultV1>): Promise<CommandResponse> => {
  const value = parsed(raw);
  if (!record(value) || !text(value.planId) || !text(value.planDigest) || (value.decision !== "approve" && value.decision !== "deny")) return invalid("invalid_owner_confirmation");
  const { planId, decision } = value;
  const apply = (planDigest: string): Promise<AgentResultV1> => agents.apply(planId, createOwnerConfirmation({
    planId,
    planDigest,
    decision,
    confirmationContext,
    confirmedAt: new Date().toISOString(),
  }));
  // A plan the control layer added to is confirmed under its own digest first, and only then under the attach plan's.
  return json(200, await (approve === undefined ? apply(value.planDigest) : approve(planId, value.planDigest, decision, confirmationContext, apply)));
};

/**
 * The person's answer to an MCP app that asked to sign in. Allow attaches the
 * app as its own harness through AgentAccess, confirmed from the window, and
 * only then lets the app's waiting page carry a code back to it.
 */
export const handleSignInDecision = async (agents: AgentAccess, raw: string, confirmationContext: string): Promise<CommandResponse> => {
  const value = parsed(raw);
  if (!record(value) || !text(value.requestId) || !text(value.agentId) || (value.op !== "allow_sign_in" && value.op !== "deny_sign_in")) return invalid("invalid_sign_in");
  const ended = json(409, { error: "sign_in_ended", message: "This sign in ended. Ask the app to sign in again." });
  if (!isWaitingSignIn(value.requestId, value.agentId)) return ended;
  if (value.op === "allow_sign_in") {
    const refused = json(409, { error: "sign_in_refused", message: "Connect could not let this app in. Ask the app to sign in again." });
    const plan = await agents.prepare({ kind: "attach", agentId: value.agentId }, undefined);
    // An app that is attached already plans a conflict: its new sign in needs no second attach.
    if (plan.status !== "ready" && !(plan.status === "rejected" && plan.reason === "conflict")) return refused;
    if (plan.status === "ready") {
      const result = await agents.apply(plan.planId, createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "approve", confirmationContext, confirmedAt: new Date().toISOString() }));
      if (result.status !== "applied") return refused;
    }
  }
  return answerSignInRequest(value.requestId, value.agentId, value.op === "allow_sign_in") ? json(200, { schema: "SignInAnsweredV1", allowed: value.op === "allow_sign_in" }) : ended;
};
