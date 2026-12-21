// Brain learns from quiet sessions while its daily spend has room. Brain holds the owner's daily spend
// before each call: the prompt at the dearest rate that can apply to it must fit in what is left. A
// model's long context rate applies only past its tier, 272,000 prompt tokens for gpt-6.3-astra, so a
// prompt of a few kilobytes is priced at the base rate. Here the limit is 15 cents: more than twice a
// short Brain prompt at the base rate, less than the first prompt at the long context rate. OpenCode
// talks to a loopback stand in for gpt-6.3-astra through Connect; Brain's observer and reflector are
// the same stand in, scripted. The reflector answers no notes, which Brain logs and passes over. A restart
// does not read the same notes again. When the spend left cannot cover the next call, Brain holds, says so
// once in the log and in its problem, and goes on as soon as the owner raises the spend.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startFixtures } from "../lib/fixtures.mjs";
import { fail } from "../lib/scratch.mjs";
import { attach, connectModelAndNotes } from "../lib/setup.mjs";

export const title = "Brain learns from quiet sessions within its daily spend";
export const needs = ["opencode"];

const model = "gpt-6.3-astra";
const cents = 15;
const quietMs = 10 * 60_000;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const words = (content) => Array.isArray(content) ? content.map((part) => part.text ?? "").join(" ") : content ?? "";
const colours = ["red", "blue", "green", "amber", "violet", "silver"];
const animals = ["otter", "heron", "badger", "falcon"];
const cards = colours.flatMap((colour, at) => animals.map((animal, index) => `The ${colour} ${animal} card lives in drawer ${at * animals.length + index + 1}.`));
const firstAsk = `Our card drawers are final. ${cards.join(" ")} Reply with the single word ok`;
const secondAsk = "We release from the main branch every Tuesday. Reply with the single word ok";
const thirdAsk = "The blue team owns the billing service. Reply with the single word ok";
const heldProblem = "Brain stopped learning for today. Its next step costs more than what is left of today's spend. Brain starts again at midnight, or when you raise Daily spend in Brain settings.";

/** Connect's own records, read only. */
const readDb = (ctx, sql, ...args) => {
  ctx.checkIsolation();
  const database = new DatabaseSync(join(ctx.data, "connect.sqlite"), { readOnly: true });
  try { return database.prepare(sql).all(...args); } finally { database.close(); }
};
const learned = (ctx) => readDb(ctx, "SELECT text, learned_at FROM memory_items WHERE state = 'active' ORDER BY id");
const queued = (ctx) => readDb(ctx, "SELECT count(*) AS turns, count(DISTINCT session_hash) AS sessions FROM memory_turns")[0];
const brainRead = async (ctx, name) => { const read = await ctx.check(name, "enclavis-connect control memory.read query", "MemoryReadV1"); return { view: JSON.parse(read.out), path: read.path }; };
const reflects = (state) => state.order.filter((step) => step === "reflect").length;
const holdLines = (ctx) => readFileSync(join(ctx.dir, "daemon.log"), "utf8").split("\n").filter((line) => line.includes('"event":"memory_spend_held"'));
const until = async (test, ms) => { for (const end = Date.now() + ms; Date.now() < end; await pause(10_000)) if (test()) return true; return test(); };

/** Brain's observer writes each sentence of the person's turns that states a fact as one note at its turn's minute; the reflector answers no notes. */
const brain = (state) => (sent) => {
  const system = words(sent.messages?.[0]?.content), prompt = words(sent.messages?.at(-1)?.content);
  if (system.startsWith("Identify semantic repeats")) { state.order.push("reflect"); return "I could not find any groups."; }
  if (!prompt.endsWith("Write the new notes.")) return undefined;
  const scope = system.includes("Project session.") ? "project" : "general";
  const turns = [...prompt.matchAll(/\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2})\] person to [^:\n]+: ([^\n]*)/g)];
  const bullets = turns.flatMap(([, stamp, text]) => text.replace(/^"|"$/g, "").split(/(?<=\.)\s+/).filter((line) => /^(The|We) /.test(line))
    .map((line) => `* medium (${stamp}) [${scope}] {Team facts} ${line.replace(/\.$/, "")}`));
  state.order.push(bullets.length ? `observe:${bullets.length}` : "observe:0");
  return `<observations>\n${bullets.join("\n")}\n</observations>`;
};

const ask = (ctx, name, text) => ctx.check(name, `opencode run -m enclavis-connect/${model} "${text}"`, [/^ok\s*$/m], { timeoutMs: 300_000 });

export const steps = [
  {
    setup: `Connect has a loopback model that serves ${model}, and the Team notes tool service. OpenCode is attached. The owner picks ${model} for Brain and sets Brain's daily spend to ${cents} cents.`,
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      state.order = [];
      state.fixtures.model.ids = [model];
      state.fixtures.model.reply = brain(state);
      const paths = [...await connectModelAndNotes(ctx, state.fixtures), ...await attach(ctx, "opencode")];
      const picked = await ctx.check("pick-model", `enclavis-connect control memory.change commit '{"op":"model","observer":"${model}","reflector":"${model}"}' --confirm`, "MemoryChangedV1");
      const spend = await ctx.check("set-spend", `enclavis-connect control memory.change commit '{"op":"spend","cents":${cents}}' --confirm`);
      const { view, path } = await brainRead(ctx, "brain-before");
      if (view.spend?.limitCents !== cents) fail(`Brain's daily spend is not ${cents} cents.`, path, spend.path);
      return [...paths, picked.path, spend.path, path];
    },
  },
  {
    user: `In the work folder, types two short OpenCode asks to ${model}: one that lists where the 24 cards live, then one that says when the team releases. Both end "Reply with the single word ok".`,
    see: "OpenCode answers ok to both. Connect queues both sessions for Brain.",
    run: async (ctx, state) => {
      const first = await ask(ctx, "ask-cards", firstAsk);
      const second = await ask(ctx, "ask-release", secondAsk);
      state.askedAt = Date.now();
      const waiting = queued(ctx);
      const path = ctx.save("queued.json", JSON.stringify(waiting, null, 2));
      if (waiting.sessions < 2) fail("Connect did not queue both sessions for Brain.", path, first.path, second.path);
      return [first.path, second.path, path];
    },
  },
  {
    user: "The owner leaves both sessions quiet for ten minutes, then reads Brain.",
    see: "Brain learns all 24 card places, then the release day, each with a fresh learned time. Its reflector answer has no notes in it: Connect logs that and goes on, and the next session is still learned, with the topics already in use shown to the observer. No turn is left waiting. Brain spent under its limit.",
    run: async (ctx, state) => {
      const all = () => cards.every((card) => learned(ctx).some((item) => card.startsWith(item.text))) && learned(ctx).some((item) => item.text.includes("main branch every Tuesday"));
      await until(() => all() && queued(ctx).turns === 0, Math.max(0, state.askedAt + quietMs - Date.now()) + 6 * 60_000);
      const items = ctx.save("brain-items.json", JSON.stringify(learned(ctx), null, 2));
      const order = ctx.save("brain-calls.json", JSON.stringify(state.order, null, 2));
      const prompts = ctx.save("brain-prompts.json", JSON.stringify(state.fixtures.model.calls.map((sent) => [words(sent.messages?.[0]?.content).slice(0, 40), words(sent.messages?.at(-1)?.content)]).filter(([system]) => /^(Keep only|Identify)/.test(system)), null, 2));
      const log = readFileSync(join(ctx.dir, "daemon.log"), "utf8").split("\n").filter((line) => line.includes("memory_runner_failed") || line.includes("memory_"));
      const logged = ctx.save("brain-log.txt", log.join("\n"));
      const { view, path } = await brainRead(ctx, "brain-after");
      const waiting = ctx.save("queued-after.json", JSON.stringify(queued(ctx), null, 2));
      if (!all()) fail(`Brain did not learn the quiet sessions. It spent ${view.spend?.spentTodayCents?.toFixed(3)} of ${cents} cents today and shows ${view.learning?.problem ?? "no problem"}.`, path, items, order, waiting, logged);
      if (queued(ctx).turns !== 0) fail("Turns are still waiting for Brain.", waiting, path);
      const stamps = learned(ctx).map((item) => Date.parse(item.learned_at));
      if (stamps.some((at) => !(at >= state.askedAt))) fail("A note has no learned time after the asks.", items);
      const cardsAt = state.order.findIndex((step) => step === `observe:${cards.length}`), releaseAt = state.order.lastIndexOf("observe:1");
      const reflected = state.order.indexOf("reflect", cardsAt);
      if (!(cardsAt >= 0 && reflected > cardsAt && releaseAt > reflected)) fail("Brain did not read the release session after the reflector failed.", order);
      if (!log.some((line) => line.includes('"doing":"reflect"') && line.includes('"kind":"unreadable_notes"'))) fail("Connect did not log the reflector's answer as unreadable.", logged);
      const release = state.fixtures.model.calls.map((sent) => words(sent.messages?.at(-1)?.content)).find((prompt) => prompt.endsWith("Write the new notes.") && prompt.includes("main branch every Tuesday"));
      if (!/## Topics in use\n\n\{Team facts\}\n\n## Conversation/.test(release ?? "")) fail("Brain's observer was not shown the topics in use.", prompts);
      if (!(view.spend?.spentTodayCents < cents) || view.learning?.problem) fail("Brain went past its limit or shows a problem.", path);
      return [items, order, prompts, logged, path, waiting];
    },
  },
  {
    user: "The owner restarts Connect and leaves it for three minutes.",
    see: "Brain does not read the same notes again: the stand in gets no new reflect call.",
    run: async (ctx, state) => {
      // Both reflections are kept before the restart, so the restart cannot cut one short.
      await until(() => reflects(state) === 2 && readDb(ctx, "SELECT count(*) AS n FROM memory_reflected")[0].n === 2, 3 * 60_000);
      state.reflected = reflects(state);
      if (state.reflected !== 2) fail(`The stand in got ${state.reflected} reflect calls before the restart, not 2.`, ctx.save("before-restart.json", JSON.stringify(state.order, null, 2)));
      await ctx.stopConnect({ graceful: true });
      await ctx.start();
      await pause(3.5 * 60_000);
      const order = ctx.save("after-restart.json", JSON.stringify(state.order, null, 2));
      if (reflects(state) !== state.reflected) fail(`Brain read the same notes again after the restart: ${reflects(state) - state.reflected} new reflect calls.`, order);
      return [order];
    },
  },
  {
    user: "The owner lowers Brain's daily spend to 1 cent, types a third OpenCode ask that says who owns billing, and leaves Connect for fifteen minutes.",
    see: "Brain holds the quiet session. memory.read shows why in plain words. Connect logs one line with what the next call needs and what is left, once, not every minute. The session stays queued and no reflect call goes out.",
    run: async (ctx, state) => {
      const spend = await ctx.check("lower-spend", `enclavis-connect control memory.change commit '{"op":"spend","cents":1}' --confirm`);
      const asked = await ask(ctx, "ask-billing", thirdAsk);
      await until(() => holdLines(ctx).length > 0, quietMs + 4 * 60_000);
      await pause(4 * 60_000);
      const lines = holdLines(ctx);
      const logged = ctx.save("hold-log.txt", lines.join("\n"));
      const { view, path } = await brainRead(ctx, "brain-held");
      const waiting = ctx.save("queued-held.json", JSON.stringify(queued(ctx), null, 2));
      if (view.learning?.problem !== heldProblem) fail(`memory.read shows ${JSON.stringify(view.learning?.problem)}, not the hold.`, path, logged);
      if (lines.length !== 1) fail(`Connect logged the hold ${lines.length} times, not once.`, logged);
      const held = JSON.parse(lines[0].slice(lines[0].indexOf("{")));
      if (held.doing !== "observe" || !(held.neededCents > held.leftCents) || !(held.leftCents > 0)) fail("The hold line does not show what the call needs and what is left.", logged);
      if (queued(ctx).sessions !== 1) fail("The held session is not queued.", waiting);
      if (reflects(state) !== state.reflected) fail("A reflect call went out during the hold.", ctx.save("held-calls.json", JSON.stringify(state.order, null, 2)));
      return [spend.path, asked.path, logged, path, waiting];
    },
  },
  {
    user: "The owner raises Brain's daily spend to one dollar.",
    see: "Within minutes Brain reads the held session and learns who owns billing. The problem clears. The notes changed, so the reflector reads them again, once. The hold was logged once in all.",
    run: async (ctx, state) => {
      const spend = await ctx.check("raise-spend", `enclavis-connect control memory.change commit '{"op":"spend","cents":100}' --confirm`);
      const billing = () => learned(ctx).some((item) => item.text.includes("blue team owns the billing service"));
      await until(() => billing() && reflects(state) === state.reflected + 1, 4 * 60_000);
      const { view, path } = await brainRead(ctx, "brain-resumed");
      const order = ctx.save("resumed-calls.json", JSON.stringify(state.order, null, 2));
      const logged = ctx.save("hold-log-after.txt", holdLines(ctx).join("\n"));
      if (!billing()) fail("Brain did not learn the held session after the spend was raised.", path, order);
      if (view.learning?.problem) fail(`The problem did not clear: ${view.learning.problem}`, path);
      if (reflects(state) !== state.reflected + 1) fail(`Changed notes gave ${reflects(state) - state.reflected} reflect calls, not 1.`, order);
      const last = state.fixtures.model.calls.map((sent) => [words(sent.messages?.[0]?.content), words(sent.messages?.at(-1)?.content)]).filter(([system]) => system.startsWith("Identify semantic repeats")).at(-1);
      if (!last?.[1].includes("blue team owns the billing service")) fail("The new reflect call did not read the changed notes.", order);
      if (holdLines(ctx).length !== 1) fail("Connect logged the hold again.", logged);
      return [spend.path, path, order, logged];
    },
  },
];
