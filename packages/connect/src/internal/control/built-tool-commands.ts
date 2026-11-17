import type { DatabaseSync } from "node:sqlite";
import type { AgentAccess } from "../../agent-access/index.js";
import type { BuiltToolDecisionV1, BuiltToolsReadV1, EventHookChangeV1, ScheduleChangeV1 } from "../../contracts/built-tool-types.js";
import { changeSchedule } from "../../catalogue/schedules.js";
import { builtToolsConnection, decideBuiltTool, findBuiltTool, listBuiltTools, renameBuiltTool } from "../persistence/built-tool-store.js";
import { randomUUID } from "node:crypto";
import type { Catalogue } from "../../catalogue/index.js";
import { scheduleInput } from "../../catalogue/schedules.js";
import { forgetWebhookSecret, issueWebhookSecret } from "../../catalogue/webhook-trigger.js";
import { changeEventHook, readEventHooks } from "../../catalogue/event-hooks.js";
import type { CredentialStore } from "../credentials/os-credential-store.js";
import { findSchedule } from "../persistence/schedule-store.js";
import { currentAuthorityRevision } from "../persistence/authority-revision.js";
import { addTrial } from "../persistence/trial-store.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import { listSchedules, pastScheduleRuns } from "../persistence/schedule-store.js";
import { agentLabelFor } from "../projection/agent-label.js";
import type { CommandResponse } from "./connection-commands.js";

/** Where webhook triggers listen, and where their secrets are kept. */
export type WebhookPlace = { readonly credentials: CredentialStore; readonly origin: () => string };

/** Every built tool version and schedule for the review view, and the owner's decision on one of them. */
export const handleBuiltTools = async (path: string, raw: string, database: DatabaseSync | undefined, agents: AgentAccess, catalogue?: Pick<Catalogue, "invoke">, webhooks?: WebhookPlace): Promise<CommandResponse | undefined> => {
  if (path !== "/built-tools/query" && path !== "/built-tools/decide" && path !== "/built-tools/schedule" && path !== "/built-tools/trial" && path !== "/built-tools/events" && path !== "/built-tools/events-change" && path !== "/built-tools/rename") return undefined;
  if (database === undefined) return { status: 503, body: JSON.stringify({ error: "built_tools_unavailable" }) };
  if (path === "/built-tools/events") return { status: 200, body: JSON.stringify(readEventHooks(database)) };
  if (path === "/built-tools/events-change") {
    if (webhooks === undefined) return { status: 503, body: JSON.stringify({ error: "events_unavailable" }) };
    const change = JSON.parse(raw) as EventHookChangeV1;
    const result = await changeEventHook(database, webhooks.credentials, change);
    if (typeof result === "string") return { status: 409, body: JSON.stringify({ error: "event_hook_changed", message: result }) };
    projectionChanged(database);
    return { status: 200, body: JSON.stringify({ schema: "EventHookChangedV1", op: change.op, ...result }) };
  }
  if (path === "/built-tools/rename") {
    const asked = JSON.parse(raw) as { readonly name: string; readonly to: string };
    const refused = renameBuiltTool(database, asked.name, asked.to, new Date().toISOString());
    if (refused !== undefined) return { status: 409, body: JSON.stringify({ error: "built_tool_changed", message: refused }) };
    projectionChanged(database);
    return { status: 200, body: JSON.stringify({ schema: "BuiltToolRenamedV1", name: asked.to }) };
  }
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
    const before = change.scheduleId === undefined ? undefined : findSchedule(database, change.scheduleId);
    if (change.op === "new_secret" && (before?.when.kind !== "webhook" || before.status === "removed" || before.status === "declined")) return { status: 409, body: JSON.stringify({ error: "schedule_changed", message: "Only a webhook trigger has a secret." }) };
    const result = change.op === "new_secret" ? { scheduleId: before!.scheduleId } : changeSchedule(database, change);
    if (typeof result === "string") return { status: 409, body: JSON.stringify({ error: "schedule_changed", message: result }) };
    projectionChanged(database);
    if (change.op === "remove" && before?.when.kind === "webhook" && webhooks !== undefined) await forgetWebhookSecret(webhooks.credentials, before.scheduleId);
    // The address and secret of a webhook trigger show once, to the person, when it is made or given a new secret.
    const webhook = result !== undefined && (change.op === "new_secret" || change.when?.kind === "webhook") && webhooks !== undefined
      ? { address: `${webhooks.origin()}/webhooks/${result.scheduleId}`, secret: await issueWebhookSecret(webhooks.credentials, result.scheduleId) } : {};
    return { status: 200, body: JSON.stringify({ schema: "ScheduleChangedV1", op: change.op, ...webhook }) };
  }
  if (path === "/built-tools/trial") {
    const refused = startTrial(database, catalogue, JSON.parse(raw) as { readonly name: string; readonly version: number; readonly input?: unknown });
    if (refused !== undefined) return { status: 409, body: JSON.stringify({ error: "trial_refused", message: refused }) };
    projectionChanged(database);
    return { status: 200, body: JSON.stringify({ schema: "BuiltToolTrialStartedV1" }) };
  }
  const asked = JSON.parse(raw) as { readonly name: string; readonly version: number; readonly decision: BuiltToolDecisionV1 };
  const refused = decideBuiltTool(database, asked.name, asked.version, asked.decision, new Date().toISOString());
  if (refused !== undefined) return { status: 409, body: JSON.stringify({ error: "built_tool_changed", message: refused }) };
  projectionChanged(database);
  return { status: 200, body: JSON.stringify({ schema: "BuiltToolDecidedV1", name: asked.name, version: asked.version, decision: asked.decision }) };
};

/**
 * One trial run of a version that waits for review, started only by the
 * person from the review sheet. It runs as the harness that proposed it,
 * through the same invoke, so scope, approval and hold apply. It never
 * makes the version live.
 */
const startTrial = (database: DatabaseSync, catalogue: Pick<Catalogue, "invoke"> | undefined, asked: { readonly name: string; readonly version: number; readonly input?: unknown }): string | undefined => {
  const tool = typeof asked.name === "string" && Number.isSafeInteger(asked.version) ? findBuiltTool(database, asked.name, asked.version) : undefined;
  if (catalogue === undefined || tool === undefined || tool.status !== "proposed") return "Only a version that waits for review can run as a trial.";
  const input = scheduleInput(asked.input ?? {});
  if (typeof input !== "string") return input.refused;
  const attachment = database.prepare("SELECT attachment_id FROM attachments WHERE agent_id = ? AND lifecycle_state = 'attached' ORDER BY created_at DESC LIMIT 1").get(tool.proposerAgent) as { attachment_id: string } | undefined;
  if (attachment === undefined) return "The harness that proposed this tool is not attached. Attach it again to try the tool.";
  const at = new Date().toISOString();
  const connection = builtToolsConnection(database, at);
  const clientRequestId = `trial-${randomUUID()}`;
  addTrial(database, { clientRequestId, attachmentId: attachment.attachment_id, tool: tool.name, version: tool.version }, at);
  void catalogue.invoke({
    schema: "InvocationRequestV1", clientRequestId, attachmentId: attachment.attachment_id, catalogueRevision: currentAuthorityRevision(database), input: JSON.parse(input) as never,
    address: { schema: "ResourceAddressV1", authorityId: "local", connectionId: connection.connectionId, connectionGeneration: connection.generation, resourceKind: "tool", operationKey: tool.name },
  }).then((outcome) => { projectionChanged(database); if (outcome.status === "failed") console.error(JSON.stringify({ event: "trial_run_failed", reason: outcome.reason })); }, (error: unknown) => console.error(JSON.stringify({ event: "trial_run_failed", message: error instanceof Error ? error.message : String(error) })));
  return undefined;
};
