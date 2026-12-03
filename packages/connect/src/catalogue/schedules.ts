import type { DatabaseSync } from "node:sqlite";
import type { ScheduleChangeV1, ScheduleTimetableV1 } from "../contracts/built-tool-types.js";
import { actionWords, refusalForPerson, toolWords, type RunFixV1 } from "../contracts/operation-label.js";
import { agentDisplayName } from "../internal/agents/agent-adapter.js";
import type { Catalogue } from "./index.js";
import { findAttachedById } from "../internal/persistence/attachment-store.js";
import { enclavisChatAgentId } from "../internal/agents/enclavis-chat-caller.js";
import { currentAuthorityRevision } from "../internal/persistence/authority-revision.js";
import { BUILT_TOOLS_LABEL, isBuiltToolsConnection, listBuiltTools } from "../internal/persistence/built-tool-store.js";
import { actionKey } from "./built-tool-folder.js";
import { connectPaused } from "../internal/persistence/connect-hold-store.js";
import { UNDONE_TEXT } from "../internal/persistence/held-call-store.js";
import { approvalLifetimeMs, cancelInvocationApproval, expireApprovals } from "../internal/persistence/invocation-store.js";
import { durationWords, scheduledCalls, trustAmount } from "../internal/trust/trust-settings.js";
import { projectionChanged } from "../internal/persistence/projection-changes.js";
import { cronWords, parseCron } from "../internal/persistence/cron.js";
import { runStopped, stopRun } from "../internal/persistence/built-tool-step-store.js";
import { STOPPED_TEXT, wakeRun } from "./built-tool-steps.js";
import { addScheduleRun, claimSlot, countScheduleFailure, dueSchedules, findSchedule, insertSchedule, nextAfter, nextAfterDue, openScheduleRuns, parseTimetable, scheduleMinuteMs, updateSchedule, updateScheduleRun, type OpenScheduleRun } from "../internal/persistence/schedule-store.js";
import { listToolConnections } from "../internal/persistence/tool-connection-store.js";
import { claimWebhookCall, nextWebhookCall, type WebhookCall } from "./webhook-trigger.js";

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);
const dayWords: Readonly<Record<string, string>> = { mon: "Monday", tue: "Tuesday", wed: "Wednesday", thu: "Thursday", fri: "Friday", sat: "Saturday", sun: "Sunday" };
/** A timetable in words for a harness. The Connect window shows it in the person's own locale. */
export const timetableWords = (when: ScheduleTimetableV1): string => when.kind === "webhook" ? "when a signed call reaches its webhook address" : when.kind === "event" ? `when ${when.event} happens` : when.kind === "cron"
  ? (() => { const cron = parseCron(when.cron); return cron === undefined ? when.cron : cronWords(cron, when.zone).replace(/^./, (first) => first.toLowerCase()); })()
  : when.kind === "every"
  ? when.minutes % 60 === 0 ? `every ${when.minutes / 60 === 1 ? "hour" : `${when.minutes / 60} hours`}` : `every ${when.minutes} minutes`
  : when.kind === "daily" ? `every day at ${when.at}` : `every ${when.days.map((day) => dayWords[day]).join(", ").replace(/, ([^,]*)$/, " and $1")} at ${when.at}`;

/** A fixed input for a tool: a JSON object of at most 16 KiB, or a sentence. */
export const scheduleInput = (value: unknown): string | { readonly refused: string } => {
  const text = isObject(value) ? JSON.stringify(value) : undefined;
  return text === undefined || Buffer.byteLength(text, "utf8") > 16_384 ? { refused: "input must be a JSON object of at most 16 KiB that the tool's inputSchema accepts." } : text;
};

/**
 * Saves a harness's proposed schedule. It waits for the person in Built
 * tools and never runs before they turn it on. It belongs to the harness
 * that proposed it, so its runs use that harness's scope.
 */
export const proposeSchedule = (database: DatabaseSync, attachmentId: string, request: unknown): { readonly status: "saved" | "refused"; readonly message: string } => {
  const refused = (message: string) => ({ status: "refused" as const, message });
  const attachment = findAttachedById(database, attachmentId);
  if (attachment === undefined) return refused("Only an attached harness can propose a schedule.");
  const record = isObject(request) ? request : {};
  const versions = listBuiltTools(database).filter((tool) => tool.name === record.tool);
  if (typeof record.tool !== "string" || !versions.some((tool) => tool.status === "live" || tool.status === "proposed")) return refused("tool must name a built tool that is live or waiting for review. Propose the tool first with propose_tool.");
  const called = actionKey(versions.find((tool) => tool.status === "live") ?? versions.find((tool) => tool.status === "proposed")!, record.action);
  if (typeof called === "string") return refused(called);
  const action = typeof record.action === "string" ? record.action : undefined;
  const input = scheduleInput(record.input ?? {});
  if (typeof input !== "string") return refused(input.refused);
  const when = parseTimetable(record.when);
  if (typeof when === "string") return refused(when);
  if (when.kind === "event" && when.event.startsWith(`${record.tool}.`)) return refused("A tool never runs on its own events. Name an event of another built tool or of Connect.");
  const waiting = database.prepare("SELECT schedule_id, tool_name, action_name, input_json, timetable_json FROM schedules WHERE agent_id = ? AND status = 'proposed'").all(attachment.agentId) as Array<{ tool_name: string; action_name: string | null; input_json: string; timetable_json: string }>;
  const again = waiting.some((row) => row.tool_name === record.tool && row.action_name === (action ?? null) && row.input_json === input && row.timetable_json === JSON.stringify(when));
  if (!again && waiting.length >= 20) return refused("Twenty schedules from this harness already wait for review. Ask the person to review them first.");
  if (!again) { insertSchedule(database, { tool: record.tool, ...(action === undefined ? {} : { action }), input, when, agentId: attachment.agentId, proposerAgent: attachment.agentId, status: "proposed" }, new Date().toISOString()); projectionChanged(database); }
  return { status: "saved", message: `Saved a schedule to run ${called.key} ${timetableWords(when)}. It waits for the person to turn it on in Enclavis Connect and does not run until then.` };
};

const plain = (text: string | null | undefined, otherwise: string): string => { const value = text?.replace(/^Uncaught:?\s*/i, "").replace(/^[a-z]+(_[a-z]+)+:\s*/, "").trim() ?? ""; return value.length === 0 ? otherwise : `${value[0]!.toUpperCase()}${value.slice(1)}${/[.!?]$/.test(value) ? "" : "."}`; };
const ownerDenied = "the owner denied this invocation";
const requestId = (scheduleId: string, runId: number): string => `schedule-${scheduleId}-${runId}`;
type Ledger = { invocation_id: string; lifecycle_state: string; approval_decision: string | null; failure_reason: string | null; failure_message: string | null; effect_reason: string | null; continuation_id: string | null };
const ledgerColumns = "invocation_id, lifecycle_state, approval_decision, failure_reason, failure_message, effect_reason, continuation_id";
/* A run's invocation: by its id once the run names it, before that by its request under the harness's attachments, so each lookup uses an index. */
const ledgerOf = (database: DatabaseSync, run: OpenScheduleRun): Ledger | undefined => (run.invocationId !== null
  ? database.prepare(`SELECT ${ledgerColumns} FROM invocations WHERE invocation_id = ?`).get(run.invocationId)
  : database.prepare(`SELECT ${ledgerColumns} FROM invocations WHERE attachment_id IN (SELECT attachment_id FROM attachments WHERE agent_id = ?) AND client_request_id = ?`).get(run.agentId, requestId(run.scheduleId, run.runId))) as Ledger | undefined;
/* A run that waits for an answer goes with its removed schedule; a run already sending finishes. */
const withdrawWaiting = (database: DatabaseSync, run: OpenScheduleRun, invocation: Ledger, at: string): void => {
  if (invocation.continuation_id !== null) cancelInvocationApproval(database, { invocationId: invocation.invocation_id, continuationId: invocation.continuation_id }, at);
  updateScheduleRun(database, run.runId, "withdraw", { result: "expired", reason: "You removed the schedule, so this run did not happen.", invocationId: invocation.invocation_id }, at);
};

/**
 * Runs live schedules on their timetables. The daemon owns the clock and
 * checks each second. A due slot first moves the schedule to its next slot,
 * so missed slots after a sleep or a stop become one run. A run goes through
 * the same invoke as a harness call, under the harness the schedule belongs
 * to: scope, Toolkit, approval, Always allow and Hold all apply unchanged.
 * Run state is read back from the invocation ledger, so a restart loses none.
 */
export const startScheduleRunner = (database: DatabaseSync, owner: Pick<Catalogue, "invoke">): (() => Promise<void>) => {
  const runs = new Set<Promise<void>>();
  // A run that began before this runner did and never reached the ledger cannot reach it now.
  const runnerStartedAt = Date.now();
  const fail = (scheduleId: string, runId: number, reason: string, at: string): void => {
    if (updateScheduleRun(database, runId, "settle", { result: "failed", reason }, at)) countScheduleFailure(database, scheduleId, runId, `It failed three times in a row, so it is paused. Last reason: ${reason} Turn it on, then try Run now.`, at);
  };
  /* A schedule that cannot run as saved pauses at once with the reason and where to fix it, in place of failing again on every slot. */
  const invalid = (scheduleId: string, runId: number | undefined, reason: string, at: string, fix: Exclude<RunFixV1, "run"> = "edit"): void => {
    if (runId !== undefined && !updateScheduleRun(database, runId, "settle", { result: "failed", reason }, at)) return;
    const agent = agentDisplayName(findSchedule(database, scheduleId)?.agentId ?? "") ?? "the harness";
    const pauseReason = fix === "edit" ? `This schedule is not valid, so it is paused: ${reason} Edit it, then turn it on.`
      : `This schedule cannot run, so it is paused. ${reason} ${fix === "scope" ? `Change Tool access for ${agent}` : `Choose Give access back for ${agent}`}, then turn it on.`;
    updateSchedule(database, scheduleId, "hold", ["live"], { status: "paused", pauseReason, pauseFix: fix, nextAt: null }, at, runId);
  };
  /* A refused or failed run, said for the person: a harness reads the code, the person reads what they can change. */
  const refused = (scheduleId: string, runId: number, code: string | null | undefined, message: string | null | undefined, at: string): void => {
    const schedule = findSchedule(database, scheduleId);
    const person = schedule === undefined ? undefined : refusalForPerson(message ?? "", { agent: agentDisplayName(schedule.agentId) ?? "The harness", account: BUILT_TOOLS_LABEL, tool: schedule.action === undefined ? toolWords(schedule.tool) : actionWords(schedule.tool, schedule.action) });
    if (person?.fix === "scope" || person?.fix === "access_ended") return invalid(scheduleId, runId, person.text, at, person.fix);
    if (code === "invalid_request") return invalid(scheduleId, runId, plain(message, "The tool did not accept its input."), at);
    fail(scheduleId, runId, person?.text ?? plain(message, "The run failed."), at);
  };
  const reconcile = (run: OpenScheduleRun, now: number, at: string): void => {
    const invocation = ledgerOf(database, run);
    if (invocation === undefined) { if (Date.parse(run.startedAt) < runnerStartedAt || now - Date.parse(run.startedAt) > 120_000) fail(run.scheduleId, run.runId, "Connect stopped before this run began.", at); return; }
    const id = invocation.invocation_id;
    const lifetime = approvalLifetimeMs(database);
    switch (invocation.lifecycle_state) {
      case "approval_pending":
        if (run.scheduleStatus === "removed") withdrawWaiting(database, run, invocation, at);
        else if (lifetime !== undefined && now - Date.parse(run.startedAt) > lifetime / 60_000 * scheduleMinuteMs() && invocation.continuation_id !== null) {
          cancelInvocationApproval(database, { invocationId: id, continuationId: invocation.continuation_id }, at);
          updateScheduleRun(database, run.runId, "answer", { result: "expired", reason: `Nobody answered within ${durationWords(lifetime)}, so this run did not happen.`, invocationId: id }, at);
        } else if (run.result !== "waiting") updateScheduleRun(database, run.runId, "track", { result: "waiting", invocationId: id }, at);
        return;
      case "accepted": case "dispatching":
        if (run.result !== "running" || run.invocationId === null) updateScheduleRun(database, run.runId, "track", { result: "running", invocationId: id }, at);
        return;
      case "succeeded":
        if (updateScheduleRun(database, run.runId, "settle", { result: "succeeded", invocationId: id }, at)) updateSchedule(database, run.scheduleId, "count", ["live", "paused"], { failures: 0 }, at);
        return;
      case "failed":
        if (invocation.approval_decision === "deny") { updateScheduleRun(database, run.runId, "answer", invocation.failure_message === ownerDenied ? { result: "denied", reason: "You chose Deny, so this run did not happen.", invocationId: id } : { result: "expired", reason: plain(invocation.failure_message, "Nobody answered, so this run did not happen."), invocationId: id }, at); return; }
        if (invocation.failure_message === UNDONE_TEXT) { updateScheduleRun(database, run.runId, "answer", { result: "denied", reason: "You pressed Undo, so this run did not happen.", invocationId: id }, at); return; }
        if (invocation.failure_message?.startsWith(STOPPED_TEXT) === true) { updateScheduleRun(database, run.runId, "withdraw", { result: "stopped", reason: invocation.failure_message.replace(STOPPED_TEXT, "You stopped this run."), invocationId: id }, at); return; }
        updateScheduleRun(database, run.runId, "track", { invocationId: id }, at);
        refused(run.scheduleId, run.runId, invocation.failure_reason, invocation.failure_message, at);
        return;
      default:
        updateScheduleRun(database, run.runId, "track", { invocationId: id }, at);
        fail(run.scheduleId, run.runId, "The run stopped after it may have sent a change, so Connect did not send it again. Check it before the next run.", at);
    }
  };
  const start = (schedule: ReturnType<typeof dueSchedules>[number], slot: string, at: string, call?: WebhookCall): void => {
    // A run a webhook call started takes that call, so the call never runs twice.
    const addRun = (...args: Parameters<typeof addScheduleRun>): number => { const runId = addScheduleRun(...args); if (call !== undefined) claimWebhookCall(database, schedule.scheduleId, call.deliveryId, runId); return runId; };
    const skip = (reason: string): void => { addRun(database, { scheduleId: schedule.scheduleId, slotAt: slot, result: "skipped", ...(schedule.version === undefined ? {} : { version: schedule.version }), reason }, at); };
    const pause = (reason: string): void => { updateSchedule(database, schedule.scheduleId, "hold", ["live"], { status: "paused", pauseReason: reason }, at); skip(reason); };
    if (openScheduleRuns(database).some((run) => run.scheduleId === schedule.scheduleId)) return skip("The last run had not finished, so this one did not start.");
    if (connectPaused(database)) return skip("Connect is paused, so this run did not start.");
    const live = listBuiltTools(database).find((tool) => tool.name === schedule.tool && tool.status === "live");
    if (live === undefined) return pause("The tool is not live, so this schedule cannot run.");
    if (live.version !== schedule.version) return pause(`Version ${live.version} is now live. Confirm it to run this schedule again.`);
    // The live version may have dropped the action it calls, or gained actions it must pick from.
    const called = actionKey(live, schedule.action);
    if (typeof called === "string") return invalid(schedule.scheduleId, addRun(database, { scheduleId: schedule.scheduleId, slotAt: slot, result: "running", version: live.version }, at), called, at);
    const connection = listToolConnections(database).find((row) => isBuiltToolsConnection(row) && row.lifecycleState === "connected");
    const attachment = database.prepare("SELECT attachment_id FROM attachments WHERE agent_id = ? AND lifecycle_state = 'attached' ORDER BY created_at DESC LIMIT 1").get(schedule.agentId) as { attachment_id: string } | undefined;
    const runId = addRun(database, { scheduleId: schedule.scheduleId, slotAt: slot, result: "running", version: live.version }, at);
    if (connection === undefined) return fail(schedule.scheduleId, runId, "Built tools is not connected, so this run did not start.", at);
    if (attachment === undefined) return fail(schedule.scheduleId, runId, "The harness this schedule belongs to is not attached. Attach it again in Enclavis Connect.", at);
    scheduledCalls.set(requestId(schedule.scheduleId, runId), schedule.scheduleId);
    const run = owner.invoke({
      schema: "InvocationRequestV1", clientRequestId: requestId(schedule.scheduleId, runId), attachmentId: attachment.attachment_id, catalogueRevision: currentAuthorityRevision(database), input: (call === undefined ? schedule.input : { ...schedule.input, ...call.input }) as never,
      address: { schema: "ResourceAddressV1", authorityId: "local", connectionId: connection.connectionId, connectionGeneration: connection.generation, resourceKind: "tool", operationKey: called.key },
    }).then((outcome) => {
      // A call refused before Connect wrote it down leaves no ledger row to read back, so its reason lands here.
      if (outcome.status !== "failed" || database.prepare("SELECT 1 FROM invocations WHERE attachment_id = ? AND client_request_id = ?").get(attachment.attachment_id, requestId(schedule.scheduleId, runId)) !== undefined) return;
      refused(schedule.scheduleId, runId, outcome.reason, outcome.message, new Date().toISOString());
      projectionChanged(database);
    }, (error: unknown) => console.error(JSON.stringify({ event: "schedule_run_failed", message: error instanceof Error ? error.message : String(error) })));
    runs.add(run);
    void run.finally(() => runs.delete(run));
  };
  const openState = (): string => openScheduleRuns(database).map((run) => `${run.runId}:${run.result}`).join(",");
  const tick = (): void => {
    try {
      const now = Date.now();
      const at = new Date(now).toISOString();
      const before = openState();
      for (const run of openScheduleRuns(database)) reconcile(run, now, at);
      if (expireApprovals(database, at) > 0) projectionChanged(database);
      let started = false;
      for (const schedule of dueSchedules(database, at)) {
        const slot = schedule.nextAt!;
        if (schedule.when.kind === "webhook" || schedule.when.kind === "event") {
          // One call at a time, oldest first; the rest wait for the run before them to finish.
          if (openScheduleRuns(database).some((run) => run.scheduleId === schedule.scheduleId)) continue;
          // Events start at most the Trust setting's runs an hour; the rest wait for the hour to move on.
          const most = schedule.when.kind === "event" ? trustAmount(database, "event_trigger_runs", { agentId: schedule.agentId, scheduleId: schedule.scheduleId }) : undefined;
          const hour = most === undefined ? [] : database.prepare("SELECT started_at FROM schedule_runs WHERE schedule_id = ? AND started_at > ? AND result <> 'skipped' ORDER BY started_at").all(schedule.scheduleId, new Date(now - 3_600_000).toISOString()) as Array<{ started_at: string }>;
          if (most !== undefined && hour.length >= most) { claimSlot(database, schedule.scheduleId, slot, new Date(Date.parse(hour[0]!.started_at) + 3_600_000).toISOString(), at); continue; }
          const { call, more } = nextWebhookCall(database, schedule.scheduleId);
          if (!claimSlot(database, schedule.scheduleId, slot, more ? at : null, at)) continue;
          start(schedule, call?.receivedAt ?? slot, at, call);
          started = true;
          continue;
        }
        const next = typeof parseTimetable(schedule.when) === "string" ? Number.NaN : nextAfterDue(schedule.when, Date.parse(slot), now);
        if (!Number.isFinite(next)) { invalid(schedule.scheduleId, undefined, "Its timetable names no time Connect can run it.", at); started = true; continue; }
        if (!claimSlot(database, schedule.scheduleId, slot, new Date(next).toISOString(), at)) continue;
        start(schedule, slot, at);
        started = true;
      }
      if (started || openState() !== before) projectionChanged(database);
    } catch (error) { console.error(JSON.stringify({ event: "schedule_tick_failed", message: error instanceof Error ? error.message : String(error) })); }
  };
  const timer = setInterval(tick, 1_000);
  timer.unref();
  return async () => { clearInterval(timer); await Promise.allSettled(runs); };
};

/**
 * The person's change to a schedule, or a sentence when it no longer fits.
 * Turning a schedule on confirms the tool version that is live now.
 */
export const changeSchedule = (database: DatabaseSync, change: ScheduleChangeV1): string | { readonly scheduleId: string } | undefined => {
  const at = new Date().toISOString();
  const next = (when: ScheduleTimetableV1): string | null => { const at = nextAfter(when, Date.now()); return Number.isFinite(at) ? new Date(at).toISOString() : null; };
  const liveVersion = (tool: string): number | undefined => listBuiltTools(database).find((item) => item.name === tool && item.status === "live")?.version;
  const changed = "This schedule changed. Look again.";
  if (change.op === "create") {
    const version = change.tool === undefined ? undefined : liveVersion(change.tool);
    if (change.tool === undefined || version === undefined) return "Only a live tool can run on a schedule.";
    const called = actionKey(listBuiltTools(database).find((item) => item.name === change.tool && item.version === version)!, change.action);
    if (typeof called === "string") return called;
    const input = scheduleInput(change.input ?? {});
    if (typeof input !== "string") return input.refused;
    const when = parseTimetable(change.when);
    if (typeof when === "string") return "Choose when it runs.";
    if (when.kind === "event" && when.event.startsWith(`${change.tool}.`)) return "A tool never runs on its own events.";
    if (database.prepare("SELECT 1 AS found FROM attachments WHERE agent_id = ? AND lifecycle_state = 'attached'").get(change.agentId ?? "") === undefined || change.agentId === enclavisChatAgentId) return "Choose an attached harness to run it as.";
    const first = next(when);
    if (first === null && when.kind !== "webhook" && when.kind !== "event") return "That timetable names no time to run.";
    return { scheduleId: insertSchedule(database, { tool: change.tool, ...(change.action === undefined ? {} : { action: change.action }), input, when, agentId: change.agentId!, status: "live", version, ...(first === null ? {} : { nextAt: first }) }, at) };
  }
  if (change.op === "stop" && change.invocationId !== undefined) {
    // A built tool run a harness started stops the same way: it fails at its next step, wait or change.
    const going = database.prepare("SELECT 1 FROM invocations WHERE invocation_id = ? AND lifecycle_state IN ('accepted', 'dispatching')").get(change.invocationId) !== undefined;
    if (!going) return "This run is not going.";
    if (!runStopped(database, change.invocationId)) { stopRun(database, change.invocationId, at); wakeRun(change.invocationId); }
    return undefined;
  }
  const schedule = change.scheduleId === undefined ? undefined : findSchedule(database, change.scheduleId);
  if (schedule === undefined || schedule.status === "removed") return changed;
  const id = schedule.scheduleId;
  switch (change.op) {
    case "make_live": case "resume": {
      const version = liveVersion(schedule.tool);
      if (version === undefined) return "Make the tool live first. A schedule runs only a live tool.";
      return updateSchedule(database, id, change.op, change.op === "make_live" ? ["proposed"] : ["paused"], { status: "live", version, pauseReason: null, failures: 0, nextAt: next(schedule.when) }, at) ? undefined : changed;
    }
    case "edit": {
      const input = change.input === undefined ? undefined : scheduleInput(change.input);
      if (input !== undefined && typeof input !== "string") return input.refused;
      const when = change.when === undefined ? schedule.when : parseTimetable(change.when);
      if (typeof when === "string") return "Choose when it runs.";
      const tool = change.action === undefined ? undefined : listBuiltTools(database).filter((item) => item.name === schedule.tool).sort((one, two) => Number(two.status === "live") - Number(one.status === "live"))[0];
      const called = tool === undefined ? undefined : actionKey(tool, change.action);
      if (typeof called === "string") return called;
      return updateSchedule(database, id, "edit", ["proposed", "live", "paused"], { ...(input === undefined ? {} : { input }), ...(called === undefined ? {} : { action: change.action }), when, ...(schedule.status === "live" ? { nextAt: next(when) } : {}) }, at) ? undefined : changed;
    }
    case "run_now":
      if (openScheduleRuns(database).some((run) => run.scheduleId === id)) return "A run is still going. Wait for it to finish.";
      return updateSchedule(database, id, "run_now", ["live"], { nextAt: at }, at) ? undefined : "Turn the schedule on first.";
    case "stop": {
      // Stop only takes power away: a waiting run is withdrawn, a running one fails at its next step, wait or change.
      const run = openScheduleRuns(database).find((item) => item.scheduleId === id);
      if (run === undefined) return "No run is going.";
      const invocation = run.invocationId === null ? undefined : database.prepare("SELECT lifecycle_state, continuation_id FROM invocations WHERE invocation_id = ?").get(run.invocationId) as { lifecycle_state: string; continuation_id: string | null } | undefined;
      if (invocation?.lifecycle_state === "approval_pending" && invocation.continuation_id !== null) {
        cancelInvocationApproval(database, { invocationId: run.invocationId!, continuationId: invocation.continuation_id }, at);
        updateScheduleRun(database, run.runId, "withdraw", { result: "stopped", reason: "You stopped this run before it began." }, at);
        return undefined;
      }
      if (run.invocationId === null) return "This run is starting. Try again in a moment.";
      if (!runStopped(database, run.invocationId)) { stopRun(database, run.invocationId, at); wakeRun(run.invocationId); }
      return undefined;
    }
    case "pause": return updateSchedule(database, id, "pause", ["live"], { status: "paused", pauseReason: null, nextAt: null }, at) ? undefined : changed;
    case "decline": return updateSchedule(database, id, "decline", ["proposed"], { status: "declined" }, at) ? undefined : changed;
    case "remove": {
      if (!updateSchedule(database, id, "remove", ["proposed", "live", "paused", "declined"], { status: "removed", nextAt: null }, at)) return changed;
      // A run that asks for an answer later is withdrawn by the runner when it does.
      for (const run of openScheduleRuns(database).filter((item) => item.scheduleId === id)) {
        const invocation = ledgerOf(database, run);
        if (invocation?.lifecycle_state === "approval_pending") withdrawWaiting(database, run, invocation, at);
      }
      return undefined;
    }
    default: return changed;
  }
};
