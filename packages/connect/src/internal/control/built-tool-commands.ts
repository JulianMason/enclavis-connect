import type { DatabaseSync } from "node:sqlite";
import type { AgentAccess } from "../../agent-access/index.js";
import type { BuiltToolDecisionV1, BuiltToolFileV1, BuiltToolProposalRequestV1, BuiltToolRunV1, BuiltToolsReadV1, EventHookChangeV1, ScheduleChangeV1, SchedulePublicV1, ScheduleV1 } from "../../contracts/built-tool-types.js";
import type { InvocationOutcomeV1 } from "../../contracts/types.js";
import { changeSchedule } from "../../catalogue/schedules.js";
import { builtToolsConnection, decideBuiltTool, findBuiltTool, isBuiltToolsConnection, listBuiltTools, needsOf, renameBuiltTool, savedByAll, waitingBuiltTools } from "../persistence/built-tool-store.js";
import { randomUUID } from "node:crypto";
import type { Catalogue } from "../../catalogue/index.js";
import { scheduleInput } from "../../catalogue/schedules.js";
import { forgetWebhookSecret, issueWebhookSecret } from "../../catalogue/webhook-trigger.js";
import { changeEventHook, readEventHooks } from "../../catalogue/event-hooks.js";
import { CONNECT_EVENTS, toolEventsSummary } from "../../catalogue/tool-events.js";
import { toolWords } from "../../contracts/operation-label.js";
import type { CredentialStore } from "../credentials/os-credential-store.js";
import { findSchedule } from "../persistence/schedule-store.js";
import { currentAuthorityRevision } from "../persistence/authority-revision.js";
import { addTrial } from "../persistence/trial-store.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import { pastScheduleRuns, schedulesOfTools, scriptSchedules, waitingSchedules } from "../persistence/schedule-store.js";
import { roomWakeCertified } from "../../agent-access/channel-wake.js";

const SCHEDULES_PER_TOOL = 50;
const publicOf = (database: DatabaseSync, scheduleId: string): { readonly public?: SchedulePublicV1 } => {
  const route = routeOfSchedule(database, scheduleId);
  if (route === undefined) return {};
  const label = listToolConnections(database).find((row) => row.connectionId === route.setupConnection)?.label;
  const setup = route.setupState === undefined ? undefined : { state: route.setupState, ...(route.setupSaid === undefined ? {} : { said: route.setupSaid }), ...(route.setupConnection === undefined ? {} : { connectionId: route.setupConnection }), ...(label === undefined ? {} : { connectionLabel: label }), ...(route.setupTarget === undefined ? {} : { target: route.setupTarget }) };
  return { public: { address: route.publicUrl, provider: route.provider, ...(setup === undefined ? {} : { setup }) } };
};
/* A script's tool path in plain words: what the tool does, and the connection it is in. */
const toolLabelOf = (labels: readonly string[], path: string): string => {
  const at = path.indexOf(".");
  const source = labels.find((label) => (label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "tools") === path.slice(0, at));
  return `${toolWords(path.slice(at + 1))}${source === undefined ? "" : ` in ${source}`}`;
};
import { agentLabelFor } from "../projection/agent-label.js";
import { enclavisChatAgentId } from "../agents/enclavis-chat-caller.js";
import { TRUST, trustAmount, trustOn } from "../trust/trust-settings.js";
import { listToolConnections } from "../persistence/tool-connection-store.js";
import { STEP_RUN_MS, usesSteps } from "../../catalogue/built-tool-steps.js";
import { actionKey } from "../../catalogue/built-tool-folder.js";
import type { CommandResponse } from "./connection-commands.js";
import { handleToolData } from "./built-tool-data-commands.js";
import { handleToolSource } from "./built-tool-source-commands.js";
import { moveToolData } from "../persistence/built-tool-data.js";
import { packagesOf } from "../persistence/npm-package-store.js";
import { openScreen } from "./built-tool-screen.js";
import { fitVersions, summaryOf, toolFiles, toolPage } from "./built-tool-read.js";
import { DELEGATION_AGENT, harnessTokens, makeHarnessToken, makeModelDelegation, modelDelegations, revokeHarnessToken, revokeModelDelegation, rotateHarnessToken } from "../persistence/harness-token-store.js";
import { commandLink, linkCommand } from "../cli/command-link.js";
import { changePublicWebhook, dropPublicWebhook } from "./webhook-public-commands.js";
import { routeOfSchedule } from "../persistence/webhook-route-store.js";
import { setupWaiting } from "../../catalogue/webhook-registration.js";
import { SIGNED_OUT, type WebhookRoutes } from "../adapters/enclavis/webhook-routes.js";

/* A harness's named tokens: the list, a new one shown once, or one revoked. The connect command the tokens are for can be put on PATH from here too. */
const handleTokens = (path: string, raw: string, database: DatabaseSync): CommandResponse => {
  const asked = JSON.parse(raw) as { readonly op?: "make" | "delegate" | "revoke" | "rotate" | "link_command"; readonly agentId: string; readonly name?: string; readonly lifetimeMs?: number | null; readonly tokenId?: string; readonly overlapMs?: number; readonly models?: readonly string[] };
  // Model delegations live with the tokens under one agent id no harness has: listed, issued once, revoked by id or label.
  if (asked.agentId === DELEGATION_AGENT && path === "/built-tools/tokens") return { status: 200, body: JSON.stringify({ schema: "ModelDelegationsV1", delegations: modelDelegations(database) }) };
  if (asked.agentId === DELEGATION_AGENT && asked.op === "revoke") { const revoked = revokeModelDelegation(database, asked.tokenId ?? asked.name ?? ""); if (revoked) projectionChanged(database); return { status: 200, body: JSON.stringify({ schema: "HarnessTokenChangedV1", op: "revoke", revoked }) }; }
  if (asked.op === "delegate") {
    const issued = makeModelDelegation(database, asked.name ?? "", asked.lifetimeMs ?? undefined, asked.models);
    if ("refused" in issued) return { status: 409, body: JSON.stringify({ error: "token_refused", message: issued.refused }) };
    projectionChanged(database);
    return { status: 200, body: JSON.stringify({ schema: "HarnessTokenChangedV1", op: "delegate", token: issued.token, delegation: issued.made }) };
  }
  if (path === "/built-tools/tokens") return { status: 200, body: JSON.stringify({ schema: "HarnessTokensV1", agentId: asked.agentId, tokens: harnessTokens(database, asked.agentId), cap: trustAmount(database, "token_lifetime", { agentId: asked.agentId }) ?? null, command: commandLink() }) };
  if (asked.op === "link_command") {
    const linked = linkCommand();
    return "refused" in linked ? { status: 409, body: JSON.stringify({ error: "command_link_refused", message: linked.refused }) } : { status: 200, body: JSON.stringify({ schema: "HarnessTokenChangedV1", op: "link_command", path: linked.path }) };
  }
  if (asked.op === "revoke") {
    const revoked = asked.tokenId !== undefined && revokeHarnessToken(database, asked.agentId, asked.tokenId);
    if (revoked) projectionChanged(database);
    return { status: 200, body: JSON.stringify({ schema: "HarnessTokenChangedV1", op: "revoke", revoked }) };
  }
  const made = asked.op === "rotate" ? rotateHarnessToken(database, asked.agentId, asked.tokenId ?? "", asked.overlapMs ?? 0) : makeHarnessToken(database, asked.agentId, asked.name ?? "", asked.lifetimeMs ?? null);
  if ("refused" in made) return { status: 409, body: JSON.stringify({ error: "token_refused", message: made.refused }) };
  projectionChanged(database);
  return { status: 200, body: JSON.stringify({ schema: "HarnessTokenChangedV1", op: asked.op === "rotate" ? "rotate" : "make", token: made.token, made: made.made, ...("oldEndsAt" in made ? { oldEndsAt: made.oldEndsAt } : {}) }) };
};

/** Where webhook triggers listen, and where their secrets are kept. */
export type WebhookPlace = { readonly credentials: CredentialStore; readonly origin: () => string; readonly routes?: WebhookRoutes };

/** Every built tool version and schedule for the review view, and the owner's decision on one of them. */
export const handleBuiltTools = async (path: string, raw: string, database: DatabaseSync | undefined, agents: AgentAccess, catalogue?: Pick<Catalogue, "invoke" | "propose">, webhooks?: WebhookPlace): Promise<CommandResponse | undefined> => {
  if (path === "/built-tools/tokens" || path === "/built-tools/tokens-change") return database === undefined ? { status: 503, body: JSON.stringify({ error: "built_tools_unavailable" }) } : handleTokens(path, raw, database);
  if (path === "/built-tools/data" || path === "/built-tools/data-change") return database === undefined ? { status: 503, body: JSON.stringify({ error: "built_tools_unavailable" }) } : handleToolData(path, raw, database);
  if (path === "/built-tools/source") return database === undefined ? { status: 503, body: JSON.stringify({ error: "built_tools_unavailable" }) } : handleToolSource(raw, database, webhooks?.credentials, catalogue);
  if (path !== "/built-tools/query" && path !== "/built-tools/files" && path !== "/built-tools/decide" && path !== "/built-tools/schedule" && path !== "/built-tools/trial" && path !== "/built-tools/events" && path !== "/built-tools/events-change" && path !== "/built-tools/rename" && path !== "/built-tools/copy" && path !== "/built-tools/import" && path !== "/built-tools/restore" && path !== "/built-tools/skill" && path !== "/built-tools/run" && path !== "/built-tools/screen") return undefined;
  if (database === undefined) return { status: 503, body: JSON.stringify({ error: "built_tools_unavailable" }) };
  if (path === "/built-tools/copy" || path === "/built-tools/import") {
    const request = path === "/built-tools/copy" ? copyOf(database, JSON.parse(raw) as { readonly name: string; readonly version: number; readonly to: string }) : fromFile(database, JSON.parse(raw) as { readonly text: string; readonly agentId: string; readonly message?: string });
    if (typeof request === "string") return { status: 409, body: JSON.stringify({ error: "built_tool_changed", message: request }) };
    if (catalogue?.propose === undefined) return { status: 503, body: JSON.stringify({ error: "built_tools_unavailable" }) };
    const saved = await catalogue.propose(request);
    if (saved.status === "refused") return { status: 409, body: JSON.stringify({ error: "built_tool_changed", message: saved.message }) };
    return { status: 200, body: JSON.stringify({ schema: "BuiltToolAddedV1", name: saved.name, version: saved.version }) };
  }
  if (path === "/built-tools/restore" || path === "/built-tools/skill") {
    const asked = JSON.parse(raw) as { readonly name: string; readonly version: number; readonly skill?: string; readonly text?: string };
    const request = path === "/built-tools/restore" ? restoreOf(database, asked) : skillChange(database, asked);
    if (typeof request === "string") return { status: 409, body: JSON.stringify({ error: "built_tool_changed", message: request }) };
    if (catalogue?.propose === undefined) return { status: 503, body: JSON.stringify({ error: "built_tools_unavailable" }) };
    const saved = await catalogue.propose(request);
    if (saved.status === "refused") return { status: 409, body: JSON.stringify({ error: "built_tool_changed", message: saved.message }) };
    // The person asked for this folder back with their own click, so the copy goes live as theirs. A changed skill is live when the version it changed was.
    const wasLive = path === "/built-tools/restore" || findBuiltTool(database, asked.name, asked.version)?.status === "live";
    const live = !wasLive || findBuiltTool(database, saved.name, saved.version)?.status === "live" ? undefined : decideBuiltTool(database, saved.name, saved.version, "make_live", new Date().toISOString());
    if (live !== undefined) return { status: 409, body: JSON.stringify({ error: "built_tool_changed", message: live }) };
    projectionChanged(database);
    return { status: 200, body: JSON.stringify({ schema: path === "/built-tools/restore" ? "BuiltToolRestoredV1" : "BuiltToolSkillChangedV1", name: saved.name, version: saved.version }) };
  }
  if (path === "/built-tools/run") {
    const ran = await runByHand(database, catalogue, JSON.parse(raw) as { readonly name: string; readonly action?: string; readonly input?: unknown });
    if (typeof ran === "string") return { status: 409, body: JSON.stringify({ error: "run_refused", message: ran }) };
    projectionChanged(database);
    return { status: 200, body: JSON.stringify(ran) };
  }
  if (path === "/built-tools/screen") {
    const name = (JSON.parse(raw) as { readonly name: string }).name;
    const opened = await openScreen(database, name, (input, action) => runByHand(database, catalogue, { name, input, ...(action === undefined ? {} : { action }) }, "screen"));
    if (typeof opened !== "string") return { status: 409, body: JSON.stringify({ error: "screen_refused", message: opened.refused }) };
    return { status: 200, body: JSON.stringify({ schema: "BuiltToolScreenV1", url: opened }) };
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
    moveToolData(asked.name, asked.to);
    projectionChanged(database);
    return { status: 200, body: JSON.stringify({ schema: "BuiltToolRenamedV1", name: asked.to }) };
  }
  if (path === "/built-tools/query") {
    const snapshot = await agents.snapshot({});
    const savedBy = savedByAll(database);
    const connectionLabels = new Map((database.prepare("SELECT connection_id, label FROM tool_connections").all() as { connection_id: string; label: string }[]).map((row) => [row.connection_id, row.label] as const));
    // File text and input schemas stay out: the Files query reads one version's folder when the sheet needs it.
    // The list pages by whole tools, so no tool is ever cut off; each tool keeps its newest SCHEDULES_PER_TOOL schedules.
    const asked = (raw.trim() === "" ? {} : JSON.parse(raw)) as { readonly start?: number; readonly show?: string };
    const every = listBuiltTools(database);
    const page = toolPage(every, asked.start ?? 0, asked.show);
    const onPage = new Set(page.names);
    const { schedules, left } = schedulesOfTools(database, page.names, SCHEDULES_PER_TOOL);
    const { tools, older } = fitVersions(every.filter((tool) => onPage.has(tool.name)).map((tool) => ({
      ...summaryOf(tool),
      proposerLabel: agentLabelFor(snapshot, tool.proposerAgent),
      savedByLabel: ((actor) => actor === "owner" ? "You" : agentLabelFor(snapshot, actor))(savedBy.get(`${tool.name}:${tool.version}`) ?? tool.proposerAgent),
      connectionLabels: Object.fromEntries(tool.connections.map((use) => [use.alias, connectionLabels.get(use.connectionId) ?? "Removed connection"])),
      limits: limitsOf(database, tool.source, tool.proposerAgent),
    })));
    const readOf = (schedule: ScheduleV1) => ({ ...schedule, agentLabel: agentLabelFor(snapshot, schedule.agentId), asksEachRun: trustOn(database, "ask_scheduled_runs", { agentId: schedule.agentId, scheduleId: schedule.scheduleId }), ...publicOf(database, schedule.scheduleId), ...(schedule.proposerAgent === undefined ? {} : { proposerLabel: agentLabelFor(snapshot, schedule.proposerAgent) }) });
    const read: BuiltToolsReadV1 = {
      schema: "BuiltToolsReadV1",
      tools,
      older,
      page: { start: page.start, ...(page.next === undefined ? {} : { next: page.next }), total: page.total },
      waiting: waitingBuiltTools(database) + waitingSchedules(database),
      schedulesLeft: left,
      ...((said) => said === undefined ? {} : { publicUnavailable: { said, signIn: said === SIGNED_OUT } })(webhooks?.routes === undefined ? "Webhooks from the internet need Enclavis, which this Connect does not use." : webhooks.routes.unavailable()),
      publicSetup: { connections: listToolConnections(database).filter((row) => row.lifecycleState === "connected" && row.enabled && row.credentialKind === "api_key").map((row) => ({ connectionId: row.connectionId, label: row.label })), waiting: setupWaiting() },
      schedules: schedules.map(readOf),
      scripts: scriptSchedules(database).map((schedule) => ({ ...readOf(schedule), toolLabels: (schedule.script?.tools ?? []).map((tool) => toolLabelOf([...connectionLabels.values()], tool)), holdsReading: roomWakeCertified(schedule.agentId) })),
      pastRuns: pastScheduleRuns(database).map(({ agentId, ...run }) => ({ ...run, agentLabel: agentLabelFor(snapshot, agentId) })),
      events: Object.fromEntries(page.names.map((name) => { const summary = toolEventsSummary(database, name); return [name, { sent: summary.sent, listeners: summary.listeners.map((item) => ({ event: item.event, status: item.status, label: item.kind === "tool" ? toolWords(item.tool ?? "") : agentLabelFor(snapshot, item.agentId ?? "") })) }] as const; })),
      eventNames: [...CONNECT_EVENTS, ...(database.prepare("SELECT DISTINCT name FROM tool_events WHERE tool_name <> 'connect' ORDER BY name LIMIT 500").all() as { name: string }[]).map((row) => row.name)],
      harnesses: [...new Set((database.prepare("SELECT agent_id FROM attachments WHERE lifecycle_state = 'attached' ORDER BY agent_id").all() as { agent_id: string }[]).map((row) => row.agent_id).filter((agentId) => agentId !== enclavisChatAgentId))].map((agentId) => ({ agentId, label: agentLabelFor(snapshot, agentId) })),
    };
    return { status: 200, body: JSON.stringify(read) };
  }
  if (path === "/built-tools/files") {
    const asked = JSON.parse(raw) as { readonly name: string; readonly version: number; readonly texts?: "all" | "skills" | readonly string[]; readonly against?: number };
    const tool = findBuiltTool(database, asked.name, asked.version);
    const other = asked.against === undefined ? undefined : findBuiltTool(database, asked.name, asked.against);
    if (tool === undefined || asked.against !== undefined && other === undefined) return { status: 409, body: JSON.stringify({ error: "built_tool_changed", message: "This version changed. Look again." }) };
    const packages = packagesOf(database, tool);
    return { status: 200, body: JSON.stringify({ ...toolFiles(tool, asked.texts, other, needsOf(database, tool)?.map(({ connectionId: _id, ...need }) => need)), ...(packages.length === 0 ? {} : { packages }) }) };
  }
  if (path === "/built-tools/schedule") {
    const change = JSON.parse(raw) as ScheduleChangeV1;
    const before = change.scheduleId === undefined ? undefined : findSchedule(database, change.scheduleId);
    if (change.op === "public") return changePublicWebhook(database, webhooks, before, change);
    if (change.op === "new_secret" && (before?.when.kind !== "webhook" || before.status === "removed" || before.status === "declined")) return { status: 409, body: JSON.stringify({ error: "schedule_changed", message: "Only a webhook trigger has a secret." }) };
    const result = change.op === "new_secret" ? { scheduleId: before!.scheduleId } : changeSchedule(database, change);
    if (typeof result === "string") return { status: 409, body: JSON.stringify({ error: "schedule_changed", message: result }) };
    projectionChanged(database);
    if (change.op === "remove" && before?.when.kind === "webhook" && webhooks !== undefined) { await dropPublicWebhook(database, webhooks, before.scheduleId); await forgetWebhookSecret(webhooks.credentials, before.scheduleId); }
    // The address and secret of a webhook trigger show once, to the person, when it is made or given a new secret.
    const webhook = result !== undefined && (change.op === "new_secret" || change.when?.kind === "webhook") && webhooks !== undefined
      ? { address: `${webhooks.origin()}/webhooks/${result.scheduleId}`, secret: await issueWebhookSecret(webhooks.credentials, result.scheduleId) } : {};
    return { status: 200, body: JSON.stringify({ schema: "ScheduleChangedV1", op: change.op, ...webhook }) };
  }
  if (path === "/built-tools/trial") {
    const refused = startTrial(database, catalogue, JSON.parse(raw) as { readonly name: string; readonly version: number; readonly action?: string; readonly input?: unknown });
    if (refused !== undefined) return { status: 409, body: JSON.stringify({ error: "trial_refused", message: refused }) };
    projectionChanged(database);
    return { status: 200, body: JSON.stringify({ schema: "BuiltToolTrialStartedV1" }) };
  }
  const asked = JSON.parse(raw) as { readonly name: string; readonly version: number; readonly decision: BuiltToolDecisionV1; readonly packages?: readonly string[] };
  const refused = decideBuiltTool(database, asked.name, asked.version, asked.decision, new Date().toISOString(), "owner", asked.packages ?? []);
  if (refused !== undefined) return { status: 409, body: JSON.stringify({ error: "built_tool_changed", message: refused }) };
  projectionChanged(database);
  return { status: 200, body: JSON.stringify({ schema: "BuiltToolDecidedV1", name: asked.name, version: asked.version, decision: asked.decision }) };
};

/* The limits runBuiltTool keeps: the Trust page's run time and 200 sends a run, or for a tool with steps eight days and 2,000 sends; the person's own limit on running calls; and the folder's files and size. */
const limitsOf = (database: DatabaseSync, source: string, agentId: string): BuiltToolsReadV1["tools"][number]["limits"] => {
  const steps = usesSteps(source);
  const running = trustAmount(database, "running_call_limit", { agentId });
  const runTime = trustAmount(database, "run_time", { agentId }) ?? TRUST.run_time.value;
  const files = trustAmount(database, "tool_files", { agentId }) ?? TRUST.tool_files.value;
  const kib = trustAmount(database, "tool_size", { agentId }) ?? TRUST.tool_size.value;
  return { minutes: steps ? STEP_RUN_MS / 60_000 : runTime / 60_000, sends: steps ? 2_000 : 200, steps, ...(running === undefined ? {} : { running }), files, kib };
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
  return { attachmentId, byPerson: true, name: asked.to, description: tool.description, inputSchema: tool.inputSchema, source: tool.source, files: tool.files, message: `Copied from ${tool.name} version ${tool.version}`, hosts: tool.hosts, class: tool.class, connections: tool.connections.map((use) => ({ alias: use.alias, connection: use.connectionId, placement: use.placement })) };
};

/** An older version's whole folder saved again as the newest, through every check a proposal does. The person's own click makes it live. */
const restoreOf = (database: DatabaseSync, asked: { readonly name: string; readonly version: number }): BuiltToolProposalRequestV1 | string => {
  const tool = typeof asked.name === "string" && Number.isSafeInteger(asked.version) ? findBuiltTool(database, asked.name, asked.version) : undefined;
  if (tool === undefined) return "This version changed. Look again.";
  const attachmentId = attachedAs(database, tool.proposerAgent);
  if (attachmentId === undefined) return "The harness that proposed this tool is not attached. Attach it again to restore a version.";
  return { attachmentId, byPerson: true, name: tool.name, description: tool.description, inputSchema: tool.inputSchema, source: tool.source, files: tool.files, message: `Restored version ${tool.version}`, hosts: tool.hosts, class: tool.class, connections: tool.connections.map((use) => ({ alias: use.alias, connection: use.connectionId, placement: use.placement })) };
};

/** The newest version with one skill added, changed or, with no text, removed. It saves as a new version through every check a proposal does. */
const skillChange = (database: DatabaseSync, asked: { readonly name: string; readonly version: number; readonly skill?: string; readonly text?: string }): BuiltToolProposalRequestV1 | string => {
  const tool = typeof asked.name === "string" && Number.isSafeInteger(asked.version) ? findBuiltTool(database, asked.name, asked.version) : undefined;
  if (tool === undefined || listBuiltTools(database).find((item) => item.name === tool.name)?.version !== tool.version) return "This tool changed. Look again.";
  const attachmentId = attachedAs(database, tool.proposerAgent);
  if (attachmentId === undefined) return "The harness that proposed this tool is not attached. Attach it again to change a skill.";
  const path = `skills/${String(asked.skill)}.md`;
  const before = tool.files[path];
  const text = asked.text?.trim() === "" ? undefined : asked.text;
  if (text === before) return "Nothing changed.";
  const { [path]: _gone, ...others } = tool.files;
  const files = text === undefined ? others : { ...others, [path]: text };
  const message = `${text === undefined ? "Removed" : before === undefined ? "Added" : "Changed"} skill ${String(asked.skill)}`;
  return { attachmentId, byPerson: true, name: tool.name, description: tool.description, inputSchema: tool.inputSchema, source: tool.source, files, message, hosts: tool.hosts, class: tool.class, connections: tool.connections.map((use) => ({ alias: use.alias, connection: use.connectionId, placement: use.placement })) };
};

/**
 * A tool from a file the person brings in, for the harness they choose. Each
 * connection is found by its label on this Mac, and the proposal then goes
 * through every check, the harness's own scope included. The same name as a
 * tool here becomes its next version. Community installs name where it came from.
 */
const fromFile = (database: DatabaseSync, asked: { readonly text: string; readonly agentId: string; readonly message?: string }): BuiltToolProposalRequestV1 | string => {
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
  return { attachmentId, byPerson: true, name: file.name, description: file.description, inputSchema: file.inputSchema, source: file.source, ...(file.files === undefined ? {} : { files: file.files }), message: asked.message ?? "Brought in from a file", hosts: file.hosts, class: file.class, connections };
};

/**
 * One trial run of a version that waits for review, started only by the
 * person from the review sheet. It runs as the harness that proposed it,
 * through the same invoke, so scope, approval and hold apply. It never
 * makes the version live.
 */
/* The catalogue key one run calls: the tool, or the action it names when the tool has actions. */
const startTrial = (database: DatabaseSync, catalogue: Pick<Catalogue, "invoke" | "propose"> | undefined, asked: { readonly name: string; readonly version: number; readonly action?: string; readonly input?: unknown }): string | undefined => {
  const tool = typeof asked.name === "string" && Number.isSafeInteger(asked.version) ? findBuiltTool(database, asked.name, asked.version) : undefined;
  if (catalogue === undefined || tool === undefined || tool.status !== "proposed") return "Only a version that waits for review can run as a trial.";
  const called = actionKey(tool, asked.action);
  if (typeof called === "string") return called;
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
    address: { schema: "ResourceAddressV1", authorityId: "local", connectionId: connection.connectionId, connectionGeneration: connection.generation, resourceKind: "tool", operationKey: called.key },
  }).then((outcome) => { projectionChanged(database); if (outcome.status === "failed") console.error(JSON.stringify({ event: "trial_run_failed", reason: outcome.reason })); }, (error: unknown) => console.error(JSON.stringify({ event: "trial_run_failed", message: error instanceof Error ? error.message : String(error) })));
  return undefined;
};

/** What a hand run gives back: the result inline, or where to find it. */
const runOf = (outcome: InvocationOutcomeV1): BuiltToolRunV1 => {
  const base = { schema: "BuiltToolRunV1", reference: outcome.invocationId } as const;
  if (outcome.status === "continuation") return { ...base, status: "waiting", message: "This run waits for your answer. Answer it in Activity." };
  if (outcome.status === "failed") return { ...base, status: "failed", message: outcome.message };
  if (outcome.status === "effect_unknown") return { ...base, status: "unknown", message: "Connect lost the run before it finished. Look in Activity for what it did." };
  return outcome.output.kind === "inline_json" ? { ...base, status: "completed", result: outcome.output.canonicalJson } : { ...base, status: "completed", message: "The result is a file. Open it in Activity." };
};

/**
 * The person runs the live version from the tool's page. It runs as the
 * harness that proposed it, through the same invoke as any call, so scope,
 * approval and hold apply, and Activity says the person started it by hand,
 * or that the tool's own screen did.
 * A long run keeps going after a minute, and Activity shows how it ends.
 */
const runByHand = async (database: DatabaseSync, catalogue: Pick<Catalogue, "invoke" | "propose"> | undefined, asked: { readonly name: string; readonly action?: string; readonly input?: unknown }, kind: "hand" | "screen" = "hand"): Promise<BuiltToolRunV1 | string> => {
  const tool = typeof asked.name === "string" ? listBuiltTools(database).find((item) => item.name === asked.name && item.status === "live") : undefined;
  if (catalogue === undefined || tool === undefined) return "Only a live tool runs by hand. Make a version live first.";
  const called = actionKey(tool, asked.action);
  if (typeof called === "string") return called;
  const input = scheduleInput(asked.input ?? {});
  if (typeof input !== "string") return input.refused;
  const attachmentId = attachedAs(database, tool.proposerAgent);
  if (attachmentId === undefined) return "The harness that proposed this tool is not attached. Attach it again to run the tool.";
  const at = new Date().toISOString();
  const connection = builtToolsConnection(database, at);
  const clientRequestId = `${kind}-${randomUUID()}`;
  addTrial(database, { clientRequestId, attachmentId, tool: tool.name, version: tool.version, kind }, at);
  const outcome = catalogue.invoke({
    schema: "InvocationRequestV1", clientRequestId, attachmentId, catalogueRevision: currentAuthorityRevision(database), input: JSON.parse(input) as never,
    address: { schema: "ResourceAddressV1", authorityId: "local", connectionId: connection.connectionId, connectionGeneration: connection.generation, resourceKind: "tool", operationKey: called.key },
  }).then(runOf, (error: unknown): BuiltToolRunV1 => ({ schema: "BuiltToolRunV1", status: "failed", message: error instanceof Error ? error.message : String(error) }));
  let timer: number | undefined;
  const later = new Promise<undefined>((resolve) => { timer = Number(setTimeout(resolve, 60_000)); });
  const ran = await Promise.race([outcome, later]);
  clearTimeout(timer);
  if (ran !== undefined) return ran;
  const reference = (database.prepare("SELECT invocation_id FROM trial_runs WHERE client_request_id = ?").get(clientRequestId) as { invocation_id: string | null } | undefined)?.invocation_id ?? undefined;
  return { schema: "BuiltToolRunV1", status: "running", ...(reference === undefined ? {} : { reference }), message: "This run is still going. Activity shows how it ends." };
};
