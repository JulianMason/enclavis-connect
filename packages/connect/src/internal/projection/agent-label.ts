import type { DatabaseSync } from "node:sqlite";
import type { AgentSnapshotV1 } from "../../contracts/types.js";
import { agentDisplayName } from "../agents/agent-adapter.js";
import { enclavisChatAgentId, enclavisChatDisplayName } from "../agents/enclavis-chat-caller.js";
import { doctorAgentId, memoryAgentId, servicesAgentId } from "../persistence/memory-store.js";
import { signedInAppName } from "../persistence/oauth-client-store.js";
import { DELEGATION_AGENT, delegationLabel } from "../persistence/harness-token-store.js";

/** Names an agent by its id, the way the harness list names it. */
export const agentLabelFor = (agents: AgentSnapshotV1, agentId: string | undefined): string => {
  if (agentId === undefined) return "Unknown harness";
  if (agentId === "local") return "Local harness";
  if (agentId === enclavisChatAgentId) return enclavisChatDisplayName;
  if (agentId === memoryAgentId) return "Brain";
  if (agentId === doctorAgentId) return "Repair doctor";
  if (agentId === servicesAgentId) return "Connected services";
  return agents.agents.find((agent) => agent.agentId === agentId)?.displayName ?? agentDisplayName(agentId) ?? "Unknown harness";
};

/** Names an agent, or a model delegation by the label the owner gave it. */
export const callerLabelFor = (database: DatabaseSync, agents: AgentSnapshotV1, agentId: string | undefined): string => {
  const delegated = agentId?.startsWith(`${DELEGATION_AGENT}:`) === true ? delegationLabel(database, agentId.slice(DELEGATION_AGENT.length + 1)) : undefined;
  return delegated !== undefined ? `${delegated} (delegation)` : agentLabelFor(agents, agentId);
};

/**
 * Names the agent behind a ledger row. Every attachment, revoked ones too,
 * resolves to its agent; a loopback grant row names its agent directly.
 */
export const agentLabelResolver = (database: DatabaseSync, agents: AgentSnapshotV1): (attachmentId: string) => string => {
  const agentByAttachment = new Map((database.prepare("SELECT attachment_id, agent_id FROM attachments").all() as { attachment_id: string; agent_id: string }[]).map((row) => [row.attachment_id, row.agent_id] as const));
  return (attachmentId) => {
    const agentId = agentByAttachment.get(attachmentId) ?? (attachmentId.startsWith("grant:") ? attachmentId.slice("grant:".length) : attachmentId === "local-agent" ? "local" : undefined);
    // An app that signed in by itself keeps its name after it is detached.
    return (agentId === undefined ? undefined : signedInAppName(database, agentId)) ?? callerLabelFor(database, agents, agentId);
  };
};
