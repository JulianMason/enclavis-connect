// Brain learns from quiet sessions while its daily spend has room. Brain holds the owner's daily spend
// before each call: the prompt at the dearest rate that can apply to it must fit in what is left. A
// model's long context rate applies only past its tier, 272,000 prompt tokens for gpt-6.3-astra, so even
// a full Brain prompt of about 40,000 tokens is priced at the base rate. Here the limit is 3 dollars: more
// than the dearest Brain prompt at the base rate, less than one at the long context rate. OpenCode talks
// to a loopback stand in for gpt-6.3-astra through Connect; Brain's observer and reflector are the same
// stand in, scripted. As in Mastra's observational memory, the reflector reads the notes only once they
// pass 40,000 tokens, in batches bounded by tokens and not by a count, and each call is shown up to
// 40,000 tokens of notes. The reflector answers no notes, which Brain logs and passes over. A restart
// does not read the same notes again. When the spend left cannot cover the next call, Brain holds, says so
// once in the log and in its problem, and goes on as soon as the owner raises the spend. A plan's calls are
// not money spent: on an OpenCode Go key, a stand in for opencode.ai that Connect reaches through a loopback
// proxy ending TLS with a scratch CA, Brain keeps calling past the daily spend, and only a key holds again.
// The proxy sends every other host on unchanged, so nothing else in Connect or its harnesses changes.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createSecureServer } from "node:https";
import { connect } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startFixtures } from "../lib/fixtures.mjs";
import { fail, freePort } from "../lib/scratch.mjs";
import { attach, connectModelAndNotes } from "../lib/setup.mjs";

export const title = "Brain learns from quiet sessions within its daily spend";
export const needs = ["opencode"];

const model = "gpt-6.3-astra";
const cents = 300;
const quietMs = 10 * 60_000;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const words = (content) => Array.isArray(content) ? content.map((part) => part.text ?? "").join(" ") : content ?? "";
const colours = ["red", "blue", "green", "amber", "violet", "silver"];
const animals = ["otter", "heron", "badger", "falcon"];
const cards = colours.flatMap((colour, at) => animals.map((animal, index) => `The ${colour} ${animal} card lives in drawer ${at * animals.length + index + 1}.`));
const firstAsk = `Our card drawers are final. ${cards.join(" ")} Reply with the single word ok`;
const secondAsk = "We release from the main branch every Tuesday. Reply with the single word ok";
const thirdAsk = "The blue team owns the billing service. Reply with the single word ok";
const fourthAsk = "The design files live in the studio folder. Reply with the single word ok";
const fifthAsk = "The support rota changes every Monday. Reply with the single word ok";
// About 42,000 tokens of notes as Brain costs them for the reflector: past Mastra's 40,000, and far past 48 notes.
const ledger = Array.from({ length: 1_500 }, (_, index) => `The ledger entry ${index + 1} sits on shelf ${index + 1}.`);
const ledgerAsk = `Our ledger shelves are final. ${ledger.join(" ")} Reply with the single word ok`;
const shiftAsk = "The night shift starts at ten. Reply with the single word ok";
const reflectChars = 160_000;
const texts = (value) => typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(texts) : [];
const planModel = "glm-5.3";
const goEndpoint = "https://opencode.ai/zen/go/v1";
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
const brainCents = (ctx, billing) => readDb(ctx, "SELECT coalesce(sum(coalesce(attempt.cost_usd, attempt.estimated_cost_usd, 0)), 0) * 100 AS cents, count(*) AS calls FROM invocation_attempts attempt JOIN invocations USING (invocation_id) WHERE invocations.attachment_id = 'grant:connect-memory' AND attempt.billing = ?", billing)[0];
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

/** OpenCode Go's stand in on opencode.ai, reached through a proxy that ends opencode.ai:443 at the stand in and passes every other host through. Each answer reports 20,000 prompt tokens, so each call is priced past a 1 cent spend. */
const startGo = async (folder, state) => {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const openssl = (...args) => execFileSync("/usr/bin/openssl", args, { cwd: folder, stdio: "ignore" });
  writeFileSync(join(folder, "ca.cnf"), "[req]\ndistinguished_name=dn\nx509_extensions=ca\n[dn]\n[ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\n");
  writeFileSync(join(folder, "leaf.cnf"), "subjectAltName=DNS:opencode.ai\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n");
  openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "2", "-subj", "/CN=UAL stand in CA", "-config", "ca.cnf");
  openssl("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "leaf.key", "-out", "leaf.csr", "-subj", "/CN=opencode.ai");
  openssl("x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "leaf.pem", "-days", "2", "-extfile", "leaf.cnf");
  const reply = brain(state.go);
  const go = createSecureServer({ key: readFileSync(join(folder, "leaf.key")), cert: readFileSync(join(folder, "leaf.pem")) }, (request, response) => {
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", () => {
      const path = request.url.split("?")[0];
      if (request.method === "GET" && path === "/zen/go/v1/models") { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ object: "list", data: [{ id: planModel, object: "model" }] })); return; }
      if (request.method !== "POST" || path !== "/zen/go/v1/chat/completions") { response.writeHead(404, { "content-type": "application/json" }); response.end("{\"error\":{\"message\":\"not found\"}}"); return; }
      const sent = JSON.parse(raw || "{}");
      state.go.calls.push(sent);
      const text = reply(sent) ?? "ok", usage = { prompt_tokens: 20_000, completion_tokens: 40, total_tokens: 20_040 };
      if (!sent.stream) { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ id: "go-ual", object: "chat.completion", created: 0, model: planModel, choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage })); return; }
      const chunk = (body) => `data: ${JSON.stringify({ id: "go-ual", object: "chat.completion.chunk", created: 0, model: planModel, ...body })}\n\n`;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(chunk({ choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] }) + chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + chunk({ choices: [], usage }) + "data: [DONE]\n\n");
    });
  });
  const open = new Set();
  const proxy = createServer((request, response) => { response.writeHead(403); response.end(); });
  proxy.on("connection", (socket) => { open.add(socket); socket.on("close", () => open.delete(socket)); });
  proxy.on("connect", (request, socket, head) => {
    if (request.url !== "opencode.ai:443") {
      state.go.passed.add(request.url);
      const [host, port] = request.url.split(":");
      const onward = connect(Number(port), host, () => { socket.write("HTTP/1.1 200 Connection Established\r\n\r\n"); onward.write(head); onward.pipe(socket); socket.pipe(onward); });
      open.add(onward);
      onward.on("close", () => open.delete(onward));
      onward.on("error", () => socket.destroy());
      socket.on("error", () => onward.destroy());
      return;
    }
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length > 0) socket.unshift(head);
    go.emit("connection", socket);
  });
  const port = await freePort();
  await new Promise((resolve) => proxy.listen(port, "127.0.0.1", resolve));
  return { ca: join(folder, "ca.pem"), proxy: `http://127.0.0.1:${port}`, stop: () => new Promise((done) => { for (const socket of open) socket.destroy(); proxy.close(() => done()); }) };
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
    see: "Brain learns all 24 card places, then the release day, each with a fresh learned time, with the topics already in use shown to the observer. No turn is left waiting. Brain spent under its limit.",
    run: async (ctx, state) => {
      const all = () => cards.every((card) => learned(ctx).some((item) => card.startsWith(item.text))) && learned(ctx).some((item) => item.text.includes("main branch every Tuesday"));
      await until(() => all() && queued(ctx).turns === 0, Math.max(0, state.askedAt + quietMs - Date.now()) + 6 * 60_000);
      const items = ctx.save("brain-items.json", JSON.stringify(learned(ctx), null, 2));
      const order = ctx.save("brain-calls.json", JSON.stringify(state.order, null, 2));
      const prompts = ctx.save("brain-prompts.json", JSON.stringify(state.fixtures.model.calls.map((sent) => [words(sent.messages?.[0]?.content).slice(0, 40), words(sent.messages?.at(-1)?.content)]).filter(([system]) => /^(Keep only|Identify)/.test(system)), null, 2));
      const { view, path } = await brainRead(ctx, "brain-after");
      const waiting = ctx.save("queued-after.json", JSON.stringify(queued(ctx), null, 2));
      if (!all()) fail(`Brain did not learn the quiet sessions. It spent ${view.spend?.spentTodayCents?.toFixed(3)} of ${cents} cents today and shows ${view.learning?.problem ?? "no problem"}.`, path, items, order, waiting);
      if (queued(ctx).turns !== 0) fail("Turns are still waiting for Brain.", waiting, path);
      const stamps = learned(ctx).map((item) => Date.parse(item.learned_at));
      if (stamps.some((at) => !(at >= state.askedAt))) fail("A note has no learned time after the asks.", items);
      const release = state.fixtures.model.calls.map((sent) => words(sent.messages?.at(-1)?.content)).find((prompt) => prompt.endsWith("Write the new notes.") && prompt.includes("main branch every Tuesday"));
      if (!/## Topics in use\n\n\{Team facts\}\n\n## Conversation/.test(release ?? "")) fail("Brain's observer was not shown the topics in use.", prompts);
      if (!(view.spend?.spentTodayCents < cents) || view.learning?.problem) fail("Brain went past its limit or shows a problem.", path);
      state.smallLog = { notes: learned(ctx).length, reflects: reflects(state) };
      return [items, order, prompts, path, waiting];
    },
  },
  {
    user: `In the work folder, types an OpenCode ask that lists ${ledger.length} ledger shelves, then one that says when the night shift starts, leaves both quiet for ten minutes, then types one more short ask.`,
    see: "Brain made no reflect call while its notes were under 40,000 tokens. Once the ledger is learned the reflector reads one batch of far more than 48 notes, no prompt past 160,000 characters. Its answer has no notes in it: Connect logs that and goes on, and the night shift is still learned. The last ask carries more than the old 8,192 characters of notes, and no more than 160,000.",
    run: async (ctx, state) => {
      const first = await ask(ctx, "ask-ledger", ledgerAsk);
      const second = await ask(ctx, "ask-shift", shiftAsk);
      const askedAt = Date.now();
      const all = () => learned(ctx).some((item) => item.text.includes(`ledger entry ${ledger.length} sits`)) && learned(ctx).some((item) => item.text.includes("night shift starts at ten"));
      await until(() => all() && queued(ctx).turns === 0, Math.max(0, askedAt + quietMs - Date.now()) + 6 * 60_000);
      const callsBefore = state.fixtures.model.calls.length;
      const last = await ctx.check("ask-after-ledger", `opencode run -m enclavis-connect/${model} "Reply with the single word ok"`, [/^ok\s*$/m], { timeoutMs: 300_000 });
      const order = ctx.save("ledger-calls.json", JSON.stringify(state.order, null, 2));
      const log = readFileSync(join(ctx.dir, "daemon.log"), "utf8").split("\n").filter((line) => line.includes("memory_"));
      const logged = ctx.save("ledger-log.txt", log.join("\n"));
      const batches = state.fixtures.model.calls.filter((sent) => words(sent.messages?.[0]?.content).startsWith("Identify semantic repeats")).map((sent) => words(sent.messages?.at(-1)?.content))
        .map((prompt) => ({ notes: prompt.split("\n").filter((line) => /^#\d+ /.test(line)).length, chars: prompt.length }));
      const blocks = state.fixtures.model.calls.slice(callsBefore).flatMap(texts).filter((text) => text.startsWith("<memory note="));
      const sized = ctx.save("ledger-sizes.json", JSON.stringify({ smallLog: state.smallLog, notes: learned(ctx).length, reflectBatches: batches, injectedChars: blocks.map((block) => block.length) }, null, 2));
      if (!all()) fail("Brain did not learn the ledger and the night shift.", order, logged, sized);
      // Every problem is listed at once, so one run against the old count rules shows each.
      const problems = [];
      if (state.smallLog.reflects !== 0) problems.push(`Brain made ${state.smallLog.reflects} reflect calls on ${state.smallLog.notes} notes, under 40,000 tokens.`);
      if (!batches.some((batch) => batch.notes > 48)) problems.push(`No reflect batch held more than 48 notes: ${batches.map((batch) => batch.notes).join(", ") || "none"}.`);
      if (batches.some((batch) => batch.chars > reflectChars)) problems.push(`A reflect prompt was longer than ${reflectChars} characters.`);
      const ledgerAt = state.order.indexOf(`observe:${ledger.length}`), reflected = state.order.indexOf("reflect", ledgerAt), shiftAt = state.order.lastIndexOf("observe:1");
      if (!(ledgerAt >= 0 && reflected > ledgerAt && shiftAt > reflected)) problems.push("Brain did not read the night shift session after the reflector failed.");
      if (!log.some((line) => line.includes('"doing":"reflect"') && line.includes('"kind":"unreadable_notes"'))) problems.push("Connect did not log the reflector's answer as unreadable.");
      if (!blocks.length || blocks.some((block) => block.length <= 8_192 || block.length > reflectChars)) problems.push(`The last ask carried ${blocks.map((block) => block.length).join(", ") || "no"} characters of notes, not more than 8192 and at most ${reflectChars}.`);
      if (problems.length) fail(problems.join(" "), order, logged, sized, last.path);
      return [first.path, second.path, last.path, order, logged, sized];
    },
  },
  {
    user: "The owner waits for Brain to read the last ask, restarts Connect and leaves it for three minutes.",
    see: "Brain does not read the same notes again: the stand in gets no new reflect call.",
    run: async (ctx, state) => {
      // Every reflection is kept, and the last ask's session read, before the restart, so the restart cannot cut one short.
      let before = -1;
      const settled = () => { const now = reflects(state), ok = now > 0 && now === before && queued(ctx).turns === 0 && readDb(ctx, "SELECT count(*) AS n FROM memory_reflected")[0].n === now; before = now; return ok; };
      if (!await until(settled, quietMs + 4 * 60_000)) fail("Brain's reflect calls and kept reflections did not settle before the restart.", ctx.save("before-restart.json", JSON.stringify(state.order, null, 2)));
      state.reflected = reflects(state);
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
    user: "The owner raises Brain's daily spend to three dollars.",
    see: "Within minutes Brain reads the held session and learns who owns billing. The problem clears. The notes changed, so the reflector reads the batches that changed, each once, the newest with billing in it. The hold was logged once in all.",
    run: async (ctx, state) => {
      const spend = await ctx.check("raise-spend", `enclavis-connect control memory.change commit '{"op":"spend","cents":${cents}}' --confirm`);
      const billing = () => learned(ctx).some((item) => item.text.includes("blue team owns the billing service"));
      const fresh = () => state.fixtures.model.calls.filter((sent) => words(sent.messages?.[0]?.content).startsWith("Identify semantic repeats")).slice(state.reflected).map((sent) => words(sent.messages?.at(-1)?.content));
      await until(() => billing() && fresh().some((prompt) => prompt.includes("blue team owns the billing service")), 4 * 60_000);
      const { view, path } = await brainRead(ctx, "brain-resumed");
      const order = ctx.save("resumed-calls.json", JSON.stringify(state.order, null, 2));
      const logged = ctx.save("hold-log-after.txt", holdLines(ctx).join("\n"));
      if (!billing()) fail("Brain did not learn the held session after the spend was raised.", path, order);
      if (view.learning?.problem) fail(`The problem did not clear: ${view.learning.problem}`, path);
      if (new Set(fresh()).size !== fresh().length) fail("The reflector read the same batch twice.", order);
      if (!fresh().some((prompt) => prompt.includes("blue team owns the billing service"))) fail("No new reflect call read the changed notes.", order);
      if (holdLines(ctx).length !== 1) fail("Connect logged the hold again.", logged);
      return [spend.path, path, order, logged];
    },
  },
  {
    user: `The owner adds an OpenCode Go key, a plan bought by the month, picks its ${planModel} for Brain, lowers Brain's daily spend to 1 cent, types a fourth OpenCode ask that says where the design files live, and leaves it quiet.`,
    see: "Brain learns it through the plan. Each plan call is priced past the 1 cent spend, and Brain keeps calling: the reflector reads the changed notes too. No hold problem shows, no new hold line is logged, today's spend counts no plan call, and the key stand in gets no Brain call.",
    run: async (ctx, state) => {
      state.go = { order: [], calls: [], passed: new Set() };
      const go = await startGo(join(ctx.dir, "go-stand-in"), state);
      ctx.onStop(go.stop);
      // Only Connect reaches the stand in through the proxy; the asks OpenCode runs keep their own network.
      Object.assign(ctx.env, { HTTPS_PROXY: go.proxy, NODE_EXTRA_CA_CERTS: go.ca });
      await ctx.stopConnect({ graceful: true });
      await ctx.start();
      delete ctx.env.HTTPS_PROXY; delete ctx.env.NODE_EXTRA_CA_CERTS;
      const added = await ctx.change("add-go", "connections.add", { kind: "add_model", provider: "openai-compatible", endpoint: goEndpoint, label: "OpenCode Go", credential: { kind: "api_key", value: "sk-ual-go-plan-key" } });
      if (added.result.status !== "applied") fail(`Adding the OpenCode Go key was not applied: ${added.result.reason ?? added.result.status}.`, ...added.paths);
      const picked = await ctx.check("pick-plan-model", `enclavis-connect control memory.change commit '{"op":"model","observer":"${planModel}","reflector":"${planModel}"}' --confirm`, "MemoryChangedV1");
      const spend = await ctx.check("plan-spend", `enclavis-connect control memory.change commit '{"op":"spend","cents":1}' --confirm`);
      state.keyCalls = state.order.length;
      const asked = await ask(ctx, "ask-design", fourthAsk);
      const design = () => learned(ctx).some((item) => item.text.includes("design files live in the studio folder"));
      await until(() => design() && state.go.order.includes("reflect"), quietMs + 6 * 60_000);
      const { view, path } = await brainRead(ctx, "brain-on-plan");
      const order = ctx.save("plan-calls.json", JSON.stringify({ plan: state.go.order, key: state.order.slice(state.keyCalls), passedOn: [...state.go.passed] }, null, 2));
      const priced = ctx.save("plan-priced.json", JSON.stringify({ plan: brainCents(ctx, "plan"), key: brainCents(ctx, "pay_per_token"), limitCents: 1 }, null, 2));
      const logged = ctx.save("hold-log-plan.txt", holdLines(ctx).join("\n"));
      if (!design()) fail(`Brain did not learn through the plan. It shows ${view.learning?.problem ?? "no problem"}.`, path, order, priced);
      const observed = state.go.order.findIndex((step) => step.startsWith("observe:")), reflected = state.go.order.indexOf("reflect");
      if (!(observed >= 0 && reflected > observed)) fail("Brain did not keep calling the plan after its first priced call.", order);
      const plan = brainCents(ctx, "plan");
      if (!(plan.calls >= 2 && plan.cents > 1)) fail("The plan calls were not priced past the 1 cent spend.", priced);
      if (view.learning?.problem) fail(`A problem shows on the plan: ${view.learning.problem}`, path);
      if (!(view.spend?.spentTodayCents < 1) || Math.abs(view.spend.spentTodayCents - brainCents(ctx, "pay_per_token").cents) > 1e-6) fail("Today's spend counts plan calls.", path, priced);
      if (holdLines(ctx).length !== 1) fail("Connect logged a hold on the plan.", logged);
      if (state.order.length !== state.keyCalls) fail("The key stand in got a Brain call while Brain was on the plan.", order);
      return [...added.paths, picked.path, spend.path, asked.path, path, order, priced, logged];
    },
  },
  {
    user: `Positive control: the owner picks ${model}, paid per token on the loopback key, for Brain again, keeps the 1 cent spend, types a fifth ask that says when the support rota changes, and leaves it quiet.`,
    see: "Brain holds the session. memory.read shows the hold problem, Connect logs one new hold line, the session stays queued, and neither stand in gets a Brain call.",
    run: async (ctx, state) => {
      const picked = await ctx.check("pick-key-model", `enclavis-connect control memory.change commit '{"op":"model","observer":"${model}","reflector":"${model}"}' --confirm`, "MemoryChangedV1");
      const planCalls = state.go.order.length, keyCalls = state.order.length;
      const asked = await ask(ctx, "ask-rota", fifthAsk);
      await until(() => holdLines(ctx).length > 1, quietMs + 4 * 60_000);
      const lines = holdLines(ctx);
      const logged = ctx.save("hold-log-key.txt", lines.join("\n"));
      const { view, path } = await brainRead(ctx, "brain-key-held");
      const waiting = ctx.save("queued-key-held.json", JSON.stringify(queued(ctx), null, 2));
      if (view.learning?.problem !== heldProblem) fail(`memory.read shows ${JSON.stringify(view.learning?.problem)}, not the hold.`, path, logged);
      if (lines.length !== 2) fail(`Connect logged ${lines.length - 1} new hold lines, not 1.`, logged);
      if (queued(ctx).sessions !== 1) fail("The held session is not queued.", waiting);
      if (state.go.order.length !== planCalls || state.order.length !== keyCalls) fail("A Brain call went out during the hold.", ctx.save("key-held-calls.json", JSON.stringify({ plan: state.go.order, key: state.order }, null, 2)));
      return [picked.path, asked.path, logged, path, waiting];
    },
  },
];
