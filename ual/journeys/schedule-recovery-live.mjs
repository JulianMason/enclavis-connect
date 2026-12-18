import { setTimeout as pause } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { fail } from "../lib/scratch.mjs";
import { scratchControl } from "../lib/private-source.mjs";

export const title = "Stop from Schedules and Activity, recover a saved countdown and deliver its events once";
export const needs = [];
export const loopbackOnly = true;

const agentId = "external-mcp-client";
const name = "local_countdown";
const sleepMs = 20_000;
const tool = {
  schema: "EnclavisBuiltToolV1", name, description: "Wait twenty seconds and announce that the countdown ended locally.",
  class: "read", hosts: [], connections: [], inputSchema: { type: "object" },
  source: `await catalogue.sleep("countdown", ${sleepMs}); await catalogue.emit("countdown.ended", {}); return { done: true };`,
};

// UAL itself is the Other MCP app. The commit prints a one-time scratch pass, so keep it out of transcripts.
export const attach = async (ctx, use) => {
  const plan = await ctx.check("attach", `enclavis-connect control agents.attach prepare '${JSON.stringify({ kind: "attach", agentId })}'`, "planDigest");
  const { planId, planDigest, attachmentMode } = JSON.parse(plan.out);
  if (attachmentMode !== "mcp_only") fail("Expected a tools-only attachment plan.", plan.path);
  const { status, endpoint, credential } = await scratchControl(ctx, "agents.attach", "commit", { planId, planDigest, decision: "approve" }, true);
  ctx.onStop(async () => {
    if (!rows(ctx, "SELECT 1 FROM attachments WHERE agent_id = ? AND lifecycle_state = 'attached'", agentId).length) return;
    const removed = await ctx.change("detach", "agents.attach", { kind: "detach", agentId });
    if (removed.result.status !== "detached") fail("Scratch app did not detach.", removed.paths);
  });
  if (status !== "external_configuration_pending" || !credential || endpoint !== `http://127.0.0.1:${ctx.env.ENCLAVIS_CONNECT_HARNESS_PORT}/mcp/toolkits/default`) fail("Connect did not offer its scratch MCP endpoint.", plan.path);
  const protocolVersion = "2025-06-18";
  const headers = { authorization: `Bearer ${credential}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": protocolVersion };
  for (const message of [
    { id: 1, method: "initialize", params: { protocolVersion, capabilities: {}, clientInfo: { name: "ual", version: "1" } } },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/list", params: {} },
  ]) {
    const response = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", ...message }), redirect: "error", signal: AbortSignal.timeout(10_000) });
    if (!response.ok) fail(`Scratch MCP ${message.method} returned ${response.status}.`, plan.path);
    if (response.headers.has("mcp-session-id")) headers["mcp-session-id"] = response.headers.get("mcp-session-id");
    if (message.id && !(await response.json()).result) fail(`Scratch MCP ${message.method} failed.`, plan.path);
  }
  const attached = await ctx.check("attached", "enclavis-connect control built_tools.read query '{}'", agentId);
  if (!JSON.parse(attached.out).harnesses.some((app) => app.agentId === agentId)) fail("Other MCP app is not attached.", attached.path);
  return [plan.path, attached.path, ...(use ? await use({ endpoint, credential, headers }) : [])];
};

export const proposeScript = async (ctx, { endpoint, headers }, id, name, script) => {
  const response = await fetch(endpoint, { method: "POST", headers, redirect: "error", signal: AbortSignal.timeout(10000),
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "propose_schedule", arguments: { name, script, when: { kind: "every", minutes: 60 } } } }) });
  if (!response.ok || (await response.json()).result?.structuredContent?.status !== "saved") fail(`Scratch MCP could not propose ${name}.`);
  const [row] = rows(ctx, "SELECT schedule_id FROM schedules WHERE tool_name = ? AND script_code = ? AND status = 'proposed'", name, script);
  if (!row) fail(`Missing proposal for ${name}.`);
  return row.schedule_id;
};

export const change = (ctx, input) => ctx.check(input.op, `enclavis-connect control schedules.change commit '${JSON.stringify(input)}' --confirm`, "ScheduleChangedV1");
const historyLine = "enclavis-connect control built_tools.read query '{}'";

// Read the packaged daemon's scratch ledger. Stop can be offered before a sleep has been saved.
export const query = (file, sql, ...args) => {
  const db = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
  try { return db.prepare(sql).all(...args); } finally { db.close(); }
};
export const rows = (ctx, sql, ...args) => query(join(ctx.data, "connect.sqlite"), sql, ...args);
export const until = async (label, read, timeout = 15_000, interval = 100) => {
  const deadline = Date.now() + timeout;
  do {
    const found = read();
    if (found) return found;
    await pause(interval);
  } while (Date.now() < deadline);
  fail(`Timed out waiting for ${label}.`);
};
const savedSleep = (ctx, invocationId) => rows(ctx, `SELECT json_extract(s.result_json,'$.wakeAt') AS wakeAt, r.run_id AS runId
  FROM built_tool_steps s JOIN schedule_runs r USING(invocation_id) JOIN invocations i USING(invocation_id)
  WHERE s.invocation_id = ? AND s.name = 'countdown' AND i.lifecycle_state = 'dispatching'`, invocationId)[0];

const observe = async (ctx, state, phase) => {
  const name = state.name;
  const deadline = Date.now() + 15_000;
  for (;;) {
    const [history, activity] = await Promise.all([
      ctx.check(`${phase}-history`, historyLine, "BuiltToolsReadV1", { timeoutMs: 10_000 }),
      ctx.check(`${phase}-activity`, `enclavis-connect control invocations.tool_calls query '${JSON.stringify({ tool: name })}'`, "ToolCallLogV1", { timeoutMs: 10_000 }),
    ]);
    const paths = [history.path, activity.path];
    const { schedules, pastRuns, events } = JSON.parse(history.out);
    const schedule = schedules.find((item) => item.scheduleId === state.scheduleId);
    if (schedule?.status !== "live" || schedule.failures !== 0 || events[name]?.sent.length !== 0) fail("The schedule paused, counted a failure or published a countdown event.", paths);
    const past = pastRuns.filter((item) => item.tool === name);
    const calls = JSON.parse(activity.out).entries.filter((item) => item.tool.operationKey === name && (!item.builtTool || item.builtTool.event === "ran"));
    if (schedule.runs.length > 1 || past.length > 1 || calls.length > 1) fail("Run now produced more than one run or invocation.", paths);
    const [run] = schedule.runs;
    const [call] = calls;
    if (run && call?.scheduled && past.length === 1) {
      const { tool, agentLabel, ...globalRun } = past[0];
      if (!isDeepStrictEqual(globalRun, run) || agentLabel !== schedule.agentLabel) fail("Schedule history and all runs disagree.", paths);
      const identity = { invocationId: call.invocationId, startedAt: run.startedAt, slotAt: run.slotAt, nextAt: schedule.nextAt };
      const sleep = savedSleep(ctx, call.invocationId);
      if (phase === "sleeping" && run.result === "running" && call.outcome === "running" && call.stoppable && sleep?.wakeAt > Date.now()) {
        if (!call.invocationId || run.finishedAt || call.settledAt || !(Date.parse(schedule.nextAt) > Date.now())) fail("Expected an open invocation and a future slot.", paths);
        if (state.identity && (!isDeepStrictEqual(identity, state.identity) || !isDeepStrictEqual(sleep, state.sleep))) fail("Recovery replaced the countdown or moved its deadline.", paths);
        const evidence = ctx.save(`${name}-${state.identity ? "resumed" : "saved"}.json`, JSON.stringify({ identity, sleep }));
        state.identity = identity;
        state.sleep = sleep;
        return [...paths, evidence];
      }
      if (phase !== "sleeping" && run.result === "stopped") {
        if (!isDeepStrictEqual(identity, state.identity)) fail("Stop changed the run, invocation or next slot.", paths);
        if (run.reason !== "You stopped this run." || !run.finishedAt) fail("History did not record the owner's stop.", paths);
        if (call.outcome !== "failed" || call.failure?.message !== "The person stopped this run in Connect." || call.stoppable) fail("Activity did not record the owner's stop.", paths);
        const elapsed = Date.parse(call.settledAt) - Date.parse(call.occurredAt);
        if (!(elapsed >= 0 && elapsed < sleepMs)) fail("Stop did not interrupt the countdown before its normal end.", paths);
        const ledger = rows(ctx, `SELECT r.run_id, i.invocation_id, i.updated_at, i.failure_reason, (SELECT count(*) FROM built_tool_events e WHERE e.invocation_id = i.invocation_id AND e.kind = 'ran') AS starts
          FROM schedule_runs r JOIN invocations i USING(invocation_id) WHERE r.schedule_id = ?`, state.scheduleId);
        if (ledger.length !== 1 || ledger[0].run_id !== state.sleep.runId || ledger[0].starts !== 1 || sleep || Date.parse(call.settledAt) >= state.sleep.wakeAt) fail("The original countdown did not stop once before its saved deadline.", paths);
        const receipt = { run, settledAt: call.settledAt, ledger };
        if (state.receipt && !isDeepStrictEqual(receipt, state.receipt)) fail("Restart changed the stop receipt.", paths);
        state.receipt = receipt;
        return [...paths, ctx.save(`${name}-${phase}.json`, JSON.stringify(receipt))];
      }
    }
    if (phase.startsWith("restart") || run?.finishedAt || Date.now() >= deadline) fail(`Expected one ${phase} countdown; saw ${run?.result ?? "no run"} and ${call?.outcome ?? "no call"}.`, paths);
    await pause(500);
  }
};

export const install = async (ctx, spec, as = agentId) => {
  const added = await ctx.check("add", `enclavis-connect control built_tools.add commit '${JSON.stringify({ agentId: as, text: JSON.stringify(spec) })}' --confirm`, ["BuiltToolAddedV1", spec.name]);
  const live = await ctx.check("live", `enclavis-connect control built_tools.decide commit '${JSON.stringify({ name: spec.name, version: 1, decision: "make_live" })}' --confirm`, "BuiltToolDecidedV1");
  return [added.path, live.path];
};
const start = async (ctx, state) => {
  const created = await change(ctx, { op: "create", agentId, tool: state.name, when: { kind: "every", minutes: 60 } });
  const before = await ctx.check("before", historyLine, state.name);
  const schedules = JSON.parse(before.out).schedules.filter((item) => item.tool === state.name);
  const [schedule] = schedules;
  if (schedules.length !== 1 || !schedule.scheduleId || schedule.agentId !== agentId || schedule.status !== "live" || schedule.runs.length !== 0) fail("Expected one new live countdown with no runs.", before.path);
  state.scheduleId = schedule.scheduleId;
  const now = await change(ctx, { op: "run_now", scheduleId: state.scheduleId });
  return [created.path, before.path, now.path, ...await observe(ctx, state, "sleeping")];
};

export const trust = (ctx, key, value, scope = "home") => ctx.check(key, `enclavis-connect control trust.change commit '${JSON.stringify({ scope, key, value })}' --confirm`);
const decide = (ctx, row, decision) => ctx.check(decision, `enclavis-connect control invocations.resume resume '${JSON.stringify({ invocationId: row.invocation_id, continuationId: row.continuation_id, decision })}' --confirm`, row.invocation_id);
const hourly = { kind: "every", minutes: 60 };
export const control = async (ctx, spec, when = hourly) => {
  const paths = await install(ctx, spec);
  paths.push((await change(ctx, { op: "create", agentId, tool: spec.name, when })).path);
  const [{ schedule_id: scheduleId }] = rows(ctx, "SELECT schedule_id FROM schedules WHERE tool_name = ? AND status = 'live'", spec.name);
  return { scheduleId, paths };
};
const approvals = ctx => rows(ctx, `SELECT r.run_id, r.result, r.finished_at, i.invocation_id, i.continuation_id, i.lifecycle_state, i.updated_at,
  i.approval_decision, i.failure_reason, h.run_at, s.status, s.failures,
  (SELECT count(*) FROM built_tool_events WHERE name = s.tool_name AND kind = 'ran') AS starts,
  (SELECT count(*) FROM tool_events WHERE tool_name = s.tool_name) AS effects,
  (SELECT count(*) FROM invocations WHERE client_request_id LIKE 'schedule-' || s.schedule_id || '-%') AS calls
  FROM schedules s JOIN schedule_runs r USING(schedule_id) JOIN invocations i USING(invocation_id)
  LEFT JOIN held_calls h USING(invocation_id) WHERE s.tool_name = 'approval_note' ORDER BY r.run_id`);
const proofOfNoSend = (ctx, label, expected) => {
  const receipt = approvals(ctx);
  const path = ctx.save(`${label}.json`, JSON.stringify(receipt, null, 2));
  if (receipt.length !== expected.length || receipt.some((r, i) => r.result !== expected[i] || !r.finished_at || r.status !== "live" || r.failures ||
      r.lifecycle_state !== "failed" || r.run_at || r.effects || r.starts || r.calls !== expected.length)) fail("A withdrawn send ran, remained open, counted a failure or changed identity.", path);
  return { receipt, path };
};

export const steps = [
  {
    setup: "Attach Other MCP app to scratch Connect, import the local countdown and make version 1 live. It has no hosts or connections.",
    run: async (ctx) => {
      const paths = await attach(ctx);
      return [...paths, ...await install(ctx, tool)];
    },
  },
  {
    user: "Schedule the countdown hourly, choose Run now and look for Stop in Activity.",
    see: "One scheduled invocation is running and can be stopped during its saved sleep.",
    run: async (ctx, state) => {
      state.name = name;
      return start(ctx, state);
    },
  },
  {
    user: "Stop this run from the schedule.",
    see: "The same invocation ends early. Both histories say Stopped, the schedule stays on and no countdown event is sent.",
    run: async (ctx, state) => {
      const stopped = await change(ctx, { op: "stop", scheduleId: state.scheduleId });
      return [stopped.path, ...await observe(ctx, state, "stopped")];
    },
  },
  {
    user: "Interrupt another saved countdown, reopen Connect, then stop the resumed invocation from Activity.",
    see: "The same invocation is dispatching again with its original saved deadline. Activity Stop interrupts it.",
    run: async (ctx, state) => {
      const second = state.second = { name: "activity_countdown" };
      const paths = [...await install(ctx, { ...tool, name: second.name }), ...await start(ctx, second)];
      await ctx.stopConnect({ crash: true });
      paths.push(await ctx.start(), ...await observe(ctx, second, "sleeping"));
      const stopped = await change(ctx, { op: "stop", invocationId: second.identity.invocationId });
      return [...paths, stopped.path, ...await observe(ctx, second, "stopped")];
    },
  },
  {
    user: "Run a third countdown, quit Connect normally during its wait, reopen it and check both event deliveries after another restart.",
    see: "Both stopped runs stay stopped. Only the third finishes, once, with its original reference. Each event starts one listener run.",
    run: async (ctx, state) => {
      const third = { name: "finished_countdown" };
      const listener = "heard_countdown";
      const paths = [...await install(ctx, { ...tool, name: listener, source: 'return { received: input.event.id };' }),
        ...await install(ctx, { ...tool, name: third.name, source: tool.source.replace("return", 'await catalogue.emit("countdown.ended", {}); return') })];
      paths.push((await change(ctx, { op: "create", agentId, tool: listener, when: { kind: "event", event: `${third.name}.countdown.ended` } })).path);
      paths.push(...await start(ctx, third));
      await ctx.stopConnect({ graceful: true });
      const offline = savedSleep(ctx, third.identity.invocationId);
      paths.push(ctx.save("graceful-countdown.json", JSON.stringify({ offline, at: Date.now() })));
      if (!isDeepStrictEqual(offline, third.sleep) || Date.now() >= third.sleep.wakeAt) fail("Quitting failed to preserve the open countdown and deadline.", paths);
      paths.push(await ctx.start(), ...await observe(ctx, third, "sleeping"));
      const proof = () => rows(ctx, `SELECT t.event_id, t.invocation_id AS source, w.run_id, r.invocation_id, r.result, r.finished_at, i.result_sha256,
        json_extract(i.result_inline, '$.received') AS received FROM tool_events t LEFT JOIN webhook_calls w ON w.delivery_id = t.event_id
        LEFT JOIN schedule_runs r ON r.run_id = w.run_id LEFT JOIN invocations i ON r.invocation_id = i.invocation_id WHERE t.tool_name = ? ORDER BY t.event_id`, third.name);
      const check = async phase => {
        const history = await ctx.check(phase, historyLine, listener);
        const { schedules, events } = JSON.parse(history.out);
        const runs = tool => schedules.find(s => s.tool === tool)?.runs;
        const delivered = proof();
        const receipt = rows(ctx, `SELECT r.run_id, r.invocation_id, i.result_sha256, i.updated_at, r.finished_at, (SELECT count(*) FROM built_tool_events WHERE invocation_id = i.invocation_id AND kind = 'ran') AS starts
          FROM schedule_runs r JOIN invocations i USING(invocation_id) WHERE schedule_id = ?`, third.scheduleId);
        const evidence = ctx.save(`${phase}.json`, JSON.stringify({ delivered, receipt }));
        if (receipt.length !== 1 || receipt[0].starts !== 1 || !receipt[0].result_sha256 || receipt[0].invocation_id !== third.identity.invocationId || receipt[0].run_id !== third.sleep.runId ||
            runs(third.name)?.length !== 1 || runs(third.name)[0].result !== "succeeded" || Date.parse(receipt[0].finished_at) < third.sleep.wakeAt || events[third.name]?.sent[0]?.count !== 2 || runs(listener)?.length !== 2 ||
            delivered.length !== 2 || new Set(delivered.map(r => r.invocation_id)).size !== 2 || delivered.some(r => r.source !== third.identity.invocationId || r.result !== "succeeded" || !r.result_sha256 || r.received !== r.event_id)) fail("A countdown or delivery was missing, repeated or misattributed.", evidence, history.path);
        paths.push(history.path, evidence, ...await observe(ctx, state, phase), ...await observe(ctx, state.second, phase));
        return { delivered, receipt };
      };
      while (Date.now() < third.sleep.wakeAt + 20_000 && proof().filter(r => r.result === "succeeded").length < 2) await pause(300);
      const before = await check("restart-one");
      await ctx.stopConnect();
      paths.push(await ctx.start());
      await pause(5000);
      if (!isDeepStrictEqual(before, await check("restart-two"))) fail("Replay changed a settled receipt.", paths);
      return paths;
    },
  },
  {
    user: "Stop a pending write from Activity, deny another, leave one to expire and replay each old Allow. Stop a held write after reopening Connect.",
    see: "The original decisions stand and the held change never runs, even past its original deadline.",
    run: async ctx => {
      const { scheduleId, paths } = await control(ctx, { ...tool, class: "write", name: "approval_note", description: "Publish a local note.", source: 'await catalogue.emit("note.sent", {}); return { sent: true };' });
      const expected = [];
      for (const result of ["stopped", "denied", "expired"]) {
        if (result === "expired") paths.push((await trust(ctx, "approval_expiry", 5_000)).path);
        paths.push((await change(ctx, { op: "run_now", scheduleId })).path);
        const row = await until("pending write approval", () => approvals(ctx).find(r => r.result === "waiting" && r.lifecycle_state === "approval_pending" && r.continuation_id));
        const activity = await ctx.check("pending", `enclavis-connect control invocations.tool_calls query '${JSON.stringify({ tool: row.invocation_id })}'`, row.invocation_id);
        paths.push(activity.path);
        if (!JSON.parse(activity.out).entries.some(e => e.invocationId === row.invocation_id && e.stoppable && e.outcome === "waiting_for_approval")) fail("Activity did not offer Stop while waiting.", activity.path);
        if (result === "stopped") paths.push((await change(ctx, { op: "stop", invocationId: row.invocation_id })).path);
        if (result === "denied") paths.push((await decide(ctx, row, "deny")).path);
        await until(result, () => approvals(ctx).find(r => r.run_id === row.run_id && r.result === result));
        expected.push(result);
        const before = proofOfNoSend(ctx, `${result}-before`, expected);
        const stale = await decide(ctx, row, "approve");
        const after = proofOfNoSend(ctx, `${result}-after`, expected);
        if (JSON.parse(stale.out).status !== "failed" || !isDeepStrictEqual(before.receipt, after.receipt)) fail("A stale approval changed a decision.", before.path, stale.path, after.path);
        paths.push(before.path, stale.path, after.path);
      }
      paths.push((await trust(ctx, "approval_expiry", "inherit")).path);
      for (const op of ["pause", "edit"]) {
        paths.push((await change(ctx, { op: "run_now", scheduleId })).path);
        const row = await until("approval before the schedule changes", () => approvals(ctx).find(r => r.result === "waiting" && r.lifecycle_state === "approval_pending"));
        paths.push((await change(ctx, { op, scheduleId, ...(op === "edit" ? { input: { changed: true } } : {}) })).path);
        if (op === "pause") paths.push((await change(ctx, { op: "resume", scheduleId })).path);
        const allow = await decide(ctx, row, "approve");
        const receipt = await until("withdrawal of an approved stale revision", () => approvals(ctx).find(r => r.run_id === row.run_id && r.finished_at));
        expected.push("stopped");
        const reason = rows(ctx, "SELECT reason FROM schedule_runs WHERE run_id = ?", row.run_id)[0].reason;
        const before = proofOfNoSend(ctx, `${op}-rejected`, expected);
        if (JSON.parse(allow.out).status !== "failed" || receipt.failure_reason !== "cancelled" || receipt.approval_decision !== "approve" || !reason.includes("changed") || reason.includes("You stopped")) fail("A superseded approval was mistaken for an owner Stop.", allow.path, before.path);
        const repeat = await decide(ctx, row, "approve");
        const after = proofOfNoSend(ctx, `${op}-repeated`, expected);
        if (JSON.parse(repeat.out).status !== "failed" || !isDeepStrictEqual(before.receipt, after.receipt)) fail("Repeated Allow changed a withdrawn receipt.", before.path, repeat.path, after.path);
        paths.push(allow.path, before.path, repeat.path, after.path);
      }
      paths.push((await trust(ctx, "ask_scheduled_runs", false, `schedule:${scheduleId}`)).path,
        (await trust(ctx, "hold_sends", true, `harness:${agentId}`)).path, (await trust(ctx, "hold_time", 20_000)).path, (await change(ctx, { op: "run_now", scheduleId })).path);
      const held = await until("the saved Undo window", () => approvals(ctx).find(r => r.lifecycle_state === "accepted" && r.run_at));
      paths.push(ctx.save("held-before.json", JSON.stringify(held)));
      await ctx.stopConnect({ crash: true });
      paths.push(await ctx.start());
      const resumed = approvals(ctx).find(r => r.run_id === held.run_id);
      if (!isDeepStrictEqual(held, resumed) || Date.now() >= Date.parse(held.run_at)) fail("The hold or deadline did not survive the interruption.", paths);
      paths.push((await change(ctx, { op: "stop", scheduleId })).path);
      await until("held cancellation", () => approvals(ctx).find(r => r.run_id === held.run_id && r.result === "stopped"));
      expected.push("stopped");
      const before = proofOfNoSend(ctx, "held-withdrawn", expected);
      await pause(Math.max(0, Date.parse(held.run_at) + 1500 - Date.now()));
      const after = proofOfNoSend(ctx, "held-deadline", expected);
      if (!isDeepStrictEqual(before.receipt, after.receipt)) fail("A delayed timer replaced the cancelled call.", before.path, after.path);
      return [...paths, before.path, after.path, (await trust(ctx, "hold_sends", "inherit", `harness:${agentId}`)).path, (await trust(ctx, "hold_time", "inherit")).path];
    },
  },
  {
    user: "Queue two events. Interrupt the first listener after its local counter changes. Reopen twice, then resume the paused listener.",
    see: "The first delivery is unknown and never repeated. Only the second is released; each counter entry stays at one.",
    run: async ctx => {
      const sender = await control(ctx, { ...tool, name: "two_notes", source: 'await catalogue.emit("note.sent", { first: true }); await catalogue.emit("note.sent", { first: false }); return {};' });
      const listener = await control(ctx, { ...tool, name: "count_notes", class: "write", description: "Count deliveries by their event id.",
        source: `const key = input.event.id; await catalogue.kv.set(key, (await catalogue.kv.get(key) ?? 0) + 1); if (input.event.data.first) await catalogue.sleep("recorded", 60000); return { key };` }, { kind: "event", event: "two_notes.note.sent" });
      const { scheduleId } = listener;
      const paths = [...sender.paths, ...listener.paths, (await trust(ctx, "ask_scheduled_runs", false, `schedule:${scheduleId}`)).path, (await change(ctx, { op: "run_now", scheduleId: sender.scheduleId })).path];
      const deliveries = () => rows(ctx, `SELECT w.delivery_id, w.run_id, r.invocation_id, r.result, r.reason, r.finished_at, i.lifecycle_state, i.updated_at,
        (SELECT count(*) FROM built_tool_events e WHERE e.invocation_id = r.invocation_id AND e.kind = 'ran') AS starts,
        EXISTS(SELECT 1 FROM built_tool_steps b WHERE b.invocation_id = r.invocation_id AND b.name = 'recorded' AND b.result_json IS NOT NULL) AS sleeping
        FROM webhook_calls w LEFT JOIN schedule_runs r USING(run_id) LEFT JOIN invocations i USING(invocation_id) WHERE w.schedule_id = ? ORDER BY w.delivery_id`, scheduleId);
      const counts = () => query(join(ctx.data, "tool-data", "count_notes.sqlite"), "SELECT key, value, updated_at FROM connect_kv ORDER BY key");
      const snapshot = phase => {
        const data = { deliveries: deliveries(), counts: counts(), schedule: rows(ctx, "SELECT status, failures, next_at, pause_reason FROM schedules WHERE schedule_id = ?", scheduleId)[0] };
        paths.push(ctx.save(`queued-${phase}.json`, JSON.stringify(data, null, 2)));
        return data;
      };
      await until("a recorded effect and a second queued event", () => deliveries().length === 2 && deliveries()[0].sleeping);
      const open = snapshot("open");
      if (open.deliveries[1].run_id !== null || open.counts.length !== 1 || open.counts[0].key !== open.deliveries[0].delivery_id || open.counts[0].value !== "1") fail("Missing first effect or second delivery.", paths);
      await ctx.stopConnect({ crash: true });
      paths.push(await ctx.start());
      await until("interrupted listener settlement", () => deliveries()[0]?.finished_at);
      const interrupted = snapshot("interrupted");
      const first = interrupted.deliveries[0];
      if (first.invocation_id !== open.deliveries[0].invocation_id || first.lifecycle_state !== "effect_unknown" || first.result !== "failed" || !first.reason.startsWith("Outcome unknown.") ||
          first.starts !== 1 || interrupted.schedule.status !== "paused" || interrupted.schedule.failures || interrupted.schedule.next_at || !isDeepStrictEqual(interrupted.counts, open.counts) || interrupted.deliveries[1].run_id !== null) fail("The first change was not isolated from the queued delivery.", paths);
      await ctx.stopConnect();
      paths.push(await ctx.start());
      await pause(4500);
      if (!isDeepStrictEqual(interrupted, snapshot("restart"))) fail("The paused queue changed on restart.", paths);
      paths.push((await change(ctx, { op: "resume", scheduleId })).path);
      await until("the second delivery", () => deliveries()[1]?.finished_at);
      const done = snapshot("done");
      if (done.deliveries.length !== 2 || !isDeepStrictEqual(first, done.deliveries[0]) || done.deliveries[1].result !== "succeeded" || done.deliveries[1].starts !== 1 ||
          done.schedule.status !== "live" || done.counts.length !== 2 || done.counts.some((item, i) => item.value !== "1" || item.key !== done.deliveries[i].delivery_id)) fail("Resume ran more than the remaining event.", paths);
      await ctx.stopConnect();
      paths.push(await ctx.start());
      await pause(4500);
      if (!isDeepStrictEqual(done, snapshot("final"))) fail("Restart repeated a delivery.", paths);
      return paths;
    },
  },
  {
    user: "Run a tool that fails before making any changes three times, then turn it back on.",
    see: "Exactly three failures pause it. Resume clears the count without retrying an old run.",
    run: async ctx => {
      const { scheduleId, paths } = await control(ctx, { ...tool, name: "missing_note", description: "Read a required local note.", source: 'if (!input.note) throw new Error("A note is required."); return input.note;' });
      const read = () => rows(ctx, `SELECT s.status, s.failures, r.run_id, r.result, r.finished_at, i.invocation_id, i.lifecycle_state
        FROM schedules s JOIN schedule_runs r USING(schedule_id) JOIN invocations i USING(invocation_id) WHERE s.schedule_id = ? ORDER BY r.run_id`, scheduleId);
      for (const n of [1, 2, 3]) {
        paths.push((await change(ctx, { op: "run_now", scheduleId })).path);
        await until(`failure ${n}`, () => read()[n - 1]?.finished_at);
        const history = read();
        paths.push(ctx.save(`failure-${n}.json`, JSON.stringify(history)));
        if (history.length !== n || history.some(r => r.status !== (n === 3 ? "paused" : "live") || r.failures !== n || r.result !== "failed" || r.lifecycle_state !== "failed")) fail("Incorrect consecutive failure count.", paths);
      }
      paths.push((await change(ctx, { op: "resume", scheduleId })).path);
      const resumed = read();
      paths.push(ctx.save("failures-resumed.json", JSON.stringify(resumed)));
      if (resumed.length !== 3 || resumed.some(r => r.failures || r.status !== "live")) fail("Resume did not reset the count.", paths);
      return paths;
    },
  },
  {
    user: "Detach Other MCP app while a change waits for approval. Replay its old Allow and reopen Connect.",
    see: "The original attachment cannot send the change or obtain a replacement invocation.",
    run: async ctx => {
      const { scheduleId, paths } = await control(ctx, { ...tool, class: "write", name: "detach_note", source: 'await catalogue.emit("note.sent", {}); return {};' });
      paths.push((await change(ctx, { op: "run_now", scheduleId })).path);
      const read = () => rows(ctx, `SELECT r.run_id, r.result, r.finished_at, i.invocation_id, i.continuation_id, i.lifecycle_state, i.failure_reason, i.updated_at,
        a.lifecycle_state AS attachment, (SELECT count(*) FROM built_tool_events WHERE name = 'detach_note' AND kind = 'ran') AS starts,
        (SELECT count(*) FROM tool_events WHERE tool_name = 'detach_note') AS effects
        FROM schedule_runs r JOIN invocations i USING(invocation_id) JOIN attachments a USING(attachment_id) WHERE r.schedule_id = ?`, scheduleId);
      const pending = await until("the attached call to wait", () => read().find(r => r.result === "waiting" && r.continuation_id));
      const detached = await ctx.change("detach", "agents.attach", { kind: "detach", agentId });
      if (detached.result.status !== "detached") fail("The app did not detach.", detached.paths);
      await until("the pending call to close", () => read()[0]?.finished_at);
      const before = read();
      const stale = await decide(ctx, pending, "approve");
      paths.push(...detached.paths, stale.path, ctx.save("detached.json", JSON.stringify(before)));
      if (before.length !== 1 || before[0].invocation_id !== pending.invocation_id || before[0].attachment !== "detached" || before[0].lifecycle_state !== "failed" ||
          before[0].failure_reason !== "permission_denied" || before[0].starts || before[0].effects || JSON.parse(stale.out).status !== "failed") fail("The stale approval survived detachment.", paths);
      await ctx.stopConnect();
      paths.push(await ctx.start());
      await pause(4500);
      const after = read();
      paths.push(ctx.save("detached-restart.json", JSON.stringify(after)));
      if (!isDeepStrictEqual(before, after)) fail("The detached call changed on restart.", paths);
      return paths;
    },
  },
];
