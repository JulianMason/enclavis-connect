import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fail, privateOpenCode } from "../lib/scratch.mjs";
import { delegatedModel, delegationProvider } from "../lib/delegation.mjs";

export const title = "Follow a live OpenCode session in its project";
export const needs = ["opencode"];

const project = '"$HOME/work/ledger"';
const other = '"$HOME/work/side"';
const consent = (folder, mode) => `enclavis-connect brain sessions ${mode} --project ${folder} --confirm`;
const link = (folder, id) => `enclavis-connect sessions link --project ${folder} --agent opencode --session ${id} --confirm`;
const read = (folder, id) => `enclavis-connect sessions read --project ${folder} --conversation ${id}`;
const first = "Reply with only the uppercase spelling of cedar731.";
const next = "Now reply with only the uppercase spelling of maple942.";

async function ask(ctx, prompt, answer, session) {
  const model = `${delegationProvider}/${delegatedModel}`;
  if (!ctx.delegatedModels?.includes(model)) fail(`This journey requires delegated ${delegatedModel}.`);
  const result = await ctx.check(session ? "resume" : "ask", `cd ${project} && opencode run --format json -m ${model} ${session ? `--session ${session} ` : ""}'${prompt}'`);
  const rows = result.out.trim().split("\n").map(line => JSON.parse(line));
  const reply = rows.find(row => row.type === "text" && (row.part?.text ?? row.text)?.trim() === answer);
  const id = reply?.sessionID ?? reply?.sessionId ?? reply?.part?.sessionID;
  if (!/^ses_[\w-]+$/.test(id) || (session && id !== session)) fail(`Missing ${answer} from the expected OpenCode session.`, result.path);
  return { id, path: result.path };
}

async function page(ctx, name, id, after) {
  const result = await ctx.check(name, read(project, id) + (after == null ? "" : ` --after ${after}`));
  const { events, revision } = JSON.parse(result.out);
  let cursor = after ?? -1;
  if (!Array.isArray(events) || revision == null) fail("Expected events and a revision.", result.path);
  for (const event of events) {
    if (!Number.isSafeInteger(event.sequence) || event.sequence <= cursor || event.agent !== "opencode") fail("Unexpected sequence or source agent.", result.path);
    cursor = event.sequence;
  }
  return { events, revision, cursor, path: result.path };
}

function checkTurn(result, prompt, answer) {
  const turn = result.events.map(event => [event.role, event.text.trim()]);
  if (!isDeepStrictEqual(turn, [["user", prompt], ["assistant", answer]])) fail("Expected exactly the native question and answer.", result.path);
}

async function refused(ctx, name, line) {
  const result = await ctx.check(name, line, /off|disabled|unavailable|not found|not linked|denied|not allowed|scope|consent/i, { code: 1 });
  if (/cedar731|maple942|"events"|"conversationId"/i.test(result.out + result.err)) fail("Refusal exposed session data.", result.path);
  return result.path;
}

export const steps = [
  {
    setup: "Use OpenCode 2.x with its own scratch service port and two project folders.",
    run: async ctx => {
      for (const folder of ["ledger", "side"]) mkdirSync(join(ctx.work, folder));
      const version = await ctx.check("version", "opencode --version", /^(?:opencode\s+)?v?2\.5\.1\s*$/);
      return [version.path, ...await privateOpenCode(ctx)];
    },
  },
  {
    user: "Ask the delegated model a question and try to link the session before granting consent.",
    see: "OpenCode answers CEDAR731. Connect refuses the link.",
    run: async (ctx, state) => {
      const native = await ask(ctx, first, "CEDAR731");
      state.native = native.id;
      return [native.path, await refused(ctx, "disabled-link", link(project, native.id))];
    },
  },
  {
    user: "Enable session reading in ledger, link the native session and read it.",
    see: "The conversation contains the question and OpenCode's answer in order.",
    run: async (ctx, state) => {
      const enabled = await ctx.check("ledger-on", consent(project, "on"), "Session reading is on");
      const linked = await ctx.check("link", link(project, state.native));
      state.id = JSON.parse(linked.out).conversationId;
      if (typeof state.id !== "string" || !/^[\w.:-]+$/.test(state.id)) fail("Missing conversation ID.", linked.path);
      state.initial = await page(ctx, "initial", state.id);
      checkTurn(state.initial, first, "CEDAR731");
      const bound = `${read(project, state.id)} --agent opencode --session ${state.native}`;
      const member = await ctx.check("member", bound);
      if (!isDeepStrictEqual(JSON.parse(member.out).events, state.initial.events)) fail("Member history differed.", member.path);
      const denied = await refused(ctx, "wrong-member", `${bound}x`);
      return [enabled.path, linked.path, state.initial.path, member.path, denied];
    },
  },
  {
    user: "Restart Connect, then resume the same session in OpenCode and follow it with --after.",
    see: "History survives restart. Only the new turn arrives, once, with a new revision.",
    run: async (ctx, { id, native, initial }) => {
      await ctx.stopConnect();
      await ctx.start();
      const restored = await page(ctx, "restored", id);
      if (!isDeepStrictEqual(restored.events, initial.events)) fail("History changed on restart.", restored.path);
      const follow = await ask(ctx, next, "MAPLE942", native);
      const delta = await page(ctx, "follow", id, initial.cursor);
      checkTurn(delta, next, "MAPLE942");
      if (delta.revision === restored.revision) fail("Revision did not change.", delta.path);
      const caughtUp = await page(ctx, "caught-up", id, delta.cursor);
      if (caughtUp.events.length) fail("Caught-up reader received more events.", caughtUp.path);
      return [restored.path, follow.path, delta.path, caughtUp.path];
    },
  },
  {
    user: "Enable reading in side and try the ledger conversation and native session there.",
    see: "Neither reading nor linking crosses projects.",
    run: async (ctx, { id, native }) => [
      (await ctx.check("side-on", consent(other, "on"), "Session reading is on")).path,
      await refused(ctx, "wrong-project-read", read(other, id)),
      await refused(ctx, "wrong-project-link", link(other, native)),
    ],
  },
  {
    user: "Disable ledger session reading, then restore consent and unlink the conversation.",
    see: "Revocation removes links. Restoring access requires a new link, which can be independently removed.",
    run: async (ctx, { id, native }) => {
      const off = await ctx.check("ledger-off", consent(project, "off"), "Session reading is off");
      const blocked = await refused(ctx, "disabled-read", read(project, id));
      const on = await ctx.check("ledger-restore", consent(project, "on"), "Session reading is on");
      const revoked = await refused(ctx, "revoked-link", read(project, id));
      const relink = await ctx.check("relink", link(project, native));
      const fresh = JSON.parse(relink.out).conversationId;
      if (!/^[a-f0-9]{32}$/.test(fresh) || fresh === id) fail("Expected a new conversation.", relink.path);
      const visible = await page(ctx, "before-unlink", fresh);
      if (!visible.events.some(event => event.role === "assistant" && event.text.trim() === "MAPLE942")) fail("Missing answer before unlink.", visible.path);
      const unlinked = await ctx.check("unlink", `enclavis-connect sessions unlink --project ${project} --conversation ${fresh} --confirm`);
      return [off.path, blocked, on.path, revoked, relink.path, visible.path, unlinked.path, await refused(ctx, "unlinked-read", read(project, fresh))];
    },
  },
];
