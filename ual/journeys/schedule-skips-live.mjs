import { fail } from "../lib/scratch.mjs";
import { attach, change, control, rows, until } from "./schedule-recovery-live.mjs";

export const title = "Stop the original run after more than twenty real skipped minutes";
export const needs = [];
export const loopbackOnly = true;

const name = "long_countdown";
export const steps = [{
  setup: "Attach Other MCP app and schedule a half-hour local wait every minute on the packaged clock.",
  run: async (ctx, state) => {
    const paths = await attach(ctx);
    const created = await control(ctx, {
      schema: "EnclavisBuiltToolV1", name, description: "Wait thirty minutes before announcing the end of the countdown.",
      class: "read", hosts: [], connections: [], inputSchema: { type: "object" },
      source: 'await catalogue.sleep("half-hour", 1800000); await catalogue.emit("countdown.ended", {}); return {};',
    }, { kind: "cron", cron: "* * * * *", zone: "UTC" });
    state.scheduleId = created.scheduleId;
    state.first = await until("a saved half-hour wait", () => rows(ctx, `SELECT run_id, invocation_id, started_at FROM schedule_runs JOIN built_tool_steps USING(invocation_id)
      WHERE schedule_id = ? AND name = 'half-hour' AND result_json IS NOT NULL`, state.scheduleId)[0], 90_000, 1000);
    return [...paths, ...created.paths, ctx.save("original.json", JSON.stringify(state.first))];
  },
}, {
  user: "After twenty-one more slots, find the run in both histories and press Stop in Schedules.",
  see: "All later slots were skipped. Only the original invocation stops and no event is published.",
  run: async (ctx, { scheduleId, first }) => {
    const read = () => rows(ctx, "SELECT run_id, invocation_id, started_at, result, finished_at FROM schedule_runs WHERE schedule_id = ? ORDER BY run_id", scheduleId);
    await until("21 skipped slots", () => read().length >= 22, 25 * 60_000, 5000);
    const history = await ctx.check("long-history", "enclavis-connect control built_tools.read query '{}'", name);
    const calls = await ctx.check("long-activity", `enclavis-connect control invocations.tool_calls query '${JSON.stringify({ tool: name })}'`, first.invocation_id);
    const { schedules, pastRuns } = JSON.parse(history.out);
    const paths = [history.path, calls.path, ctx.save("skipped.json", JSON.stringify(read()))];
    for (const list of [schedules.find(s => s.scheduleId === scheduleId)?.runs, pastRuns.filter(r => r.tool === name)]) {
      if (!list?.some(r => r.result === "running" && r.startedAt === first.started_at) || list.filter(r => r.result === "skipped").length < 20) fail("Skipped slots hid the open run.", paths);
    }
    if (!JSON.parse(calls.out).entries.some(c => c.invocationId === first.invocation_id && c.stoppable)) fail("Activity lost Stop.", paths);
    paths.push((await change(ctx, { op: "stop", scheduleId })).path);
    await until("the original run to end", () => read()[0]?.finished_at);
    paths.push((await change(ctx, { op: "pause", scheduleId })).path);
    const final = read();
    paths.push(ctx.save("stopped.json", JSON.stringify(final)));
    if (final[0].run_id !== first.run_id || final[0].invocation_id !== first.invocation_id || final[0].result !== "stopped" ||
        final.slice(1).some(r => r.result !== "skipped" || r.invocation_id) || rows(ctx, "SELECT 1 FROM tool_events WHERE tool_name = ?", name).length) fail("The original wait was not stopped cleanly.", paths);
    return paths;
  },
}];
