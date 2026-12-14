import { randomUUID } from "node:crypto";
import { isSea } from "node:sea";
import type { DatabaseSync } from "node:sqlite";
import { durableLifecycle, type Transitions } from "./durable-lifecycle.js";
import { durationWords, trustAmount, trustOn } from "../trust/trust-settings.js";
import { agentDisplayName } from "../agents/agent-adapter.js";
import { cronWords, macZone, nextCron, parseCron, zoneValid } from "./cron.js";
import type { RunFixV1 } from "../../contracts/operation-label.js";
import type { ScheduleDayV1, ScheduleRunOutcomeV1, ScheduleRunResultV1, ScheduleRunV1, ScheduleTimetableV1, ScheduleV1 } from "../../contracts/built-tool-types.js";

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

type ScheduleRow = { schedule_id: string; tool_name: string; action_name: string | null; input_json: string; timetable_json: string; agent_id: string; proposer_agent: string | null; status: ScheduleV1["status"]; pause_reason: string | null; pause_fix: RunFixV1 | null; version: number | null; next_at: string | null; failures: number; created_at: string; script_code: string | null; script_tools: string | null; wake_folder: string | null; wake_writes: number };
type RunRow = { run_id: number; slot_at: string; started_at: string; finished_at: string | null; result: ScheduleRunResultV1; version: number | null; reason: string | null; outcome: ScheduleRunOutcomeV1 | null };
const runOf = (row: RunRow): ScheduleRunV1 => ({ slotAt: row.slot_at, startedAt: row.started_at, ...(row.finished_at === null ? {} : { finishedAt: row.finished_at }), result: row.result, ...(row.version === null ? {} : { version: row.version }), ...(row.reason === null ? {} : { reason: row.reason }), ...(row.outcome === null ? {} : { outcome: row.outcome }) });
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
  // Skipped slots can fill the history window while an older run still needs a Stop button.
  runs: (db.prepare(`SELECT run_id, slot_at, started_at, finished_at, result, version, reason, outcome FROM schedule_runs WHERE run_id IN (
    SELECT run_id FROM (SELECT run_id FROM schedule_runs WHERE schedule_id = ? ORDER BY run_id DESC LIMIT ?)
    UNION SELECT run_id FROM schedule_runs WHERE schedule_id = ? AND result IN ('running', 'waiting')) ORDER BY run_id DESC`).all(row.schedule_id, runs, row.schedule_id) as RunRow[]).map(runOf),
  ...(row.script_code === null ? {} : { script: { code: row.script_code, tools: JSON.parse(row.script_tools ?? "[]") as string[], ...(row.wake_folder === null ? {} : { folder: row.wake_folder }), writes: row.wake_writes === 1 } }),
});

/** The schedules of some tools, the newest perTool of each, and how many more each tool has. */
export const schedulesOfTools = (db: DatabaseSync, tools: readonly string[], perTool: number, runs = 20): { readonly schedules: readonly ScheduleV1[]; readonly left: Readonly<Record<string, number>> } => {
  if (tools.length === 0) return { schedules: [], left: {} };
  const marks = tools.map(() => "?").join(", ");
  const rows = db.prepare(`SELECT * FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY tool_name ORDER BY created_at DESC, schedule_id) AS place FROM schedules WHERE status <> 'removed' AND script_code IS NULL AND tool_name IN (${marks})) WHERE place <= ? ORDER BY created_at`).all(...tools, perTool) as ScheduleRow[];
  const counts = db.prepare(`SELECT tool_name, COUNT(*) AS count FROM schedules WHERE status <> 'removed' AND script_code IS NULL AND tool_name IN (${marks}) GROUP BY tool_name HAVING COUNT(*) > ?`).all(...tools, perTool) as { tool_name: string; count: number }[];
  return { schedules: rows.map((row) => scheduleOf(db, row, runs)), left: Object.fromEntries(counts.map((row) => [row.tool_name, row.count - perTool])) };
};
/** Schedules that run a script, newest first. They belong to no built tool, so no tool page lists them. */
export const scriptSchedules = (db: DatabaseSync, runs = 20): readonly ScheduleV1[] => (db.prepare("SELECT * FROM schedules WHERE status <> 'removed' AND script_code IS NOT NULL ORDER BY created_at DESC LIMIT 100").all() as ScheduleRow[]).map((row) => scheduleOf(db, row, runs));
/** Schedules the person has not answered yet. */
export const waitingSchedules = (db: DatabaseSync): number => (db.prepare("SELECT COUNT(*) AS count FROM schedules WHERE status = 'proposed'").get() as { count: number }).count;
/** Past runs of every schedule, newest first, with the harness each ran as. ponytail: the newest 200 only; a cursor when a page needs more. */
export const pastScheduleRuns = (db: DatabaseSync): readonly (ScheduleRunV1 & { readonly tool: string; readonly agentId: string })[] =>
  (db.prepare("SELECT r.run_id, r.slot_at, r.started_at, r.finished_at, r.result, r.version, r.reason, r.outcome, s.tool_name, s.agent_id FROM schedule_runs r JOIN schedules s ON s.schedule_id = r.schedule_id ORDER BY r.started_at DESC, r.run_id DESC LIMIT 200").all() as Array<RunRow & { tool_name: string; agent_id: string }>).map((row) => ({ ...runOf(row), tool: row.tool_name, agentId: row.agent_id }));
/** Schedules that wait for the person: proposed ones, and ones Connect paused with a reason and where to fix it. Home shows each under Needs attention. */
export const schedulesNeedingYou = (db: DatabaseSync): readonly { readonly tool: string; readonly agentId: string; readonly reason?: string; readonly fix?: RunFixV1; readonly script?: true }[] =>
  (db.prepare("SELECT tool_name, agent_id, pause_reason, pause_fix, script_code IS NOT NULL AS script FROM schedules WHERE status = 'proposed' OR (status = 'paused' AND pause_reason IS NOT NULL) ORDER BY updated_at DESC LIMIT 20").all() as Array<{ tool_name: string; agent_id: string; pause_reason: string | null; pause_fix: RunFixV1 | null; script: number }>)
    .map((row) => ({ tool: row.tool_name, agentId: row.agent_id, ...(row.pause_reason === null ? {} : { reason: pauseText(db, row.agent_id, row.pause_reason, row.pause_fix) }), ...(row.pause_fix === null ? {} : { fix: row.pause_fix }), ...(row.script === 1 ? { script: true as const } : {}) }));
export const findSchedule = (db: DatabaseSync, scheduleId: string): ScheduleV1 | undefined => { const row = db.prepare("SELECT * FROM schedules WHERE schedule_id = ?").get(scheduleId) as ScheduleRow | undefined; return row === undefined ? undefined : scheduleOf(db, row, 1); };

export const insertSchedule = (db: DatabaseSync, schedule: { readonly tool: string; readonly action?: string; readonly input: string; readonly when: ScheduleTimetableV1; readonly agentId: string; readonly proposerAgent?: string; readonly status: "proposed" | "live"; readonly version?: number; readonly nextAt?: string; readonly script?: { readonly code: string; readonly tools: readonly string[]; readonly folder?: string } }, at: string): string => {
  const scheduleId = randomUUID();
  db.prepare("INSERT INTO schedules (schedule_id, tool_name, action_name, input_json, timetable_json, agent_id, proposer_agent, status, pause_reason, version, next_at, failures, created_at, updated_at, script_code, script_tools, wake_folder) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 0, ?, ?, ?, ?, ?)")
    .run(scheduleId, schedule.tool, schedule.action ?? null, schedule.input, JSON.stringify(schedule.when), schedule.agentId, schedule.proposerAgent ?? null, schedule.status, schedule.version ?? null, schedule.nextAt ?? null, at, at, schedule.script?.code ?? null, schedule.script === undefined ? null : JSON.stringify(schedule.script.tools), schedule.script?.folder ?? null);
  return scheduleId;
};

type ScheduleStatus = ScheduleV1["status"];
/** Every way a schedule's status may change, by who may cause it. A pair that keeps the status changes the rest of the row. */
const scheduleTransitions = {
  /** The person turns a proposed schedule on, or a paused one back on. */
  make_live: [["proposed", "live"]],
  resume: [["paused", "live"]],
  /** The person changes what or when it runs, asks for a run now, pauses, declines or removes it. */
  edit: [["proposed", "proposed"], ["live", "live"], ["paused", "paused"]],
  run_now: [["live", "live"]],
  pause: [["live", "paused"]],
  decline: [["proposed", "declined"]],
  remove: [["proposed", "removed"], ["live", "removed"], ["paused", "removed"], ["declined", "removed"]],
  /** The runner takes a due slot; a webhook call or an event wakes a live schedule. */
  claim: [["live", "live"]],
  wake: [["live", "live"]],
  /** A run's outcome counts: a failure adds one and the third in a row pauses, a success clears the count. */
  count: [["live", "live"], ["paused", "paused"], ["live", "paused"]],
  /** The runner finds the schedule cannot run as saved. */
  hold: [["live", "paused"], ["paused", "paused"]],
  /** A tool decision pauses it until the person confirms, or moves it on to the new live version. */
  tool: [["live", "paused"], ["live", "live"]],
} as const satisfies Transitions<ScheduleStatus, string>;
export type ScheduleCause = keyof typeof scheduleTransitions;
const schedules = durableLifecycle<ScheduleStatus, ScheduleCause>({ table: "schedules", key: "schedule_id", state: "status", noun: "a schedule", transitions: scheduleTransitions });
/* The person's own change moves runs_from past every run already started, so a run in flight cannot count against the schedule as it is now. */
const personChanges: ReadonlySet<ScheduleCause> = new Set(["make_live", "resume", "edit", "pause"]);
const afterLastRun = "runs_from = (SELECT COALESCE(MAX(run_id), 0) + 1 FROM schedule_runs WHERE schedule_runs.schedule_id = schedules.schedule_id)";

export type SchedulePatch = { readonly status?: ScheduleStatus; readonly pauseReason?: string | null; readonly pauseFix?: RunFixV1 | null; readonly version?: number | null; readonly nextAt?: string | null; readonly failures?: number; readonly input?: string; readonly action?: string; readonly when?: ScheduleTimetableV1; readonly state?: string; readonly wakeWrites?: number };
const patchColumns: Readonly<Record<Exclude<keyof SchedulePatch, "status">, string>> = { pauseReason: "pause_reason", pauseFix: "pause_fix", version: "version", nextAt: "next_at", failures: "failures", input: "input_json", action: "action_name", when: "timetable_json", state: "state_json", wakeWrites: "wake_writes" };
/**
 * Changes a schedule only while it is still in one of the states the change expects. A new pause reason clears the old fix unless it names its own.
 * With `run`, the change follows that run and lands only when the person has not changed the schedule since the run began.
 */
export const updateSchedule = (db: DatabaseSync, scheduleId: string, cause: ScheduleCause, from: readonly ScheduleStatus[], change: SchedulePatch, at: string, run?: number): boolean => {
  const patch: SchedulePatch = change.pauseReason !== undefined && change.pauseFix === undefined ? { ...change, pauseFix: null } : change;
  const keys = (Object.keys(patchColumns) as (keyof typeof patchColumns)[]).filter((key) => patch[key] !== undefined);
  const values = keys.map((key) => key === "when" ? JSON.stringify(patch.when) : patch[key] as string | number | null);
  const set = `${keys.map((key) => `${patchColumns[key]} = ?, `).join("")}updated_at = ?${personChanges.has(cause) ? `, ${afterLastRun}` : ""}`;
  const where = run === undefined ? "schedule_id = ?" : "schedule_id = ? AND runs_from <= ?";
  const params = [...values, at, scheduleId, ...(run === undefined ? [] : [run])];
  const to = change.status;
  return to === undefined ? from.some((state) => schedules.move(db, cause, [state], state, set, where, ...params).length === 1) : schedules.move(db, cause, from, to, set, where, ...params).length === 1;
};
/** A failed run counts against its schedule unless the person changed the schedule after the run began. The third in a row pauses a live schedule in the same write. */
export const countScheduleFailure = (db: DatabaseSync, scheduleId: string, runId: number, pauseReason: string, at: string): void => {
  const where = "schedule_id = ? AND runs_from <= ?";
  if (schedules.move(db, "count", ["live"], "paused", "failures = failures + 1, pause_reason = ?, pause_fix = 'run', updated_at = ?", `${where} AND failures >= 2`, pauseReason.slice(0, 600), at, scheduleId, runId).length === 1) return;
  for (const state of ["live", "paused"] as const) if (schedules.move(db, "count", [state], state, "failures = failures + 1, updated_at = ?", where, at, scheduleId, runId).length === 1) return;
};
/** A webhook call or an event gives a live schedule a slot now, unless it already has one. */
export const wakeSchedule = (db: DatabaseSync, scheduleId: string, at: string): void => { schedules.move(db, "wake", ["live"], "live", "next_at = COALESCE(next_at, ?), updated_at = ?", "schedule_id = ?", at, at, scheduleId); };
/** A renamed built tool keeps its schedules. The status does not change. */
export const renameScheduleTool = (db: DatabaseSync, from: string, to: string): void => { db.prepare("UPDATE schedules SET tool_name = ? WHERE tool_name = ? AND script_code IS NULL").run(to, from); };
/** A script schedule's confirmed tool paths, for the run whose request id names it; undefined for any other request. */
export const scriptToolsOf = (db: DatabaseSync, clientRequestId: string, invocationId: string): { readonly scheduleId: string; readonly tools: readonly string[]; readonly current: () => boolean } | undefined => {
  const [, scheduleId, runId] = /^schedule-([0-9a-f-]{36})-(\d+)$/.exec(clientRequestId) ?? [];
  if (!scheduleId || !runId) return undefined;
  const row = db.prepare("SELECT script_tools FROM schedules WHERE schedule_id = ? AND script_code IS NOT NULL").get(scheduleId) as { script_tools: string } | undefined;
  if (!row) return undefined;
  const tools = JSON.parse(row.script_tools) as string[];
  // Check each invoke, including after an approval and after asynchronous lookups.
  const current = db.prepare(`SELECT 1 FROM schedule_runs r JOIN schedules s ON s.schedule_id = r.schedule_id
    JOIN attachments a ON a.agent_id = s.agent_id JOIN invocations i ON i.attachment_id = a.attachment_id
    WHERE r.schedule_id = ? AND r.run_id = ? AND i.invocation_id = ? AND r.invocation_id = i.invocation_id AND a.lifecycle_state = 'attached'
      AND s.status = 'live' AND s.runs_from <= r.run_id AND r.result IN ('running', 'waiting') AND r.reason IS NULL
      AND i.lifecycle_state = 'dispatching' AND NOT EXISTS (SELECT 1 FROM connect_pause WHERE singleton = 1 AND paused = 1)
      AND NOT EXISTS (SELECT 1 FROM invocations c WHERE c.parent_invocation_id = i.invocation_id AND c.lifecycle_state = 'effect_unknown')`);
  return { scheduleId, tools, current: () => current.get(scheduleId, runId, invocationId) !== undefined };
};
/** The state a script schedule keeps between runs, null before its first. */
export const scheduleState = (db: DatabaseSync, scheduleId: string): unknown => { const row = db.prepare("SELECT state_json FROM schedules WHERE schedule_id = ?").get(scheduleId) as { state_json: string | null } | undefined; return row?.state_json == null ? null : JSON.parse(row.state_json) as unknown; };

/** Commit related schedule and run changes together. Dispatch only after this returns. */
export const scheduleWrite = <T>(db: DatabaseSync, write: () => T): T => {
  db.exec("SAVEPOINT schedule_write");
  try {
    const result = write();
    db.exec("RELEASE schedule_write");
    return result;
  } catch (error) {
    db.exec("ROLLBACK TO schedule_write; RELEASE schedule_write");
    throw error;
  }
};

/**
 * A new live version, a rollback or a retire stops each live schedule of that
 * tool until the person confirms it. When its harness does not need that
 * confirm, a schedule follows the new live version instead.
 */
export const pauseSchedulesForTool = (db: DatabaseSync, tool: string, reason: string, at: string, keepVersion?: number): void => {
  const live = db.prepare("SELECT schedule_id, agent_id FROM schedules WHERE tool_name = ? AND status = 'live' AND script_code IS NULL AND version IS NOT ?").all(tool, keepVersion ?? null) as { schedule_id: string; agent_id: string }[];
  for (const schedule of live) {
    if (keepVersion !== undefined && !trustOn(db, "confirm_triggers", { agentId: schedule.agent_id, scheduleId: schedule.schedule_id })) schedules.move(db, "tool", ["live"], "live", "version = ?, updated_at = ?", "schedule_id = ?", keepVersion, at, schedule.schedule_id);
    else schedules.move(db, "tool", ["live"], "paused", "pause_reason = ?, pause_fix = NULL, updated_at = ?", "schedule_id = ?", reason.slice(0, 600), at, schedule.schedule_id);
  }
};

export const dueSchedules = (db: DatabaseSync, at: string): readonly ScheduleV1[] => (db.prepare("SELECT * FROM schedules WHERE status = 'live' AND next_at IS NOT NULL AND next_at <= ? ORDER BY next_at").all(at) as ScheduleRow[]).map((row) => scheduleOf(db, row, 1));
/** Moves a due schedule on to its next slot. False when another tick or a change got there first. */
export const claimSlot = (db: DatabaseSync, scheduleId: string, slot: string, next: string | null, at: string): boolean => schedules.move(db, "claim", ["live"], "live", "next_at = ?, updated_at = ?", "schedule_id = ? AND next_at = ?", next, at, scheduleId, slot).length === 1;

export const scheduleWithdrawn = "Connect was paused or the schedule or its attachment changed.";
/** An asynchronous preflight or an approval may outlive the schedule or its original attachment. */
export const scriptRunCurrent = (db: DatabaseSync, runId: number, attachmentId: string): boolean => db.prepare(`SELECT 1 FROM schedule_runs r
  JOIN schedules s ON s.schedule_id = r.schedule_id JOIN attachments a ON a.agent_id = s.agent_id
  WHERE r.run_id = ? AND r.result IN ('running', 'waiting') AND r.outcome IS NULL AND r.reason IS NULL AND s.status = 'live'
    AND s.runs_from <= r.run_id AND r.version IS s.version AND a.attachment_id = ? AND a.lifecycle_state = 'attached'`).get(runId, attachmentId) !== undefined;

/** Recover the original authority for a held, approved or stepped call. A request id alone never grants schedule trust. */
export const resumedSchedule = (db: DatabaseSync, id: string): { readonly scheduleId: string; readonly current: () => boolean } | undefined => {
  const row = db.prepare(`SELECT i.attachment_id, i.parent_invocation_id, p.client_request_id FROM invocations i
    JOIN invocations p ON p.invocation_id = coalesce(i.parent_invocation_id, i.invocation_id)
    WHERE i.invocation_id = ? AND i.lifecycle_state = 'accepted' AND p.client_request_id LIKE 'schedule-%'`).get(id) as
    { attachment_id: string; parent_invocation_id: string | null; client_request_id: string } | undefined;
  if (!row || !/^schedule-[0-9a-f-]{36}-\d+$/.test(row.client_request_id)) return undefined;
  const unbound = { scheduleId: "", current: () => false };
  if (row.parent_invocation_id) return scriptToolsOf(db, row.client_request_id, row.parent_invocation_id) ?? unbound;
  const run = db.prepare(`SELECT run_id, schedule_id FROM schedule_runs WHERE invocation_id = ?`).get(id) as { run_id: number; schedule_id: string } | undefined;
  // An older daemon could have died between saving the invocation and recording its id.
  // Without a durable binding, do not resume it as an ordinary unscheduled call.
  if (!run || row.client_request_id !== `schedule-${run.schedule_id}-${run.run_id}`) return unbound;
  return { scheduleId: run.schedule_id, current: () => scriptRunCurrent(db, run.run_id, row.attachment_id) };
};

/** The script may have turned itself off with done. A person's change always advances runs_from. */
export const wakeCurrent = (db: DatabaseSync, runId: number, attachmentId: string): boolean => db.prepare(`SELECT 1 FROM schedule_runs r
  JOIN schedules s ON s.schedule_id = r.schedule_id JOIN attachments a ON a.agent_id = s.agent_id
  WHERE r.run_id = ? AND r.result = 'running' AND r.outcome = 'waking' AND s.status IN ('live', 'paused')
    AND s.runs_from <= r.run_id AND a.attachment_id = ? AND a.lifecycle_state = 'attached'`).get(runId, attachmentId) !== undefined;

type RunResult = ScheduleRunResultV1;
const openResults = ["running", "waiting"] as const;
const fromOpen = (to: readonly RunResult[]): (readonly [RunResult, RunResult])[] => openResults.flatMap((was) => to.map((next) => [was, next] as const));
/** Every way a run's result may change. Only an open run moves; a run that ended keeps its result. */
const runTransitions = {
  /** The ledger shows the run going or waiting for an answer, or names its invocation. */
  track: fromOpen(openResults),
  stop_wake: [["running", "running"], ["running", "stopped"]],
  /** The run ends with what it did, or fails before it began. */
  settle: fromOpen(["succeeded", "failed"]),
  /** A script run finds a tool it calls missing before it begins. */
  skip: fromOpen(["skipped"]),
  /** Nobody answered in time, the person chose Deny, or pressed Undo. */
  answer: fromOpen(["denied", "expired"]),
  /** The person stopped the run, or removed its schedule. */
  withdraw: fromOpen(["stopped", "expired"]),
} satisfies Transitions<RunResult, string>;
export type ScheduleRunCause = keyof typeof runTransitions;
const runs = durableLifecycle<RunResult, ScheduleRunCause>({ table: "schedule_runs", key: "run_id", state: "result", noun: "a schedule run", transitions: runTransitions });

export const addScheduleRun = (db: DatabaseSync, run: { readonly scheduleId: string; readonly slotAt: string; readonly result: "running" | "skipped"; readonly version?: number; readonly reason?: string }, at: string): number =>
  Number(db.prepare("INSERT INTO schedule_runs (schedule_id, slot_at, started_at, finished_at, result, version, reason, invocation_id) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)").run(run.scheduleId, run.slotAt, at, run.result === "running" ? null : at, run.result, run.version ?? null, run.reason?.slice(0, 600) ?? null).lastInsertRowid);
export type OpenScheduleRun = { readonly runId: number; readonly scheduleId: string; readonly agentId: string; readonly scheduleStatus: ScheduleStatus; readonly startedAt: string; readonly result: "running" | "waiting"; readonly invocationId: string | null; readonly script: boolean; readonly outcome: ScheduleRunOutcomeV1 | null; readonly reason: string | null };
export const openScheduleRuns = (db: DatabaseSync): readonly OpenScheduleRun[] => (db.prepare("SELECT r.run_id, r.schedule_id, s.agent_id, s.status, r.started_at, r.result, r.invocation_id, s.script_code IS NOT NULL AS script, r.outcome, r.reason FROM schedule_runs r JOIN schedules s ON s.schedule_id = r.schedule_id WHERE r.result IN ('running', 'waiting')").all() as Array<{ run_id: number; schedule_id: string; agent_id: string; status: ScheduleStatus; started_at: string; result: "running" | "waiting"; invocation_id: string | null; script: number; outcome: ScheduleRunOutcomeV1 | null; reason: string | null }>)
  .map((row) => ({ runId: row.run_id, scheduleId: row.schedule_id, agentId: row.agent_id, scheduleStatus: row.status, startedAt: row.started_at, result: row.result, invocationId: row.invocation_id, script: row.script === 1, outcome: row.outcome, reason: row.reason }));
/** Changes a run that is still open. Without a result it keeps its state. False when it had already finished, so its result stays as it was. */
export const updateScheduleRun = (db: DatabaseSync, runId: number, cause: ScheduleRunCause, patch: { readonly result?: RunResult; readonly reason?: string; readonly invocationId?: string; readonly outcome?: ScheduleRunOutcomeV1 }, at: string): boolean => {
  const to = patch.result;
  const done = to !== undefined && to !== "running" && to !== "waiting";
  // A wake is claimed once. Clearing its marker before settling would let a restart send it again.
  const where = cause === "stop_wake" || patch.outcome === "woke" ? "run_id = ? AND outcome = 'waking'" : to === "failed" ? "run_id = ?" : "run_id = ? AND outcome IS NULL";
  const set = "reason = COALESCE(?, reason), invocation_id = COALESCE(?, invocation_id), finished_at = CASE WHEN ? THEN ? ELSE finished_at END, outcome = ?";
  const params = [patch.reason?.slice(0, 600) ?? null, patch.invocationId ?? null, done ? 1 : 0, at, patch.outcome ?? null, runId];
  if (to === undefined) return openResults.some((state) => runs.move(db, cause, [state], state, set, where, ...params).length === 1);
  return runs.move(db, cause, runTransitions[cause].filter(([, next]) => next === to).map(([was]) => was), to, set, where, ...params).length === 1;
};

/** A crash can leave neither row or both, never an accepted scheduled call without its run. */
export const admitScheduleRun = <T extends { status: string }>(db: DatabaseSync, runId: number | undefined, invocationId: string, begin: () => T): T => {
  if (runId === undefined) return begin();
  return scheduleWrite(db, () => {
    const started = begin();
    if (started.status === "accepted" && !updateScheduleRun(db, runId, "track", { invocationId }, new Date().toISOString())) throw new Error("The schedule run ended before admission.");
    return started;
  });
};
