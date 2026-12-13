// Settings restore: OpenCode is attached, then something edits the plugin Connect wrote for it. The next model call
// through Connect still works with no restart and no Repair: Connect puts its plugin back first, checks it again,
// then hands out the pass, and Activity says so. When Connect cannot write the plugin back, the call is refused and
// OpenCode needs Repair, as before.
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fail } from "../lib/scratch.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { attach, connectModelAndNotes } from "../lib/setup.mjs";

export const title = "Settings restore";
export const needs = ["opencode"];

const connectModel = "enclavis-connect/echo";
const line = "Connect put back its OpenCode settings after they were changed";
const plugin = (ctx) => join(ctx.home, ".config/opencode/plugins/enclavis-connect.js");
/** A small edit inside one of the plugin's own lines, as an agent tidying the file might make. */
const edit = (ctx) => {
  const before = readFileSync(plugin(ctx), "utf8");
  const after = before.replace("AbortSignal.timeout(5000)", "AbortSignal.timeout(6000)");
  if (after === before) fail("The plugin has no 5000 ms timeout to change.", ctx.save("plugin-unedited.js", before));
  writeFileSync(plugin(ctx), after);
  return after;
};
const opencodeRow = async (ctx, name) => {
  const status = await ctx.type("enclavis-connect status");
  const row = JSON.parse(status.out).product.agentAccess.agents.find((agent) => agent.agentId === "opencode");
  return { row, path: ctx.save(`${name}.txt`, `$ enclavis-connect status\n${JSON.stringify(row, null, 2)}\n`) };
};
const daemonLog = (ctx) => readFileSync(join(ctx.dir, "daemon.log"), "utf8");
const restoredLines = async (ctx) => (await ctx.type("enclavis-connect log --limit 50")).out.split("\n").filter((each) => each.includes(line)).length;

export const steps = [
  {
    setup: "Connect has a model and the Team notes tool service. OpenCode is attached to Connect.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      const paths = [...await connectModelAndNotes(ctx, state.fixtures), ...await attach(ctx, "opencode")];
      state.written = readFileSync(plugin(ctx), "utf8");
      const started = Date.now();
      const warm = await ctx.check("model-call-before-edit", `opencode run --print-logs -m ${connectModel} "Reply with the single word ok"`, [/^ok\s*$/m], { timeoutMs: 300_000 });
      state.baseline = (Date.now() - started) / 1000;
      return [...paths, ctx.save("plugin-as-written.js", state.written), warm.path];
    },
  },
  {
    setup: "An agent running in OpenCode edits Connect's plugin file, ~/.config/opencode/plugins/enclavis-connect.js.",
    run: async (ctx, state) => { state.logFrom = daemonLog(ctx).length; return ctx.save("plugin-edited.js", edit(ctx)); },
  },
  {
    user: `Types: opencode run -m ${connectModel} "Reply with the single word ok"`,
    see: "OpenCode answers ok through Connect's model within a few seconds. Connect did not restart, and the plugin is the one Connect wrote again.",
    run: async (ctx, state) => {
      const still = ctx.save("plugin-before-call.js", readFileSync(plugin(ctx), "utf8"));
      if (readFileSync(plugin(ctx), "utf8") === state.written) fail("The plugin was put back before any request came, so this call proves nothing.", still);
      const before = state.fixtures.model.calls.length;
      const started = Date.now();
      const asked = await ctx.check("model-call-after-edit", `opencode run --print-logs -m ${connectModel} "Reply with the single word ok"`, [/^ok\s*$/m], { timeoutMs: 120_000 });
      const seconds = (Date.now() - started) / 1000;
      const after = readFileSync(plugin(ctx), "utf8");
      const log = daemonLog(ctx).slice(state.logFrom);
      const proof = ctx.save("restore-proof.txt", `opencode run took ${seconds} s, the same call before the edit took ${state.baseline} s\nmodel calls before ${before}, after ${state.fixtures.model.calls.length}\nplugin is Connect's again: ${after === state.written}\nconnectd starts in the whole log: ${daemonLog(ctx).split("connectd ready").length - 1}\n--- daemon log since the edit\n${log}`);
      if (state.fixtures.model.calls.length === before) fail("OpenCode answered, but no call reached Connect's model.", asked.path, proof);
      if (after !== state.written) fail("The plugin is not the one Connect wrote.", proof);
      if (!log.includes("\"attachment_reconciled\"")) fail("Connect's log has no attachment_reconciled after the edit.", proof);
      if (daemonLog(ctx).split("connectd ready").length - 1 !== 1) fail("Connect restarted.", proof);
      if (seconds > 30) fail(`The call took ${seconds} seconds.`, asked.path, proof);
      return [still, asked.path, proof];
    },
  },
  {
    user: "Types: enclavis-connect status, then enclavis-connect log",
    see: `OpenCode is attached with no Repair. Activity says "${line}."`,
    run: async (ctx) => {
      const { row, path } = await opencodeRow(ctx, "status-after-restore");
      if (row?.attached !== true || row.needsRepair === true) fail("OpenCode is not attached, or needs Repair, after the restore.", path);
      const log = await ctx.check("activity-restored", "enclavis-connect log --limit 20", [line]);
      return [path, log.path];
    },
  },
  {
    setup: "Control: the plugins folder is made read only, so Connect cannot write there, and the plugin is edited again.",
    run: async (ctx, state) => {
      state.lines = await restoredLines(ctx);
      const edited = edit(ctx);
      chmodSync(dirname(plugin(ctx)), 0o555);
      ctx.onStop(() => chmodSync(dirname(plugin(ctx)), 0o700));
      state.edited = edited;
      return ctx.save("plugin-edited-again.js", edited);
    },
  },
  {
    user: `Types: opencode run -m ${connectModel} "Reply with the single word ok", then enclavis-connect status and enclavis-connect log`,
    see: "No call reaches Connect's model. Status says OpenCode needs Repair. The plugin is still the edited one, and Activity has no new restore line.",
    run: async (ctx, state) => {
      const before = state.fixtures.model.calls.length;
      const asked = await ctx.check("model-call-unwritable", `opencode run -m ${connectModel} "Reply with the single word ok"`, [], { timeoutMs: 120_000, code: "any" });
      if (state.fixtures.model.calls.length !== before) fail("A call reached Connect's model while the plugin was not Connect's.", asked.path);
      const { row, path } = await opencodeRow(ctx, "status-unwritable");
      if (row?.attached !== false || row.needsRepair !== true) fail("OpenCode is not marked for Repair while its plugin is not Connect's.", path);
      if (readFileSync(plugin(ctx), "utf8") !== state.edited) fail("The plugin changed although its folder is read only.", path);
      const lines = await restoredLines(ctx);
      if (lines !== state.lines) fail("Activity says Connect put the settings back, but it could not.", path);
      return [asked.path, path];
    },
  },
];
