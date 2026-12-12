// Harness own tools: the owner asks real OpenCode, in plain words, to list files and change one.
// OpenCode uses its own built-in tools, not Connect's. Connect's hook sees each call, and Activity
// lists it with its result. Then the owner takes the hook out, and Activity says so.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fail } from "../lib/scratch.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { attach, connectModelAndNotes } from "../lib/setup.mjs";

export const title = "Harness own tools";
export const needs = ["opencode"];

const model = process.env.UAL_ZEN_MODEL ?? "opencode/big-pickle";
const ask = "List the files in this folder. Then edit plan.txt so the word draft becomes final. Use your own tools.";
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ownRows = async (ctx) => JSON.parse((await ctx.type("enclavis-connect log --json --limit 50")).out || "{}").entries?.filter((entry) => entry.account?.label === "OpenCode's own tools") ?? [];

export const steps = [
  {
    setup: "Connect has a model. OpenCode is attached to Connect. The work folder holds plan.txt, which says Status: draft.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      writeFileSync(join(ctx.work, "plan.txt"), "Status: draft\n");
      writeFileSync(join(ctx.work, "notes.md"), "Meeting on Friday.\n");
      return [...await connectModelAndNotes(ctx, state.fixtures), ...await attach(ctx, "opencode")];
    },
  },
  {
    user: "Types: enclavis-connect status, and reads OpenCode's card.",
    see: "OpenCode's card says Connect sees its own shell, file and web tools.",
    run: async (ctx) => {
      const status = await ctx.check("status-watched", "enclavis-connect status", []);
      const card = JSON.parse(status.out).product?.agentAccess?.agents?.find((agent) => agent.agentId === "opencode");
      if (card?.ownTools !== "watched") fail(`OpenCode's card says ownTools is ${card?.ownTools}, not watched.`, status.path);
      return status.path;
    },
  },
  {
    user: `Types: opencode run -m ${model} "${ask}"`,
    see: "OpenCode lists the files and changes plan.txt to say final.",
    run: async (ctx, state) => {
      const done = await ctx.type(`opencode run --print-logs -m ${model} "${ask}"`, { timeoutMs: 420_000 });
      const path = ctx.save("opencode-answer.txt", `$ opencode run -m ${model} "${ask}"\nexit ${done.code}\n--- stdout\n${done.out}\n--- stderr\n${done.err}`);
      const plan = ctx.save("plan-after.txt", readFileSync(join(ctx.work, "plan.txt"), "utf8"));
      if (done.code !== 0) fail(`OpenCode ended with exit ${done.code}.`, path);
      if (!/final/.test(readFileSync(join(ctx.work, "plan.txt"), "utf8"))) fail("plan.txt does not say final.", plan, path);
      state.answer = path;
      return [path, plan];
    },
  },
  {
    user: "Types: enclavis-connect log",
    see: "Activity lists OpenCode's own calls: what it read or listed, and the change to plan.txt, each as done.",
    run: async (ctx) => {
      let typed;
      for (let tries = 0; tries < 10; tries += 1) {
        typed = await ctx.check("activity-own-calls", "enclavis-connect log --limit 20", []);
        if (/OpenCode {2}\| {2}Change \S*plan\.txt in work {2}\| {2}OpenCode's own tools {2}\| {2}done/.test(typed.out)) break;
        await pause(1_000);
      }
      if (!/OpenCode {2}\| {2}Change \S*plan\.txt in work {2}\| {2}OpenCode's own tools {2}\| {2}done/.test(typed.out)) fail("Activity does not show OpenCode's change to plan.txt as done.", typed.path);
      if (!/OpenCode {2}\| {2}(Read|Run) [^|]+ in work {2}\| {2}OpenCode's own tools {2}\| {2}done/.test(typed.out)) fail("Activity does not show OpenCode listing or reading the folder.", typed.path);
      return typed.path;
    },
  },
  {
    user: "Types: enclavis-connect log --json, and reads OpenCode's own calls.",
    see: "Each call has the time it began and the time it ended, and what the tool answered. Nothing waits.",
    run: async (ctx) => {
      const rows = await ownRows(ctx);
      const path = ctx.save("ledger-own-calls.json", `${JSON.stringify(rows, null, 2)}\n`);
      if (rows.length < 2) fail(`The ledger holds ${rows.length} of OpenCode's own calls, not two or more.`, path);
      const open = rows.filter((row) => row.outcome !== "succeeded" || row.settledAt === undefined || row.occurredAt === undefined);
      if (open.length > 0) fail(`${open.length} of OpenCode's own calls did not end in the ledger.`, path);
      return path;
    },
  },
  {
    user: "Takes Connect's hook out of OpenCode by deleting the Connect plugin file, then types enclavis-connect log.",
    see: "Activity says Connect's hook was taken out of OpenCode. OpenCode's card says Connect does not see its own tools.",
    run: async (ctx) => {
      const plugin = join(ctx.home, ".config/opencode/plugins/enclavis-connect.js");
      if (!existsSync(plugin)) fail("The Connect plugin file is not where OpenCode reads it.", ctx.save("no-plugin.txt", plugin));
      rmSync(plugin);
      let typed;
      for (let tries = 0; tries < 10; tries += 1) {
        await pause(1_000);
        typed = await ctx.check("activity-hook-removed", "enclavis-connect log --limit 5", []);
        if (typed.out.includes("Connect's hook was taken out of OpenCode, so Connect no longer sees its own tools")) break;
      }
      if (!typed.out.includes("Connect's hook was taken out of OpenCode, so Connect no longer sees its own tools")) fail("Activity does not say the hook was taken out.", typed.path);
      const status = await ctx.check("status-removed", "enclavis-connect status", []);
      const card = JSON.parse(status.out).product?.agentAccess?.agents?.find((agent) => agent.agentId === "opencode");
      if (card?.ownTools !== "removed") fail(`OpenCode's card says ownTools is ${card?.ownTools}, not removed.`, status.path);
      return [typed.path, status.path];
    },
  },
];
