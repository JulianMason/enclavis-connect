import type { AgentAccess } from "../../agent-access/index.js";
import type { AgentCommandV1, AgentPlanV1, AgentResultV1 } from "../../contracts/types.js";
import { createOwnerConfirmation } from "../../contracts/validation.js";
import type { CommandResponse } from "./connection-commands.js";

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
      if (value.toolkitId !== undefined && !toolkitId(value.toolkitId)) return undefined;
      return value.toolkitId === undefined ? { kind: value.kind, agentId: value.agentId } : { kind: value.kind, agentId: value.agentId, toolkitId: value.toolkitId };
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
export const handleAgentApply = async (agents: AgentAccess, raw: string, confirmationContext: string, settle?: (planId: string, result: AgentResultV1, confirmationContext: string) => Promise<AgentResultV1>, confirm?: (planId: string, planDigest: string, decision: "approve" | "deny", confirmationContext: string) => Promise<string | AgentResultV1>): Promise<CommandResponse> => {
  const value = parsed(raw);
  if (!record(value) || !text(value.planId) || !text(value.planDigest) || (value.decision !== "approve" && value.decision !== "deny")) return invalid("invalid_owner_confirmation");
  // A plan the control layer added to is confirmed under its own digest first, and only then under the attach plan's.
  const planDigest = confirm === undefined ? value.planDigest : await confirm(value.planId, value.planDigest, value.decision, confirmationContext);
  if (typeof planDigest !== "string") return json(200, planDigest);
  const confirmation = createOwnerConfirmation({
    planId: value.planId,
    planDigest,
    decision: value.decision,
    confirmationContext,
    confirmedAt: new Date().toISOString(),
  });
  const result = await agents.apply(value.planId, confirmation);
  return json(200, settle === undefined ? result : await settle(value.planId, result, confirmationContext));
};
