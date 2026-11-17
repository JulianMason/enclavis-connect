import type { DatabaseSync } from "node:sqlite";
import type { AgentAccess } from "../../agent-access/index.js";
import type { BuiltToolDecisionV1, BuiltToolFileV1, BuiltToolProposalRequestV1, BuiltToolsReadV1, EventHookChangeV1, ScheduleChangeV1 } from "../../contracts/built-tool-types.js";
import { changeSchedule } from "../../catalogue/schedules.js";
import { builtToolsConnection, decideBuiltTool, findBuiltTool, isBuiltToolsConnection, listBuiltTools, renameBuiltTool } from "../persistence/built-tool-store.js";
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
import { trustAmount, trustOn } from "../trust/trust-settings.js";
import { listToolConnections } from "../persistence/tool-connection-store.js";
import { STEP_RUN_MS, usesSteps } from "../../catalogue/built-tool-steps.js";
import type { CommandResponse } from "./connection-commands.js";

/** Where webhook triggers listen, and where their secrets are kept. */
export type WebhookPlace = { readonly credentials: CredentialStore; readonly origin: () => string };

/** Every built tool version and schedule for the review view, and the owner's decision on one of them. */
export const handleBuiltTools = async (path: string, raw: string, database: DatabaseSync | undefined, agents: AgentAccess, catalogue?: Pick<Catalogue, "invoke" | "propose">, webhooks?: WebhookPlace): Promise<CommandResponse | undefined> => {
  if (path !== "/built-tools/query" && path !== "/built-tools/decide" && path !== "/built-tools/schedule" && path !== "/built-tools/trial" && path !== "/built-tools/events" && path !== "/built-tools/events-change" && path !== "/built-tools/rename" && path !== "/built-tools/copy" && path !== "/built-tools/import") return undefined;
  if (database === undefined) return { status: 503, body: JSON.stringify({ error: "built_tools_unavailable" }) };
  if (path === "/built-tools/copy" || path === "/built-tools/import") {
    const request = path === "/built-tools/copy" ? copyOf(database, JSON.parse(raw) as { readonly name: string; readonly version: number; readonly to: string }) : fromFile(database, JSON.parse(raw) as { readonly text: string; readonly agentId: string });
    if (typeof request === "string") return { status: 409, body: JSON.stringify({ error: "built_tool_changed", message: request }) };
    if (catalogue?.propose === undefined) return { status: 503, body: JSON.stringify({ error: "built_tools_unavailable" }) };
    const saved = await catalogue.propose(request);
    if (saved.status === "refused") return { status: 409, body: JSON.stringify({ error: "built_tool_changed", message: saved.message }) };
    return { status: 200, body: JSON.stringify({ schema: "BuiltToolAddedV1", name: saved.name, version: saved.version }) };
  }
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
        limits: limitsOf(database, tool.source, tool.proposerAgent),
      })),
      schedules: listSchedules(database).map((schedule) => ({ ...schedule, agentLabel: agentLabelFor(snapshot, schedule.agentId), asksEachRun: trustOn(database, "ask_scheduled_runs", { agentId: schedule.agentId, scheduleId: schedule.scheduleId }), ...(schedule.proposerAgent === undefined ? {} : { proposerLabel: agentLabelFor(snapshot, schedule.proposerAgent) }) })),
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

/* The limits runBuiltTool keeps: five minutes and 200 sends a run, or for a tool with steps eight days and 2,000 sends; and the person's own limit on running calls. */
const limitsOf = (database: DatabaseSync, source: string, agentId: string): BuiltToolsReadV1["tools"][number]["limits"] => {
  const steps = usesSteps(source);
  const running = trustAmount(database, "running_call_limit", { agentId });
  return { minutes: steps ? STEP_RUN_MS / 60_000 : 5, sends: steps ? 2_000 : 200, steps, ...(running === undefined ? {} : { running }) };
};

const attachedAs = (database: DatabaseSync, agentId: string): string | undefined =>
  (database.prepare("SELECT attachment_id FROM attachments WHERE agent_id = ? AND lifecycle_state = 'attached' ORDER BY created_at DESC LIMIT 1").get(agentId) as { attachment_id: string } | undefined)?.attachment_id;

/** A copy of one version under a new name, for the same harness. It goes through every check a proposal does, and waits for the person. */
const copyOf = (database: DatabaseSync, asked: { readonly name: string; readonly version: number; readonly to: string }): BuiltToolProposalRequestV1 | string => {
  const tool = typeof asked.name === "string" && Number.isSafeInteger(asked.version) ? findBuiltTool(database, asked.name, asked.version) : undefined;
  if (tool === undefined) return "This version changed. Look again.";
  if (typeof asked.to !== "string" || !/^[a-z][a-z0-9_]{0,62}$/.test(asked.to)) return "A name starts with a small letter and has only small letters, numbers and underscores.";
  if (listBuiltTools(database).some((other) => other.name === asked.to)) return "Another built tool has that name. Choose a different one.";
  const attachmentId = attachedAs(database, tool.proposerAgent);
  if (attachmentId === undefined) return "The harness that proposed this tool is not attached. Attach it again to copy the tool.";
  return { attachmentId, byPerson: true, name: asked.to, description: tool.description, inputSchema: tool.inputSchema, source: tool.source, hosts: tool.hosts, class: tool.class, connections: tool.connections.map((use) => ({ alias: use.alias, connection: use.connectionId, placement: use.placement })) };
};

/**
 * A tool from a file the person brings in, for the harness they choose. Each
 * connection is found by its label on this Mac, and the proposal then goes
 * through every check, the harness's own scope included. The same name as a
 * tool here becomes its next version.
 */
const fromFile = (database: DatabaseSync, asked: { readonly text: string; readonly agentId: string }): BuiltToolProposalRequestV1 | string => {
  let file: Partial<BuiltToolFileV1> | undefined;
  try { file = JSON.parse(typeof asked.text === "string" ? asked.text : "") as Partial<BuiltToolFileV1>; } catch { file = undefined; }
  if (file?.schema !== "EnclavisBuiltToolV1" || !Array.isArray(file.connections)) return "This is not a built tool file. Paste a tool copied with Copy to share.";
  const attachmentId = typeof asked.agentId === "string" ? attachedAs(database, asked.agentId) : undefined;
  if (attachmentId === undefined) return "Choose a harness that is attached.";
  const connected = listToolConnections(database).filter((row) => row.lifecycleState === "connected" && !isBuiltToolsConnection(row));
  const connections = [];
  for (const use of file.connections) {
    const label = typeof use?.connection === "string" ? use.connection : "";
    const found = connected.find((row) => row.label.toLowerCase() === label.toLowerCase());
    if (found === undefined) return `No connection here is named ${label || "as the file says"}. Add it, or rename yours to match, then bring the tool in again.`;
    connections.push({ alias: use.alias, connection: found.connectionId, placement: use.placement });
  }
  return { attachmentId, byPerson: true, name: file.name, description: file.description, inputSchema: file.inputSchema, source: file.source, hosts: file.hosts, class: file.class, connections };
};

/**
 * One trial run of a version that waits for review, started only by the
 * person from the review sheet. It runs as the harness that proposed it,
 * through the same invoke, so scope, approval and hold apply. It never
 * makes the version live.
 */
const startTrial = (database: DatabaseSync, catalogue: Pick<Catalogue, "invoke" | "propose"> | undefined, asked: { readonly name: string; readonly version: number; readonly input?: unknown }): string | undefined => {
  const tool = typeof asked.name === "string" && Number.isSafeInteger(asked.version) ? findBuiltTool(database, asked.name, asked.version) : undefined;
  if (catalogue === undefined || tool === undefined || tool.status !== "proposed") return "Only a version that waits for review can run as a trial.";
  const input = scheduleInput(asked.input ?? {});
  if (typeof input !== "string") return input.refused;
  const attachmentId = attachedAs(database, tool.proposerAgent);
  if (attachmentId === undefined) return "The harness that proposed this tool is not attached. Attach it again to try the tool.";
  const at = new Date().toISOString();
  const connection = builtToolsConnection(database, at);
  const clientRequestId = `trial-${randomUUID()}`;
  addTrial(database, { clientRequestId, attachmentId, tool: tool.name, version: tool.version }, at);
  void catalogue.invoke({
    schema: "InvocationRequestV1", clientRequestId, attachmentId, catalogueRevision: currentAuthorityRevision(database), input: JSON.parse(input) as never,
    address: { schema: "ResourceAddressV1", authorityId: "local", connectionId: connection.connectionId, connectionGeneration: connection.generation, resourceKind: "tool", operationKey: tool.name },
  }).then((outcome) => { projectionChanged(database); if (outcome.status === "failed") console.error(JSON.stringify({ event: "trial_run_failed", reason: outcome.reason })); }, (error: unknown) => console.error(JSON.stringify({ event: "trial_run_failed", message: error instanceof Error ? error.message : String(error) })));
  return undefined;
};
