import { setTimeout as pause } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { fail } from "../lib/scratch.mjs";
import { scratchControl } from "../lib/private-source.mjs";
import { attach, change, install, proposeScript, rows, trust, until } from "./schedule-recovery-live.mjs";

export const title = "Withdraw a script during catalogue lookup, before any invocation is admitted";
export const needs = [];
export const loopbackOnly = true;

const agentId = "external-mcp-client";
const cases = ["control", "stop", "pause", "edit", "crash", "detach"];
const snapshot = ctx => rows(ctx, `SELECT s.tool_name, r.run_id, r.started_at, r.finished_at, r.invocation_id, r.result, r.reason, r.outcome,
  s.state_json, s.failures, s.input_json, s.status, s.next_at,
  (SELECT count(*) FROM invocations i WHERE i.client_request_id = 'schedule-' || s.schedule_id || '-' || r.run_id) AS admissions,
  (SELECT count(*) FROM built_tool_events WHERE kind = 'ran') AS calls
  FROM schedules s JOIN schedule_runs r USING(schedule_id) ORDER BY r.run_id`);

const setup = (ctx, state) => attach(ctx, async mcp => {
  const paths = [(await trust(ctx, "code_surface", false, `harness:${agentId}`)).path];
  // Many real actions, all resolvable. The control takes the same path through preflight.
  const branches = [];
  for (const name of ["north", "south", "east", "west"]) {
    const actions = {};
    for (let n = 0; n < 32; n++) {
      const key = `item_${n}`;
      actions[key] = { class: "read", description: `Read ${name} item ${n}.` };
      branches.push(`case ${branches.length}: return await catalogue.invoke({ path: "built_tools.${name}.${key}", input: {} });`);
    }
    paths.push(...await install(ctx, { schema: "EnclavisBuiltToolV1", name, description: `Read an item from ${name}.`, class: "read", inputSchema: { type: "object" }, hosts: [], connections: [], source: "return { action };", files: { "operations.json": JSON.stringify(actions) } }));
  }
  const script = `async function read(n) { switch (n) { ${branches.join("\n")} } }\nconst answer = await read(input.input.index ?? 0); return { state: { status: answer.status } };`;
  for (const [i, op] of cases.entries()) {
    const scheduleId = await proposeScript(ctx, mcp, i + 10, `lookup_${op}`, script);
    state[op] = scheduleId;
    paths.push((await change(ctx, { op: "make_live", scheduleId })).path);
  }
  return paths;
});

const run = (op, index) => async (ctx, state) => {
  const scheduleId = state[op];
  const detach = op === "detach" && await scratchControl(ctx, "agents.attach", "prepare", { kind: "detach", agentId });
  await scratchControl(ctx, "schedules.change", "commit", { op: "run_now", scheduleId }, true);
  const before = await until("a claimed slot", () => rows(ctx, "SELECT run_id, invocation_id, result FROM schedule_runs WHERE schedule_id = ?", scheduleId)[0], 10000, 2);
  const paths = [];
  if (op !== "control" && (before.invocation_id || before.result !== "running")) fail("Missed the pre-admission window.", ctx.save(`${op}-miss.json`, JSON.stringify(before)));
  if (op === "crash") {
    await ctx.stopConnect({ crash: true });
    const offline = snapshot(ctx);
    paths.push(ctx.save("preflight-offline.json", JSON.stringify(offline)));
    if (offline[index]?.admissions !== 0 || offline[index].finished_at) fail("The interruption missed preflight.", paths);
    paths.push(await ctx.start());
  } else if (detach) {
    const result = await scratchControl(ctx, "agents.attach", "commit", { planId: detach.planId, planDigest: detach.planDigest, decision: "approve" }, true);
    if (result.status !== "detached") fail("The app did not detach.");
  } else if (op !== "control") {
    const changed = await scratchControl(ctx, "schedules.change", "commit", { op, scheduleId, ...(op === "edit" ? { input: { index: 1 } } : {}) }, true);
    if (changed.schema !== "ScheduleChangedV1" || changed.op !== op) fail(`Connect refused ${op}.`);
  }
  const saved = await until("the original run to settle", () => { const all = snapshot(ctx); return all[index]?.finished_at && all; });
  const row = saved[index];
  paths.push(ctx.save(`lookup-${op}.json`, JSON.stringify({ before, saved }, null, 2)));
  if (saved.length !== index + 1 || row.run_id !== before.run_id || row.tool_name !== `lookup_${op}` || row.calls !== 1) fail("Unexpected tool start or replacement run.", paths);
  if (op === "control") {
    if (row.admissions !== 1 || row.outcome !== "quiet" || JSON.parse(row.state_json)?.status !== "completed") fail("The full action list did not resolve and run.", paths);
  } else {
    if (row.admissions || row.invocation_id || row.outcome || row.state_json || row.result !== (op === "crash" ? "failed" : "stopped") ||
        row.failures !== Number(op === "crash") || (op === "pause" && row.status !== "paused") || (op === "edit" && JSON.parse(row.input_json).index !== 1)) fail("A withdrawn lookup reached admission or changed the replacement revision.", paths);
  }
  return paths;
};

export const steps = [
  { setup: "Install four local tools and confirm each script's 128 action paths.", run: setup },
  ...cases.map((op, i) => ({ user: op === "control" ? "Let one lookup finish." : `During the next lookup: ${op}.`, see: op === "control" ? "One action completes." : "The slot ends with no invocation, state update or wake.", run: run(op, i) })),
  ...[1, 2].map(n => ({ user: `Reopen Connect (${n} of 2).`, see: "Only the control has an invocation. No action repeats.", run: async ctx => {
    const before = snapshot(ctx);
    await ctx.stopConnect({ graceful: true });
    const log = await ctx.start();
    await pause(4500);
    const after = snapshot(ctx);
    const path = ctx.save(`lookup-restart-${n}.json`, JSON.stringify(after, null, 2));
    if (!isDeepStrictEqual(before, after)) fail("Restart changed a lookup receipt.", path);
    return [log, path];
  } })),
];
