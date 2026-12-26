// Brain's notes ride in the same place on every call of a conversation, so the provider reads them from its
// prompt cache on the next call. Connect serves the owner's own model through a delegation from the installed
// Connect, and Brain learns a team's standing decisions from one general session with it. A program then holds
// two calls of one conversation in each of Chat, Responses and Messages: the second
// call's cached tokens cover the whole first prompt, notes included. Positive control: the same pair with one
// note forgotten between the calls is cached only up to the notes. The passes are never saved as evidence.
// The model needs a prefix cache. Through a Codex subscription on 2026-12-26, gpt-6.3-astra and gpt-6.2-sol
// cached no growing conversation, and gpt-6.1-sol counted all but the newest message as cached even after the
// first line changed.
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { delegatedModel, journeyModel, readDelegation } from "../lib/delegation.mjs";
import { connectPrivateSource } from "../lib/private-source.mjs";
import { fail } from "../lib/scratch.mjs";

export const title = "Brain's notes are read from the provider's prompt cache on the next call";
export const needs = ["opencode"];

const quietMs = 10 * 60_000;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (test, ms) => { for (const end = Date.now() + ms; Date.now() < end; await pause(10_000)) if (test()) return true; return test(); };
const secrets = [];
const hide = (text) => secrets.reduce((shown, secret) => shown.split(secret).join("[pass]"), String(text));
const readDb = (ctx, sql, ...args) => {
  ctx.checkIsolation();
  const database = new DatabaseSync(join(ctx.data, "connect.sqlite"), { readOnly: true });
  try { return database.prepare(sql).all(...args); } finally { database.close(); }
};
const learned = (ctx) => readDb(ctx, "SELECT id, text FROM memory_items WHERE state = 'active' AND project IS NULL ORDER BY id");
const snapshotOf = (ctx, key) => readDb(ctx, "SELECT snapshot_text AS text FROM memory_sessions WHERE session_hash = ?", createHash("sha256").update(key).digest("hex"))[0]?.text ?? "";

const teams = ["Harbor", "Juniper", "Copper", "Meadow", "Granite", "Willow", "Saffron", "Tidal"];
const duties = [["invoices service", "Tuesdays"], ["search index", "Wednesdays"], ["mobile app", "Thursdays"], ["billing exports", "Mondays"], ["status page", "Fridays"]];
// Standing decisions for every project: the observer keeps only decisions, constraints and preferences.
const facts = teams.flatMap((team, at) => duties.map(([thing, day], index) => `In every project, work on the ${team} ${thing} always goes to room ${at * duties.length + index + 101} and ships only on ${day}.`));
const seedAsk = `These are my lasting decisions for every project I run. Keep them for everything. ${facts.join(" ")} Reply with the single word ok`;
// About 1,200 tokens of fixed instructions, so even the control's second call has a cached prefix to show.
const instructions = (nonce) => [`Conversation ${nonce}.`, ...Array.from({ length: 110 }, (_, index) => `Rule ${index + 1}: answer in plain words and keep every reply short.`)].join("\n");
const first = "Reply with the single word ok";

const bodyOf = (dialect, key, nonce, second) => {
  const turns = second ? [{ role: "user", content: first }, { role: "assistant", content: "ok" }, { role: "user", content: "Reply with the single word ok again" }] : [{ role: "user", content: first }];
  if (dialect === "chat") return { model: delegatedModel, prompt_cache_key: key, messages: [{ role: "system", content: instructions(nonce) }, ...turns] };
  if (dialect === "responses") return { model: delegatedModel, prompt_cache_key: key, instructions: instructions(nonce), input: turns.map((turn) => ({ type: "message", role: turn.role, content: [{ type: turn.role === "user" ? "input_text" : "output_text", text: turn.content }] })) };
  return { model: delegatedModel, max_tokens: 64, system: instructions(nonce), messages: turns };
};
const pathOf = { chat: "/v1/chat/completions", responses: "/v1/responses", messages: "/v1/messages" };
/** The prompt's whole size and its cached part, read where each dialect reports them. */
const tokensOf = (dialect, usage) => dialect === "chat" ? { prompt: usage?.prompt_tokens, cached: usage?.prompt_tokens_details?.cached_tokens ?? 0 }
  : dialect === "responses" ? { prompt: usage?.input_tokens, cached: usage?.input_tokens_details?.cached_tokens ?? 0 }
  : { prompt: (usage?.input_tokens ?? 0) + (usage?.cache_read_input_tokens ?? 0) + (usage?.cache_creation_input_tokens ?? 0), cached: usage?.cache_read_input_tokens ?? 0 };

const call = async (ctx, state, name, dialect, key, body) => {
  const url = `http://127.0.0.1:${ctx.env.ENCLAVIS_CONNECT_HARNESS_PORT}${pathOf[dialect]}`;
  const headers = { authorization: `Bearer ${state.pass}`, "content-type": "application/json", "x-opencode-session": key, "anthropic-version": "2023-06-01" };
  const answer = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await answer.text();
  const path = ctx.save(`${name}.txt`, hide(`POST ${url}\nauthorization: Bearer ${state.pass}\nx-opencode-session: ${key}\n${JSON.stringify(body)}\n--- answered ${answer.status}\n${text}`));
  if (answer.status !== 200) fail(`${name} answered ${answer.status}.`, path);
  return { usage: JSON.parse(text).usage, path };
};

// A grant pass lives minutes, so each conversation takes a fresh one.
const renew = async (ctx, state) => {
  const read = await ctx.type("enclavis-connect token opencode");
  state.pass = read.out.trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(state.pass)) fail("Connect gave no pass for OpenCode.");
  secrets.push(state.pass);
};

/** One conversation of two calls. With change, one note is forgotten between them, so the notes differ. */
const pair = async (ctx, state, dialect, change) => {
  const label = `${dialect}-${change ? "changed" : "same"}`, key = `ual-cache-${state.run}-${label}`, nonce = randomBytes(6).toString("hex");
  await renew(ctx, state);
  const one = await call(ctx, state, `${label}-1`, dialect, key, bodyOf(dialect, key, nonce, false));
  const notes = snapshotOf(ctx, key);
  if (notes.length < 1_600) fail(`${label}: call 1 carried ${notes.length} characters of notes, too few to measure.`, one.path);
  const paths = [one.path];
  if (change) {
    const line = notes.split("\n").find((text) => text.startsWith("- ("));
    const item = learned(ctx).find((row) => line?.endsWith(`) ${row.text}`));
    if (!item) fail(`${label}: could not find the first note in the notes sent.`, one.path);
    const forgot = await ctx.check(`${label}-forget`, `enclavis-connect control memory.change commit '{"op":"forget","itemId":${item.id}}' --confirm`, "MemoryChangedV1");
    paths.push(forgot.path);
  }
  await pause(5_000);
  const two = await call(ctx, state, `${label}-2`, dialect, key, bodyOf(dialect, key, nonce, true));
  paths.push(two.path);
  const after = snapshotOf(ctx, key);
  if (change === (after === notes)) fail(`${label}: the notes on call 2 ${change ? "did not change" : "changed"}.`, ...paths);
  const ledger = readDb(ctx, "SELECT input_tokens AS input, cache_read_tokens AS cacheRead FROM invocation_attempts WHERE final = 1 ORDER BY admitted_at DESC LIMIT 2").reverse();
  return { label, notesChars: notes.length, notesTokens: Math.ceil(notes.length / 4), call1: tokensOf(dialect, one.usage), call2: tokensOf(dialect, two.usage), ledger, paths };
};

export const steps = [
  {
    setup: `Connect serves the owner's ${delegatedModel} through a delegation from the installed Connect, and Brain learns with it. OpenCode is attached for its models.`,
    run: async (ctx, state) => {
      if (!process.env.UAL_DELEGATION_FILE || journeyModel.provider !== "connect-delegation" || !ctx.delegatedModels?.includes(`connect-delegation/${delegatedModel}`))
        fail(`Requires the owner's Connect delegation with UAL_DELEGATION_MODEL=${delegatedModel}: a provider's prompt cache is only real on a real model.`);
      const added = await connectPrivateSource(ctx, "brain-model", {
        kind: "add_model", provider: "openai-compatible", endpoint: process.env.UAL_DELEGATION_URL, label: "Brain delegation", modelKey: delegatedModel,
        credential: { kind: "api_key", value: readDelegation(process.env.UAL_DELEGATION_FILE) },
      });
      const picked = await ctx.check("pick-model", `enclavis-connect control memory.change commit '${JSON.stringify({ op: "model", observer: delegatedModel, reflector: delegatedModel })}' --confirm`, "MemoryChangedV1");
      const spend = await ctx.check("set-spend", `enclavis-connect control memory.change commit '{"op":"spend","cents":200}' --confirm`, "TrustChangedV1");
      const attached = await ctx.change("attach-opencode", "agents.attach", { kind: "attach_model", agentId: "opencode" }, { timeoutMs: 300_000 });
      if (attached.result.status !== "applied") fail(`OpenCode was not attached: ${attached.result.reason ?? attached.result.status}.`, ...attached.paths);
      await renew(ctx, state);
      state.run = Date.now().toString(36);
      return [added.path, picked.path, spend.path, ...attached.paths];
    },
  },
  {
    user: `From another program with OpenCode's pass: tells ${delegatedModel} ${facts.length} standing team decisions in one Chat call that offers a tool, then leaves it quiet for ten minutes.`,
    see: "The model answers ok. Brain learns the decisions as general notes.",
    run: async (ctx, state) => {
      const key = `ual-cache-${state.run}-seed`;
      const tool = { type: "function", function: { name: "lookup", description: "Look up a team.", parameters: { type: "object", properties: { team: { type: "string" } } } } };
      const seeded = await call(ctx, state, "seed", "chat", key, { model: delegatedModel, prompt_cache_key: key, tools: [tool], tool_choice: "none", messages: [{ role: "system", content: "You help a small team." }, { role: "user", content: seedAsk }] });
      const askedAt = Date.now();
      const enough = () => learned(ctx).length >= 20 && readDb(ctx, "SELECT count(*) AS n FROM memory_turns")[0].n === 0;
      await until(enough, Math.max(0, askedAt + quietMs - Date.now()) + 8 * 60_000);
      const items = ctx.save("brain-items.json", JSON.stringify(learned(ctx), null, 2));
      if (!enough()) fail(`Brain learned ${learned(ctx).length} general notes, not at least 20.`, seeded.path, items);
      return [seeded.path, items];
    },
  },
  {
    user: "From the same program: two calls of one conversation in each of Chat, Responses and Messages, the second a few seconds after the first. Then the same pairs again, with one note forgotten between the calls.",
    see: "Each second call reads the first call's whole prompt from the cache, Brain's notes included: its cached tokens are within 160 of the first call's prompt. In each control the cache stops before the notes: the cached tokens fall short of the first prompt by at least half the notes.",
    run: async (ctx, state) => {
      const results = [];
      for (const dialect of ["chat", "responses", "messages"]) for (const change of [false, true]) results.push(await pair(ctx, state, dialect, change));
      const path = ctx.save("cache-figures.json", JSON.stringify(results.map(({ paths, ...figures }) => figures), null, 2));
      const problems = results.flatMap(({ label, notesTokens, call1, call2 }) => {
        if (!(call1.prompt > notesTokens) || !Number.isFinite(call2.cached)) return [`${label}: no usage figures.`];
        if (label.endsWith("same") && !(call2.cached >= call1.prompt - 160)) return [`${label}: call 2 cached ${call2.cached} of call 1's ${call1.prompt} prompt tokens.`];
        if (label.endsWith("changed") && !(call2.cached <= call1.prompt - notesTokens / 2)) return [`${label}: call 2 still cached ${call2.cached} of ${call1.prompt} after the notes changed.`];
        return [];
      });
      if (problems.length) fail(problems.join(" "), path, ...results.flatMap((result) => result.paths));
      return [path, ...results.flatMap((result) => result.paths)];
    },
  },
];
