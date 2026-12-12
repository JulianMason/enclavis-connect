// Harness own asks: Claude Code's own tools, seen in Connect, and its own asks answered there while
// the phone remote is on. With it off, Claude Code asks in its own prompt as before.
// Claude Code is never run here. Each step feeds the hook the JSON Claude Code documents for that
// event, through the exact command Connect's carrier runs, and reads what Claude Code would read.
import { join } from "node:path";
import { fail } from "../lib/scratch.mjs";

export const title = "Harness own asks";
export const needs = [];

const session = "ual-claude-session";
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** What Claude Code's carrier runs for one hook event, with the event's JSON on stdin. */
const hook = (ctx, event, { socket } = {}) => {
  const started = Date.now();
  const line = `"$ENCLAVIS_CONNECT_SIDECAR" hook --harness claude-code --socket "${socket ?? join(ctx.data, "connectd.sock")}"`;
  return ctx.type(line, { input: JSON.stringify({ session_id: session, transcript_path: join(ctx.home, "transcript.jsonl"), cwd: ctx.work, permission_mode: "default", ...event }), timeoutMs: 70_000 })
    .then((result) => ({ ...result, ms: Date.now() - started }));
};
const saved = (ctx, name, event, result) => ctx.save(name, `$ echo '${JSON.stringify(event)}' | connectd hook --harness claude-code\nexit ${result.code} after ${result.ms} ms\n--- stdout\n${result.out}\n--- stderr\n${result.err}`);
const bash = (command) => ({ tool_name: "Bash", tool_input: { command, description: command } });

const pending = async (ctx, words) => {
  const status = await ctx.type("enclavis-connect status");
  return { status, waiting: JSON.parse(status.out || "{}").pendingApprovals?.find((each) => each.card?.tool === "Claude Code's own Bash tool" && each.card.fields?.some((field) => field.value === words)) };
};
const phone = async (ctx, name, on) => {
  const typed = await ctx.check(name, `enclavis-connect devices phone ${on ? "on" : "off"} --confirm`, `"phone": ${on}`);
  return typed.path;
};
/** An ask the hook must hand straight back: no decision at once, and no approval in Connect. */
const handedBack = async (ctx, name, words) => {
  const pre = { hook_event_name: "PreToolUse", ...bash(words), tool_use_id: `toolu_ual_${name}` };
  const ask = { hook_event_name: "PermissionRequest", ...bash(words) };
  saved(ctx, `hook-pre-${name}.txt`, pre, await hook(ctx, pre));
  const asked = await hook(ctx, ask);
  const path = saved(ctx, `hook-ask-${name}.txt`, ask, asked);
  const { status, waiting } = await pending(ctx, words);
  const statusPath = ctx.save(`status-${name}.txt`, `$ enclavis-connect status\n${status.out}`);
  if (asked.code !== 0 || asked.out !== "" || asked.ms > 5_000) fail(`With the phone remote off the ask ended with exit ${asked.code}, said "${asked.out}", after ${asked.ms} ms.`, path);
  if (waiting) fail(`With the phone remote off Connect lists an approval for "${words}".`, statusPath);
  // The person allows it in Claude Code's own prompt, so the call runs.
  const post = { ...pre, hook_event_name: "PostToolUse", tool_response: { stdout: "", stderr: "", interrupted: false } };
  return [path, statusPath, saved(ctx, `hook-post-${name}.txt`, post, await hook(ctx, post))];
};

const waitingFor = async (ctx, words) => {
  for (let tries = 0; tries < 30; tries += 1) {
    const status = await ctx.type("enclavis-connect status");
    const waiting = JSON.parse(status.out || "{}").pendingApprovals?.find((each) => each.card?.tool === "Claude Code's own Bash tool" && each.card.fields?.some((field) => field.value === words));
    if (waiting) return { waiting, path: ctx.save(`approval-${words.replace(/\W+/g, "-")}.txt`, `$ enclavis-connect status\n${status.out}`) };
    await pause(500);
  }
  fail(`No approval for "${words}" showed.`, ctx.save("no-approval.txt", (await ctx.type("enclavis-connect status")).out));
};
/** The held ask as the phone lists it: who, which tool, in plain words, when it began and when the hold ends. */
const listed = async (ctx, name, words, invocationId) => {
  const typed = await ctx.type("enclavis-connect waiting");
  const path = ctx.save(`waiting-${name}.txt`, `$ enclavis-connect waiting\nexit ${typed.code}\n${typed.out}${typed.err}`);
  const item = JSON.parse(typed.out || "[]").find((each) => each.id === invocationId);
  if (item === undefined) fail(`The waiting list has no item for "${words}".`, path);
  const held = Date.parse(item.expiresAt) - Date.parse(item.createdAt);
  if (item.kind !== "harness_ask" || item.harness !== "Claude Code" || item.tool !== "Claude Code's own Bash tool" || !item.summary.includes(words) || held !== 45_000 || item.decisions.join(",") !== "once,deny") fail(`The waiting item for "${words}" is not the held ask the phone should show.`, path);
  return { item, path };
};
/** One answer to a waiting item, as the phone gives it, from the owner terminal. */
const reply = (ctx, id, decision) => ctx.type(`enclavis-connect waiting reply ${id} ${decision} --confirm`);
const replied = (ctx, name, answered) => ctx.save(name, `${answered.line}\nexit ${answered.code}\n--- stdout\n${answered.out}\n--- stderr\n${answered.err}`);

export const steps = [
  {
    user: "Claude Code runs ls with its own Bash tool. Its PreToolUse and PostToolUse hooks run, as Connect's carrier sets them.",
    see: "Each hook ends at once with exit 0 and no decision, so Claude Code runs as it would without Connect.",
    run: async (ctx) => {
      const pre = { hook_event_name: "PreToolUse", ...bash("ls"), tool_use_id: "toolu_ual_ls" };
      const post = { ...pre, hook_event_name: "PostToolUse", tool_response: { stdout: "notes.md\nplan.txt", stderr: "", interrupted: false } };
      const first = await hook(ctx, pre); const second = await hook(ctx, post);
      const paths = [saved(ctx, "hook-pre-ls.txt", pre, first), saved(ctx, "hook-post-ls.txt", post, second)];
      for (const result of [first, second]) if (result.code !== 0 || result.out !== "" || result.ms > 5_000) fail(`A watch hook ended with exit ${result.code}, said "${result.out}", after ${result.ms} ms.`, paths);
      return paths;
    },
  },
  {
    user: "Types: enclavis-connect log",
    see: "Activity lists Claude Code running ls in work with its own tools, as done.",
    run: async (ctx) => (await ctx.check("activity-ls", "enclavis-connect log --limit 10", /Claude Code {2}\| {2}Run ls in work {2}\| {2}Claude Code's own tools {2}\| {2}done/)).path,
  },
  {
    user: "The phone remote is off, as it is until the owner turns it on. Claude Code wants to run rm draft.txt and asks the person. Its PermissionRequest hook runs.",
    see: "The hook ends at once with no decision and Connect lists no approval, so Claude Code asks in its own prompt as before. The person allows it there and it runs.",
    run: async (ctx) => {
      const paths = await handedBack(ctx, "draft", "rm draft.txt");
      const typed = await ctx.check("activity-draft", "enclavis-connect log --limit 10", /Claude Code {2}\| {2}Delete rm draft\.txt in work {2}\| {2}Claude Code's own tools {2}\| {2}done/);
      if (/rm draft\.txt.*approv/.test(typed.out)) fail("Activity shows an approval for rm draft.txt.", typed.path);
      return [...paths, typed.path];
    },
  },
  {
    user: "Turns on the phone remote: enclavis-connect devices phone on --confirm",
    see: "Connect says the phone remote is on.",
    run: (ctx) => phone(ctx, "phone-on", true),
  },
  {
    user: "Claude Code wants to run rm old.txt and asks the person. Its PermissionRequest hook runs and waits.",
    see: "Connect lists the ask as an approval: Claude Code's own Bash tool, what it does, and the folder. The waiting list shows it with its harness, tool, plain words, start, a 45 second hold, and once or deny.",
    run: async (ctx, state) => {
      state.rmPre = { hook_event_name: "PreToolUse", ...bash("rm old.txt"), tool_use_id: "toolu_ual_rm" };
      state.rmAsk = { hook_event_name: "PermissionRequest", ...bash("rm old.txt") };
      saved(ctx, "hook-pre-rm.txt", state.rmPre, await hook(ctx, state.rmPre));
      state.asking = hook(ctx, state.rmAsk);
      const { waiting, path } = await waitingFor(ctx, "rm old.txt");
      state.waiting = waiting;
      if (waiting.card.destructive !== true) fail("The card does not mark rm as a delete.", path);
      const { path: listPath } = await listed(ctx, "rm", "rm old.txt", waiting.invocationId);
      return [path, listPath];
    },
  },
  {
    user: "Tries Always allow on it, then allows it once from the owner terminal: enclavis-connect waiting reply with --confirm.",
    see: "Always allow is refused, since a harness's own ask never offers it. Allow once goes through: Claude Code's hook answers allow, Claude Code runs rm once, and the owner's answer shows it completed.",
    run: async (ctx, state) => {
      const always = await reply(ctx, state.waiting.invocationId, "always");
      const alwaysPath = replied(ctx, "always-refused.txt", always);
      if (always.code !== 1 || !always.err.includes("That answer is not offered for this one.")) fail("Always allow was not refused for a harness's own ask.", alwaysPath);
      const answering = reply(ctx, state.waiting.invocationId, "once");
      const asked = await state.asking;
      const askPath = saved(ctx, "hook-ask-rm.txt", state.rmAsk, asked);
      if (JSON.parse(asked.out || "{}").hookSpecificOutput?.decision?.behavior !== "allow") fail("The hook did not answer allow.", askPath);
      const post = { ...state.rmPre, hook_event_name: "PostToolUse", tool_response: { stdout: "", stderr: "", interrupted: false } };
      const postPath = saved(ctx, "hook-post-rm.txt", post, await hook(ctx, post));
      const answered = await answering;
      const answerPath = replied(ctx, "allow-once.txt", answered);
      if (!answered.out.includes("\"completed\"")) fail("The owner's answer does not show the call completed.", answerPath);
      return [alwaysPath, askPath, postPath, answerPath];
    },
  },
  {
    user: "Types: enclavis-connect log",
    see: "Activity shows Claude Code's rm once, as done and approved by you.",
    run: async (ctx) => {
      const typed = await ctx.check("activity-rm", "enclavis-connect log --limit 10", /Claude Code {2}\| {2}Delete rm old\.txt in work {2}\| {2}Claude Code's own tools {2}\| {2}done {2}\|.*approved by you/);
      const count = typed.out.split("\n").filter((line) => line.includes("rm old.txt")).length;
      if (count !== 1) fail(`Activity shows rm old.txt ${count} times, not once.`, typed.path);
      return typed.path;
    },
  },
  {
    user: "Claude Code asks to run rm notes.md. The owner denies it from the owner terminal: enclavis-connect waiting reply with deny and --confirm.",
    see: "Claude Code's hook answers deny, so the call does not run, and the item leaves the waiting list. Activity says it was denied.",
    run: async (ctx) => {
      const ask = { hook_event_name: "PermissionRequest", ...bash("rm notes.md") };
      const asking = hook(ctx, ask);
      const { waiting, path: cardPath } = await waitingFor(ctx, "rm notes.md");
      const { path: listPath } = await listed(ctx, "deny", "rm notes.md", waiting.invocationId);
      const denyPath = replied(ctx, "deny.txt", await reply(ctx, waiting.invocationId, "deny"));
      const asked = await asking;
      const askPath = saved(ctx, "hook-ask-deny.txt", ask, asked);
      if (JSON.parse(asked.out || "{}").hookSpecificOutput?.decision?.behavior !== "deny") fail("The hook did not answer deny.", askPath);
      const after = await ctx.type("enclavis-connect waiting");
      const afterPath = ctx.save("waiting-after-deny.txt", `$ enclavis-connect waiting\n${after.out}`);
      if (JSON.parse(after.out || "[]").some((each) => each.id === waiting.invocationId)) fail("The denied ask still waits.", afterPath);
      const typed = await ctx.check("activity-deny", "enclavis-connect log --limit 10", /Claude Code {2}\| {2}Delete rm notes\.md in work {2}\| {2}Claude Code's own tools {2}\|.*denied by you/);
      return [cardPath, listPath, denyPath, askPath, afterPath, typed.path];
    },
  },
  {
    user: "Claude Code asks to run curl example.com, and nobody answers in Connect.",
    see: "The hook gives no decision before Claude Code's one minute hook limit, so Claude Code asks in its own window. Activity says the approval was not answered.",
    run: async (ctx) => {
      const ask = { hook_event_name: "PermissionRequest", ...bash("curl example.com") };
      const asked = await hook(ctx, ask);
      const path = saved(ctx, "hook-ask-unanswered.txt", ask, asked);
      if (asked.code !== 0 || asked.out !== "" || asked.ms > 55_000) fail(`The unanswered ask ended with exit ${asked.code}, said "${asked.out}", after ${asked.ms} ms.`, path);
      const typed = await ctx.check("activity-unanswered", "enclavis-connect log --limit 10", /Claude Code {2}\| {2}Run curl example\.com in work {2}\| {2}Claude Code's own tools {2}\|.*approval not answered/);
      return [path, typed.path];
    },
  },
  {
    user: "Claude Code asks to run mv a.txt b.txt. While its card waits, the owner turns the phone remote off.",
    see: "The card goes at once and the hook ends with no decision, so Claude Code asks in its own prompt.",
    run: async (ctx) => {
      const ask = { hook_event_name: "PermissionRequest", ...bash("mv a.txt b.txt") };
      const asking = hook(ctx, ask);
      const { path: cardPath } = await waitingFor(ctx, "mv a.txt b.txt");
      const offPath = await phone(ctx, "phone-off", false);
      const turnedOff = Date.now();
      const asked = await asking;
      const path = saved(ctx, "hook-ask-phone-off.txt", ask, asked);
      const { status, waiting } = await pending(ctx, "mv a.txt b.txt");
      const statusPath = ctx.save("status-phone-off.txt", `$ enclavis-connect status\n${status.out}`);
      if (asked.code !== 0 || asked.out !== "" || Date.now() - turnedOff > 5_000) fail(`After the phone remote went off the ask ended with exit ${asked.code}, said "${asked.out}", ${Date.now() - turnedOff} ms later.`, path);
      if (waiting) fail("The card still waits after the phone remote went off.", statusPath);
      return [cardPath, offPath, path, statusPath];
    },
  },
  {
    user: "With the phone remote off again, Claude Code asks to run rm old.txt once more.",
    see: "The hook ends at once with no decision and Connect lists no approval, as before the phone remote was on.",
    run: (ctx) => handedBack(ctx, "off-again", "rm old.txt"),
  },
  {
    user: "Connect is not running when Claude Code's hook runs.",
    see: "The hook ends at once with exit 0 and no decision.",
    run: async (ctx) => {
      const event = { hook_event_name: "PermissionRequest", ...bash("ls") };
      const result = await hook(ctx, event, { socket: join(ctx.data, "gone.sock") });
      const path = saved(ctx, "hook-connect-down.txt", event, result);
      if (result.code !== 0 || result.out !== "" || result.ms > 3_000) fail(`With Connect down the hook ended with exit ${result.code} after ${result.ms} ms.`, path);
      return path;
    },
  },
];
