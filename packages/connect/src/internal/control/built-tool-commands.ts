import type { DatabaseSync } from "node:sqlite";
import type { AgentAccess } from "../../agent-access/index.js";
import type { BuiltToolDecisionV1, BuiltToolsReadV1, ScheduleChangeV1 } from "../../contracts/built-tool-types.js";
import { changeSchedule } from "../../catalogue/schedules.js";
import { decideBuiltTool, listBuiltTools } from "../persistence/built-tool-store.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import { listSchedules, pastScheduleRuns } from "../persistence/schedule-store.js";
import { agentLabelFor } from "../projection/agent-label.js";
import type { CommandResponse } from "./connection-commands.js";

/** Every built tool version and schedule for the review view, and the owner's decision on one of them. */
export const handleBuiltTools = async (path: string, raw: string, database: DatabaseSync | undefined, agents: AgentAccess): Promise<CommandResponse | undefined> => {
  if (path !== "/built-tools/query" && path !== "/built-tools/decide" && path !== "/built-tools/schedule") return undefined;
  if (database === undefined) return { status: 503, body: JSON.stringify({ error: "built_tools_unavailable" }) };
  if (path === "/built-tools/query") {
    const snapshot = await agents.snapshot({});
    const connectionLabels = new Map((database.prepare("SELECT connection_id, label FROM tool_connections").all() as { connection_id: string; label: string }[]).map((row) => [row.connection_id, row.label] as const));
    const read: BuiltToolsReadV1 = {
      schema: "BuiltToolsReadV1",
      tools: listBuiltTools(database).map((tool) => ({
        ...tool,
        proposerLabel: agentLabelFor(snapshot, tool.proposerAgent),
        connectionLabels: Object.fromEntries(tool.connections.map((use) => [use.alias, connectionLabels.get(use.connectionId) ?? "Removed connection"])),
      })),
      schedules: listSchedules(database).map((schedule) => ({ ...schedule, agentLabel: agentLabelFor(snapshot, schedule.agentId), ...(schedule.proposerAgent === undefined ? {} : { proposerLabel: agentLabelFor(snapshot, schedule.proposerAgent) }) })),
      pastRuns: pastScheduleRuns(database).map(({ agentId, ...run }) => ({ ...run, agentLabel: agentLabelFor(snapshot, agentId) })),
      harnesses: [...new Set((database.prepare("SELECT agent_id FROM attachments WHERE lifecycle_state = 'attached' ORDER BY agent_id").all() as { agent_id: string }[]).map((row) => row.agent_id))].map((agentId) => ({ agentId, label: agentLabelFor(snapshot, agentId) })),
    };
    return { status: 200, body: JSON.stringify(read) };
  }
  if (path === "/built-tools/schedule") {
    const change = JSON.parse(raw) as ScheduleChangeV1;
    const refused = changeSchedule(database, change);
    if (refused !== undefined) return { status: 409, body: JSON.stringify({ error: "schedule_changed", message: refused }) };
    projectionChanged(database);
    return { status: 200, body: JSON.stringify({ schema: "ScheduleChangedV1", op: change.op }) };
  }
  const asked = JSON.parse(raw) as { readonly name: string; readonly version: number; readonly decision: BuiltToolDecisionV1 };
  const refused = decideBuiltTool(database, asked.name, asked.version, asked.decision, new Date().toISOString());
  if (refused !== undefined) return { status: 409, body: JSON.stringify({ error: "built_tool_changed", message: refused }) };
  projectionChanged(database);
  return { status: 200, body: JSON.stringify({ schema: "BuiltToolDecidedV1", name: asked.name, version: asked.version, decision: asked.decision }) };
};
