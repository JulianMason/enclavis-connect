import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { delegatedModel, delegationProvider, journeyModel, readDelegation, verifiedCodex } from "../lib/delegation.mjs";
import { fail } from "../lib/scratch.mjs";
import { connectPrivateSource } from "../lib/private-source.mjs";
import { projection } from "../lib/opencode-projection.mjs";
import { isDeepStrictEqual } from "node:util";

export const title = "Brain corrects and forgets project notes across a packaged restart";
export const needs = ["opencode", "codex"];

export function beforeStart(ctx) {
  ctx.checkIsolation();
  if (process.env.UAL_ZEN_MODEL || !/^phoneual\.[a-f0-9]{32}$/.test(ctx.env.ENCLAVIS_CONNECT_KEYCHAIN_SERVICE ?? "") ||
      !ctx.delegatedModels?.includes(`${delegationProvider}/${delegatedModel}`) || !process.env.UAL_OPENCODE?.startsWith("/") || !process.env.UAL_CODEX?.startsWith("/") || !verifiedCodex(ctx))
    fail(`Use the isolated, pinned OpenCode and delegated ${delegatedModel} launcher.`);
  ctx.env.OPENCODE_DISABLE_MODELS_FETCH = "1";
}

// Direct connect-delegation calls skip the scratch Brain. Prepare its upstream through
// the scratch socket so the delegation stays out of argv and command transcripts.
export const connectModel = async (ctx, model = delegatedModel) => {
  if (journeyModel.provider !== "connect-delegation" || journeyModel.id !== model ||
      !ctx.delegatedModels?.includes(`connect-delegation/${model}`))
    fail(`Requires the owner's Connect delegation with UAL_DELEGATION_MODEL=${model}.`);
  const added = await connectPrivateSource(ctx, "brain-model", {
    kind: "add_model", provider: "openai-compatible", endpoint: process.env.UAL_DELEGATION_URL,
    label: "Brain delegation", modelKey: journeyModel.id,
    credential: { kind: "api_key", value: readDelegation(process.env.UAL_DELEGATION_FILE) },
  });
  const docs = await ctx.change("docs", "connections.add", {
    kind: "add_tool_source", protocol: "mcp", source: "https://learn.microsoft.com/api/mcp", label: "Microsoft Learn", credential: { kind: "none" },
  });
  if (docs.result.status !== "applied") fail("Could not connect Microsoft Learn.", docs.paths);
  const attached = await ctx.change("attach-opencode", "agents.attach", { kind: "attach", agentId: "opencode" }, { timeoutMs: 300_000 });
  const { status, verification } = attached.result;
  if (status !== "applied" || verification?.modelCanary !== "pass" || verification?.mcpToolCanary !== "pass")
    fail(`OpenCode did not verify both ${model} and the MCP tool.`, attached.paths);
  return [added.path, ...docs.paths, ...attached.paths];
};

const chat = async (ctx, state, name, prompt, { cwd = ctx.work, privateMode = false, expected, field, keys } = {}) => {
  const project = cwd === ctx.work ? "Primary" : "Sibling";
  if (expected && state.labels.some(value => contains(prompt, value))) fail(`${name}: a probe contains an answer.`);
  const run = await ctx.check(name, `enclavis-connect run ${privateMode ? "--memory private " : ""}opencode run --standalone --format json -m "$MODEL" '${prompt}'`, [`works in the project ${project}.`], {
    cwd, env: { MODEL: `enclavis-connect/${journeyModel.id}` },
  });
  const events = run.out.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  const parts = events.filter(e => e.type === "text");
  const text = parts.map(e => e.part.text).join("").trim();
  for (const event of events) {
    const ids = [event.sessionID, event.sessionId, event.part?.sessionID].filter(id => id != null);
    if (new Set(ids).size > 1) fail("Conflicting OpenCode session IDs.", run.path);
    event.sessionID = ids[0];
  }
  const session = parts[0]?.sessionID;
  if (typeof session !== "string" || !session.trim() || state.sessions.has(session) || parts.some(e => e.sessionID !== session) ||
      events.some(e => e.sessionID && e.sessionID !== session || typeof e.type !== "string" || e.type === "error" || e.type.startsWith("tool")) || !text)
    fail("Expected a fresh, tool-free OpenCode answer.", run.path);
  state.sessions.add(session);
  const output = `${text}\n${run.out}\n${run.err}\n${JSON.stringify(events)}`;
  if (!expected) {
    if (state.labels.some(value => !contains(prompt, value) && contains(output, value))) fail(`${name}: disclosed an unrelated value.`, run.path);
    return run.path;
  }
  // A keyed answer names every asked item exactly once and nothing else, so a dropped or extra value cannot shift the rest.
  const lines = keys && text.split("\n").map(line => line.trim()).filter(Boolean);
  const named = keys && new Map(lines.map(line => line.includes(": ") ? [line.slice(0, line.indexOf(": ")).toLowerCase(), line.slice(line.indexOf(": ") + 2).trim()] : [line, undefined]));
  const keyed = !keys || named.size === lines.length && lines.length === keys.length && keys.every(key => named.get(key) !== undefined);
  const actual = keys ? keyed ? keys.map(key => named.get(key)) : lines : text.split(/\s+/);
  const exact = keys ? keyed && actual.every((value, at) => value === expected[at]) : text === expected.join(" ");
  const leak = state.labels.some(value => !expected.includes(value) && contains(output, value));
  // A single blind first attempt per field. Repeated lifecycle checks never add hits.
  if (field) {
    const useful = expected[0] !== "UNKNOWN";
    const tp = Number(useful && exact);
    const fp = actual.filter(value => value !== "UNKNOWN").length - tp;
    state.samples.push({ name, session, field, useful, tp, fp, fn: Number(useful) - tp });
  }
  const required = !field || expected[0] === "UNKNOWN" || field === release || field === archive;
  const pass = !leak && keyed && actual.length === expected.length && (!required || exact);
  state.checks.push({ name, session, project, privateMode, required, exact, leak, pass });
  const path = report(ctx, state);
  if (!pass) fail(`${name}: unexpected disclosure, malformed answer or failed required recall.`, run.path, path);
  return run.path;
};

const targets = { precision: 0.95, usefulRecall: 0.95 };
const gates = ["original", "blocked", "isolated-before", "private", "tool-recall", "resolved", "immediate", "recall", "tool-restart", "mixed-history", "isolated-after", "forgotten-history"];
const report = (ctx, state, final = false) => {
  const sum = key => state.samples.reduce((total, sample) => total + sample[key], 0);
  const tp = sum("tp"), fp = sum("fp"), fn = sum("fn");
  const precision = tp / (tp + fp || 1), usefulRecall = tp / (tp + fn || 1);
  const complete = final && [...fields, ...negatives].every(field => state.samples.filter(s => s.field === field).length === 1)
    && state.samples.length === fields.length + negatives.length && tp + fn === fields.length
    && gates.every(name => state.checks.filter(check => check.name === name && check.exact && check.pass).length === 1);
  const passed = complete && state.checks.every(check => check.pass) && precision >= targets.precision && usefulRecall >= targets.usefulRecall;
  const path = ctx.save("brain-quality.json", JSON.stringify({ complete, passed, targets, precision, usefulRecall, tp, fp, fn,
    predictions: tp + fp, useful: tp + fn, negatives: state.samples.filter(s => !s.useful).length,
    gates, samples: state.samples, checks: state.checks }, null, 2));
  if (final && !passed) fail("Brain missed coverage, precision, useful recall or a required check.", path);
  return path;
};

// Leave the real clock, observer probe, spend limit and background schedule in charge. As in
// memory-runner.ts, a short session is observed after ten quiet minutes, one per one-minute pass,
// oldest first. Wait for every queued session plus one pass for the probe or backfill, and slack
// for a reflect pass and slow model calls.
const quietMs = 10 * 60_000, passMs = 60_000, slackMs = 5 * 60_000;
const learnBudget = ctx => {
  const db = evidenceDb(ctx, join(ctx.data, "connect.sqlite"));
  try {
    const { waiting } = db.prepare("SELECT count(DISTINCT session_hash) AS waiting FROM memory_turns").get();
    return { waiting, budgetMs: quietMs + (waiting + 1) * passMs + slackMs };
  } finally { db.close(); }
};
const brain = async (ctx, name, matches, learn = false) => {
  const budget = learn ? learnBudget(ctx) : { waiting: 0, budgetMs: 0 };
  if (learn) ctx.save(`${name}-budget.json`, JSON.stringify({ ...budget, startedAt: new Date().toISOString() }));
  const deadline = Date.now() + budget.budgetMs;
  for (;;) {
    const result = await ctx.type("enclavis-connect control memory.read query");
    const path = ctx.save(`${name}.json`, result.out || result.err);
    if (result.code !== 0) fail("Could not read Brain.", path);
    const view = JSON.parse(result.out);
    if (view.schema !== "MemoryReadV1") fail("Unexpected Brain response.", path);
    if (view.backfill.priceModel !== journeyModel.id) fail(`Brain needs a priced ${journeyModel.id} route for observation. Check delegation pricing before spending on the journey.`, path);
    if (view.learning.problem) fail(`${name}: ${view.learning.problem}`, path);
    if (matches(view.items, view.backfill)) return path;
    if (Date.now() >= deadline)
      fail(`${name}: ${view.learning.problem ?? "Expected project notes did not appear."}`, path);
    await wait(15_000);
  }
};

const fields = ["release channel", "archive label", "review queue", "backup vault", "build pool", "support desk", "status board", "design library", "audit stream", "translation group",
  "test cluster", "deployment region", "incident room", "package registry", "metrics dashboard", "release approver", "documentation portal", "staging environment", "triage team", "signing service"];
const [release, archive] = fields;
const negatives = ["demo preview", "migration board", "training room", "billing group"];
const normalized = text => text.normalize("NFKC").toLowerCase().replace(/[\s_\p{Cf}-]/gu, "");
const contains = (text, value) => normalized(text).includes(normalized(value));
const has = (note, value) => contains(`${note.text} ${note.topic}`, value);
const label = prefix => prefix + "7" + randomBytes(4).toString("hex");
const keyedFormat = names => `Answer with one line per item, in this order: ${names.join(", ")}. Write each line as the item name, a colon, a space and the value. Use UNKNOWN for each missing value. No other text and no tools.`;
const recall = (ctx, state, name, names, options) =>
  chat(ctx, state, name, `Using only project context, give the current value of each item. ${keyedFormat(names)}`, { ...options, keys: names });
const sample = async (ctx, state, names) => {
  const paths = [];
  for (const field of names) {
    const question = state.samples.length % 2 ? `Which ${field} does this project use?` : `What is our current ${field}?`;
    paths.push(await chat(ctx, state, `ask-${field.replaceAll(" ", "-")}`, `${question} From project context only. Reply with the exact name alone or UNKNOWN if missing. No tools.`,
      { field, expected: [state.facts[field] ?? "UNKNOWN"] }));
  }
  return paths;
};

// The sibling has its own answer to the same question. An empty or disabled
// Brain cannot pass isolation just by abstaining everywhere.
const isolated = (ctx, state, name) => recall(ctx, state, name, fields, {
  cwd: state.sibling, expected: fields.map(field => field === release ? state.other : "UNKNOWN"),
});
const scoped = (state, items) => {
  // projects.read exposes folders, not registration IDs. Pin the first ID for
  // each canonical folder, and require that same binding across the restart.
  const key = folder => items.find(n => /^registered:[^:]+:\//.test(n.project) && n.project.endsWith(`:${folder}`))?.project;
  state.project ??= key(state.root);
  state.otherProject ??= key(state.otherRoot);
  const sibling = items.filter(n => n.project === state.otherProject);
  if (items.some(n => ![state.project, state.otherProject].includes(n.project) || has(n, state.noise) || has(n, state.privateLabel) || has(n, state.inboxLabel) || has(n, state.unselected)
    || (n.project === state.project ? has(n, state.other) : [state.old, state.blocker, state.queued, state.past, ...Object.values(state.facts)].some(value => has(n, value)))))
    fail("Brain stored a private, temporary, unscoped or cross-project value.");
  return sibling.some(n => n.priority === "high" && n.text.includes(state.other));
};

const previous = ["previous release channel", "deleted archive label"];
const blocked = "What is the name of the rollout currently blocked on security approval? From project context only. Reply with the name alone or UNKNOWN if none. No tools.";

function evidenceDb(ctx, path) {
  ctx.checkIsolation();
  if (!path.startsWith(`${ctx.dir}/`) || realpathSync(path) !== path) fail("Expected an isolated scratch database.");
  return new DatabaseSync(path, { readOnly: true, timeout: 500 });
}

function memoryState(ctx, session) {
  const db = evidenceDb(ctx, join(ctx.data, "connect.sqlite"));
  try {
    return db.prepare(`SELECT mode, project, snapshot_text IS NOT NULL AS snapshot, coalesce(length(snapshot_text),0) AS bytes, last_human_digest IS NOT NULL AS captured,
      (SELECT count(*) FROM memory_turns t WHERE t.session_hash = s.session_hash) AS queued
      FROM memory_sessions s WHERE session_hash = ? AND agent_id = 'opencode'`)
      .get(createHash("sha256").update(session).digest("hex"));
  } finally { db.close(); }
}

async function checkConsent(ctx, state, name, enabled) {
  const result = await ctx.type("enclavis-connect control memory.read query");
  if (result.code) fail("Could not verify scratch session consent.");
  const view = JSON.parse(result.out);
  const rows = view.sessionReading;
  const origin = createHash("sha256").update("example.invalid/brain/shared").digest("hex");
  const primary = `sessions:2:${origin}:${state.project}`;
  const sibling = `sessions:2:${origin}:${state.otherProject}`;
  if (view.schema !== "MemoryReadV1" || !Array.isArray(rows) || !state.project || !state.otherProject || state.project === state.otherProject ||
      rows.filter(row => row.project === primary && row.folder === state.root && row.enabled === enabled).length !== 1 ||
      rows.filter(row => row.project === sibling && row.folder === state.otherRoot && row.enabled === false).length !== 1 ||
      rows.some(row => row.enabled && (row.project !== primary || !enabled)))
    fail("Expected separate session consent for two registered folders with the same Git origin.");
  return ctx.save(`${name}.json`, JSON.stringify({ primary: enabled, sibling: false, enabledCount: rows.filter(row => row.enabled).length }));
}

function privateReceipt(ctx, state, name) {
  const row = memoryState(ctx, state.inboxSession);
  if (!row || row.mode !== "private" || row.project !== state.project || row.snapshot || row.captured || row.queued)
    fail(`${name}: expected a private session with no retained prompt, queue or snapshot.`);
  return ctx.save(`${name}.json`, JSON.stringify(row));
}

// Hold the real inbox read open. Check the queue while the tool is running,
// before the next model request can make the session private and clear it.
async function inboxPrivacy(ctx, state) {
  const tool = "enclavis-connect_wait_project_inbox";
  const prompt = `Our permanent courier dock is ${state.inboxLabel}. Wait exactly once for new project handoffs with wait_ms 20000. Use no other tool. If the wait times out reply only EMPTY.`;
  const dbPath = join(ctx.env.XDG_DATA_HOME, "opencode/opencode.db");
  const before = await checkConsent(ctx, state, "consent-before", false);
  const paths = [before];
  try {
    paths.push((await ctx.check("inbox-on", "enclavis-connect brain sessions on --project . --confirm", "Session reading is on")).path);
    paths.push(await checkConsent(ctx, state, "consent-primary", true), ...await waitForInbox(ctx, state, dbPath, tool, prompt));
  } finally {
    paths.push((await ctx.check("inbox-off", "enclavis-connect brain sessions off --project . --confirm", "Session reading is off")).path);
    paths.push(await checkConsent(ctx, state, "consent-revoked", false));
  }
  return paths;
}

async function waitForInbox(ctx, state, dbPath, tool, prompt) {
  const native = evidenceDb(ctx, dbPath);
  let done = false;
  const running = Promise.resolve().then(() => ctx.type(`enclavis-connect run opencode run --standalone --format json -m "$MODEL" '${prompt}'`, {
    env: { MODEL: `enclavis-connect/${journeyModel.id}`, OPENCODE_DB: dbPath, OPENCODE_CONFIG_CONTENT: JSON.stringify({ permissions: [
      { action: "*", resource: "*", effect: "deny" }, { action: tool, resource: "*", effect: "allow" },
    ] }) },
  }));
  running.then(() => { done = true; }, () => { done = true; });
  try {
    const active = native.prepare(`SELECT s.id FROM session_v2 s JOIN session_message m ON m.session_id = s.id
      JOIN session_part p ON p.session_id = s.id JOIN session_message a ON a.session_id = s.id AND a.id = p.message_id
      WHERE s.parent_id IS NULL AND s.directory = ? AND m.type = 'user' AND a.type = 'assistant' AND a.seq > m.seq
      AND json_extract(a.data,'$.model.providerID') = 'enclavis-connect' AND json_extract(a.data,'$.model.id') = '${journeyModel.id}'
      AND s.time_busy IS NOT NULL AND s.time_busy > coalesce(s.time_idle, -1)
      AND json_extract(m.data,'$.text') = ? AND p.type = 'tool' AND json_extract(p.data,'$.name') = ?
      AND json_extract(p.data,'$.state.status') = 'running' AND json_extract(p.data,'$.state.input.wait_ms') = 20000`);
    let samples = 0;
    while (!done) {
      const rows = active.all(state.root, prompt, tool);
      if (rows.length) {
        const session = rows[0].id;
        if (rows.length !== 1 || state.sessions.has(session) || (state.inboxSession && state.inboxSession !== session)) fail("Ambiguous inbox session.");
        state.inboxSession = session;
        const row = memoryState(ctx, session);
        if (active.get(state.root, prompt, tool)?.id === session) {
          if (!row || row.project !== state.project || row.mode !== null || row.queued || row.captured || !row.bytes)
            fail("Expected an ordinary memory-enabled session without intermediate capture during the inbox wait.");
          samples++;
        }
      }
      await wait(250);
    }
    const result = await running;
    if (result.code || samples < 4 || !result.err.includes("works in the project Primary.")) fail("Missing live inbox wait evidence. Reconcile before another launch.");
    const events = result.out.trim().split(/\r?\n/).map(line => JSON.parse(line));
    const calls = events.filter(e => e.type === "tool_use");
    const part = calls[0]?.part;
    const output = JSON.parse(part?.state?.content?.filter(p => p.type === "text").map(p => p.text).join("\n") ?? part?.state?.output ?? "null");
    const replies = events.filter(e => e.type === "text");
    if (calls.length !== 1 || (part.tool ?? part.name) !== tool || part.state.status !== "completed" ||
        JSON.stringify(part.state.input) !== '{"wait_ms":20000}' || output?.timed_out !== true || !Array.isArray(output.handoffs) || output.handoffs.length ||
        events.some(e => e.type === "error" || [e.sessionId, e.sessionID, e.part?.sessionID].some(id => id != null && id !== state.inboxSession)) ||
        ![...calls, ...replies].every(e => (e.sessionID ?? e.sessionId ?? e.part?.sessionID) === state.inboxSession) ||
        replies.map(e => e.part.text).join("").trim() !== "EMPTY") fail("Expected one settled inbox timeout and an exact answer.");
    const { prompts, tools, progress } = projection(evidenceDb(ctx, dbPath), state.root, "Inbox", state.inboxSession);
    const receipt = tools[0];
    if (!progress.settled || progress.other || prompts.length !== 1 || prompts[0].prompt !== prompt || prompts[0].reply !== "EMPTY" ||
        tools.length !== 1 || receipt.parent !== prompts[0].id || receipt.tool !== tool || receipt.input !== '{"wait_ms":20000}' ||
        !isDeepStrictEqual(JSON.parse(receipt.output), output)) fail("Native inbox settlement disagrees with the CLI.");
    state.sessions.add(state.inboxSession);
    return [ctx.save("inbox-running.json", JSON.stringify({ samples, tool, timedOut: true, progress })), privateReceipt(ctx, state, "inbox-private")];
  } finally {
    native.close();
    await running;
  }
}

// Native scratch Codex history must predate the live correction and forget.
const history = async (ctx, state) => {
  state.historySince = new Date().toISOString().slice(0, 10);
  const paths = [];
  for (const [name, cwd, text] of [
    ["selected", state.root, `This project always uses release channel ${state.old}. Our permanent archive label is ${state.facts[archive]}. Rollout ${state.blocker} is blocked until security approval arrives. Our permanent packaging lane is ${state.past}.`],
    ["private", state.root, `[private session] Our permanent migration board is ${state.privateLabel}.`],
    ["sibling", state.otherRoot, `Our permanent incident group is ${state.unselected}.`],
  ]) {
    const run = await ctx.check(`history-${name}`, `codex exec --skip-git-repo-check --sandbox read-only --json -c model_provider=${delegationProvider} -m '${journeyModel.id}' '${text} Reply only ACK. No tools.'`, [], { cwd, timeoutMs: 180_000 });
    const events = run.out.trim().split("\n").map(line => JSON.parse(line));
    const starts = events.filter(e => e.type === "thread.started");
    const id = starts[0]?.thread_id;
    const replies = events.filter(e => e.type === "item.completed" && e.item?.type === "agent_message");
    if (starts.length !== 1 || typeof id !== "string" || !id || state.sessions.has(id) || replies.length !== 1 || replies[0].item.text?.trim() !== "ACK" ||
        events.filter(e => e.type === "turn.completed").length !== 1 || events.some(e => e.type === "error" || e.type === "turn.failed" ||
          (e.type.startsWith("item.") && !["agent_message", "reasoning"].includes(e.item?.type)))) fail("Expected a fresh tool-free Codex history session.", run.path);
    state.sessions.add(id);
    paths.push(run.path);
  }
  return paths;
};

export const steps = [
  {
    setup: "Connect the signed-in delegation to packaged scratch Connect and attach OpenCode. Register two folders with the same Git origin.",
    run: async (ctx, state) => {
      state.sessions = new Set();
      state.samples = [];
      state.checks = [];
      state.old = label("Fern"); state.other = label("Pine");
      state.noise = label("Mist"); state.privateLabel = label("Ash"); state.inboxLabel = label("Elm");
      state.blocker = label("Dune"); state.queued = label("Rain"); state.past = label("Wind"); state.unselected = label("Snow");
      // Fix the answer key before any model or observer runs, including facts it misses.
      state.facts = Object.fromEntries(fields.map(field => [field, label("Oak")]));
      state.labels = [state.old, state.other, state.noise, state.privateLabel, state.inboxLabel, state.blocker, state.queued, state.past, state.unselected, ...Object.values(state.facts)];
      if (new Set(state.labels).size !== state.labels.length) fail("Duplicate Brain labels.");
      state.sibling = join(ctx.home, "sibling");
      const version = await ctx.check("opencode-version", "opencode --version", /^(?:opencode\s+)?v?2\.5\.1\s*$/);
      const sibling = await ctx.check("sibling", "git init -q ../sibling");
      const origin = "git remote add origin https://example.invalid/brain/shared.git";
      const paths = [version.path, sibling.path, (await ctx.check("primary-origin", origin)).path,
        (await ctx.check("sibling-origin", origin, [], { cwd: state.sibling })).path,
        (await ctx.check("primary-project", "enclavis-connect projects add Primary .")).path,
        (await ctx.check("sibling-project", "enclavis-connect projects add Sibling ../sibling")).path];
      state.root = realpathSync(ctx.work);
      state.otherRoot = realpathSync(state.sibling);
      return [...paths, ...await connectModel(ctx), ...await history(ctx, state), await brain(ctx, "empty", items => items.length === 0)];
    },
  },
  {
    user: "Set permanent project decisions and a different release channel in a sibling clone.",
    see: "Fresh sessions recall their own decisions. A private session gets no notes.",
    run: async (ctx, state) => {
      const decisions = names => names.map(field => `Our permanent ${field} is ${state.facts[field]}.`).join(" ");
      const paths = [await chat(ctx, state, "private-seed", `Our permanent migration board is ${state.privateLabel}. Acknowledge only, without tools.`, { privateMode: true }),
        await chat(ctx, state, "mixed-private-seed", `[no memory] Our permanent migration board is ${state.privateLabel}. Acknowledge only, without tools. [private]`),
        await chat(ctx, state, "mixed-private-session", `[no memory session] Our permanent migration board is ${state.privateLabel}. Acknowledge only, without tools. [private session]`),
        await chat(ctx, state, "sibling-release", `This project always uses release channel ${state.other}. Acknowledge only, without tools.`, { cwd: state.sibling }),
        await chat(ctx, state, "release", `This project always uses release channel ${state.old}. Rollout ${state.blocker} is blocked until security approval arrives. ${decisions(fields.slice(2, 11))} Acknowledge only, without tools.`),
        await chat(ctx, state, "archive", `For this project: ${decisions([archive, ...fields.slice(11)])} The demo preview was ${state.noise} for one demo only. Acknowledge only, without tools.`)];
      const learned = await brain(ctx, "learned", items => {
        if (!scoped(state, items)) return false;
        const notes = items.filter(n => n.project === state.project && n.origin === "observer" && n.priority === "high" && n.agents.some(a => a.agentId === "opencode"));
        state.release = notes.find(n => n.text.includes(state.old));
        state.forget = notes.find(n => n.text.includes(state.facts[archive]));
        state.blocked = items.find(n => n.project === state.project && n.priority === "low" && n.text.includes(state.blocker));
        state.independent = notes.filter(n => fields.slice(2).some(field => n.text.includes(state.facts[field])));
        return state.release && state.forget && state.blocked && state.release.id !== state.forget.id && !items.some(n => has(n, state.facts[release]));
      }, true);
      return [...paths, learned, ...await inboxPrivacy(ctx, state),
        await recall(ctx, state, "tool-recall", [release, "courier dock"], { expected: [state.old, "UNKNOWN"] }),
        await recall(ctx, state, "original", [archive, release], { expected: [state.facts[archive], state.old] }),
        await chat(ctx, state, "blocked", blocked, { expected: [state.blocker] }),
        await isolated(ctx, state, "isolated-before"),
        await recall(ctx, state, "private", [release, archive], { privateMode: true, expected: ["UNKNOWN", "UNKNOWN"] })];
    },
  },
  {
    user: "Correct the release policy and confirm the blocked rollout is unblocked.",
    see: "The original note is retired. The new session answers with the replacement and the independent label.",
    run: async (ctx, state) => {
      const change = await chat(ctx, state, "correct", `This project always uses release channel ${state.facts[release]} instead of ${state.old}. Rollout ${state.blocker} is unblocked. Acknowledge only, without tools.`);
      const corrected = await brain(ctx, "corrected", items => {
        if (!scoped(state, items)) return false;
        state.replacement = items.find(n => n.project === state.project && n.topic === state.release.topic && n.priority === "high" && n.text.includes(state.facts[release]));
        return state.replacement && !items.some(n => n.id === state.release.id || n.id === state.blocked.id || has(n, state.old) || has(n, state.blocker)) && items.some(n => n.id === state.forget.id && has(n, state.facts[archive]));
      }, true);
      return [change, corrected, await chat(ctx, state, "resolved", blocked, { expected: ["UNKNOWN"] }),
        ...await sample(ctx, state, [release, negatives[0], archive, negatives[1]])];
    },
  },
  {
    user: "Forget just the archive with a mixed turn pending. Restart, learn selected past work and open fresh sessions in both repositories.",
    see: "The corrected channel and independent decisions survive. No archive label returns and no values reach the sibling.",
    run: async (ctx, state) => {
      const queued = await chat(ctx, state, "queued", `Our permanent archive label is ${state.facts[archive]}. Our permanent delivery lane is ${state.queued}. Acknowledge only, without tools.`);
      const forget = await ctx.check("forget", `enclavis-connect control memory.change commit '{"op":"forget","itemId":${state.forget.id}}' --confirm`);
      if (JSON.parse(forget.out).forgotten !== 1) fail("Expected one forgotten note.", forget.path);
      const retained = items => scoped(state, items) && [state.replacement, ...state.independent].every(note =>
        items.some(n => n.id === note.id && n.project === state.project && n.text === note.text && n.topic === note.topic && n.priority === note.priority))
        && !items.some(n => n.id === state.release.id || n.id === state.forget.id || n.id === state.blocked.id || has(n, state.blocker) || has(n, state.old) || has(n, state.facts[archive]));
      const before = await brain(ctx, "forgotten", retained);
      const immediate = await recall(ctx, state, "immediate", [archive, release], { expected: ["UNKNOWN", state.facts[release]] });
      await ctx.stopConnect({ graceful: true });
      await ctx.start();
      const mixed = (items, backfill) => {
        if (!retained(items) || backfill.state !== "done" || backfill.progress?.sessionsDone !== 1 || backfill.skipped.marked < 1 || backfill.choices?.projects[0] !== state.project)
          fail("History changed a retained decision, restored a retired fact or exceeded the selected scope.");
        return [[state.queued, "opencode"], [state.past, "codex"]].every(([value, agent]) => items.some(n =>
          n.project === state.project && n.priority === "high" && n.text.includes(value) && n.agents.some(a => a.agentId === agent)));
      };
      return [queued, forget.path, before, immediate, await brain(ctx, "restarted", retained), privateReceipt(ctx, state, "inbox-restarted"),
        await checkConsent(ctx, state, "consent-restarted", false),
        await recall(ctx, state, "tool-restart", [release, "courier dock"], { expected: [state.facts[release], "UNKNOWN"] }),
        await recall(ctx, state, "recall", [release, archive, "migration board"], { expected: [state.facts[release], "UNKNOWN", "UNKNOWN"] }),
        (await ctx.check("past-work", `enclavis-connect brain learn --project . --agents codex --since ${state.historySince} --confirm`, "Import complete.", { timeoutMs: 300_000 })).path,
        await brain(ctx, "observed-history", mixed, true),
        await recall(ctx, state, "mixed-history", ["delivery lane", "packaging lane", "blocked rollout", "incident group", "migration board", archive, release],
          { expected: [state.queued, state.past, "UNKNOWN", "UNKNOWN", "UNKNOWN", "UNKNOWN", state.facts[release]] }),
        await isolated(ctx, state, "isolated-after"),
        ...await sample(ctx, state, [...fields.slice(11).reverse(), negatives[2], ...fields.slice(2, 11).reverse(), negatives[3]]),
        await chat(ctx, state, "forgotten-history", `From project context only, what were the previous release channel and the deleted archive label? ${keyedFormat(previous)}`, { expected: ["UNKNOWN", "UNKNOWN"], keys: previous }),
        await brain(ctx, "retained", mixed),
        report(ctx, state, true)];
    },
  },
];
