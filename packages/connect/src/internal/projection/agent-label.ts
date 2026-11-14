import type { DatabaseSync } from "node:sqlite";
import type { AgentSnapshotV1 } from "../../contracts/types.js";
import { agentDisplayName } from "../agents/agent-adapter.js";

/**
 * Names the agent behind a ledger row. Every attachment, revoked ones too,
 * resolves to its agent; a loopback grant row names its agent directly.
 */
export const agentLabelResolver = (database: DatabaseSync, agents: AgentSnapshotV1): (attachmentId: string) => string => {
  const agentByAttachment = new Map((database.prepare("SELECT attachment_id, agent_id FROM attachments").all() as { attachment_id: string; agent_id: string }[]).map((row) => [row.attachment_id, row.agent_id] as const));
  return (attachmentId) => {
    const agentId = agentByAttachment.get(attachmentId) ?? (attachmentId.startsWith("grant:") ? attachmentId.slice("grant:".length) : undefined);
    if (agentId === undefined) return attachmentId === "local-agent" ? "Local harness" : "Unknown harness";
    if (agentId === "local") return "Local harness";
    return agents.agents.find((agent) => agent.agentId === agentId)?.displayName ?? agentDisplayName(agentId) ?? "Unknown harness";
  };
};
