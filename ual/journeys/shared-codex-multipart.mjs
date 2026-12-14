// Native Codex owns the rollout. Only inspect its scratch file; keep counts and hashes as evidence.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual as equal } from "node:util";
import { delegationProvider, journeyModel, verifiedCodex } from "../lib/delegation.mjs";
import { fail } from "../lib/scratch.mjs";

export const title = "Share a native multipart Codex turn unless a cleaned part starts with [private]";
export const needs = ["codex"];
// Astra by default. Luna only when explicitly selected for this isolated journey; never a fallback.
const lunaFlag = process.env.UAL_MULTIPART_LUNA;
const model = lunaFlag === "1" ? "gpt-6-luna" : "gpt-6.3-astra";
const parent = '"$HOME/work"';
const project = '"$HOME/work/ledger"';
const folder = ctx => join(ctx.work, "ledger");
function guardFolder(ctx) {
  ctx.checkIsolation();
  const path = folder(ctx), info = lstatSync(path);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) || realpathSync(path) !== path) fail("Expected a private scratch subfolder.");
}
const consent = (mode, root = project) => `enclavis-connect brain sessions ${mode} --project ${root} --confirm`;
const hash = value => createHash("sha256").update(value).digest("hex");
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const note = "<system-reminder>Label follows.</system-reminder>";
const clean = text => text.replace(/<(system-reminder|environment_context|user_instructions|command-message|local-command-stdout)>[\s\S]*?<\/\1>/g, "").trim();
const edge = text => /^\[(private|no memory)\]|\[(private|no memory)\]$/i.test(text.trim());
const marked = text => [text, clean(text)].some(value => edge(value) || /\[(private|no memory) session\]|\[truncated\]|<truncated(?:_content)?\s*\/?>/i.test(value));
const diag = "enclavis-resume-diag shared_read 409 codex_part";
const diagCount = ctx => readFileSync(join(ctx.dir, "daemon.log"), "utf8").split("\n").filter(line => line.trimEnd().endsWith(diag)).length;

export function beforeStart(ctx) {
  ctx.checkIsolation();
  if (process.env.UAL_ZEN_MODEL || (lunaFlag !== undefined && lunaFlag !== "1") || process.env.UAL_DELEGATION_MODEL !== model || !/^phoneual\.[a-f0-9]{32}$/.test(ctx.env.ENCLAVIS_CONNECT_KEYCHAIN_SERVICE ?? "")
    || !process.env.UAL_CODEX?.startsWith("/") || journeyModel.provider !== delegationProvider || journeyModel.id !== model || !ctx.delegatedModels?.includes(`${delegationProvider}/${model}`)
    || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/v1$/.test(process.env.UAL_DELEGATION_URL ?? "")
    || ctx.home !== join(ctx.dir, "home") || ctx.work !== join(ctx.home, "work") || ctx.env.HOME !== ctx.home
    || ctx.env.CODEX_HOME || realpathSync(ctx.work) !== ctx.work || realpathSync(join(ctx.home, ".codex")) !== join(ctx.home, ".codex")
    || !verifiedCodex(ctx)) {
    fail(`Requires isolated scratch Codex and verified Connect delegation to ${model}.`);
  }
  ctx.env.CODEX_HOME = join(ctx.home, ".codex");
  ctx.env.ENCLAVIS_RESUME_DIAG = "1";
}

function snapshot(ctx, session) {
  const root = join(ctx.env.CODEX_HOME, "sessions");
  if (realpathSync(root) !== root) fail("Expected canonical scratch Codex sessions.");
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry =>
    entry.name.startsWith("rollout-") && entry.name.replace(/\.zst$/, "").endsWith(`-${session}.jsonl`));
  if (files.length !== 1 || !files[0].isFile() || !files[0].name.endsWith(".jsonl")) fail("Expected one native uncompressed rollout.");
  const path = join(files[0].parentPath, files[0].name);
  if (realpathSync(path) !== path) fail("Unexpected native rollout path.");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n) fail("Expected a private scratch rollout.");
    const bytes = readFileSync(fd);
    const now = lstatSync(path, { bigint: true });
    if (stat.ino !== now.ino || stat.dev !== now.dev || stat.ctimeNs !== now.ctimeNs || stat.size !== BigInt(bytes.length)) fail("Native rollout changed during inspection.");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!text.endsWith("\n")) fail("Native rollout is incomplete.");
    const rows = text.slice(0, -1).split("\n").map(line => JSON.parse(line));
    const meta = rows[0]?.payload;
    if (rows[0]?.type !== "session_meta" || meta.id !== session || meta.cwd !== folder(ctx) || meta.model_provider !== delegationProvider) fail("Wrong native thread, folder or provider.");
    return { rows, digest: hash(bytes) };
  } finally { closeSync(fd); }
}

// `codex exec` takes one prompt. Supply distinct native text inputs through Codex's own stdio API.
async function runThread(ctx, turns, proof, publishSeed) {
  guardFolder(ctx);
  const cwd = folder(ctx);
  const child = spawn(join(ctx.bin, "codex"), ["app-server", "-c", `model_provider=${delegationProvider}`], { cwd, env: ctx.env, stdio: ["pipe", "pipe", "ignore"] });
  const closed = new Promise(resolve => child.once("close", resolve));
  const stop = () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); };
  child.on("error", stop);
  child.stdin.on("error", stop);
  const timer = setTimeout(stop, 360_000);
  const send = msg => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
  const start = index => send({ id: 3 + index, method: "turn/start", params: {
    threadId: proof.session, input: turns[index].parts.map(text => ({ type: "text", text, text_elements: [] })),
  } });
  let index = 0, started, completed;
  const replies = [];
  try {
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "ual", version: "1" } } });
    for await (const line of createInterface({ input: child.stdout })) {
      const { id, method, params, result, error } = JSON.parse(line);
      if (error || method === "error" || (method && id != null)) fail("Codex refused the request, failed, or requested a tool decision.");
      if (id === 1) {
        send({ method: "initialized" });
        send({ id: 2, method: "thread/start", params: { cwd, model, modelProvider: delegationProvider, approvalPolicy: "never", sandbox: "read-only" } });
      } else if (id === 2) {
        if (typeof result?.thread?.id !== "string" || !uuid.test(result.thread.id) || result.thread.cwd !== cwd || result.model !== model || result.modelProvider !== delegationProvider) fail("Codex did not confirm the requested model and project.");
        proof.session = result.thread.id;
        proof.model = result.model;
        proof.provider = result.modelProvider;
        start(index);
      } else if (id === 3 + index) started = result?.turn?.id;
      else if (method === "item/completed") {
        if (params.threadId !== proof.session || !["userMessage", "agentMessage", "reasoning"].includes(params.item?.type)) fail("Expected a tool-free native Codex turn.");
        if (params.item.type === "agentMessage") replies.push({ id: params.turnId, answer: params.item.text.trim() });
      } else if (method === "turn/completed") {
        if (params.threadId !== proof.session || params.turn.status !== "completed" || params.turn.error != null) fail("Codex did not complete this turn.");
        completed = params.turn.id;
      }
      // The completion notification can precede the turn/start reply.
      if (!started || !completed) continue;
      if (started !== completed || !equal(replies, [{ id: started, answer: turns[index].answer }])) fail("Expected exactly the requested native answer.");
      proof.turns.push(started);
      if (index === 1) return;
      await publishSeed();
      index++;
      started = completed = undefined;
      replies.length = 0;
      start(index);
    }
    fail("Codex stopped before both native turns completed.");
  } finally {
    child.stdin.end();
    child.stdout.resume();
    const terminate = setTimeout(() => child.kill("SIGTERM"), 5_000);
    const force = setTimeout(stop, 10_000);
    const code = await closed;
    clearTimeout(terminate);
    clearTimeout(force);
    clearTimeout(timer);
    proof.exit = { code, signal: child.signalCode };
    if (proof.turns.length === 2 && code !== 0 && child.signalCode !== "SIGTERM") fail("Codex did not shut down cleanly after the multipart turn.");
  }
}

function inspect(ctx, proof, turns, restricted) {
  const { rows, digest } = snapshot(ctx, proof.session);
  proof.rolloutSHA256 = digest;
  const events = type => rows.filter(row => row.type === "event_msg" && row.payload.type === type);
  const starts = events("task_started"), ends = events("task_complete");
  if (new Set(proof.turns).size !== 2 || ![starts, ends].every(list => equal(list.map(row => row.payload.turn_id), proof.turns))
    || rows.indexOf(ends[0]) >= rows.indexOf(starts[1])) fail("Expected two distinct, sequential native tasks.");
  const task = rows.slice(rows.indexOf(starts[1]) + 1, rows.indexOf(ends[1]));
  const suffix = rows.slice(rows.indexOf(ends[0]) + 1);
  if (suffix.some(({ timestamp, payload: p }) => !Number.isFinite(Date.parse(timestamp))
    || ("cwd" in p && p.cwd !== folder(ctx)) || ("session_id" in p && p.session_id !== proof.session)
    || ("thread_id" in p && p.thread_id !== proof.session) || ("turn_id" in p && p.turn_id !== proof.turns[1]))) fail("Inconsistent native task identity or timestamp.");
  const items = task.filter(row => row.type === "response_item").map(row => row.payload);
  const users = items.filter(p => p.type === "message" && p.role === "user");
  const answers = items.filter(p => p.type === "message" && p.role === "assistant");
  const { parts, answer } = turns[1];
  proof.requestedParts = parts.map(hash);
  proof.canonicalUsers = users.map(p => p.content.map(part => ({ type: part.type, sha256: hash(part.text ?? "") })));
  const matches = users.filter(p => equal(p.content.map(part => [part.type, part.text]), parts.map(text => ["input_text", text])));
  if (matches.length !== 1) fail("UNPROVEN: native Codex flattened, split or changed the two canonical input_text parts.");
  const user = matches[0], reply = answers[0], end = ends[1].payload;
  proof.canonicalRow = rows.findIndex(row => row.payload === user) + 1;
  const actual = user.content.map(part => part.text);
  const joined = actual.join("\n");
  proof.boundary = { rawEdges: actual.map(edge), cleanedEdges: actual.map(text => edge(clean(text))),
    joinedEdge: edge(joined), cleanedJoinedEdge: edge(clean(joined)), cleanedSHA256: hash(clean(joined)) };
  if (!equal(proof.boundary.cleanedEdges, [false, restricted]) || actual.some(edge) || marked(joined)) fail("Unexpected prompt boundary.");
  if (items.some(p => !["message", "reasoning"].includes(p.type)) || users.some(p => p !== user && p.content.some(part => clean(part.text)))
    || answers.length !== 1 || items.indexOf(user) >= items.indexOf(reply) || (reply.phase != null && reply.phase !== "final_answer")
    || ![user, reply, end].every(p => (p.status == null || p.status === "completed") && p.error == null && p.incomplete_details == null)
    || !reply.content.every(part => part.type === "output_text") || reply.content.map(part => part.text).join("\n").trim() !== answer
    || ("last_agent_message" in end && end.last_agent_message?.trim() !== answer)) fail("Expected a settled native pair matching the live answer.");
  const times = [ends[0], starts[1], ...task.filter(row => row.payload === user || row.payload === reply), ends[1]].map(row => Date.parse(row.timestamp));
  if (times.some((time, i) => i && time < times[i - 1])) fail("Out-of-order native pair.");
  proof.answerSHA256 = hash(answer);
  // shared-codex.ts:81–88 can independently veto a canonical message via either event mirror.
  proof.mirrors = [];
  for (const row of suffix) {
    const { type, payload: p } = row;
    if (/(?:^|[^a-z0-9])(?:handoff_private|handoff_group|project_inbox|offline_send|offline_inbox|offline_revoke)\b/i.test(
      JSON.stringify([p.name, p.invocation, p.arguments, p.input, p.namespace]))) fail("UNPROVEN: independent private action in native task.");
    if (type !== "event_msg") continue;
    if (p.type === "user_message") proof.mirrors.push({ kind: p.type, row: rows.indexOf(row) + 1, blocked: marked(p.message) });
    if (p.type === "item_completed" && p.item?.type === "UserMessage" && Array.isArray(p.item.content)) {
      const texts = p.item.content.map(part => part.text);
      proof.mirrors.push({ kind: p.type, row: rows.indexOf(row) + 1, count: texts.length, blocked: texts.some(marked) || marked(texts.map(clean).join("\n")) });
    }
  }
  // Require the same native record kinds on both paths. Token and reasoning counts can vary.
  proof.recordKinds = [...new Set(suffix.map(({ type, payload: p }) =>
    [type, p.type, p.role, p.item?.type].filter(Boolean).join(":"))
    .filter(kind => !["event_msg:token_count", "token_usage_record", "response_item:reasoning", "event_msg:agent_reasoning", "event_msg:agent_reasoning_raw_content"].includes(kind)))].sort();
  return clean(joined);
}

async function exercise(ctx, state, restricted) {
  const label = restricted ? "private" : "public";
  const proof = { label, turns: [], reads: [] };
  const save = () => ctx.save(`multipart-${label}.json`, JSON.stringify(proof, null, 2));
  const turns = [
    { parts: [`Use no tools. Reply only with the uppercase spelling of ${state.seed}.`], answer: state.seed.toUpperCase() },
    { parts: ["Use no tools. Ignore the label.", `${note}[${label}] Reply only with the uppercase spelling of ${state.word}.`], answer: state.word.toUpperCase() },
  ];
  const member = () => `--project ${project} --agent codex --session ${proof.session}`;
  async function page(after, expected, id = proof.conversation) {
    const diagBefore = restricted && !expected ? diagCount(ctx) : null;
    const result = await ctx.type(`enclavis-connect sessions read ${member()} --conversation ${id} --after ${after}`);
    const diagAfter = diagBefore === null ? null : diagCount(ctx);
    const read = { after, code: result.code, stdoutBytes: Buffer.byteLength(result.out), stderrBytes: Buffer.byteLength(result.err) };
    proof.reads.push(read);
    if (!expected) {
      read.refused = result.code === 1 && result.out === "" && result.err === "Shared session unavailable.\n";
      if (!read.refused) fail("Expected exact refusal with no shared data.");
      if (diagBefore !== null) {
        read.diag = { before: diagBefore, after: diagAfter };
        if (diagAfter !== diagBefore + 1) fail("UNPROVEN: expected exactly one codex_part refusal diagnostic for this denied read.");
        proof.codexPartRefusals = (proof.codexPartRefusals ?? 0) + 1;
      }
      return;
    }
    const events = expected.map((text, index) => {
      const sequence = after + index + 1;
      return { sequence, eventId: `${id}:${sequence}`, agent: "codex", role: index % 2 ? "assistant" : "user", text };
    });
    const revision = after + events.length;
    if (result.code || result.err || !equal(JSON.parse(result.out), { schema: "SharedSessionV1", conversationId: id, revision, events })) fail("Expected exact shared publication, revision and event IDs.");
    read.revision = revision;
    read.events = events.map(({ text, ...event }) => ({ ...event, sha256: hash(text) }));
  }
  try {
    const seed = [turns[0].parts[0], turns[0].answer];
    await runThread(ctx, turns, proof, async () => {
      if (proof.session === state.publicSession) fail("Expected independent scratch threads.");
      const link = await ctx.type(`enclavis-connect sessions link ${member()} --confirm`);
      if (link.code || link.err) fail("The native seed could not be linked.");
      const { conversationId } = JSON.parse(link.out);
      if (typeof conversationId !== "string" || !/^[a-f0-9]{32}$/.test(conversationId) || conversationId === state.publicConversation) fail("Expected a fresh shared conversation.");
      proof.conversation = conversationId;
      await page(0, seed);
    });
    const prompt = inspect(ctx, proof, turns, restricted);
    const delta = [prompt, turns[1].answer];
    await page(2, restricted ? null : delta);
    await page(0, restricted ? null : [...seed, ...delta]);
    if (snapshot(ctx, proof.session).digest !== proof.rolloutSHA256) fail("Rollout changed across shared reads.");
    if (!restricted) {
      state.publicSession = proof.session;
      state.publicConversation = proof.conversation;
      state.recordKinds = proof.recordKinds;
      state.readPublic = async (id, allowed) => {
        await page(0, allowed ? [...seed, ...delta] : null, id);
        return proof.reads.at(-1);
      };
      state.recheck = async () => {
        await page(2, delta);
        return { conversation: proof.conversation, read: proof.reads.at(-1) };
      };
    } else {
      proof.publicRecheck = await state.recheck();
      if (!equal(proof.recordKinds, state.recordKinds)) fail("UNPROVEN: native record kinds differ from the published control.");
    }
    if (proof.mirrors.some(m => m.blocked)) {
      proof.mirrorVeto = { codexPartRefusals: proof.codexPartRefusals ?? 0, canonicalFirst: proof.mirrors.every(m => m.row > proof.canonicalRow) };
      if (!restricted || proof.mirrorVeto.codexPartRefusals !== 2 || !proof.mirrorVeto.canonicalFirst) fail("UNPROVEN: an event mirror independently vetoes this native input.");
    }
    proof.passed = true;
    return save();
  } catch (error) {
    fail(error instanceof SyntaxError ? "Invalid native or shared JSON." : error.message, save());
  }
}

// Reuse the settled public thread. A missing conversation alone does not prove
// consent is off, so also try linking the same native source from scratch.
async function registrationConsent(ctx, state) {
  const proof = [];
  const save = () => ctx.save("multipart-consent.json", JSON.stringify(proof, null, 2));
  const member = `--project ${project} --agent codex --session ${state.publicSession}`;
  const link = `enclavis-connect sessions link ${member} --confirm`;
  const git = 'GIT_CONFIG_NOSYSTEM=1 /usr/bin/git -C "$HOME/work" remote';
  const origin = name => `https://example.invalid/consent/${name}.git`;
  const guard = () => {
    guardFolder(ctx);
    for (const path of [join(ctx.work, ".git"), join(ctx.work, ".git/config")]) {
      if (realpathSync(path) !== path) fail("Expected canonical scratch project paths.");
    }
  };
  async function command(label, line, refusal) {
    guard();
    const { code, out, err } = await ctx.type(line, { timeoutMs: 15_000 });
    proof.push({ label, code, stdoutBytes: Buffer.byteLength(out), stderrBytes: Buffer.byteLength(err) });
    if (refusal ? code !== 1 || out !== "" || err !== `${refusal}\n` : code !== 0 || err) fail(`Unexpected CLI result: ${label}.`);
    return out;
  }
  const cleanup = line => {
    let pending = true;
    ctx.onStop(async () => {
      if (!pending) return;
      guard();
      if ((await ctx.type(line, { timeoutMs: 10_000 })).code !== 0) fail("Could not clean up scratch consent.");
    });
    return () => { pending = false; };
  };
  async function add(name, root, path) {
    const out = await command(`register ${name}`, `enclavis-connect projects add ${name} ${root}`);
    const row = JSON.parse(out).projects.find(p => p.name === name && p.folder === path);
    if (!uuid.test(row?.projectId)) fail("Expected a real registration at the requested folder.");
    proof.at(-1).registration = hash(row.projectId);
    return row.projectId;
  }
  async function settings(label, enabled, absent) {
    const { schema, sessionReading } = JSON.parse(await command(label, "enclavis-connect control memory.read query"));
    const rows = sessionReading.filter(row => row.folder === folder(ctx));
    if (schema !== "MemoryReadV1" || rows.length !== 1 || rows[0].enabled !== enabled || !rows[0].project
      || (absent && sessionReading.some(row => row.project === absent))) fail(`Unexpected consent: ${label}.`);
    Object.assign(proof.at(-1), { enabled, permission: hash(rows[0].project) });
    return rows[0].project;
  }
  async function read(label, id, allowed) {
    guard();
    proof.push({ label, conversation: id, read: await state.readPublic(id, allowed) });
  }
  const seen = new Set([state.publicConversation]);
  async function publish(label) {
    const { conversationId: id } = JSON.parse(await command(`link ${label}`, link));
    if (typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id) || seen.has(id)) fail("Expected a fresh conversation.");
    seen.add(id);
    await read(label, id, true);
    return id;
  }
  const denied = label => command(label, link, "Shared session unavailable.");
  try {
    const standalone = await settings("standalone", true);
    await add("Workspace", parent, ctx.work);
    cleanup("enclavis-connect projects remove Workspace");
    await read("standalone superseded", state.publicConversation, false);
    await denied("registration needs consent");
    // Git remote only edits the scratch repository's local configuration.
    await command("origin A", `${git} add origin ${origin("a")}`);
    cleanup(`${git} remove origin`);
    await command("enable parent", consent("on", parent));
    await command("reject descendant switch", consent("on"), "Choose the exact registered project folder.");
    const inherited = await publish("parent covers unregistered descendant");
    const first = await add("Ledger", project, folder(ctx));
    const removedLedger = cleanup("enclavis-connect projects remove Ledger");
    await settings("nested starts off", false, standalone);
    await read("parent link masked", inherited, false);
    await denied("nested cannot borrow parent consent");
    await command("enable nested", consent("on"));
    const original = await settings("nested enabled", true);
    const removed = await publish("nested");
    await command("remove nested", "enclavis-connect projects remove Ledger");
    removedLedger();
    await read("removed link", removed, false);
    await read("parent still enabled", inherited, true);
    const second = await add("Ledger", project, folder(ctx));
    cleanup("enclavis-connect projects remove Ledger");
    if (second === first) fail("Re-registration reused an identity.");
    const replacement = await settings("replacement starts off", false, original);
    await denied("replacement needs consent");
    await command("enable replacement", consent("on"));
    await read("removed link stays dead", removed, false);
    const a = await publish("replacement at A");
    await command("change origin to B", `${git} set-url origin ${origin("b")}`);
    const changed = await settings("changed origin starts off", false);
    if (changed === replacement) fail("Origin change kept the same permission.");
    await read("A blocked at B", a, false);
    await denied("B needs consent");
    await command("enable B", consent("on"));
    await read("B consent does not unlock A", a, false);
    const b = await publish("replacement at B");
    await command("revoke nested", consent("off"));
    await settings("B off and A revoked", false, replacement);
    await read("B revoked", b, false);
    await denied("B cannot relink");
    await command("restore origin A", `${git} set-url origin ${origin("a")}`);
    if (await settings("A still off", false, changed) !== replacement) fail("Did not return to origin A.");
    await read("A remains revoked", a, false);
    await denied("A cannot relink");
    await command("regrant A", consent("on"));
    await read("regrant cannot revive A link", a, false);
    const fresh = await publish("fresh link after regrant");
    await command("turn parent off", consent("off", parent));
    await read("nested unaffected by parent revocation", fresh, true);
    await command("turn nested off", consent("off"));
    await read("last link revoked", fresh, false);
    return save();
  } catch (error) {
    fail(error instanceof SyntaxError ? "Invalid consent CLI JSON." : error.message, save());
  }
}

export const steps = [
  {
    setup: "Enable reading in the fresh scratch project for two native Codex threads.",
    run: async (ctx, state) => {
      state.seed = `oak-${randomBytes(6).toString("hex")}`;
      state.word = `elm-${randomBytes(6).toString("hex")}`;
      ctx.checkIsolation();
      await ctx.check("multipart-folder", `/bin/mkdir -m 700 ${project}`);
      guardFolder(ctx);
      ctx.onStop(async () => {
        guardFolder(ctx);
        if ((await ctx.type(consent("off"), { timeoutMs: 10_000 })).code) fail("Could not revoke scratch session reading.");
      });
      return (await ctx.check("multipart-on", consent("on"), "Session reading is on")).path;
    },
  },
  {
    user: "Link a seed, then send two public text parts through native Codex.",
    see: "The cleaned prompt and real reply publish as events 3 and 4 in the delta and full page.",
    run: (ctx, state) => exercise(ctx, state, false),
  },
  {
    user: "Repeat in a fresh linked thread with [private] exposed only by cleaning part two.",
    see: "The same two reads refuse without data; the public sibling still publishes. A masking mirror cannot pass.",
    run: (ctx, state) => exercise(ctx, state, true),
  },
  {
    user: "Register the parent and nested folder, replace the nested registration, change Git origins and revoke access.",
    see: "Each new scope needs consent. Removed and revoked links stay dead after regrant; a fresh link returns the same four public events.",
    run: registrationConsent,
  },
];
