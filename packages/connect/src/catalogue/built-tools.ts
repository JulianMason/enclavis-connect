import type { DatabaseSync } from "node:sqlite";
import type { BuiltToolConnectionV1, BuiltToolPlacementV1, BuiltToolProposalRequestV1, BuiltToolProposalV1, BuiltToolStagedV1 } from "../contracts/built-tool-types.js";
import type { ContractJsonObjectV1, InvocationOutcomeV1, InvocationRequestV1 } from "../contracts/types.js";
import { findAttachedById } from "../internal/persistence/attachment-store.js";
import { TRUST, trustAmount, trustOn, trustPlaceFor } from "../internal/trust/trust-settings.js";
import { builtToolRecipe, builtToolRows, decideBuiltTool, findBuiltTool, NO_REVIEW_ACTOR, isBuiltToolsConnection, listBuiltTools, needsOf, ownsKey, recordBuiltToolEvent, saveBuiltToolProposal, toolActions, toolNameOf, toolNeeds } from "../internal/persistence/built-tool-store.js";
import { holdsSends } from "../internal/persistence/held-call-store.js";
import { markStepSending } from "../internal/persistence/built-tool-step-store.js";
import { scheduleWithdrawn } from "../internal/persistence/schedule-store.js";
import { projectionChanged } from "../internal/persistence/projection-changes.js";
import { listToolConnections, type CatalogueToolRow, type ToolConnectionRow } from "../internal/persistence/tool-connection-store.js";
import type { CredentialStore } from "../internal/credentials/os-credential-store.js";
import type { CredentialEgress } from "../internal/upstream/credential-egress.js";
import type { ToolCallResult } from "../internal/upstream/mcp-client.js";
import { CODE_RUNNER_UNAVAILABLE, loadConductorRuntime } from "../internal/conductor/conductor-runtime-loader.js";
import { builtToolSteps, changeFingerprint, STEP_RUN_MS, STOPPED_TEXT, usesSteps } from "./built-tool-steps.js";
import { codeModeEgress, declaredHosts } from "./code-mode-egress.js";
import { bundled, checkedFolder, checkedMessage, saveRequest } from "./built-tool-folder.js";
import { packagesFor, storedPackages } from "./built-tool-packages.js";
import { eventRecorder } from "./tool-events.js";
import { builtToolRuns } from "./built-tool-runs.js";
import { toolData } from "../internal/persistence/built-tool-data.js";
import { packagesOf } from "../internal/persistence/npm-package-store.js";

/** The caller's harness, Toolkit and removal check for sending through one connection; `reads` is false for a tool that changes something. */
export type HttpGate = (attachmentId: string, reads: boolean) => (connection: ToolConnectionRow) => string | undefined;

const namePattern = /^[a-z][a-z0-9_]{0,62}$/;
const placementName = /^[a-z0-9_-]{1,64}$/;
const loopback = new Set(["127.0.0.1", "[::1]", "localhost"]);
const aliasPattern = /^[a-z][a-z0-9_]{0,31}$/;
const defaultPlacement: BuiltToolPlacementV1 = { in: "header", name: "authorization" };
const isObject = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);
const parsed = (text: string): unknown => { try { return JSON.parse(text) as unknown; } catch { return undefined; } };
const urlOf = (text: string): URL | undefined => { try { return new URL(text.includes("://") ? text : `https://${text}`); } catch { return undefined; } };
const refusal = (message: string): Error => Object.assign(new Error(message), { name: "ConnectRefusal" });
const refused = (message: string): BuiltToolProposalV1 => ({ schema: "BuiltToolProposalV1", status: "refused", message });
const placementOf = (value: unknown): BuiltToolPlacementV1 | undefined => {
  if (value === undefined) return defaultPlacement;
  return isObject(value) && (value.in === "header" || value.in === "query" || value.in === "body") && typeof value.name === "string" && placementName.test(value.name.toLowerCase()) ? { in: value.in, name: value.name.toLowerCase() } : undefined;
};

/** A proposal as a harness sent it, bound to the caller Connect knows, never to an id in the input. */
export const proposalFrom = (attachmentId: string, input: unknown): BuiltToolProposalRequestV1 => {
  const record = isObject(input) ? input : {};
  return { attachmentId, name: record.name, description: record.description, inputSchema: record.inputSchema, source: record.source, hosts: record.hosts, connections: record.connections, class: record.class, files: record.files, message: record.message };
};

/**
 * Checks a proposal hard and saves it as a waiting version. Nothing is
 * callable until the owner makes it live. Hosts must belong to the named
 * connections, so a key never goes to a host its own connection does not own.
 */
export const proposeBuiltTool = async (database: DatabaseSync, request: BuiltToolProposalRequestV1, gate: HttpGate): Promise<BuiltToolProposalV1> => {
  const attachment = findAttachedById(database, request.attachmentId);
  if (attachment === undefined) return refused("Only an attached harness can propose a tool.");
  const { name, description, source } = request;
  if (typeof name !== "string" || !namePattern.test(name)) return refused("name must start with a letter and hold only lower case letters, digits and underscores, at most 63 characters.");
  if (name === "connect") return refused("connect is Connect's own name for its events. Choose another name.");
  if (typeof description !== "string" || description.trim().length === 0 || description.length > 200 || /[\r\n]/.test(description)) return refused("description must be one line of at most 200 characters.");
  if (typeof source !== "string" || source.trim().length === 0) return refused("source must be the program, main.js of the tool's folder.");
  const files = checkedFolder(database, attachment.agentId, source, request.files);
  if (typeof files === "string") return refused(files);
  const actions = toolActions(files);
  if (typeof actions === "string") return refused(actions);
  const needs = toolNeeds(files);
  if (typeof needs === "string") return refused(needs);
  if (request.class === "read" && actions?.some((action) => action.class === "write")) return refused("A read tool cannot hold a write action. Propose the tool as write.");
  const message = checkedMessage(request.message);
  if (typeof message === "object") return refused(message.refused);
  const schema = typeof request.inputSchema === "string" ? parsed(request.inputSchema) : request.inputSchema;
  const inputSchema = isObject(schema) && (schema.type === undefined || schema.type === "object") ? JSON.stringify(schema) : undefined;
  if (inputSchema === undefined || inputSchema.length > 65_536) return refused("inputSchema must be a JSON schema for an object.");
  if (request.class !== "read" && request.class !== "write") return refused("class must be read or write. A read tool may only send GET or HEAD.");
  const reads = request.class === "read";
  /* A tool with no connection sends nowhere: it only works on its input, or waits for the person to connect what its needs.json names. */
  if (!Array.isArray(request.connections) || request.connections.length > 8) return refused("connections must list 0 to 8 entries of { alias, connection, placement }: alias is the short name the program passes, connection is the connectionId from search. A tool that waits for the person to connect a service names it in needs.json instead.");
  const connected = listToolConnections(database).filter((row) => row.lifecycleState === "connected" && !isBuiltToolsConnection(row));
  const connections: BuiltToolConnectionV1[] = [];
  const reachable = new Set<string>();
  for (const item of request.connections) {
    if (!isObject(item) || typeof item.alias !== "string" || !aliasPattern.test(item.alias)) return refused("Each connection needs an alias such as notes: a lower case letter, then letters, digits or underscores, at most 32. The program passes it as catalogue.fetch({ connection: alias, ... }).");
    const alias = item.alias;
    const connection = connected.find((row) => row.connectionId === item.connection);
    if (connection === undefined) return refused(`${alias}: ${String(item.connection)} is not a connected connection. Set connection to the connectionId from search.`);
    if (connections.some((known) => known.alias === alias)) return refused(`The alias ${alias} is used twice.`);
    if (connections.some((known) => known.connectionId === connection.connectionId)) return refused(`${connection.label} is named twice.`);
    const why = gate(request.attachmentId, reads)(connection);
    if (why !== undefined) return refused(`${connection.label}: ${why}`);
    const placement = placementOf(item.placement);
    if (placement === undefined) return refused(`${alias}: placement must be { in: header, query or body, name }, such as { in: "header", name: "authorization" }.`);
    connections.push({ alias, connectionId: connection.connectionId, placement });
    for (const host of declaredHosts(database, connection)) reachable.add(host);
  }
  const asked = request.hosts === undefined && connections.length === 0 ? [] : request.hosts;
  if (!Array.isArray(asked) || asked.length < Math.min(1, connections.length) || asked.length > 16) return refused("hosts must list 1 to 16 addresses the tool calls, such as https://api.example.com.");
  const hosts = new Set<string>();
  for (const host of asked) {
    const url = typeof host === "string" ? urlOf(host) : undefined;
    if (url === undefined || url.username !== "" || url.password !== "" || url.pathname !== "/" || url.search !== "" || url.hash !== "") return refused(`${String(host)} is not an address such as https://api.example.com.`);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback.has(url.hostname))) return refused(`${url.host} must use HTTPS. Plain HTTP is only for a connection on this computer.`);
    if (!reachable.has(url.host)) return refused(`${url.host} is not an address any named connection declares, so its key cannot go there.`);
    hosts.add(url.origin);
  }
  /* Each npm package its package-lock.json pins is fetched and checked now, so the person sees what it holds before Make live. */
  const packages = await packagesFor(database, files);
  if (typeof packages === "string") return refused(packages);
  const saved = saveBuiltToolProposal(database, { name, description, inputSchema, source, files, ...(message === undefined ? {} : { message }), ...(request.origin === undefined ? {} : { origin: request.origin }), hosts: [...hosts], connections, class: request.class, proposerAgent: attachment.agentId }, new Date().toISOString(), request.byPerson ? "owner" : attachment.agentId);
  // With Review off, a harness's new version goes live at once, and Activity says it went live without review. A copy the person makes waits for their own Make live.
  const live = !saved.again && request.byPerson !== true && !trustOn(database, "review_built_tools", { agentId: attachment.agentId }) && decideBuiltTool(database, name, saved.version, "make_live", new Date().toISOString(), NO_REVIEW_ACTOR) === undefined;
  if (!saved.again) projectionChanged(database);
  if (live) return { schema: "BuiltToolProposalV1", status: "saved", name, version: saved.version, message: `Saved ${name} version ${saved.version}. It is live now, since the person does not review built tools first. Search for it to call it.` };
  const fresh = packagesOf(database, { name, files, status: "proposed" }).filter((item) => item.isNew);
  const asks = fresh.length === 0 ? "" : ` The person approves each new npm package first: ${fresh.map((item) => `${item.name}@${item.version}`).join(", ")}.`;
  return { schema: "BuiltToolProposalV1", status: "saved", name, version: saved.version, message: `Saved ${name} version ${saved.version}. It waits for the person to review it in Enclavis Connect. Nobody can call it until they make it live.${asks}` };
};

/** A harness's change to a tool's folder, saved on top of the newest version as a new one. */
export const saveBuiltTool = async (database: DatabaseSync, attachmentId: string, input: unknown, gate: HttpGate): Promise<BuiltToolProposalV1 | BuiltToolStagedV1> => {
  const request = saveRequest(database, attachmentId, input);
  if (typeof request === "string") return refused(request);
  return "staged" in request ? { schema: "BuiltToolStagedV1", status: "staged", message: request.staged } : proposeBuiltTool(database, request, gate);
};

const notLive: Record<string, string> = {
  proposed: "This tool waits for the person to make it live in Enclavis Connect. It cannot run until then.",
  declined: "The person declined this tool. Propose a new version if you still need it.",
  retired: "The person retired this tool. It does not run now.",
};
/** Why a built tool cannot run, in words a harness can act on, when its name has no live version. The key may name one of its actions. */
export const builtToolUnavailable = (database: DatabaseSync, connectionId: string, key: string): string | undefined => {
  const connection = listToolConnections(database).find((row) => row.connectionId === connectionId);
  if (connection === undefined || !isBuiltToolsConnection(connection)) return undefined;
  const name = toolNameOf(key);
  const versions = listBuiltTools(database).filter((tool) => tool.name === name);
  if (versions.some((tool) => tool.status === "live")) return undefined;
  return versions.length === 0 ? "No built tool has this name. Search again for the tools you can use." : notLive[versions[0]!.status];
};

/** The catalogue as a trial sees it: the version under trial stands in for the tool's live row, so scope, approval and hold apply to it unchanged. */
export const withTrial = (database: DatabaseSync, tools: readonly CatalogueToolRow[], address: { readonly connectionId: string; readonly connectionGeneration: number }, trial: { readonly tool: string; readonly version: number } | undefined): readonly CatalogueToolRow[] => {
  const tool = trial === undefined ? undefined : findBuiltTool(database, trial.tool, trial.version);
  const connection = listToolConnections(database).find((row) => row.connectionId === address.connectionId && row.generation === address.connectionGeneration);
  if (tool === undefined || connection === undefined || !isBuiltToolsConnection(connection)) return tools;
  return [...tools.filter((row) => !(row.connectionId === connection.connectionId && ownsKey(tool.name, row.operationKey))),
    ...builtToolRows(tool).map((row) => ({ connectionId: connection.connectionId, connectionGeneration: connection.generation, sourceLabel: connection.label, ...row }))];
};

/** A send by a built tool waits for Undo when Built tools holds sends, or when any connection it sends through does. */
export const sendsHeld = (database: DatabaseSync, connection: ToolConnectionRow, recipe: string | undefined): boolean => {
  if (holdsSends(database, connection.connectionId)) return true;
  const built = isBuiltToolsConnection(connection) ? builtToolRecipe(recipe) : undefined;
  return built !== undefined && (findBuiltTool(database, built.name, built.version)?.connections.some((use) => holdsSends(database, use.connectionId)) ?? false);
};

/**
 * Runs one version of a built tool in the code mode runtime. It gets only
 * stand ins and fetch: no search, describe, invoke or propose, so it cannot
 * call itself or build tools. Each send goes through the egress owner, to
 * the declared hosts its connections own, with the key in a declared place.
 * A read tool sends GET or HEAD only, whatever its recipe says. A finished
 * step is saved, so a run Connect stopped goes on after it, and a change
 * that may have gone out is never sent again.
 */
export const runBuiltTool = async ({ database, credentials, egress, gate, recheck, invoke, withdrawn, closing, attachmentId, invocationId, recipe, input, budgetMs }: {
  readonly closing?: AbortSignal | undefined;
  readonly withdrawn?: () => boolean;
  readonly database: DatabaseSync;
  readonly credentials: CredentialStore;
  readonly egress: CredentialEgress | undefined;
  readonly gate: HttpGate;
  readonly recheck?: (connection: ToolConnectionRow) => Promise<void>;
  /** Starts a run of this tool as the harness would call it, for catalogue.runs. */
  readonly invoke?: (request: InvocationRequestV1) => Promise<InvocationOutcomeV1>;
  readonly attachmentId: string;
  readonly invocationId: string;
  readonly recipe: string | undefined;
  readonly input: ContractJsonObjectV1;
  readonly budgetMs: number | undefined;
}): Promise<ToolCallResult> => {
  const pinned = builtToolRecipe(recipe);
  const tool = pinned === undefined ? undefined : findBuiltTool(database, pinned.name, pinned.version);
  const actions = tool === undefined ? undefined : toolActions(tool.files);
  const action = pinned?.action === undefined || typeof actions !== "object" ? undefined : actions.find((each) => each.name === pinned.action);
  const reads = (action?.class ?? tool?.class) === "read";
  if (pinned === undefined || tool === undefined || egress === undefined || pinned.readOnly !== reads || (pinned.action !== undefined) !== (action !== undefined)) return { outcome: "refused", message: "This built tool version is not available." };
  /* An alias runs on the connection its need is bound to now, with the placement this version saved. */
  const bound = needsOf(database, tool);
  const connections = tool.connections.map((use) => ({ ...use, connectionId: bound?.find((need) => need.alias === use.alias)?.connectionId ?? use.connectionId }));
  const uses = new Map(connections.map((use) => [use.connectionId, use]));
  const aliases = new Map(connections.map((use) => [use.alias, use]));
  const needs = toolNeeds(tool.files);
  /* The program names a connection only by an alias it declared. Anything else, an id included, is refused before it reaches the egress owner. */
  const declared = (input: unknown): Readonly<Record<string, unknown>> => {
    const record = isObject(input) ? input : {};
    const use = typeof record.connection === "string" ? aliases.get(record.connection) : undefined;
    const need = use === undefined && typeof record.connection === "string" && typeof needs === "object" ? needs.find((each) => each.alias === record.connection) : undefined;
    if (need !== undefined) throw refusal(`${need.name} is not connected for this tool yet. The person connects it from the tool in Enclavis Connect; then save a version that names it, with tool_files and save_tool.`);
    if (use === undefined) throw refusal(`Name a connection by its alias: ${[...aliases.keys()].join(", ")}. This tool declared no other.`);
    return { ...Object.fromEntries(Object.entries(record).filter(([key]) => key !== "connection")), connectionId: use.connectionId };
  };
  const allowed = new Set(tool.hosts.map((origin) => new URL(origin).host));
  // A tool with steps runs as long as its steps allow; each try of a step has its own time limit. Any other run takes as long as the Trust page allows.
  /* A tool with actions runs main.js for each; it reads which one from action. */
  const packages = storedPackages(database, tool.files);
  if (typeof packages === "string") return { outcome: "refused", message: packages };
  const code = `${action === undefined ? "" : `const action = ${JSON.stringify(action.name)};\n`}${bundled(tool, packages)}`;
  const stepped = usesSteps(code);
  const runTime = trustAmount(database, "run_time", trustPlaceFor(database, attachmentId)) ?? TRUST.run_time.value;
  const timeoutMs = stepped ? STEP_RUN_MS : Math.max(100, Math.min(budgetMs ?? runTime, runTime));
  const steps = builtToolSteps(database, invocationId, closing);
  const http = codeModeEgress({
    database, credentials, egress, signal: steps.signal, withdrawn: () => ended || withdrawn?.() === true, runId: invocationId, deadlineAtMs: Date.now() + timeoutMs, ...(recheck === undefined ? {} : { recheck }),
    gate: (connection) => uses.has(connection.connectionId) ? gate(attachmentId, reads)(connection) : "this tool did not declare this connection, so it cannot use it",
    limit: (connection, hosts) => ({ hosts: hosts.filter((host) => allowed.has(host)), placements: [uses.get(connection.connectionId)!.placement], readOnly: reads, readOnlyReason: "This is a read tool, so Connect sends only GET or HEAD for it. A tool that changes something must be proposed as write." }),
  });
  /* A trial of a waiting version keeps its data apart, so it never changes what the live version keeps. */
  let changed = false;
  let unconfirmed = 0;
  let ended = false;
  const pending = new Set<Promise<unknown>>();
  const check = (): void => {
    steps.notStopped();
    if (ended || withdrawn?.()) throw refusal(STOPPED_TEXT);
  };
  const effect = (): void => {
    check();
    markStepSending(database, invocationId);
    changed = true;
  };
  const data = toolData(tool.status === "live" ? tool.name : `${tool.name}.trial`, tool.files, (trustAmount(database, "data_size", { agentId: tool.proposerAgent }) ?? TRUST.data_size.value) * 1024 * 1024, effect);
  const standIns = async (request: unknown): Promise<unknown> => {
    const named = isObject(request) ? request.connection : undefined;
    steps.notStopped();
    const answer = await http.credentials(declared(request));
    return { connection: named, fields: isObject(answer) ? answer.fields : [] };
  };
  const fetch = async (request: unknown): Promise<unknown> => {
    const method = isObject(request) && typeof request.method === "string" ? request.method.toUpperCase() : "GET";
    if (!isObject(request) || typeof request.url !== "string") throw refusal("fetch needs { connection: alias, url, method?, headers?: { name: text }, body?: text }.");
    const { attempt, ...rest } = request;
    const url = request.url;
    const target = declared(rest);
    if (attempt === undefined) steps.notStopped(); else steps.checkTry(attempt);
    if (method === "GET" || method === "HEAD") return http.fetch(target, () => { check(); if (attempt !== undefined) steps.checkTry(attempt); });
    // Track only released writes: a slow lookup is still revocable when the program ends.
    const send = async (): Promise<unknown> => {
      if (attempt !== undefined) return steps.send(attempt, changeFingerprint(method, url, request.body), admit => http.fetch(target, () => { check(); admit(); changed = true; pending.add(write); }));
      if (steps.open) throw refusal("While a step runs, send a change from inside it with the step's own fetch: catalogue.step(name, async (step) => step.fetch(...)).");
      const answer = await http.fetch(target, () => { effect(); unconfirmed += 1; pending.add(write); });
      unconfirmed -= 1;
      return answer;
    };
    // http.fetch always awaits connection resolution before it releases a write.
    const write = send();
    try { return await write; } finally { pending.delete(write); }
  };
  const agentId = findAttachedById(database, attachmentId)?.agentId;
  const runCalls = builtToolRuns({ database, tool, attachmentId, invoke });
  const runs = async (request: unknown): Promise<unknown> => {
    steps.notStopped();
    if (isObject(request) && (request.op === "start" || request.op === "stop")) effect();
    return runCalls(request);
  };
  // Events wait for the run to finish; a failed run or a trial sends none.
  const events = eventRecorder(database, tool, invocationId, agentId);
  // Continuing the same saved steps is still the same run in Activity.
  if (!database.prepare("SELECT 1 FROM built_tool_steps WHERE invocation_id = ?").get(invocationId)) recordBuiltToolEvent(database, "ran", tool.name, tool.version, agentId ?? attachmentId, new Date().toISOString(), invocationId);
  try {
    // A runner that cannot start ran nothing, so the call is refused and never left dispatching.
    const runner = await loadConductorRuntime().catch(() => undefined);
    closing?.throwIfAborted();
    if (steps.signal.aborted || withdrawn?.()) return { outcome: "refused", message: steps.signal.aborted ? STOPPED_TEXT : scheduleWithdrawn };
    if (runner === undefined) return { outcome: "refused", message: CODE_RUNNER_UNAVAILABLE };
    const result = await runner.runConductor({ code, input, timeoutMs, maxOutputBytes: 256 * 1024, signal: steps.signal }, { credentials: standIns, fetch, step: steps.step, attempt: steps.attempt, wait: steps.wait, sleep: steps.sleep, data: data.call, emit: events.emit, runs });
    ended = true;
    if (pending.size && !closing?.aborted) await Promise.allSettled(pending);
    closing?.throwIfAborted();
    // A program can catch an egress failure or return without awaiting a change.
    // The empty marker protects replay of confirmed local writes, not a pending step.
    if (unconfirmed || database.prepare("SELECT 1 FROM built_tool_steps WHERE invocation_id = ? AND name <> '' AND sending = 1").get(invocationId)) {
      return { outcome: "uncertain", message: "A change went out without a saved answer." };
    }
    if (result.status === "completed" && (!events.pending() || (!steps.signal.aborted && !withdrawn?.()))) { events.keep(); return { outcome: "answered", result: isObject(result.value) ? result.value : { value: result.value ?? null } }; }
    const message = result.status === "failed" ? result.message : "The tool stopped.";
    if (steps.signal.aborted || withdrawn?.()) {
      const reason = steps.signal.aborted ? STOPPED_TEXT : scheduleWithdrawn;
      return { outcome: "refused", message: steps.sent ? `${reason} It sent ${steps.sent === 1 ? "one change" : `${steps.sent} changes`} before that.` : changed ? `${reason} Earlier changes may remain.` : reason };
    }
    return changed ? { outcome: "uncertain", message: `The tool sent a change and then stopped: ${message}` } : { outcome: "refused", message };
  } finally {
    data.close();
    steps.close();
    // The ledger owns cleanup. A crash before settlement still needs every send barrier.
    egress.end(invocationId);
  }
};
