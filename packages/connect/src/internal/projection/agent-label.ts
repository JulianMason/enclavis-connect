import type { DatabaseSync } from "node:sqlite";
import type { AgentSnapshotV1 } from "../../contracts/types.js";
import { agentDisplayName } from "../agents/agent-adapter.js";
import { enclavisChatAgentId, enclavisChatDisplayName } from "../agents/enclavis-chat-caller.js";

/** Names an agent by its id, the way the harness list names it. */
export const agentLabelFor = (agents: AgentSnapshotV1, agentId: string | undefined): string => {
  if (agentId === undefined) return "Unknown harness";
  if (agentId === "local") return "Local harness";
  if (agentId === enclavisChatAgentId) return enclavisChatDisplayName;
  return agents.agents.find((agent) => agent.agentId === agentId)?.displayName ?? agentDisplayName(agentId) ?? "Unknown harness";
};

/**
 * Names the agent behind a ledger row. Every attachment, revoked ones too,
 * resolves to its agent; a loopback grant row names its agent directly.
 */
export const agentLabelResolver = (database: DatabaseSync, agents: AgentSnapshotV1): (attachmentId: string) => string => {
  const agentByAttachment = new Map((database.prepare("SELECT attachment_id, agent_id FROM attachments").all() as { attachment_id: string; agent_id: string }[]).map((row) => [row.attachment_id, row.agent_id] as const));
  return (attachmentId) => agentLabelFor(agents, agentByAttachment.get(attachmentId) ?? (attachmentId.startsWith("grant:") ? attachmentId.slice("grant:".length) : attachmentId === "local-agent" ? "local" : undefined));
};
