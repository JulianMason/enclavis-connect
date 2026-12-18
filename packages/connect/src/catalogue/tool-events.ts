import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { BuiltToolV1 } from "../contracts/built-tool-types.js";
import { actionWords, toolToUse, toolWords } from "../contracts/operation-label.js";
import { agentDisplayName } from "../internal/agents/agent-adapter.js";
import { builtToolRecipe, builtToolRows, isBuiltToolsConnection, listBuiltTools, toolNameOf } from "../internal/persistence/built-tool-store.js";
import { dataChanges } from "../internal/persistence/built-tool-data.js";
import { markStepSending } from "../internal/persistence/built-tool-step-store.js";
import { projectionChanged } from "../internal/persistence/projection-changes.js";
import { scheduleWrite, wakeSchedule } from "../internal/persistence/schedule-store.js";
import { listToolConnections } from "../internal/persistence/tool-connection-store.js";
import { toolScopeRefusal } from "../internal/persistence/tool-scope-store.js";
import { writeCounter } from "../internal/persistence/write-counter.js";
import { TRUST, trustAmount } from "../internal/trust/trust-settings.js";

/*
 * Event names and limits follow Executor's app events
 * (packages/apps/src/contracts/events.ts, packages/app-templates/executor/skills/app-authoring/events.md).
 * MIT License. Copyright (c) 2026 Rhys Sullivan.
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
 * associated documentation files (the "Software"), to deal in the Software without restriction,
 * subject to the conditions of the MIT License; the above copyright notice and this permission
 * notice shall be included in all copies or substantial portions of the Software.
 */
export const EVENT_NAME = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/;
/** Connect's own events. A built tool may not be named connect, so these names stay Connect's. */
export const CONNECT_EVENTS = ["connect.run.finished", "connect.run.failed", "connect.approval.waiting", "connect.data.changed"] as const;
const isObject = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);
const refusal = (message: string): Error => Object.assign(new Error(message), { name: "ConnectRefusal" });
const ownId = /^[\w.:-]{1,63}$/;

export type ToolEventRow = { readonly seq: number; readonly event_id: string; readonly tool_name: string; readonly name: string; readonly data_json: string; readonly agent_id: string | null; readonly occurred_at: string };
const insert = (database: DatabaseSync, row: Omit<ToolEventRow, "seq"> & { readonly invocation_id?: string }): boolean =>
  database.prepare("INSERT INTO tool_events (event_id, tool_name, name, data_json, invocation_id, agent_id, occurred_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (event_id) DO NOTHING")
    .run(row.event_id, row.tool_name, row.name, row.data_json, row.invocation_id ?? null, row.agent_id, row.occurred_at).changes === 1;

/**
 * The events one run of a built tool sends. They wait here and are kept only
 * when the run finishes, as in Executor. A run of a version under trial keeps
 * none. An id the tool gives is its own replay guard; without one, the run
 * and the event's place in it are, so a run Connect stopped and went on with
 * does not send the same event twice.
 */
export const eventRecorder = (database: DatabaseSync, tool: Pick<BuiltToolV1, "name" | "status" | "proposerAgent">, invocationId: string, agentId: string | undefined) => {
  const waiting: Omit<ToolEventRow, "seq">[] = [];
  const most = trustAmount(database, "events_per_run", { agentId: tool.proposerAgent }) ?? TRUST.events_per_run.value;
  const largest = (trustAmount(database, "event_size", { agentId: tool.proposerAgent }) ?? TRUST.event_size.value) * 1024;
  const emit = async (request: unknown): Promise<unknown> => {
    const record = isObject(request) ? request : {};
    const { name, data, id } = record;
    if (typeof name !== "string" || name.length > 64 || !EVENT_NAME.test(name)) throw refusal("An event name is dotted lower case words of at most 64 characters, such as card.added.");
    if (id !== undefined && (typeof id !== "string" || !ownId.test(id))) throw refusal("An event id is 1 to 63 letters, digits, dots, colons, dashes or underscores.");
    const text = JSON.stringify(data === undefined ? null : data);
    if (Buffer.byteLength(text, "utf8") > largest) throw refusal(`An event may carry at most ${largest / 1024} KiB of data. Send a summary and a tool that reads the rest.`);
    if (waiting.length >= most) throw refusal(`One run may send at most ${most} events.`);
    waiting.push({ event_id: typeof id === "string" ? `${tool.name}:${id}` : `${tool.name}:${invocationId.slice(0, 40)}.${waiting.length + 1}`, tool_name: tool.name, name: `${tool.name}.${name}`, data_json: text, agent_id: agentId ?? null, occurred_at: new Date().toISOString() });
    return { sent: waiting.length };
  };
  const keep = (): void => {
    if (tool.status !== "live" || waiting.length === 0) return;
    let added = false;
    scheduleWrite(database, () => {
      // A crash after publication but before invocation settlement must not replay
      // a saved countdown and publish a new event with a different caller-supplied id.
      markStepSending(database, invocationId);
      for (const row of waiting) added = insert(database, { ...row, invocation_id: invocationId }) || added;
    });
    if (added) { projectionChanged(database); dataChanges.emit("sent", tool.name); }
  };
  return { emit, keep, pending: () => waiting.length > 0 };
};

/**
 * A screen's read of its own tool's events, oldest first: those after the one it saw last, a
 * page at a time. A negative number gives none, and the number of the newest, so a screen
 * that just opened hears only what comes next.
 */
export const screenEvents = (database: DatabaseSync, tool: string, after: unknown): { readonly events: readonly { readonly seq: number; readonly name: string; readonly data: unknown; readonly at: string }[]; readonly last: number } => {
  if (typeof after !== "number" || !Number.isSafeInteger(after)) throw refusal("events takes the number of the last event the screen saw, or -1 for none yet.");
  if (after < 0) return { events: [], last: (database.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM tool_events WHERE tool_name = ?").get(tool) as { seq: number }).seq };
  const rows = database.prepare("SELECT seq, name, data_json, occurred_at FROM tool_events WHERE tool_name = ? AND seq > ? ORDER BY seq LIMIT 100").all(tool, after) as Array<{ seq: number; name: string; data_json: string; occurred_at: string }>;
  return { events: rows.map((row) => ({ seq: row.seq, name: row.name, data: JSON.parse(row.data_json) as unknown, at: row.occurred_at })), last: rows.at(-1)?.seq ?? after };
};

const builtToolsConnection = (database: DatabaseSync) => listToolConnections(database).find((row) => isBuiltToolsConnection(row) && row.lifecycleState === "connected");
const keyOf = (...parts: string[]): string => createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 40);
const harness = (agentId: string | null): string => agentId === null ? "A harness" : agentDisplayName(agentId) ?? "A harness";

/* Connect's own events, read back from the ledger, so no code path has to remember to announce them.
   A built tool's run is a tool call, so its row is in the legacy attempt format, whose index skips the
   large model rows; reading their columns would walk each one's whole request. */
const noteConnectEvents = (database: DatabaseSync, since: string): void => {
  const connection = builtToolsConnection(database);
  if (connection !== undefined) {
    for (const row of database.prepare("SELECT i.invocation_id, i.updated_at, i.lifecycle_state, json_extract(i.resource_address, '$.operationKey') AS tool, a.agent_id FROM invocations i LEFT JOIN attachments a ON a.attachment_id = i.attachment_id WHERE i.model_attempt_format = 'legacy' AND i.lifecycle_state IN ('succeeded', 'failed') AND i.updated_at > ? AND json_extract(i.resource_address, '$.connectionId') = ? ORDER BY i.updated_at LIMIT 200").all(since, connection.connectionId) as Array<{ invocation_id: string; updated_at: string; lifecycle_state: string; tool: string | null; agent_id: string | null }>) {
      if (row.tool === null) continue;
      const finished = row.lifecycle_state === "succeeded";
      insert(database, { event_id: `connect:${keyOf("run", row.invocation_id)}`, tool_name: "connect", name: finished ? "connect.run.finished" : "connect.run.failed", data_json: JSON.stringify({ tool: row.tool, title: `${row.tool.includes(".") ? actionWords(row.tool.slice(0, row.tool.indexOf(".")), row.tool.slice(row.tool.indexOf(".") + 1)) : toolWords(row.tool)} ${finished ? "finished" : "failed"}`, harness: harness(row.agent_id) }), agent_id: row.agent_id, occurred_at: row.updated_at });
    }
  }
  for (const row of database.prepare("SELECT i.invocation_id, i.created_at, json_extract(i.resource_address, '$.operationKey') AS tool, a.agent_id FROM invocations i LEFT JOIN attachments a ON a.attachment_id = i.attachment_id WHERE i.lifecycle_state = 'approval_pending' AND i.created_at > ? ORDER BY i.created_at LIMIT 100").all(since) as Array<{ invocation_id: string; created_at: string; tool: string | null; agent_id: string | null }>) {
    insert(database, { event_id: `connect:${keyOf("approval", row.invocation_id)}`, tool_name: "connect", name: "connect.approval.waiting", data_json: JSON.stringify({ tool: row.tool ?? "", title: `${harness(row.agent_id)} wants to use ${toolToUse(toolWords(row.tool ?? "a tool"))}`, harness: harness(row.agent_id) }), agent_id: row.agent_id, occurred_at: row.created_at });
  }
};

/** A harness hears a tool's events while that tool is in its scope, and Connect's events about its own calls. */
export const mayHear = (database: DatabaseSync, agentId: string, row: Pick<ToolEventRow, "tool_name" | "name" | "data_json" | "agent_id">): boolean => {
  const attachment = database.prepare("SELECT attachment_id FROM attachments WHERE agent_id = ? AND lifecycle_state = 'attached' ORDER BY created_at DESC LIMIT 1").get(agentId) as { attachment_id: string } | undefined;
  if (attachment === undefined) return false;
  if (row.tool_name === "connect" && row.name !== "connect.data.changed") return row.agent_id === agentId;
  const tool = row.tool_name === "connect" ? String((JSON.parse(row.data_json) as { tool?: unknown }).tool ?? "") : row.tool_name;
  const live = listBuiltTools(database).find((item) => item.name === toolNameOf(tool) && item.status === "live");
  return live !== undefined && mayCall(database, attachment.attachment_id, live);
};

/** Whether a harness may call this live tool: a tool with actions while any of its actions is in scope. */
export const mayCall = (database: DatabaseSync, attachmentId: string, live: BuiltToolV1): boolean => {
  const connection = builtToolsConnection(database);
  return connection !== undefined && builtToolRows(live).some((each) => toolScopeRefusal(database, attachmentId, { schema: "ResourceAddressV1", authorityId: "local", connectionId: connection.connectionId, connectionGeneration: connection.generation, resourceKind: "tool", operationKey: each.operationKey }, builtToolRecipe(each.deliveryRecipe)?.readOnly === true) === undefined);
};

/** Whether an event selector a harness or a schedule names takes in this event: a whole name, every event of one tool (tool.*) or every event (*). */
export const selects = (selector: string, name: string): boolean => selector === "*" || selector === name || (selector.endsWith(".*") && name.startsWith(selector.slice(0, -1)));

type Delivery = (row: ToolEventRow) => void;
/**
 * Hands each new event, in order, to every live schedule that runs on it and
 * to each listener the caller gives. It reads back five minutes on start; the
 * unique keys downstream tell each event once. A tool's own events never
 * start that tool, so it cannot run itself in a loop.
 */
export const eventRouter = (database: DatabaseSync, deliver: Delivery) => {
  const first = database.prepare("SELECT MIN(seq) AS seq FROM tool_events WHERE occurred_at > ?").get(new Date(Date.now() - 300_000).toISOString()) as { seq: number | null };
  let after = first.seq === null ? (database.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM tool_events").get() as { seq: number }).seq : first.seq - 1;
  let since = new Date(Date.now() - 300_000).toISOString();
  const noted = (tool: string): void => {
    if (tool.endsWith(".trial")) return;
    const now = Date.now();
    // Changes in the same second are one event.
    try { insert(database, { event_id: `connect:${keyOf("data", tool, String(Math.floor(now / 1000)))}`, tool_name: "connect", name: "connect.data.changed", data_json: JSON.stringify({ tool, title: `${toolWords(tool)} data changed` }), agent_id: null, occurred_at: new Date(now).toISOString() }); } catch (error) { console.error(JSON.stringify({ event: "data_event_failed", message: error instanceof Error ? error.message : String(error) })); }
  };
  dataChanges.on("changed", noted);
  // A call that ends or waits for approval, or a new event, is counted as it is written; with none, a tick reads nothing.
  const writes = writeCounter(database, ["UPDATE OF lifecycle_state ON invocations", "INSERT ON tool_events"]);
  let seen = -1;
  const tick = (now: number): void => {
    if (seen === writes()) { since = new Date(now).toISOString(); return; }
    noteConnectEvents(database, new Date(Date.parse(since) - 120_000).toISOString());
    since = new Date(now).toISOString();
    const rows = database.prepare("SELECT seq, event_id, tool_name, name, data_json, agent_id, occurred_at FROM tool_events WHERE seq > ? ORDER BY seq LIMIT 500").all(after) as ToolEventRow[];
    // The events this tick wrote itself are in these rows, unless more wait than one tick reads.
    seen = rows.length === 500 ? -1 : writes();
    if (rows.length === 0) return;
    const schedules = database.prepare("SELECT schedule_id, tool_name, created_at, json_extract(timetable_json, '$.event') AS event FROM schedules WHERE status = 'live' AND json_extract(timetable_json, '$.kind') = 'event'").all() as Array<{ schedule_id: string; tool_name: string; created_at: string; event: string }>;
    const at = new Date(now).toISOString();
    const add = database.prepare("INSERT INTO webhook_calls (schedule_id, delivery_id, input_json, received_at, run_id) VALUES (?, ?, ?, ?, NULL) ON CONFLICT DO NOTHING");
    for (const row of rows) {
      after = row.seq;
      const about = row.tool_name === "connect" ? String((JSON.parse(row.data_json) as { tool?: unknown }).tool ?? "") : row.tool_name;
      for (const schedule of schedules.filter((item) => item.event === row.name && row.occurred_at > item.created_at && item.tool_name !== about)) {
        const waiting = (database.prepare("SELECT COUNT(*) AS waiting FROM webhook_calls WHERE schedule_id = ? AND run_id IS NULL").get(schedule.schedule_id) as { waiting: number }).waiting;
        if (waiting >= 100) continue;
        const event = { id: row.event_id, name: row.name, at: row.occurred_at };
        const whole = JSON.stringify({ event: { ...event, data: JSON.parse(row.data_json) as unknown } });
        // A call's input is at most 64 KiB; a larger event comes without its data, and says so.
        const input = whole.length <= 65_536 ? whole : JSON.stringify({ event: { ...event, dataLeftOut: true } });
        scheduleWrite(database, () => {
          if (add.run(schedule.schedule_id, row.event_id, input, at).changes === 1) wakeSchedule(database, schedule.schedule_id, at);
        });
      }
      deliver(row);
    }
  };
  return { tick, stop: () => { dataChanges.off("changed", noted); } };
};

export type ToolEventsSummaryV1 = {
  readonly sent: readonly { readonly name: string; readonly count: number; readonly lastAt: string }[];
  readonly listeners: readonly { readonly event: string; readonly kind: "tool" | "harness"; readonly tool?: string; readonly agentId?: string; readonly status: string }[];
};
/** What one tool sends, its 100 newest event names, and who listens: schedules of other tools and harness subscriptions that take its events in. */
export const toolEventsSummary = (database: DatabaseSync, tool: string): ToolEventsSummaryV1 => {
  const sent = (database.prepare("SELECT name, COUNT(*) AS count, MAX(occurred_at) AS last_at FROM tool_events WHERE tool_name = ? GROUP BY name ORDER BY last_at DESC LIMIT 100").all(tool) as Array<{ name: string; count: number; last_at: string }>).sort((a, b) => a.name.localeCompare(b.name)).map((row) => ({ name: row.name, count: row.count, lastAt: row.last_at }));
  const mine = (event: string): boolean => event.startsWith(`${tool}.`) || selects(event, `${tool}.`);
  const schedules = (database.prepare("SELECT tool_name, status, json_extract(timetable_json, '$.event') AS event FROM schedules WHERE status IN ('live', 'paused', 'proposed') AND json_extract(timetable_json, '$.kind') = 'event'").all() as Array<{ tool_name: string; status: string; event: string }>)
    .filter((row) => mine(row.event)).map((row) => ({ event: row.event, kind: "tool" as const, tool: row.tool_name, status: row.status }));
  const now = new Date().toISOString();
  const hooks = (database.prepare("SELECT agent_id, events_json, status FROM event_hooks WHERE agent_id IS NOT NULL AND status = 'on' AND (expires_at IS NULL OR expires_at > ?)").all(now) as Array<{ agent_id: string; events_json: string; status: string }>)
    .flatMap((row) => { const selector = (JSON.parse(row.events_json) as string[])[1] ?? ""; return mine(selector) ? [{ event: selector, kind: "harness" as const, agentId: row.agent_id, status: row.status }] : []; });
  return { sent, listeners: [...schedules, ...hooks] };
};
