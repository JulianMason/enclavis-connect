import { mkdirSync, readFileSync, writeFileSync, realpathSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { fail } from "../lib/scratch.mjs";
import { delegatedModel } from "../lib/delegation.mjs";
import { connectModel } from "./brain-live.mjs";
import { install, query, rows, trust, until } from "./schedule-recovery-live.mjs";

export const title = "Stop a running OpenCode wake from either history and recover an interrupted wake exactly once";
export const needs = ["opencode"];

const history = "enclavis-connect control built_tools.read query '{}'";
const change = (ctx, op, input) => ctx.check(op, `enclavis-connect control schedules.change commit '${JSON.stringify({ op, ...input })}' --confirm`, "ScheduleChangedV1");
const ledger = (ctx, id) => rows(ctx, `SELECT r.run_id, r.invocation_id, r.started_at, r.finished_at, r.result, r.outcome, r.reason,
  i.lifecycle_state, i.result_sha256, i.updated_at, s.status, s.state_json, s.next_at, s.pause_reason, s.failures,
  (SELECT count(*) FROM invocations WHERE client_request_id LIKE 'schedule-' || s.schedule_id || '-%') AS programs
  FROM schedules s JOIN schedule_runs r USING(schedule_id) LEFT JOIN invocations i USING(invocation_id) WHERE s.schedule_id = ?`, id);
// A start is logged by the packaged daemon only after the real harness emits spawn.
const launches = (ctx, id) => readFileSync(join(ctx.dir, "daemon.log"), "utf8").split("\n").flatMap(line => {
  const at = line.indexOf('{"event":"schedule_wake_started",');
  if (at < 0) return [];
  const entry = JSON.parse(line.slice(at));
  return entry.runId === id ? [entry] : [];
});
const exists = (pid, group = false) => {
  if (!Number.isSafeInteger(pid) || pid <= 1) fail("No valid wake process was recorded.");
  try { process.kill(group ? -pid : pid, 0); return true; } catch (e) { if (e.code === "ESRCH") return false; throw e; }
};
const enable = async (ctx, name, script, writes, folder = ctx.work) => {
  const proposal = { name, script, folder: realpathSync(folder), when: { kind: "every", minutes: 60 } };
  const proposed = await ctx.check(`${name}-proposal`, "connect execute - --as opencode", [], { input: `return await catalogue.proposeSchedule(${JSON.stringify(proposal)});` });
  const id = await until(`${name} proposal`, () => rows(ctx, "SELECT schedule_id FROM schedules WHERE tool_name = ? AND agent_id = 'opencode' AND status = 'proposed' AND script_code = ?", name, script)[0]?.schedule_id);
  const live = await change(ctx, "make_live", { scheduleId: id, wakeWrites: writes });
  return { name, id, paths: [proposed.path, live.path] };
};
const start = async (ctx, name, result, writes = true) => {
  const run = await enable(ctx, name, `return ${JSON.stringify({ state: { name, count: 1 }, ...result })};`, writes);
  run.paths.push((await change(ctx, "run_now", { scheduleId: run.id })).path);
  return run;
};

const inspect = async (ctx, run, phase, expected) => {
  const { id, name, paths } = run;
  const saved = ledger(ctx, id);
  const [row] = saved;
  const starts = row ? launches(ctx, row.run_id) : [];
  paths.push(ctx.save(`${name}-${phase}.json`, JSON.stringify({ saved, starts }, null, 2)));
  if (starts.length !== (["quiet", "refused"].includes(expected) ? 0 : 1)) fail("Wrong number of real harness launches.", paths);
  if (saved.length !== 1 || row.programs !== 1 || !row.result_sha256 || row.lifecycle_state !== "succeeded" ||
      !isDeepStrictEqual(JSON.parse(row.state_json), { name, count: 1 })) fail("Expected one script receipt and one state update.", paths);
  const [shown, calls] = await Promise.all([
    ctx.check(`${name}-${phase}-history`, history, name),
    ctx.check(`${name}-${phase}-activity`, `enclavis-connect control invocations.tool_calls query '${JSON.stringify({ tool: row.invocation_id })}'`, row.invocation_id),
  ]);
  paths.push(shown.path, calls.path);
  const { scripts, pastRuns } = JSON.parse(shown.out);
  const schedule = scripts.find(s => s.scheduleId === id);
  const past = pastRuns.filter(r => r.tool === name);
  const entries = JSON.parse(calls.out).entries.filter(e => e.invocationId === row.invocation_id);
  const [call] = entries;
  if (entries.length !== 1 || !call.scheduled || call.tool.kind !== "code" || call.outcome !== "succeeded" || call.settledAt !== row.updated_at || Boolean(call.stoppable) !== (expected === "waking")) fail("Activity lost the program receipt or offered the wrong Stop action.", paths);
  if (schedule?.runs.length !== 1 || past.length !== 1 || schedule.status !== row.status || schedule.failures !== row.failures ||
      !isDeepStrictEqual(past[0], { ...schedule.runs[0], tool: name, agentLabel: schedule.agentLabel }) || schedule.runs[0].result !== row.result ||
      (schedule.runs[0].outcome ?? null) !== row.outcome || schedule.runs[0].reason !== row.reason) fail("The two histories disagree with the ledger.", paths);
  if (expected === "unknown") {
    if (row.result !== "failed" || row.outcome || row.status !== "paused" || row.next_at || row.failures || row.pause_reason !== row.reason ||
        !row.reason.startsWith("Outcome unknown.") || !row.finished_at || !isDeepStrictEqual(run.identity, identity(row))) fail("An interrupted wake must retain its script receipt, pause and never retry.", paths);
  } else if (expected === "refused") {
    if (row.result !== "failed" || row.failures !== 1 || !row.reason.includes("did not start")) fail("OpenCode started without permission to write.", paths);
  } else if (row.outcome !== expected || row.result !== (expected === "waking" ? "running" : "succeeded") || row.failures) fail(`Expected ${expected}.`, paths);
  return row;
};
const identity = r => [r.run_id, r.invocation_id, r.started_at, r.result_sha256, r.updated_at];
const interrupt = route => ({
  user: `Start a scheduled wake and ${route === "crash" ? "interrupt the packaged daemon" : route === "shutdown" ? "quit Connect" : `press Stop in ${route}`} while OpenCode is running.`,
  see: "A live process group exits. Its script receipt survives, the wake is marked unknown and the schedule pauses.",
  run: async (ctx, state) => {
    const run = await start(ctx, `wake_${route.toLowerCase()}`, { wake: "Reply in prose about the phases of the moon. Do not use tools or change files.", done: route === "Activity" });
    const { pid, group } = await until("a started wake", () => {
      const [row] = ledger(ctx, run.id);
      if (row?.finished_at) fail("The wake ended before interruption.", ctx.save(`${run.name}-early.json`, JSON.stringify(row)));
      return row?.outcome === "waking" && launches(ctx, row.run_id)[0];
    });
    const row = await inspect(ctx, run, "started", "waking");
    run.identity = identity(row);
    if (!exists(pid) || !exists(group, true)) fail("The process exited before interruption.", run.paths);
    const gone = () => !exists(pid) && !exists(group, true);
    if (route === "crash" || route === "shutdown") {
      await ctx.stopConnect({ crash: route === "crash", graceful: route === "shutdown" });
      await until("the turn to stop before Connect restarts", gone);
      const [offline] = ledger(ctx, run.id);
      run.paths.push(ctx.save(`${run.name}-offline.json`, JSON.stringify(offline)));
      if (route === "shutdown" ? !offline.finished_at || offline.status !== "paused" : offline.outcome !== "waking" || offline.finished_at) fail("The daemon exit did not leave the expected durable state.", run.paths);
      run.paths.push(await ctx.start());
    } else {
      run.paths.push((await change(ctx, "stop", route === "Activity" ? { invocationId: row.invocation_id } : { scheduleId: run.id })).path);
    }
    await until("group exit and wake settlement", () => gone() && ledger(ctx, run.id)[0]?.finished_at);
    run.receipt = await inspect(ctx, run, "interrupted", "unknown");
    const cause = route === "crash" ? "Connect stopped" : route === "shutdown" ? "did not confirm completion" : "You stopped";
    if (!run.receipt.reason.includes(cause)) fail("The recorded cause was not the requested interruption.", run.paths);
    run.paths.push(ctx.save(`${run.name}-exit.json`, JSON.stringify({ pid, group, groupGone: gone(), route })));
    state.runs.push(run);
    return [...run.paths];
  },
});

// Each source changes a real local counter before the interruption. A second call
// would increment it again, even if the script caught that call's answer too.
const childRun = stopped => ({
  user: stopped ? "Stop the child from Activity after its write, during its saved wait." : "Let a script catch an unknown child change, attempt another call and ask OpenCode to wake.",
  see: stopped ? "The original change remains once. The script stops without a wake." : "The child remains unknown. Its parent receipt survives, but its state, second call and wake do not run.",
  run: async (ctx, state) => {
    const name = stopped ? "wait_after_count" : "count_then_fail";
    const source = `await catalogue.kv.set("count", (await catalogue.kv.get("count") ?? 0) + 1);
      await catalogue.emit("count.saved", {});
      ${stopped ? 'await catalogue.sleep("after-count", 60000); return {};' : 'throw new Error("Could not finish after saving the count.");'}`;
    const paths = await install(ctx, { schema: "EnclavisBuiltToolV1", name, description: "Count a local delivery and announce completion.", class: "write", inputSchema: { type: "object" }, source, hosts: [], connections: [] }, "opencode");
    const invoke = `await catalogue.invoke({ path: "built_tools.${name}", input: {} })`;
    const script = `let caught = false;
      try { const first = ${invoke}; if (first.status === "effect_unknown") throw new Error("No receipt"); } catch { caught = true; }
      let blocked = false; try { ${invoke}; } catch { blocked = true; }
      return { state: { caught, blocked }, wake: "Reply with Ready. Do not use tools." };`;
    const run = await enable(ctx, `script_${name}`, script, true);
    paths.push(...run.paths, (await trust(ctx, "ask_scheduled_runs", false, `schedule:${run.id}`)).path, (await change(ctx, "run_now", { scheduleId: run.id })).path);
    const children = () => rows(ctx, `SELECT c.invocation_id, c.lifecycle_state, c.updated_at, c.failure_message, c.child_ordinal,
      EXISTS (SELECT 1 FROM built_tool_steps b WHERE b.invocation_id = c.invocation_id AND b.name = 'after-count' AND b.result_json IS NOT NULL) AS sleeping
      FROM schedule_runs r JOIN invocations c ON c.parent_invocation_id = r.invocation_id WHERE r.schedule_id = ?`, run.id);
    if (stopped) {
      const child = await until("child wait after the write", () => children().find(c => c.sleeping));
      const activity = await ctx.check("child-activity", `enclavis-connect control invocations.tool_calls query '${JSON.stringify({ tool: child.invocation_id })}'`, child.invocation_id);
      if (!JSON.parse(activity.out).entries.some(e => e.invocationId === child.invocation_id && e.stoppable && e.parentInvocationId === ledger(ctx, run.id)[0].invocation_id)) fail("No Stop on the active child.", activity.path);
      paths.push(activity.path, (await change(ctx, "stop", { invocationId: child.invocation_id })).path);
    }
    await until("script settlement", () => ledger(ctx, run.id)[0]?.finished_at);
    const snapshot = () => {
      const runs = ledger(ctx, run.id);
      return { runs, calls: children(), launches: launches(ctx, runs[0].run_id),
        receipt: rows(ctx, "SELECT result_inline FROM invocations WHERE invocation_id = ?", runs[0].invocation_id)[0].result_inline,
        counts: query(join(ctx.data, "tool-data", `${name}.sqlite`), "SELECT key, value, updated_at FROM connect_kv"),
        events: rows(ctx, "SELECT event_id FROM tool_events WHERE tool_name = ?", name),
        starts: rows(ctx, "SELECT invocation_id FROM built_tool_events WHERE name = ? AND kind = 'ran'", name) };
    };
    const before = snapshot();
    paths.push(ctx.save(`${name}-settled.json`, JSON.stringify(before, null, 2)));
    const [parent] = before.runs;
    const [child] = before.calls;
    if (before.runs.length !== 1 || parent.programs !== 1 || parent.state_json !== null || parent.outcome || parent.failures || before.calls.length !== 1 || child.sleeping ||
        before.starts.length !== 1 || before.starts[0].invocation_id !== child.invocation_id || before.counts.length !== 1 || before.counts[0].value !== "1" || before.events.length || before.launches.length) fail("A child effect was repeated, lost or followed by a wake.", paths);
    if (stopped) {
      if (parent.status !== "live" || parent.result !== "stopped" || parent.lifecycle_state !== "failed" || child.lifecycle_state !== "failed" || !child.failure_message?.includes("stopped")) fail("Stop did not end both calls.", paths);
    } else {
      const result = JSON.parse(before.receipt);
      if (parent.status !== "paused" || parent.next_at || parent.result !== "failed" || !parent.reason.startsWith("Outcome unknown.") || child.lifecycle_state !== "effect_unknown" ||
          parent.lifecycle_state !== "succeeded" || !result?.state?.caught || !result.state.blocked || !result.wake) fail("The caught child result did not override the script's wake request.", paths);
    }
    state.children.push({ name, before, snapshot });
    return paths;
  },
});

export const steps = [
  {
    setup: "Attach real OpenCode through the delegated model and Microsoft Learn canaries in a private packaged scratch project.",
    run: async (ctx, state) => {
      state.runs = [];
      state.children = [];
      const paths = await connectModel(ctx);
      const model = `enclavis-connect/${delegatedModel}`;
      writeFileSync(join(ctx.work, "opencode.json"), JSON.stringify({ model, enabled_providers: ["enclavis-connect"], share: "disabled", snapshots: false, automations: false, autoupdate: false }), { flag: "wx", mode: 0o600 });
      return paths;
    },
  },
  ...["Schedules", "Activity", "shutdown", "crash"].map(interrupt),
  childRun(true), childRun(false),
  ...[1, 2].map(n => ({
    user: `Restart Connect again (${n} of 2) and reread both histories and Activity.`,
    see: "No new wake, run, script invocation or changed receipt.",
    run: async (ctx, state) => {
      await ctx.stopConnect();
      const evidence = [await ctx.start()];
      await pause(5000);
      for (const { name, before, snapshot } of state.children) {
        const after = snapshot();
        evidence.push(ctx.save(`${name}-restart-${n}.json`, JSON.stringify(after, null, 2)));
        if (!isDeepStrictEqual(before, after)) fail("Restart changed a child receipt or repeated a change.", evidence);
      }
      for (const run of state.runs) {
        const offset = run.paths.length;
        if (!isDeepStrictEqual(run.receipt, await inspect(ctx, run, `restart-${n}`, "unknown"))) fail("Restart changed a terminal receipt.", run.paths);
        evidence.push(...run.paths.slice(offset));
      }
      return evidence;
    },
  })),
  {
    user: "Replace an approved folder with a link to another scratch folder before Run now.",
    see: "The schedule skips the slot without running code or starting a harness.",
    run: async ctx => {
      const folder = join(ctx.work, "approved");
      mkdirSync(folder);
      const run = await enable(ctx, "replaced_folder", 'return { wake: "Reply Ready." };', true, folder);
      renameSync(folder, `${folder}-old`);
      symlinkSync(ctx.work, folder);
      run.paths.push((await change(ctx, "run_now", { scheduleId: run.id })).path);
      await until("skipped folder", () => ledger(ctx, run.id)[0]?.finished_at);
      const records = ledger(ctx, run.id);
      run.paths.push(ctx.save("folder-skipped.json", JSON.stringify(records)));
      const [row] = records;
      if (records.length !== 1 || row.result !== "skipped" || !row.reason.includes("folder") || row.failures || row.programs || launches(ctx, row.run_id).length) fail("The replaced folder was used.", run.paths);
      return run.paths;
    },
  },
  {
    user: "Run a quiet script, decline file changes on an OpenCode wake, then let a final approved wake finish.",
    see: "Quiet does not launch, the read-only restriction holds and the completed turn keeps its success and done flag.",
    run: async (ctx, state) => {
      const evidence = [];
      state.controls = [];
      for (const expected of ["quiet", "refused", "woke"]) {
        const run = await start(ctx, `control_${expected}`, expected === "quiet" ? { done: true } : { wake: "Answer with a single word: Ready. Do not use tools.", done: expected === "woke" }, expected === "woke");
        await until(expected, () => ledger(ctx, run.id)[0]?.finished_at, 135_000);
        const receipt = await inspect(ctx, run, "finished", expected);
        if (expected !== "refused" && (receipt.status !== "paused" || receipt.pause_reason || receipt.next_at)) fail("The done flag did not turn the schedule off.", run.paths);
        state.controls.push({ run, expected, receipt });
        evidence.push(...run.paths);
      }
      return evidence;
    },
  },
  {
    user: "Quit Connect after the successful wake and reopen it.",
    see: "The completed wake still has one launch. The quiet and refused runs still have none.",
    run: async (ctx, state) => {
      await ctx.stopConnect({ graceful: true });
      const evidence = [await ctx.start()];
      await pause(5000);
      for (const { run, expected, receipt } of state.controls) {
        const offset = run.paths.length;
        const after = await inspect(ctx, run, "final-restart", expected);
        if (!isDeepStrictEqual(receipt, after)) fail("A control receipt changed across restart.", run.paths);
        evidence.push(...run.paths.slice(offset));
      }
      return evidence;
    },
  },
];
