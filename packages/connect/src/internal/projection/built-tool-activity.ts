import type { DatabaseSync } from "node:sqlite";
import type { AgentSnapshotV1 } from "../../contracts/types.js";
import type { ToolCallLogEntryV1, ToolCallLogQueryV1 } from "../../contracts/tool-call-types.js";
import { toolWords } from "../../contracts/operation-label.js";
import { BUILT_TOOLS_LABEL, listBuiltToolEvents, NO_REVIEW_ACTOR } from "../persistence/built-tool-store.js";
import { agentLabelFor } from "./agent-label.js";

/**
 * Adds what happened to built tools to the call log: each run carries the
 * version it ran, and each proposal and owner decision is a row of its own,
 * newest first with the calls.
 */
export const withBuiltToolEvents = (database: DatabaseSync, agents: AgentSnapshotV1, calls: readonly ToolCallLogEntryV1[], query: ToolCallLogQueryV1): readonly ToolCallLogEntryV1[] => {
  const events = listBuiltToolEvents(database);
  const ran = new Map(events.flatMap((event) => event.kind === "ran" && event.invocation_id !== null ? [[event.invocation_id, event.version] as const] : []));
  const runs = calls.map((entry) => { const version = ran.get(entry.invocationId); return version === undefined ? entry : { ...entry, builtTool: { event: "ran" as const, version } }; });
  if (query.failed === true || query.waiting === true) return runs;
  const wanted = query.tool?.trim().toLowerCase() ?? "";
  const changes = events.filter((event) => event.kind !== "ran" && (wanted.length === 0 || event.name.includes(wanted) || toolWords(event.name).toLowerCase().includes(wanted))).map((event): ToolCallLogEntryV1 => ({
    invocationId: `built-tool-${event.seq}`,
    occurredAt: event.at,
    agent: { attachmentId: event.actor, label: event.actor === "owner" ? "You" : event.actor === NO_REVIEW_ACTOR ? "Connect, with Review off" : agentLabelFor(agents, event.actor) },
    tool: { kind: "tool", operationKey: event.name, label: toolWords(event.name) },
    account: { connectionId: "built-tools", label: BUILT_TOOLS_LABEL },
    outcome: "succeeded",
    builtTool: { event: event.kind, version: event.version },
  }));
  return changes.length === 0 ? runs : [...runs, ...changes].sort((left, right) => right.occurredAt.localeCompare(left.occurredAt));
};
