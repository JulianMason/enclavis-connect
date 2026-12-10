import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { toolToUse, toolWords } from "../contracts/operation-label.js";
import { agentDisplayName } from "../internal/agents/agent-adapter.js";

export const PERSON_EVENT_NAMES = ["approval.waiting", "run.finished", "run.failed", "schedule.paused", "needs.attention"] as const;
export type PersonEventName = typeof PERSON_EVENT_NAMES[number];
/**
 * Something that happened that the person may want to know about. It names
 * the harness and the tool only: never the tool's input, a secret or an id.
 * `key` is stable for the same happening, so it is told once.
 */
export type PersonEvent = { readonly key: string; readonly name: PersonEventName; readonly at: string; readonly title: string; readonly data: Readonly<Record<string, string>> };

const harness = (agentId: string | null): string => agentId === null ? "A harness" : agentDisplayName(agentId) ?? "A harness";
const keyOf = (...parts: string[]): string => createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 40);
const started = (kind: string): string => kind === "webhook" ? "A webhook" : kind === "event" ? "An event" : "A schedule";

/**
 * Every happening since `since`, read back from the ledger and the schedule
 * tables, so no code path has to remember to announce it. Outbound events and
 * macOS notifications both read this one list.
 */
export const personEventsSince = (database: DatabaseSync, since: string): readonly PersonEvent[] => {
  const events: PersonEvent[] = [];
  for (const row of database.prepare("SELECT i.invocation_id, i.created_at, json_extract(i.resource_address, '$.operationKey') AS tool, a.agent_id FROM invocations i LEFT JOIN attachments a ON a.attachment_id = i.attachment_id WHERE i.lifecycle_state = 'approval_pending' AND i.created_at > ? ORDER BY i.created_at LIMIT 100").all(since) as Array<{ invocation_id: string; created_at: string; tool: string | null; agent_id: string | null }>) {
    const tool = toolWords(row.tool ?? "a tool");
    events.push({ key: keyOf("approval", row.invocation_id), name: "approval.waiting", at: row.created_at, title: `${harness(row.agent_id)} wants to use ${toolToUse(tool)}`, data: { harness: harness(row.agent_id), tool } });
  }
  for (const row of database.prepare("SELECT r.run_id, r.finished_at, r.result, s.tool_name, json_extract(s.timetable_json, '$.kind') AS kind FROM schedule_runs r JOIN schedules s ON s.schedule_id = r.schedule_id WHERE r.result IN ('succeeded', 'failed') AND r.finished_at > ? ORDER BY r.finished_at LIMIT 100").all(since) as Array<{ run_id: number; finished_at: string; result: string; tool_name: string; kind: string }>) {
    const tool = toolWords(row.tool_name);
    const name = row.result === "succeeded" ? "run.finished" : "run.failed";
    events.push({ key: keyOf("run", String(row.run_id)), name, at: row.finished_at, title: `${tool} ${row.result === "succeeded" ? "finished" : "failed"}`, data: { tool, startedBy: started(row.kind), result: row.result === "succeeded" ? "finished" : "failed" } });
  }
  for (const row of database.prepare("SELECT schedule_id, tool_name, agent_id, updated_at FROM schedules WHERE status = 'paused' AND pause_reason IS NOT NULL AND updated_at > ? ORDER BY updated_at LIMIT 100").all(since) as Array<{ schedule_id: string; tool_name: string; agent_id: string; updated_at: string }>) {
    const tool = toolWords(row.tool_name);
    events.push({ key: keyOf("paused", row.schedule_id, row.updated_at), name: "schedule.paused", at: row.updated_at, title: `The schedule for ${tool} is paused`, data: { tool, harness: harness(row.agent_id) } });
  }
  for (const row of database.prepare("SELECT name, version, proposer_agent, proposed_at FROM built_tool_versions WHERE status = 'proposed' AND proposed_at > ? ORDER BY proposed_at LIMIT 100").all(since) as Array<{ name: string; version: number; proposer_agent: string; proposed_at: string }>) {
    const tool = toolWords(row.name);
    events.push({ key: keyOf("tool", row.name, String(row.version)), name: "needs.attention", at: row.proposed_at, title: `${harness(row.proposer_agent)} built ${tool} for you to review`, data: { about: "built tool", tool, harness: harness(row.proposer_agent) } });
  }
  for (const row of database.prepare("SELECT schedule_id, tool_name, agent_id, created_at FROM schedules WHERE status = 'proposed' AND created_at > ? ORDER BY created_at LIMIT 100").all(since) as Array<{ schedule_id: string; tool_name: string; agent_id: string; created_at: string }>) {
    const tool = toolWords(row.tool_name);
    events.push({ key: keyOf("schedule", row.schedule_id), name: "needs.attention", at: row.created_at, title: `${harness(row.agent_id)} wants to run ${tool} on a schedule`, data: { about: "schedule", tool, harness: harness(row.agent_id) } });
  }
  return events.sort((left, right) => left.at.localeCompare(right.at));
};
