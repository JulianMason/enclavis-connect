// Brain is split by workspace. Each member has an own brain and one brain per workspace. A harness call that
// names its workspace with the header X-Enclavis-Workspace reads that workspace's notes and the own notes, never
// another workspace's, and its turns and the notes learned from them land in that workspace. A call with no
// workspace reads and learns as own. The Enclavis team cloud, paired over the real relay with enclavis-connect
// remote pair and remote run standing in for its side, sends items and turns with their scope through
// brain.apply, pulls them back with their scope through brain.changes, and sends scope_revoked when the member
// leaves a workspace: Connect drops that workspace's rows and does not send the deletions back. A loopback stand
// in writes the notes, one per person turn, from its first sentence. A model delegation's call reads Brain the same
// way. Positive controls: each check is also run on
// a case where its condition is broken, and must fail there.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startFixtures } from "../lib/fixtures.mjs";
import { pause, relay } from "../lib/phone.mjs";
import { fail, freePort } from "../lib/scratch.mjs";
import { attach, connectModelAndNotes } from "../lib/setup.mjs";

export const title = "Brain is split by workspace";
export const needs = ["opencode"];

const CLOUD = "Enclavis team cloud";
const model = "gpt-4o-mini";
const ALPHA = "ws-alpha", BETA = "ws-beta";
const notes = {
  alpha: "Workspace Alpha deploys from the west server.",
  beta: "Workspace Beta deploys from the east server.",
  own: "The member prefers short answers in British English.",
};
const facts = { alpha: "Alpha invoices always close on the fifth day of the month", own: "My own invoices always close on the tenth day of the month" };
// Over 30,000 rough tokens, so Brain reads the session at its next run, with no ten minute wait.
const padding = Array.from({ length: 2_200 }, (_, index) => `Filler line ${index} keeps this session long enough to learn from.`).join(" ");
const secrets = [];
const hide = (text) => secrets.reduce((shown, secret) => shown.split(secret).join("[pass]"), String(text));
const until = async (test, ms) => { for (const end = Date.now() + ms; Date.now() < end; await pause(5_000)) if (test()) return true; return test(); };

const readDb = (ctx, sql, ...args) => {
  ctx.checkIsolation();
  const database = new DatabaseSync(join(ctx.data, "connect.sqlite"), { readOnly: true });
  try { return database.prepare(sql).all(...args); } finally { database.close(); }
};
const scopes = (ctx) => Object.fromEntries(["memory_items", "memory_kept_turns", "memory_turns"].map((table) => [table, readDb(ctx, `SELECT scope, count(*) AS n FROM ${table} GROUP BY scope ORDER BY scope`)]));
/** One request from the cloud's side, to its own local address. The pass stays out of the evidence. */
const cloud = async (ctx, state, name, actionId, operation, input) => {
  const answer = await fetch(`http://127.0.0.1:${state.cloud.port}/phone/control`, { method: "POST", headers: { authorization: `Bearer ${state.cloud.pass}`, "content-type": "application/json" }, body: JSON.stringify({ schema: "connect.control.v1", actionId, operation, input }) });
  const text = await answer.text();
  let body; try { body = JSON.parse(text); } catch { body = text; }
  return { status: answer.status, body, path: ctx.save(`${name}.json`, JSON.stringify({ sent: { actionId, operation, input }, status: answer.status, body }, null, 2)) };
};
const apply = (ctx, state, name, changes) => cloud(ctx, state, name, "brain.apply", "commit", { changes });
const changes = async (ctx, state, name, after) => {
  const read = await cloud(ctx, state, name, "brain.changes", "query", { after, limit: 500 });
  if (read.status !== 200 || read.body?.schema !== "BrainChangesV1") fail("brain.changes did not answer BrainChangesV1.", read.path);
  return read;
};
const words = (content) => Array.isArray(content) ? content.map((part) => part.text ?? "").join(" ") : content ?? "";
/** The stand in's observer: one note per person's turn, its first sentence, citing the turn's label. */
const standIn = (sent) => {
  const system = words(sent.messages?.[0]?.content), prompt = words(sent.messages?.at(-1)?.content);
  if (system.startsWith("Identify semantic repeats")) return "<observations></observations>";
  if (!prompt.endsWith("Write the new notes.")) return undefined;
  const bullets = [...prompt.matchAll(/\(T(\d+)\)\n\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2})\] person to [^:\n]+: ([^\n]*)/g)]
    .map(([, label, stamp, text]) => `* high (${stamp}) [general] {Invoices} ${text.replace(/^"/, "").split(". ")[0].replace(/\.$/, "")} (T${label})`);
  return `<observations>\n${bullets.join("\n")}\n</observations>`;
};

/** One OpenCode model call through Connect, as a harness launched in a workspace (or with none) makes it. Given a pass, the call carries it instead. */
const session = async (ctx, state, name, key, workspace, said, given) => {
  const pass = given ?? (await ctx.type("enclavis-connect token opencode")).out.trim();
  if (!given && !/^[A-Za-z0-9_-]{43}$/.test(pass)) fail("Connect gave no pass for OpenCode.");
  secrets.push(pass);
  const url = `http://127.0.0.1:${ctx.env.ENCLAVIS_CONNECT_HARNESS_PORT}/v1/chat/completions`;
  const headers = { authorization: `Bearer ${pass}`, "content-type": "application/json", "x-opencode-session": key, ...workspace ? { "x-enclavis-workspace": workspace } : {} };
  const body = { model, messages: [{ role: "system", content: "You are a coding agent." }, { role: "user", content: said }], tools: [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }] };
  const before = state.fixtures.model.calls.length;
  const answer = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await answer.text();
  const sent = state.fixtures.model.calls.slice(before).find((call) => Array.isArray(call.tools) && JSON.stringify(call.messages).includes(said.slice(0, 40)));
  const seen = JSON.stringify(sent?.messages ?? []);
  const snapshot = readDb(ctx, "SELECT snapshot_text AS text FROM memory_sessions WHERE session_hash = ?", createHash("sha256").update(key).digest("hex"))[0]?.text ?? "";
  const path = ctx.save(`${name}.txt`, hide(`POST ${url}\n${JSON.stringify(headers, null, 2)}\n--- answered ${answer.status}\n${text.slice(0, 2_000)}\n--- notes Brain pinned for the session\n${snapshot}\n--- what the model got, before the person's words\n${seen.slice(0, 4_000)}`));
  if (answer.status !== 200) fail(`${name} answered ${answer.status}.`, path);
  return { seen, snapshot, path, hash: createHash("sha256").update(key).digest("hex") };
};
/** The notes a session got hold exactly the wanted ones. */
const holds = (got, want) => Object.entries(notes).every(([name, text]) => got.seen.includes(text) === want.includes(name) && got.snapshot.includes(text) === want.includes(name));
/** Every row of a session's turn, waiting or kept, is in the scope. */
const landed = (ctx, hash, scope) => {
  const rows = [...readDb(ctx, "SELECT scope FROM memory_turns WHERE session_hash = ?", hash), ...readDb(ctx, "SELECT scope FROM memory_kept_turns WHERE session_hash = ?", hash)];
  return rows.length > 0 && rows.every((row) => row.scope === scope);
};
const learnedIn = (ctx, fact) => readDb(ctx, "SELECT scope FROM memory_items WHERE state = 'active' AND text LIKE ?", `${fact}%`).map((row) => row.scope);

export const steps = [
  {
    setup: `Connect has a loopback model that serves ${model} and writes Brain's notes, and the Team notes tool service. OpenCode is attached. The owner picks ${model} for Brain.`,
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      state.fixtures.model.ids = [model];
      state.fixtures.model.reply = standIn;
      const paths = [...await connectModelAndNotes(ctx, state.fixtures), ...await attach(ctx, "opencode")];
      const picked = await ctx.check("pick-model", `enclavis-connect control memory.change commit '{"op":"model","observer":"${model}","reflector":"${model}"}' --confirm`, "MemoryChangedV1");
      state.run = Date.now().toString(36);
      return [...paths, picked.path];
    },
  },
  {
    user: `Points Connect at the relay, turns the remote on and pairs the Enclavis team cloud: enclavis-connect devices pair --name '${CLOUD}' --kind cloud --confirm. The cloud's side types the code into enclavis-connect remote pair and runs enclavis-connect remote run.`,
    see: "The cloud's side says it is paired and links to the Mac.",
    run: async (ctx, state) => {
      const relayed = await ctx.check("relay", `enclavis-connect devices relay wss://${relay}/relay`);
      const on = await ctx.check("phone-on", "enclavis-connect devices phone on --confirm");
      const offered = await ctx.check("cloud-pair", `enclavis-connect devices pair --name '${CLOUD}' --kind cloud --confirm`, "Type this code on the other device");
      const code = offered.out.match(/other device: ([0-9A-Z ]+)/)?.[1].trim();
      const other = join(ctx.dir, "cl");
      mkdirSync(other, { recursive: true, mode: 0o700 });
      const env = { ENCLAVIS_CONNECT_DATA_DIR: other };
      const paired = await ctx.check("cloud-remote-pair", `enclavis-connect remote pair --relay wss://${relay}/relay --code '${code}' --name '${CLOUD}'`, "This device is paired", { env });
      const port = await freePort();
      const log = join(ctx.dir, "cloud.log");
      writeFileSync(log, "");
      const child = spawn("/bin/sh", ["-c", `exec enclavis-connect remote run --port ${port} >> '${log}' 2>&1`], { cwd: ctx.work, env: { ...ctx.env, ...env }, stdio: "ignore" });
      const exited = new Promise((resolve) => child.once("exit", resolve));
      ctx.onStop(() => { child.kill("SIGTERM"); return exited; });
      for (let tries = 0; tries < 60 && !readFileSync(log, "utf8").includes("Linked to your Mac."); tries += 1) await pause(500);
      if (!readFileSync(log, "utf8").includes("Linked to your Mac.")) fail("The cloud's side did not link to the Mac.", log);
      const token = await ctx.type("enclavis-connect remote token", { env });
      state.cloud = { port, pass: token.out.trim() };
      return [relayed.path, on.path, offered.path, paired.path, log];
    },
  },
  {
    user: `The cloud sends three notes with brain.apply: one in workspace ${ALPHA}, one in workspace ${BETA} and one own, and a turn from the member's own PA chat with scope own. Then it sends the ${ALPHA} note again with no scope and the own note again with scope null, and two changes with a bad scope.`,
    see: `Brain keeps each note in its scope and the PA turn as own. The notes sent again keep ${ALPHA} and own. Both bad changes are refused as invalid.`,
    run: async (ctx, state) => {
      const at = new Date(Date.now() - 3_600_000).toISOString();
      const item = (name, scope) => ({ op: "upsert", origin: "cloud", mode: "on", ...scope ? { scope } : {}, item: { itemId: `cloud:${name}`, text: notes[name], topic: "Team facts", priority: "high", project: null, happenedAt: at } });
      const first = await apply(ctx, state, "apply-scoped", [item("alpha", ALPHA), item("beta", BETA), item("own", "own"),
        { op: "turn", origin: "cloud", mode: "on", scope: "own", turnId: "pa-own-1", sessionId: "pa-chat-1", agentId: "enclavis-pa", at, user: "Book my dentist for Friday.", assistant: "Booked." }]);
      if (first.status !== 200 || first.body?.applied !== 4 || first.body.refused?.length) fail("brain.apply did not apply the four scoped changes.", first.path);
      const again = await apply(ctx, state, "apply-no-scope", [item("alpha"), { ...item("own"), scope: null }]);
      const bad = await apply(ctx, state, "apply-bad-scope", [item("beta", "not a scope!"), { op: "scope_revoked", origin: "cloud", scope: "own" }]);
      const rows = readDb(ctx, "SELECT sync_item_id, scope FROM memory_items WHERE sync_item_id LIKE 'cloud:%' ORDER BY sync_item_id");
      const turn = readDb(ctx, "SELECT scope FROM memory_kept_turns WHERE turn_id = 'pa-own-1'");
      const evidence = ctx.save("applied-scopes.json", JSON.stringify({ rows, turn }, null, 2));
      if (again.body?.applied !== 2 || again.body.refused?.length) fail("brain.apply did not take both notes sent again with no scope and with scope null.", again.path);
      if (JSON.stringify(rows) !== JSON.stringify([{ sync_item_id: "cloud:alpha", scope: ALPHA }, { sync_item_id: "cloud:beta", scope: BETA }, { sync_item_id: "cloud:own", scope: "own" }])) fail("A note is not in the scope the cloud sent, or the note sent with no scope lost its scope.", evidence, first.path, again.path);
      if (turn[0]?.scope !== "own") fail("The PA's own chat turn did not land as own.", evidence);
      if (bad.body?.applied !== 0 || bad.body.refused?.map((each) => each.code).join() !== "invalid,invalid") fail("A bad scope was not refused as invalid.", bad.path);
      return [first.path, again.path, bad.path, evidence];
    },
  },
  {
    user: `Works in workspace ${ALPHA}: OpenCode, launched for ${ALPHA}, sends a model call with X-Enclavis-Workspace: ${ALPHA} that says "${facts.alpha}", then a long paste. The owner then works in the own chat: a call with no workspace says "${facts.own}". Control: a call in ${BETA}.`,
    see: `The ${ALPHA} call gets the ${ALPHA} note and the own note, never the ${BETA} note, and its turn lands in ${ALPHA}. The own call gets only the own note, and its turn lands as own. Control: the ${BETA} call gets the ${BETA} note, so the check that the ${ALPHA} call has no ${BETA} note fails there.`,
    run: async (ctx, state) => {
      const alpha = await session(ctx, state, "session-alpha", `ual-wsbrain-${state.run}-alpha`, ALPHA, `${facts.alpha}. ${padding} Reply with the single word ok`);
      const own = await session(ctx, state, "session-own", `ual-wsbrain-${state.run}-own`, undefined, `${facts.own}. ${padding} Reply with the single word ok`);
      const beta = await session(ctx, state, "session-beta", `ual-wsbrain-${state.run}-beta`, BETA, "Which server do we deploy from? Reply with the single word ok");
      await until(() => landed(ctx, alpha.hash, ALPHA) && landed(ctx, own.hash, "own"), 30_000);
      const evidence = ctx.save("turn-scopes.json", JSON.stringify(scopes(ctx), null, 2));
      if (!holds(alpha, ["alpha", "own"])) fail(`The ${ALPHA} call did not get exactly the ${ALPHA} and own notes.`, alpha.path);
      if (!holds(own, ["own"])) fail("The own call did not get exactly the own note.", own.path);
      if (!holds(beta, ["beta", "own"])) fail(`The ${BETA} call did not get exactly the ${BETA} and own notes.`, beta.path);
      if (holds(beta, ["alpha", "own"])) fail(`Control: the check that a call gets the ${ALPHA} and own notes passed on the ${BETA} call.`, beta.path);
      if (!landed(ctx, alpha.hash, ALPHA)) fail(`The ${ALPHA} turn did not land in ${ALPHA}.`, evidence);
      if (!landed(ctx, own.hash, "own")) fail("The own turn did not land as own.", evidence);
      if (landed(ctx, own.hash, ALPHA)) fail(`Control: the check that a turn landed in ${ALPHA} passed on the own turn.`, evidence);
      Object.assign(state, { alpha, own });
      return [alpha.path, own.path, beta.path, evidence];
    },
  },
  {
    user: `The owner issues a model delegation with --confirm. Another program sends a model call with it and X-Enclavis-Workspace: ${ALPHA}, then one with no workspace.`,
    see: `The delegated ${ALPHA} call gets the ${ALPHA} note and the own note, never the ${BETA} note. The delegated call with no workspace gets only the own note.`,
    run: async (ctx, state) => {
      const line = `enclavis-connect control tokens.change commit '${JSON.stringify({ op: "delegate", agentId: "delegation", name: "Workspace brain" })}' --confirm`;
      const issued = await ctx.type(line);
      let token; try { token = JSON.parse(issued.out).token; } catch { /* checked below */ }
      if (typeof token === "string") secrets.push(token);
      const path = ctx.save("issue-delegation.txt", hide(`$ ${line}\nexit ${issued.code}\n--- stdout\n${issued.out}\n--- stderr\n${issued.err}`));
      if (!/^ecd_[A-Za-z0-9_-]{43}$/.test(token ?? "")) fail("The delegation was not issued.", path);
      const alpha = await session(ctx, state, "delegated-alpha", `ual-wsbrain-${state.run}-delegated-alpha`, ALPHA, "Which server do we deploy from? Reply with the single word ok", token);
      const own = await session(ctx, state, "delegated-own", `ual-wsbrain-${state.run}-delegated-own`, undefined, "Which server do we deploy from? Reply with the single word ok", token);
      if (!holds(alpha, ["alpha", "own"])) fail(`The delegated ${ALPHA} call did not get exactly the ${ALPHA} and own notes.`, alpha.path);
      if (!holds(own, ["own"])) fail("The delegated call with no workspace did not get exactly the own note.", own.path);
      return [path, alpha.path, own.path];
    },
  },
  {
    user: "Waits for Brain to learn from both long sessions. Then the cloud pulls Brain from the start: brain.changes {after: null}.",
    see: `Brain learns "${facts.alpha}" in ${ALPHA} and "${facts.own}" as own. brain.changes sends each learned note and each kept turn with its scope. Control: the own note is not sent with scope ${ALPHA}.`,
    run: async (ctx, state) => {
      const ready = () => learnedIn(ctx, facts.alpha).join() === ALPHA && learnedIn(ctx, facts.own).join() === "own";
      await until(ready, 6 * 60_000);
      const evidence = ctx.save("learned-scopes.json", JSON.stringify({ alpha: learnedIn(ctx, facts.alpha), own: learnedIn(ctx, facts.own), scopes: scopes(ctx) }, null, 2));
      if (!ready()) fail("Brain did not learn each session's note in its scope.", evidence);
      const read = await changes(ctx, state, "pull-all", null);
      const sent = read.body.changes;
      const upsert = (fact) => sent.find((each) => each.op === "upsert" && each.item.text.startsWith(fact));
      const turn = (hash) => sent.find((each) => each.op === "turn" && each.sessionId === hash);
      if (upsert(facts.alpha)?.scope !== ALPHA || upsert(facts.own)?.scope !== "own") fail("brain.changes does not send each learned note with its scope.", read.path);
      if (turn(state.alpha.hash)?.scope !== ALPHA || turn(state.own.hash)?.scope !== "own") fail("brain.changes does not send each kept turn with its scope.", read.path);
      if (upsert(facts.own)?.scope === ALPHA) fail(`Control: the own note went out with scope ${ALPHA}.`, read.path);
      if (sent.some((each) => each.item?.itemId?.startsWith("cloud:") || each.turnId === "pa-own-1")) fail("brain.changes sent back what the cloud sent.", read.path);
      state.cursor = read.body.cursor;
      return [evidence, read.path];
    },
  },
  {
    user: `The member leaves workspace ${ALPHA}. The cloud sends {op: scope_revoked, scope: ${ALPHA}} with brain.apply. Then OpenCode sends one more call in ${ALPHA}, and the cloud pulls changes from its cursor.`,
    see: `No ${ALPHA} note, kept turn or waiting turn is left. The own and ${BETA} rows stay. The next ${ALPHA} call gets only the own note. brain.changes does not send the deletions back. Control: before the revoke, the same check found ${ALPHA} rows.`,
    run: async (ctx, state) => {
      const left = (scope) => Object.values(scopes(ctx)).flat().filter((row) => row.scope === scope).reduce((sum, row) => sum + row.n, 0);
      const before = ctx.save("scopes-before-revoke.json", JSON.stringify(scopes(ctx), null, 2));
      if (left(ALPHA) === 0) fail(`Control: no ${ALPHA} rows before the revoke, so the check below proves nothing.`, before);
      const revoked = await apply(ctx, state, "apply-revoke", [{ op: "scope_revoked", origin: "cloud", scope: ALPHA }]);
      const after = ctx.save("scopes-after-revoke.json", JSON.stringify(scopes(ctx), null, 2));
      if (revoked.status !== 200 || revoked.body?.applied !== 1) fail("brain.apply did not take scope_revoked.", revoked.path);
      if (left(ALPHA) !== 0) fail(`${ALPHA} rows are left after the revoke.`, after);
      if (left("own") === 0 || readDb(ctx, "SELECT count(*) AS n FROM memory_items WHERE scope = ?", BETA)[0].n !== 1) fail(`The revoke took own or ${BETA} rows too.`, after, before);
      const next = await session(ctx, state, "session-alpha-after", `ual-wsbrain-${state.run}-alpha-2`, ALPHA, "Which server do we deploy from? Reply with the single word ok");
      if (!holds(next, ["own"])) fail(`The ${ALPHA} call after the revoke did not get only the own note.`, next.path);
      const read = await changes(ctx, state, "pull-after-revoke", state.cursor);
      if (read.body.changes.some((each) => ["forget", "turn_forget", "forget_all"].includes(each.op))) fail("brain.changes sent the revoke's deletions back.", read.path);
      return [before, revoked.path, after, next.path, read.path];
    },
  },
];
