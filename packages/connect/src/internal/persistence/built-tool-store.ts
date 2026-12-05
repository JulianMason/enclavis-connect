import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { pauseSchedulesForTool, renameScheduleTool } from "./schedule-store.js";
import { trustOn } from "../trust/trust-settings.js";
import type { BuiltToolActionV1, BuiltToolNeedV1, BuiltToolDecisionV1, BuiltToolEventKindV1, BuiltToolV1 } from "../../contracts/built-tool-types.js";
import { actionWords, toolWords } from "../../contracts/operation-label.js";
import { endApprovalRules } from "./approval-rule-store.js";
import { nextAuthorityRevision } from "./authority-revision.js";
import { unapprovedPackages } from "./npm-package-store.js";
import { insertStagedToolConnection, listToolConnections, publishRefreshedToolSource, settleStagedToolConnection, type ToolConnectionRow } from "./tool-connection-store.js";

/** The one local connection every live built tool sits under. It is never a URL, so no adapter can be pointed at it. */
export const BUILT_TOOLS_SOURCE = "connect://built-tools";
export const BUILT_TOOLS_LABEL = "Built tools";
export const isBuiltToolsConnection = (connection: Pick<ToolConnectionRow, "protocol" | "source">): boolean =>
  connection.protocol === "custom" && connection.source === BUILT_TOOLS_SOURCE;

/** What a built tool's catalogue row carries: which version runs, which of its actions, and whether that only reads. */
export interface BuiltToolRecipeV1 { readonly schema: "BuiltToolDeliveryRecipeV1"; readonly name: string; readonly version: number; readonly readOnly: boolean; readonly action?: string }
export const builtToolRecipe = (text: string | undefined): BuiltToolRecipeV1 | undefined => {
  try {
    const value = JSON.parse(text ?? "null") as Partial<BuiltToolRecipeV1> | null;
    return value?.schema === "BuiltToolDeliveryRecipeV1" && typeof value.name === "string" && Number.isSafeInteger(value.version) && typeof value.readOnly === "boolean" && (value.action === undefined || typeof value.action === "string") ? value as BuiltToolRecipeV1 : undefined;
  } catch { return undefined; }
};

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);
/** A catalogue key that belongs to this tool: its name, or one of its actions as name.action. */
export const ownsKey = (name: string, key: string): boolean => key === name || key.startsWith(`${name}.`);
/** The tool a catalogue key belongs to. */
export const toolNameOf = (key: string): string => key.split(".")[0]!;

/**
 * The actions operations.json names, or why it is wrong; undefined when the
 * folder has none. Each is { description, inputSchema, class } under its name.
 */
export const toolActions = (files: Readonly<Record<string, string>>): readonly BuiltToolActionV1[] | string | undefined => {
  const text = files["operations.json"];
  if (text === undefined) return undefined;
  const shape = "operations.json must be an object of 1 to 32 actions, such as { \"list\": { \"description\": \"...\", \"inputSchema\": { \"type\": \"object\" }, \"class\": \"read\" } }.";
  let value: unknown;
  try { value = JSON.parse(text); } catch { return shape; }
  if (!isObject(value) || Object.keys(value).length === 0 || Object.keys(value).length > 32 || text.length > 65_536) return `${shape} It may hold 64 KiB.`;
  const actions: BuiltToolActionV1[] = [];
  for (const [name, action] of Object.entries(value)) {
    if (!/^[a-z][a-z0-9_]{0,62}$/.test(name)) return `${name}: an action name starts with a small letter and has only small letters, digits and underscores.`;
    if (!isObject(action) || typeof action.description !== "string" || action.description.trim() === "" || action.description.length > 200 || /[\r\n]/.test(action.description)) return `${name}: description must be one line of at most 200 characters.`;
    const schema = action.inputSchema ?? { type: "object" };
    if (!isObject(schema) || (schema.type !== undefined && schema.type !== "object")) return `${name}: inputSchema must be a JSON schema for an object.`;
    if (action.class !== "read" && action.class !== "write") return `${name}: class must be read or write. A read action may only send GET or HEAD.`;
    actions.push({ name, description: action.description, class: action.class, inputSchema: JSON.stringify(schema) });
  }
  return actions;
};

type Need = Omit<BuiltToolNeedV1, "state">;
const sameAddress = (a: string, b: string): boolean => { try { return new URL(a).href === new URL(b).href; } catch { return false; } };
/**
 * The connections needs.json names, or why it is wrong; undefined when the
 * folder has none. Each is { name, address, protocol } under the alias the
 * program names it by. The person connects it with a key.
 */
export const toolNeeds = (files: Readonly<Record<string, string>>): readonly Need[] | string | undefined => {
  const text = files["needs.json"];
  if (text === undefined) return undefined;
  const shape = "needs.json must be an object of 1 to 8 connections, such as { \"weather\": { \"name\": \"Weather\", \"address\": \"https://api.example.com/mcp\", \"protocol\": \"mcp\" } }. protocol is mcp, openapi or graphql.";
  let value: unknown;
  try { value = JSON.parse(text); } catch { return shape; }
  if (!isObject(value) || Object.keys(value).length === 0 || Object.keys(value).length > 8) return shape;
  const needs: Need[] = [];
  for (const [alias, need] of Object.entries(value)) {
    if (!/^[a-z][a-z0-9_]{0,31}$/.test(alias)) return `${alias}: an alias starts with a small letter and has only small letters, digits and underscores, at most 32.`;
    if (!isObject(need) || typeof need.name !== "string" || need.name.trim() === "" || need.name.length > 60 || /[\r\n]/.test(need.name)) return `${alias}: name must be one line of at most 60 characters.`;
    let url: URL | undefined;
    try { url = typeof need.address === "string" ? new URL(need.address) : undefined; } catch { url = undefined; }
    if (url === undefined || !(url.protocol === "https:" || url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))) return `${alias}: address must be an HTTPS address. Plain HTTP is only for a service on this computer.`;
    if (need.protocol !== "mcp" && need.protocol !== "openapi" && need.protocol !== "graphql") return `${alias}: protocol must be mcp, openapi or graphql.`;
    needs.push({ alias, name: need.name.trim(), address: need.address as string, protocol: need.protocol });
  }
  return needs;
};

/**
 * Each need of a version, with the connection that meets it: the connected one the tool names, else a
 * connected one at the same address. A need the version names by its alias is bound to that one, so a
 * connection removed and connected again from the tool's sheet serves the same version.
 */
export const needsOf = (db: DatabaseSync, tool: Pick<BuiltToolV1, "files" | "connections">): readonly (BuiltToolNeedV1 & { readonly connectionId?: string })[] | undefined => {
  const needs = toolNeeds(tool.files);
  if (typeof needs !== "object") return undefined;
  const connected = listToolConnections(db).filter((row) => row.lifecycleState === "connected");
  return needs.map((need) => {
    const use = tool.connections.find((each) => each.alias === need.alias);
    const there = connected.find((row) => row.connectionId === use?.connectionId) ?? connected.find((row) => sameAddress(row.source, need.address));
    return there === undefined ? { ...need, state: "missing" as const } : { ...need, state: use === undefined ? "connected" as const : "named" as const, connectionId: there.connectionId };
  });
};

/** A tool's catalogue rows: one per action, each by its own path, or the tool itself when it names none. */
export const builtToolRows = (tool: BuiltToolV1): readonly { readonly operationKey: string; readonly label: string; readonly description: string; readonly inputSchema: string; readonly deliveryRecipe: string }[] => {
  const actions = toolActions(tool.files);
  if (actions === undefined || typeof actions === "string") {
    return [{ operationKey: tool.name, label: toolWords(tool.name), description: tool.description, inputSchema: tool.inputSchema, deliveryRecipe: JSON.stringify({ schema: "BuiltToolDeliveryRecipeV1", name: tool.name, version: tool.version, readOnly: tool.class === "read" } satisfies BuiltToolRecipeV1) }];
  }
  return actions.map((action) => ({
    operationKey: `${tool.name}.${action.name}`, label: actionWords(tool.name, action.name), description: action.description, inputSchema: action.inputSchema,
    deliveryRecipe: JSON.stringify({ schema: "BuiltToolDeliveryRecipeV1", name: tool.name, version: tool.version, readOnly: action.class === "read", action: action.name } satisfies BuiltToolRecipeV1),
  }));
};

type Raw = {
  name: string; version: number; description: string; input_schema: string; source: string; source_sha256: string; hosts_json: string;
  connections_json: string; class: "read" | "write"; proposer_agent: string; status: BuiltToolV1["status"]; proposed_at: string; decided_at: string | null; files_json: string; message: string | null; origin_json: string | null;
};
const shown = (raw: Raw): BuiltToolV1 => ({
  name: raw.name, version: Number(raw.version), description: raw.description, inputSchema: raw.input_schema, source: raw.source, sourceSha256: raw.source_sha256,
  hosts: JSON.parse(raw.hosts_json) as string[], connections: JSON.parse(raw.connections_json) as BuiltToolV1["connections"], class: raw.class,
  proposerAgent: raw.proposer_agent, status: raw.status, proposedAt: raw.proposed_at, ...(raw.decided_at === null ? {} : { decidedAt: raw.decided_at }),
  files: JSON.parse(raw.files_json) as Record<string, string>, ...(raw.message === null ? {} : { message: raw.message }),
  ...(raw.origin_json === null ? {} : { origin: JSON.parse(raw.origin_json) as NonNullable<BuiltToolV1["origin"]> }),
});
const columns = "name, version, description, input_schema, source, source_sha256, hosts_json, connections_json, class, proposer_agent, status, proposed_at, decided_at, files_json, message, origin_json";

export const listBuiltTools = (db: DatabaseSync): readonly BuiltToolV1[] =>
  (db.prepare(`SELECT ${columns} FROM built_tool_versions ORDER BY name, version DESC`).all() as Raw[]).map(shown);

export const waitingBuiltTools = (db: DatabaseSync): number =>
  Number((db.prepare("SELECT COUNT(*) AS waiting FROM built_tool_versions WHERE status = 'proposed'").get() as { waiting: number }).waiting);

export const findBuiltTool = (db: DatabaseSync, name: string, version: number): BuiltToolV1 | undefined => {
  const raw = db.prepare(`SELECT ${columns} FROM built_tool_versions WHERE name = ? AND version = ?`).get(name, version) as Raw | undefined;
  return raw === undefined ? undefined : shown(raw);
};

export const recordBuiltToolEvent = (db: DatabaseSync, kind: BuiltToolEventKindV1, name: string, version: number, actor: string, at: string, invocationId?: string): void => {
  db.prepare("INSERT INTO built_tool_events (kind, name, version, actor, invocation_id, at) VALUES (?, ?, ?, ?, ?, ?)").run(kind, name, version, actor, invocationId ?? null, at);
};

export type BuiltToolDraft = Pick<BuiltToolV1, "name" | "description" | "inputSchema" | "source" | "hosts" | "connections" | "class" | "proposerAgent" | "files" | "message" | "origin">;

/**
 * Saves a proposal as the next version of its name. The live version, if any,
 * keeps running. The same proposal sent twice while it waits is one version,
 * so a program that is run again does not stack copies.
 */
export const saveBuiltToolProposal = (db: DatabaseSync, draft: BuiltToolDraft, at: string, actor = draft.proposerAgent): { readonly version: number; readonly again: boolean } => {
  const sourceSha256 = createHash("sha256").update(draft.source).digest("hex");
  const same = listBuiltTools(db).find((tool) => tool.name === draft.name && tool.status === "proposed" && tool.sourceSha256 === sourceSha256
    && tool.description === draft.description && tool.inputSchema === draft.inputSchema && tool.class === draft.class && tool.proposerAgent === draft.proposerAgent
    && JSON.stringify(tool.hosts) === JSON.stringify(draft.hosts) && JSON.stringify(tool.connections) === JSON.stringify(draft.connections)
    && JSON.stringify(tool.files) === JSON.stringify(draft.files) && tool.message === draft.message && JSON.stringify(tool.origin) === JSON.stringify(draft.origin));
  if (same !== undefined) return { version: same.version, again: true };
  db.exec("BEGIN IMMEDIATE");
  try {
    const version = Number((db.prepare("SELECT COALESCE(MAX(version), 0) AS top FROM built_tool_versions WHERE name = ?").get(draft.name) as { top: number }).top) + 1;
    db.prepare(`INSERT INTO built_tool_versions (${columns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?, NULL, ?, ?, ?)`)
      .run(draft.name, version, draft.description, draft.inputSchema, draft.source, sourceSha256, JSON.stringify(draft.hosts), JSON.stringify(draft.connections), draft.class, draft.proposerAgent, at, JSON.stringify(draft.files), draft.message ?? null, draft.origin === undefined ? null : JSON.stringify(draft.origin));
    recordBuiltToolEvent(db, "proposed", draft.name, version, actor, at);
    db.exec("COMMIT");
    return { version, again: false };
  } catch (error) { db.exec("ROLLBACK"); throw error; }
};

/** Who made a version live when the person turned off Review: Connect itself, and Activity says so. */
export const NO_REVIEW_ACTOR = "no_review";
const eventFor: Record<BuiltToolDecisionV1, BuiltToolEventKindV1> = { make_live: "made_live", decline: "declined", rollback: "rolled_back", retire: "retired" };
/* Which state a version must be in for each decision. A retired version was live once, so it is what a rollback returns to. */
const fromState: Record<BuiltToolDecisionV1, BuiltToolV1["status"]> = { make_live: "proposed", decline: "proposed", rollback: "retired", retire: "live" };

/** Applies the owner's decision to one version. Answers why not, or nothing when it is done. Make live names each npm package the version adds, as name@version, in `packages`. */
export const decideBuiltTool = (db: DatabaseSync, name: string, version: number, decision: BuiltToolDecisionV1, at: string, actor = "owner", packages: readonly string[] = []): string | undefined => {
  db.exec("BEGIN IMMEDIATE");
  try {
    const target = findBuiltTool(db, name, version);
    if (target === undefined || target.status !== fromState[decision]) { db.exec("ROLLBACK"); return "This version changed. Look again."; }
    const unapproved = decision === "make_live" ? unapprovedPackages(db, target, packages) : undefined;
    if (unapproved !== undefined) { db.exec("ROLLBACK"); return unapproved; }
    const goesLive = decision === "make_live" || decision === "rollback";
    if (goesLive) db.prepare("UPDATE built_tool_versions SET status = 'retired', decided_at = ? WHERE name = ? AND status = 'live'").run(at, name);
    db.prepare("UPDATE built_tool_versions SET status = ?, decided_at = ? WHERE name = ? AND version = ?").run(goesLive ? "live" : decision === "decline" ? "declined" : "retired", at, name, version);
    recordBuiltToolEvent(db, eventFor[decision], name, version, actor, at);
    /* A new live version can reach other hosts or change class, so its schedules wait for the person to confirm it. */
    if (goesLive) pauseSchedulesForTool(db, name, `Version ${version} is now live. Confirm it to run this schedule again.`, at, version);
    if (decision === "retire") pauseSchedulesForTool(db, name, "The tool is retired, so this schedule cannot run.", at);
    /* A new version is a new program, so when the person wants it, an Always allow given to the old one does not carry over. */
    const built = goesLive && trustOn(db, "end_allow_on_change") ? listToolConnections(db).find((row) => isBuiltToolsConnection(row) && row.lifecycleState === "connected") : undefined;
    const keys = built === undefined ? [] : (db.prepare("SELECT DISTINCT operation_key FROM approval_rules WHERE connection_id = ?").all(built.connectionId) as { operation_key: string }[]).map((row) => row.operation_key).filter((key) => ownsKey(name, key));
    for (const agent of new Set(keys.flatMap((key) => endApprovalRules(db, built!.connectionId, key)))) recordBuiltToolEvent(db, "allow_ended", name, version, agent, at);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  if (decision !== "decline") publishBuiltTools(db, at);
  return undefined;
};

/**
 * The person renames a built tool. Every version, its history, its schedules,
 * its trials and any Always allow move with it, and harnesses find it under
 * the new name from the next search. The live version is published again, so
 * a call bound to the old name is stale rather than run under the new one.
 */
export const renameBuiltTool = (db: DatabaseSync, name: string, to: string, at: string): string | undefined => {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(to)) return "A name starts with a small letter and has only small letters, numbers and underscores.";
  if (to === name) return undefined;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (db.prepare("SELECT 1 AS hit FROM built_tool_versions WHERE name = ?").get(to) !== undefined) { db.exec("ROLLBACK"); return "Another built tool has that name. Choose a different one."; }
    if (db.prepare("UPDATE built_tool_versions SET name = ? WHERE name = ?").run(to, name).changes === 0) { db.exec("ROLLBACK"); return "This tool changed. Look again."; }
    db.prepare("UPDATE built_tool_events SET name = ? WHERE name = ?").run(to, name);
    renameScheduleTool(db, name, to);
    db.prepare("UPDATE trial_runs SET tool_name = ? WHERE tool_name = ?").run(to, name);
    const built = listToolConnections(db).find((row) => isBuiltToolsConnection(row) && row.lifecycleState === "connected");
    if (built !== undefined) {
      db.prepare("UPDATE approval_rules SET operation_key = ? || substr(operation_key, ?) WHERE connection_id = ? AND (operation_key = ? OR substr(operation_key, 1, ?) = ?)").run(to, name.length + 1, built.connectionId, name, name.length + 1, `${name}.`);
      for (const row of db.prepare("SELECT agent_id, names_json FROM tool_scopes WHERE connection_id = ? AND kind = 'selected'").all(built.connectionId) as { agent_id: string; names_json: string }[]) {
        const names = JSON.parse(row.names_json) as string[];
        if (names.some((item) => ownsKey(name, item))) db.prepare("UPDATE tool_scopes SET names_json = ? WHERE agent_id = ? AND connection_id = ?").run(JSON.stringify(names.map((item) => ownsKey(name, item) ? `${to}${item.slice(name.length)}` : item)), row.agent_id, built.connectionId);
      }
    }
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  if (listBuiltTools(db).some((tool) => tool.name === to && tool.status === "live")) publishBuiltTools(db, at);
  return undefined;
};

/** The Built tools connection, made the first time a tool goes live or runs as a trial. */
export const builtToolsConnection = (db: DatabaseSync, at: string): ToolConnectionRow => {
  const found = listToolConnections(db).find((row) => isBuiltToolsConnection(row) && row.lifecycleState === "connected");
  if (found !== undefined) return found;
  const planId = randomUUID();
  const row: ToolConnectionRow = {
    connectionId: randomUUID(), protocol: "custom", source: BUILT_TOOLS_SOURCE, label: BUILT_TOOLS_LABEL, enabled: true, generation: 1, revision: nextAuthorityRevision(db),
    lifecycleState: "staging", credentialKind: "none", credentialLocator: undefined, accountLabel: undefined, planId, planDigest: createHash("sha256").update(planId).digest("hex"),
  };
  insertStagedToolConnection(db, row, at);
  settleStagedToolConnection(db, row.connectionId, at);
  return { ...row, lifecycleState: "connected" };
};

/**
 * Puts every live version in the catalogue under Built tools, in one write
 * that moves the authority revision. A call bound to the old revision is
 * stale from then on, so nothing switches version under a waiting call.
 */
export const publishBuiltTools = (db: DatabaseSync, at: string): void => {
  const connection = builtToolsConnection(db, at);
  const live = listBuiltTools(db).filter((tool) => tool.status === "live");
  publishRefreshedToolSource(db, connection, live.flatMap(builtToolRows), at);
};

/** At start, live rows saved under older words take the current ones, in one publish. Nothing moves when every word already matches. */
export const relabelBuiltTools = (db: DatabaseSync, at: string): void => {
  const connection = listToolConnections(db).find((row) => isBuiltToolsConnection(row) && row.lifecycleState === "connected");
  if (connection === undefined) return;
  const stored = new Map((db.prepare("SELECT operation_key, label FROM tool_catalogue WHERE connection_id = ?").all(connection.connectionId) as { operation_key: string; label: string }[]).map((row) => [row.operation_key, row.label]));
  const live = listBuiltTools(db).filter((tool) => tool.status === "live").flatMap(builtToolRows);
  if (live.some((row) => stored.has(row.operationKey) && stored.get(row.operationKey) !== row.label)) publishBuiltTools(db, at);
};

type EventRaw = { seq: number; kind: BuiltToolEventKindV1; name: string; version: number; actor: string; invocation_id: string | null; at: string };
/** Who saved each version: a harness id, or owner when the person copied, brought in or restored it. Keyed by name and version. */
export const savedByAll = (db: DatabaseSync): ReadonlyMap<string, string> =>
  new Map((db.prepare("SELECT name, version, actor FROM built_tool_events WHERE kind = 'proposed'").all() as { name: string; version: number; actor: string }[]).map((row) => [`${row.name}:${row.version}`, row.actor]));

export const listBuiltToolEvents = (db: DatabaseSync): readonly EventRaw[] =>
  db.prepare("SELECT seq, kind, name, version, actor, invocation_id, at FROM built_tool_events ORDER BY at DESC, seq DESC").all() as EventRaw[];
