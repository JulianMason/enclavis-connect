import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { fail } from "../lib/scratch.mjs";
import { connectPrivateSource } from "../lib/private-source.mjs";
import { attach, change, install, proposeScript, query, rows, trust, until } from "./schedule-recovery-live.mjs";

export const title = "Stop or interrupt a scheduled MCP change after the receiver records it";
export const needs = [];
export const loopbackOnly = true;

// Use the packaged MCP server and its own real tool store on the receiving side.
// Both requests have independent ledger identities, even when the sender loses the answer.
const agentId = "external-mcp-client";
const scope = `harness:${agentId}`;
const receiver = {
  schema: "EnclavisBuiltToolV1", name: "record_delivery", description: "Count a delivery locally and acknowledge it after a delay.",
  class: "write", hosts: [], connections: [], inputSchema: { type: "object", required: ["key", "delay"], properties: { key: { type: "string" }, delay: { type: "integer" } } },
  source: `const count = (await catalogue.kv.get(input.key) ?? 0) + 1;
    await catalogue.kv.set(input.key, count);
    await catalogue.sleep("receipt", input.delay);
    return { key: input.key, count };`,
};
const setup = ctx => attach(ctx, async ({ endpoint, credential, headers }) => {
  const paths = [...await install(ctx, receiver), (await trust(ctx, "code_surface", false, scope)).path, (await trust(ctx, "ask_changes", false, scope)).path];
  const label = "Scratch receiver";
  const added = await connectPrivateSource(ctx, "receiver", { kind: "add_tool_source", protocol: "mcp", source: endpoint, label, credential: { kind: "api_key", value: credential } });
  paths.push(added.path);
  const [{ connection_id: connectionId }] = rows(ctx, "SELECT connection_id FROM tool_connections WHERE label = ? AND source = ?", label, endpoint);
  ctx.onStop(async () => {
    const removed = await ctx.change("disconnect", "connections.disconnect", { kind: "disconnect", connectionId });
    if (removed.result.status !== "applied") fail("Scratch source did not disconnect.", removed.paths);
  });
  if (!rows(ctx, "SELECT 1 FROM tool_catalogue WHERE connection_id = ? AND operation_key = 'built_tools.record_delivery'", connectionId).length) fail("The packaged receiver was not listed.", paths);
  for (const [index, key] of ["answered", "timeout", "crash"].entries()) {
    const name = `send_${key}`;
    const input = { key, delay: key === "answered" ? 8000 : 22000 };
    const call = `await catalogue.invoke({ path: "scratch_receiver.built_tools.record_delivery", input: ${JSON.stringify(input)} });`;
    const script = `try { ${call} } catch {} ${call} return { state: { sent: true }, wake: "Report delivery." };`;
    const scheduleId = await proposeScript(ctx, { endpoint, headers }, index + 10, name, script);
    paths.push((await change(ctx, { op: "make_live", scheduleId })).path, (await trust(ctx, "ask_scheduled_runs", false, `schedule:${scheduleId}`)).path);
  }
  return paths;
});

const snapshot = ctx => ({
  calls: rows(ctx, `SELECT s.tool_name, s.status, s.next_at, s.failures, s.state_json, r.run_id, r.result, r.finished_at, r.reason, r.outcome,
    r.invocation_id, p.lifecycle_state AS parent, p.updated_at, c.invocation_id AS child, c.lifecycle_state AS sent, c.updated_at AS received,
    c.result_sha256, json_extract(c.result_inline, '$.structuredContent.invocationId') AS remote,
    json_extract(c.result_inline, '$.structuredContent.output.count') AS count
    FROM schedules s JOIN schedule_runs r USING(schedule_id) JOIN invocations p USING(invocation_id)
    LEFT JOIN invocations c ON c.parent_invocation_id = p.invocation_id ORDER BY r.run_id, c.child_ordinal`),
  starts: rows(ctx, `SELECT e.invocation_id, i.lifecycle_state, i.updated_at, i.result_sha256,
    json_extract(b.result_json, '$.wakeAt') AS deadline FROM built_tool_events e JOIN invocations i USING(invocation_id)
    LEFT JOIN built_tool_steps b ON b.invocation_id = i.invocation_id AND b.name = 'receipt'
    WHERE e.name = 'record_delivery' AND e.kind = 'ran' ORDER BY e.seq`),
  counts: query(join(ctx.data, "tool-data", "record_delivery.sqlite"), "SELECT key, value, updated_at FROM connect_kv ORDER BY key"),
});
const interrupt = (key, index) => ({
  user: `Run a scheduled send. After delivery ${key === "crash" ? "interrupt Connect" : key === "answered" ? "press Stop on its Activity child" : "press Stop in Schedules and let the answer time out"}.`,
  see: key === "answered" ? "The matching late success stays in Activity. No second send or wake." : "The uncertain send pauses the schedule and never repeats.",
  run: async ctx => {
    const [{ schedule_id: scheduleId }] = rows(ctx, "SELECT schedule_id FROM schedules WHERE tool_name = ?", `send_${key}`);
    const paths = [(await change(ctx, { op: "run_now", scheduleId })).path];
    await until("the receiver's saved wait", () => rows(ctx, "SELECT 1 FROM built_tool_steps WHERE name = 'receipt' AND result_json IS NOT NULL").length);
    const before = snapshot(ctx);
    const call = before.calls[index];
    const start = before.starts[index];
    paths.push(ctx.save(`${key}-delivered.json`, JSON.stringify(before, null, 2)));
    if (call?.sent !== "dispatching" || call.parent !== "dispatching" || start?.lifecycle_state !== "dispatching" || !(start.deadline > Date.now()) ||
        !before.counts.some(r => r.key === key && r.value === "1")) fail("No proof of arrival before interruption.", paths);
    const inFlight = key === "answered" ? await ctx.check("activity-in-flight", "enclavis-connect control activity", "\"busy\": true") : undefined;
    if (inFlight) paths.push(inFlight.path);
    if (key === "crash") {
      await ctx.stopConnect({ crash: true });
      if (!isDeepStrictEqual(snapshot(ctx), before)) fail("The call finished before the crash.", paths);
      paths.push(await ctx.start());
    } else {
      const activity = await ctx.check("sending", `enclavis-connect control invocations.tool_calls query '${JSON.stringify({ tool: call.child })}'`, call.child);
      if (!JSON.parse(activity.out).entries.some(e => e.invocationId === call.child && e.parentInvocationId === call.invocation_id && e.stoppable)) fail("The child had no Stop.", activity.path);
      paths.push(activity.path, (await change(ctx, { op: "stop", ...(key === "answered" ? { invocationId: call.child } : { scheduleId }) })).path);
      const stopping = snapshot(ctx);
      paths.push(ctx.save(`${key}-stopping.json`, JSON.stringify(stopping)));
      if (!stopping.calls[index].reason?.startsWith("Stop requested") || stopping.calls[index].sent !== "dispatching" || stopping.calls[index].finished_at) fail("Stop did not wait for the released change.", paths);
    }
    await until("sender and receiver settlement", () => {
      const saved = snapshot(ctx);
      return saved.calls[index]?.finished_at && saved.starts[index]?.lifecycle_state !== "dispatching";
    }, 35000, 300);
    const settled = snapshot(ctx);
    const row = settled.calls[index];
    const remote = settled.starts[index];
    const activity = await ctx.check("settled", `enclavis-connect control invocations.tool_calls query '${JSON.stringify({ tool: call.child })}'`, call.child);
    paths.push(activity.path, ctx.save(`${key}-settled.json`, JSON.stringify(settled, null, 2)));
    if (settled.calls.length !== index + 1 || settled.starts.length !== index + 1 || settled.counts.length !== index + 1 || !isDeepStrictEqual(before.counts, settled.counts) ||
        row.run_id !== call.run_id || row.child !== call.child || row.invocation_id !== call.invocation_id || row.outcome || row.state_json || row.failures || remote.invocation_id !== start.invocation_id ||
        !JSON.parse(activity.out).entries.some(e => e.invocationId === row.child && e.outcome === row.sent && !e.stoppable && e.settledAt === row.received)) fail("A delivery or receipt changed identity.", paths);
    if (key === "answered") {
      // Activity reads the same ledger: busy while the MCP calls were dispatching, idle once they settled, the newest
      // ledger or run time as lastActivityAt, and the earliest next run that Schedules lists as nextDueAt.
      const idle = await ctx.check("activity-settled", "enclavis-connect control activity", "\"busy\": false");
      const listed = await ctx.check("schedules-listed", "enclavis-connect control built_tools.read query '{}'");
      const said = JSON.parse(idle.out);
      const [{ at: ledgerAt }] = rows(ctx, "SELECT max(updated_at) AS at FROM invocations");
      const [{ at: runAt }] = rows(ctx, "SELECT max(coalesce(finished_at, started_at)) AS at FROM schedule_runs");
      const newest = Math.max(Date.parse(ledgerAt), Date.parse(runAt));
      const { schedules, scripts } = JSON.parse(listed.out);
      const nextRuns = [...schedules, ...scripts].filter(item => item.status === "live" && item.nextAt).map(item => Date.parse(item.nextAt));
      paths.push(idle.path, listed.path, ctx.save("activity.json", JSON.stringify({ inFlight: JSON.parse(inFlight.out), settled: said, ledgerAt, runAt, nextRuns: nextRuns.map(at => new Date(at).toISOString()) }, null, 2)));
      if (Date.parse(said.lastActivityAt) !== newest || newest < Date.parse(row.received) || newest < Date.parse(row.finished_at)) fail("lastActivityAt is not the settled call's time.", paths);
      if (!nextRuns.length || Date.parse(said.nextDueAt) !== Math.min(...nextRuns)) fail("nextDueAt is not the earliest next run Schedules lists.", paths);
      if (row.result !== "stopped" || row.status !== "live" || row.sent !== "succeeded" || row.remote !== remote.invocation_id || row.count !== 1 || !row.result_sha256 || !remote.result_sha256 || row.finished_at < row.received) fail("Stop lost a confirmed receipt.", paths);
    } else if (row.result !== "failed" || row.sent !== "effect_unknown" || row.status !== "paused" || row.next_at || !row.reason.startsWith("Outcome unknown.") ||
        remote.lifecycle_state !== (key === "crash" ? "effect_unknown" : "succeeded")) fail("The interrupted delivery did not remain unknown.", paths);
    return paths;
  },
});

export const steps = [
  { setup: "Attach Other MCP app and connect its packaged local delivery tool through MCP.", run: setup },
  ...["answered", "timeout", "crash"].map(interrupt),
  ...[1, 2].map(n => ({
    user: `Restart again (${n} of 2) and check the saved receipts and counters.`,
    see: "Each receiver ran once. No invocation was replaced or redelivered.",
    run: async ctx => {
      const before = snapshot(ctx);
      await ctx.stopConnect({ graceful: true });
      const log = await ctx.start();
      await pause(5000);
      const after = snapshot(ctx);
      const path = ctx.save(`send-restart-${n}.json`, JSON.stringify(after, null, 2));
      if (!isDeepStrictEqual(before, after)) fail("Restart changed a receipt or repeated delivery.", path);
      return [log, path];
    },
  })),
];
