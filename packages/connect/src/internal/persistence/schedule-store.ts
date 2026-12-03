import { randomUUID } from "node:crypto";
import { isSea } from "node:sea";
import type { DatabaseSync } from "node:sqlite";
import { durationWords, trustAmount, trustOn } from "../trust/trust-settings.js";
import { agentDisplayName } from "../agents/agent-adapter.js";
import { cronWords, macZone, nextCron, parseCron, zoneValid } from "./cron.js";
import type { RunFixV1 } from "../../contracts/operation-label.js";
import type { ScheduleDayV1, ScheduleRunResultV1, ScheduleRunV1, ScheduleTimetableV1, ScheduleV1 } from "../../contracts/built-tool-types.js";

const days: readonly ScheduleDayV1[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const clock = /^([01]\d|2[0-3]):[0-5]\d$/;
const isObject = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * One minute of a timetable. A scratch daemon started from source with
 * ENCLAVIS_CONNECT_SCRATCH_SCHEDULE_SECONDS=1 counts seconds instead, so a
 * test sees runs quickly. The release build is a single executable, where
 * isSea() is true, so the setting does nothing there.
 */
export const scheduleMinuteMs = (): number => !isSea() && process.env.ENCLAVIS_CONNECT_SCRATCH_SCHEDULE_SECONDS === "1" ? 1_000 : 60_000;

/** A timetable as a harness or the person sent it, or a sentence that says how to fix it. */
export const parseTimetable = (value: unknown): ScheduleTimetableV1 | string => {
  const help = "when must be { kind: \"every\", minutes } from 5 to 10080, { kind: \"daily\", at: \"HH:MM\" } or { kind: \"weekly\", days: [\"mon\", ...], at: \"HH:MM\" }, in this Mac's time zone, or { kind: \"cron\", cron: \"30 9 * * 1-5\", zone?: \"Europe/London\" } with five fields and an IANA time zone, { kind: \"webhook\" } to run when a signed call reaches its address, or { kind: \"event\", event: \"board.card.added\" } to run when another built tool or Connect sends that event.";
  if (!isObject(value)) return help;
  if (value.kind === "webhook") return { kind: "webhook" };
  if (value.kind === "event") return typeof value.event === "string" && value.event.length <= 160 && /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/.test(value.event) ? { kind: "event", event: value.event } : `event is the full name of an event, such as board.card.added or connect.run.finished. ${help}`;
  if (value.kind === "cron") {
    const zone = value.zone === undefined ? macZone() : value.zone;
    if (typeof value.cron !== "string" || parseCron(value.cron) === undefined) return `That cron is not valid. ${help}`;
    if (typeof zone !== "string" || !zoneValid(zone)) return `That time zone is not valid. ${help}`;
    return { kind: "cron", cron: value.cron.trim().split(/\s+/).join(" "), zone };
  }
  if (value.kind === "every") return Number.isSafeInteger(value.minutes) && Number(value.minutes) >= 5 && Number(value.minutes) <= 10_080 ? { kind: "every", minutes: Number(value.minutes) } : help;
  if (typeof value.at !== "string" || !clock.test(value.at)) return help;
  if (value.kind === "daily") return { kind: "daily", at: value.at };
  if (value.kind !== "weekly" || !Array.isArray(value.days) || value.days.length === 0 || value.days.length > 7 || !value.days.every((day) => days.includes(day as ScheduleDayV1)) || new Set(value.days).size !== value.days.length) return help;
  return { kind: "weekly", days: days.filter((day) => (value.days as unknown[]).includes(day)), at: value.at };
};

/** The first time after `from` that the timetable names. */
export const nextAfter = (when: ScheduleTimetableV1, from: number): number => {
  if (when.kind === "webhook" || when.kind === "event") return Number.NaN;
  if (when.kind === "every") return from + when.minutes * scheduleMinuteMs();
  if (when.kind === "cron") { const cron = parseCron(when.cron); const next = cron === undefined ? undefined : nextCron(cron, when.zone, from); return next ?? Number.NaN; }
  const [hours, minutes] = when.at.split(":").map(Number) as [number, number];
  for (let day = 0; day <= 7; day += 1) {
    const candidate = new Date(from);
    candidate.setDate(candidate.getDate() + day);
    candidate.setHours(hours, minutes, 0, 0);
    if (candidate.getTime() > from && (when.kind === "daily" || when.days.includes(days[candidate.getDay()]!))) return candidate.getTime();
  }
  return from + 7 * 86_400_000;
};

/** The next slot after now for a slot that came due: every missed slot folds into the one run that is starting. */
export const nextAfterDue = (when: ScheduleTimetableV1, slot: number, now: number): number => {
  if (when.kind !== "every") return nextAfter(when, now);
  const step = when.minutes * scheduleMinuteMs();
  return slot + step * (Math.floor(Math.max(0, now - slot) / step) + 1);
};

type ScheduleRow = { schedule_id: string; tool_name: string; action_name: string | null; input_json: string; timetable_json: string; agent_id: string; proposer_agent: string | null; status: ScheduleV1["status"]; pause_reason: string | null; pause_fix: RunFixV1 | null; version: number | null; next_at: string | null; failures: number; created_at: string };
type RunRow = { run_id: number; slot_at: string; started_at: string; finished_at: string | null; result: ScheduleRunResultV1; version: number | null; reason: string | null };
const runOf = (row: RunRow): ScheduleRunV1 => ({ slotAt: row.slot_at, startedAt: row.started_at, ...(row.finished_at === null ? {} : { finishedAt: row.finished_at }), result: row.result, ...(row.version === null ? {} : { version: row.version }), ...(row.reason === null ? {} : { reason: row.reason }) });
const cronText = (text: string): { readonly whenText?: string } => {
  const when = JSON.parse(text) as ScheduleTimetableV1;
  const cron = when.kind === "cron" ? parseCron(when.cron) : undefined;
  return when.kind === "cron" && cron !== undefined ? { whenText: cronWords(cron, when.zone) } : {};
};
/* A pause for access that ended is said with the Trust page's time now, not the time stored when it paused. */
const pauseText = (db: DatabaseSync, agentId: string, reason: string, fix: RunFixV1 | null): string => {
  if (fix !== "access_ended") return reason;
  const agent = agentDisplayName(agentId) ?? "The harness";
  const connection = db.prepare("SELECT connection_id FROM tool_connections WHERE protocol = 'custom' AND source = 'connect://built-tools' LIMIT 1").get() as { connection_id: string } | undefined;
  const idle = trustAmount(db, "idle_access_end", { agentId, ...(connection === undefined ? {} : { connectionId: connection.connection_id }) });
  const now = idle === undefined ? `Its access to Built tools ended after a time without use. Access no longer ends that way.` : `Its access to Built tools ends after ${durationWords(idle)} without use, and that time passed.`;
  return `This schedule cannot run, so it is paused. ${now} Choose Give access back for ${agent}, then turn it on.`;
};
const scheduleOf = (db: DatabaseSync, row: ScheduleRow, runs: number): ScheduleV1 => ({
  scheduleId: row.schedule_id, tool: row.tool_name, ...(row.action_name === null ? {} : { action: row.action_name }), input: JSON.parse(row.input_json) as Record<string, unknown>, when: JSON.parse(row.timetable_json) as ScheduleTimetableV1, ...cronText(row.timetable_json), agentId: row.agent_id,
  ...(row.proposer_agent === null ? {} : { proposerAgent: row.proposer_agent }), status: row.status, ...(row.pause_reason === null ? {} : { pauseReason: pauseText(db, row.agent_id, row.pause_reason, row.pause_fix) }),
  ...(row.version === null ? {} : { version: row.version }), ...(row.next_at === null ? {} : { nextAt: row.next_at }), failures: row.failures, createdAt: row.created_at,
  runs: (db.prepare("SELECT run_id, slot_at, started_at, finished_at, result, version, reason FROM schedule_runs WHERE schedule_id = ? ORDER BY run_id DESC LIMIT ?").all(row.schedule_id, runs) as RunRow[]).map(runOf),
});

/** The schedules of some tools, the newest perTool of each, and how many more each tool has. */
export const schedulesOfTools = (db: DatabaseSync, tools: readonly string[], perTool: number, runs = 20): { readonly schedules: readonly ScheduleV1[]; readonly left: Readonly<Record<string, number>> } => {
  if (tools.length === 0) return { schedules: [], left: {} };
  const marks = tools.map(() => "?").join(", ");
  const rows = db.prepare(`SELECT * FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY tool_name ORDER BY created_at DESC, schedule_id) AS place FROM schedules WHERE status <> 'removed' AND tool_name IN (${marks})) WHERE place <= ? ORDER BY created_at`).all(...tools, perTool) as ScheduleRow[];
  const counts = db.prepare(`SELECT tool_name, COUNT(*) AS count FROM schedules WHERE status <> 'removed' AND tool_name IN (${marks}) GROUP BY tool_name HAVING COUNT(*) > ?`).all(...tools, perTool) as { tool_name: string; count: number }[];
  return { schedules: rows.map((row) => scheduleOf(db, row, runs)), left: Object.fromEntries(counts.map((row) => [row.tool_name, row.count - perTool])) };
};
/** Schedules the person has not answered yet. */
export const waitingSchedules = (db: DatabaseSync): number => (db.prepare("SELECT COUNT(*) AS count FROM schedules WHERE status = 'proposed'").get() as { count: number }).count;
/** Past runs of every schedule, newest first, with the harness each ran as. ponytail: the newest 200 only; a cursor when a page needs more. */
export const pastScheduleRuns = (db: DatabaseSync): readonly (ScheduleRunV1 & { readonly tool: string; readonly agentId: string })[] =>
  (db.prepare("SELECT r.run_id, r.slot_at, r.started_at, r.finished_at, r.result, r.version, r.reason, s.tool_name, s.agent_id FROM schedule_runs r JOIN schedules s ON s.schedule_id = r.schedule_id ORDER BY r.started_at DESC, r.run_id DESC LIMIT 200").all() as Array<RunRow & { tool_name: string; agent_id: string }>).map((row) => ({ ...runOf(row), tool: row.tool_name, agentId: row.agent_id }));
/** Schedules that wait for the person: proposed ones, and ones Connect paused with a reason and where to fix it. Home shows each under Needs attention. */
export const schedulesNeedingYou = (db: DatabaseSync): readonly { readonly tool: string; readonly agentId: string; readonly reason?: string; readonly fix?: RunFixV1 }[] =>
  (db.prepare("SELECT tool_name, agent_id, pause_reason, pause_fix FROM schedules WHERE status = 'proposed' OR (status = 'paused' AND pause_reason IS NOT NULL) ORDER BY updated_at DESC LIMIT 20").all() as Array<{ tool_name: string; agent_id: string; pause_reason: string | null; pause_fix: RunFixV1 | null }>)
    .map((row) => ({ tool: row.tool_name, agentId: row.agent_id, ...(row.pause_reason === null ? {} : { reason: pauseText(db, row.agent_id, row.pause_reason, row.pause_fix) }), ...(row.pause_fix === null ? {} : { fix: row.pause_fix }) }));
export const findSchedule = (db: DatabaseSync, scheduleId: string): ScheduleV1 | undefined => { const row = db.prepare("SELECT * FROM schedules WHERE schedule_id = ?").get(scheduleId) as ScheduleRow | undefined; return row === undefined ? undefined : scheduleOf(db, row, 1); };

export const insertSchedule = (db: DatabaseSync, schedule: { readonly tool: string; readonly action?: string; readonly input: string; readonly when: ScheduleTimetableV1; readonly agentId: string; readonly proposerAgent?: string; readonly status: "proposed" | "live"; readonly version?: number; readonly nextAt?: string }, at: string): string => {
  const scheduleId = randomUUID();
  db.prepare("INSERT INTO schedules (schedule_id, tool_name, action_name, input_json, timetable_json, agent_id, proposer_agent, status, pause_reason, version, next_at, failures, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 0, ?, ?)")
    .run(scheduleId, schedule.tool, schedule.action ?? null, schedule.input, JSON.stringify(schedule.when), schedule.agentId, schedule.proposerAgent ?? null, schedule.status, schedule.version ?? null, schedule.nextAt ?? null, at, at);
  return scheduleId;
};

export type SchedulePatch = { readonly status?: ScheduleV1["status"]; readonly pauseReason?: string | null; readonly pauseFix?: RunFixV1 | null; readonly version?: number | null; readonly nextAt?: string | null; readonly failures?: number; readonly input?: string; readonly action?: string; readonly when?: ScheduleTimetableV1 };
const patchColumns: Readonly<Record<keyof SchedulePatch, string>> = { status: "status", pauseReason: "pause_reason", pauseFix: "pause_fix", version: "version", nextAt: "next_at", failures: "failures", input: "input_json", action: "action_name", when: "timetable_json" };
/** Changes a schedule only while it is still in one of the states the change expects. A new pause reason clears the old fix unless it names its own. */
export const updateSchedule = (db: DatabaseSync, scheduleId: string, from: readonly ScheduleV1["status"][], change: SchedulePatch, at: string): boolean => {
  const patch: SchedulePatch = change.pauseReason !== undefined && change.pauseFix === undefined ? { ...change, pauseFix: null } : change;
  const keys = (Object.keys(patch) as (keyof SchedulePatch)[]).filter((key) => patch[key] !== undefined);
  const values = keys.map((key) => key === "when" ? JSON.stringify(patch.when) : patch[key] as string | number | null);
  return db.prepare(`UPDATE schedules SET ${keys.map((key) => `${patchColumns[key]} = ?, `).join("")}updated_at = ? WHERE schedule_id = ? AND status IN (${from.map(() => "?").join(", ")})`).run(...values, at, scheduleId, ...from).changes === 1;
};

/**
 * A new live version, a rollback or a retire stops each live schedule of that
 * tool until the person confirms it. When its harness does not need that
 * confirm, a schedule follows the new live version instead.
 */
export const pauseSchedulesForTool = (db: DatabaseSync, tool: string, reason: string, at: string, keepVersion?: number): void => {
  const live = db.prepare("SELECT schedule_id, agent_id FROM schedules WHERE tool_name = ? AND status = 'live' AND version IS NOT ?").all(tool, keepVersion ?? null) as { schedule_id: string; agent_id: string }[];
  for (const schedule of live) {
    if (keepVersion !== undefined && !trustOn(db, "confirm_triggers", { agentId: schedule.agent_id, scheduleId: schedule.schedule_id })) db.prepare("UPDATE schedules SET version = ?, updated_at = ? WHERE schedule_id = ?").run(keepVersion, at, schedule.schedule_id);
    else db.prepare("UPDATE schedules SET status = 'paused', pause_reason = ?, pause_fix = NULL, updated_at = ? WHERE schedule_id = ?").run(reason.slice(0, 600), at, schedule.schedule_id);
  }
};

export const dueSchedules = (db: DatabaseSync, at: string): readonly ScheduleV1[] => (db.prepare("SELECT * FROM schedules WHERE status = 'live' AND next_at IS NOT NULL AND next_at <= ? ORDER BY next_at").all(at) as ScheduleRow[]).map((row) => scheduleOf(db, row, 1));
/** Moves a due schedule on to its next slot. False when another tick or a change got there first. */
export const claimSlot = (db: DatabaseSync, scheduleId: string, slot: string, next: string | null, at: string): boolean => db.prepare("UPDATE schedules SET next_at = ?, updated_at = ? WHERE schedule_id = ? AND status = 'live' AND next_at = ?").run(next, at, scheduleId, slot).changes === 1;

export const addScheduleRun = (db: DatabaseSync, run: { readonly scheduleId: string; readonly slotAt: string; readonly result: ScheduleRunResultV1; readonly version?: number; readonly reason?: string }, at: string): number =>
  Number(db.prepare("INSERT INTO schedule_runs (schedule_id, slot_at, started_at, finished_at, result, version, reason, invocation_id) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)").run(run.scheduleId, run.slotAt, at, run.result === "running" ? null : at, run.result, run.version ?? null, run.reason?.slice(0, 600) ?? null).lastInsertRowid);
export type OpenScheduleRun = { readonly runId: number; readonly scheduleId: string; readonly startedAt: string; readonly result: "running" | "waiting"; readonly invocationId: string | null };
export const openScheduleRuns = (db: DatabaseSync): readonly OpenScheduleRun[] => (db.prepare("SELECT run_id, schedule_id, started_at, result, invocation_id FROM schedule_runs WHERE result IN ('running', 'waiting')").all() as Array<{ run_id: number; schedule_id: string; started_at: string; result: "running" | "waiting"; invocation_id: string | null }>).map((row) => ({ runId: row.run_id, scheduleId: row.schedule_id, startedAt: row.started_at, result: row.result, invocationId: row.invocation_id }));
/** Changes a run that is still open. False when it had already finished, so its result stays as it was. */
export const updateScheduleRun = (db: DatabaseSync, runId: number, patch: { readonly result?: ScheduleRunResultV1; readonly reason?: string; readonly invocationId?: string }, at: string): boolean => {
  const done = patch.result !== undefined && patch.result !== "running" && patch.result !== "waiting";
  return db.prepare("UPDATE schedule_runs SET result = COALESCE(?, result), reason = COALESCE(?, reason), invocation_id = COALESCE(?, invocation_id), finished_at = CASE WHEN ? THEN ? ELSE finished_at END WHERE run_id = ? AND result IN ('running', 'waiting')").run(patch.result ?? null, patch.reason?.slice(0, 600) ?? null, patch.invocationId ?? null, done ? 1 : 0, at, runId).changes === 1;
};
