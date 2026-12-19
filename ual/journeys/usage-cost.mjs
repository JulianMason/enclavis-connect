// Each model answer Connect serves carries what Connect charged for it in usage.enclavis, so a client shows
// that number and never prices the call again. The number is the one Connect records for spend and in the
// ledger. A model with no known price answers cost_usd null and a reason, never 0. The credential is never
// saved as evidence: every transcript here shows it as [delegation], or [pass] for OpenCode's.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fail, repo } from "../lib/scratch.mjs";

export const title = "Each model answer carries the cost Connect recorded for it";
export const needs = ["opencode"];

const secrets = [];
const hide = (text) => secrets.reduce((shown, [secret, name]) => shown.split(secret).join(name), String(text));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// A delegation reaches the OpenAI and Anthropic doors only, so a Gemini call carries the pass Connect gives its attached OpenCode, as a harness asks for it.
const passFor = async (ctx) => {
  const read = await ctx.type("enclavis-connect token opencode");
  const pass = read.out.trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(pass)) fail(`Connect gave no pass for OpenCode: ${read.err.trim()}`);
  secrets.push([pass, "[pass]"]);
  return pass;
};

// A scripted upstream on loopback: OpenAI Chat and Responses at /openai/v1, Anthropic Messages at
// /anthropic/v1, Gemini at /gemini/v1beta. Every answer says ok with the same token counts, so each price is known and not zero.
const openaiModels = ["gpt-4o-mini", "ual-unpriced", "ual-late"];
const anthropicModels = ["claude-haiku-4-5"];
const geminiModel = "gemini-2.5-flash";
const chatUsage = { prompt_tokens: 1200, completion_tokens: 340, total_tokens: 1540, prompt_tokens_details: { cached_tokens: 200 } };
const responsesUsage = { input_tokens: 1200, input_tokens_details: { cached_tokens: 200 }, output_tokens: 340, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 1540 };
const messagesUsage = { input_tokens: 1000, cache_read_input_tokens: 200, cache_creation_input_tokens: 0, output_tokens: 340 };
const geminiUsage = { promptTokenCount: 1200, candidatesTokenCount: 340, totalTokenCount: 1540, cachedContentTokenCount: 200 };
const sse = (name, body) => `${name ? `event: ${name}\n` : ""}data: ${typeof body === "string" ? body : JSON.stringify(name ? { type: name, ...body } : body)}\n\n`;

const chat = (sent) => {
  const base = { id: "chatcmpl-ual", created: 0, model: sent.model };
  if (!sent.stream) return { json: { ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: chatUsage } };
  const chunk = (choices, extra = {}) => sse(undefined, { ...base, object: "chat.completion.chunk", choices, ...extra });
  return { stream: chunk([{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }]) + chunk([{ index: 0, delta: {}, finish_reason: "stop" }])
    + (sent.stream_options?.include_usage ? chunk([], { usage: chatUsage }) : "") + sse(undefined, "[DONE]") };
};
const responses = (sent) => {
  const item = { type: "message", id: "msg_ual", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] };
  const done = { id: "resp_ual", object: "response", created_at: 0, status: "completed", model: sent.model, output: [item], usage: responsesUsage };
  if (!sent.stream) return { json: done };
  return { stream: sse("response.created", { response: { ...done, status: "in_progress", output: [], usage: null } })
    + sse("response.output_item.added", { output_index: 0, item: { ...item, content: [] } })
    + sse("response.output_text.delta", { output_index: 0, item_id: item.id, content_index: 0, delta: "ok" })
    + sse("response.output_text.done", { output_index: 0, item_id: item.id, content_index: 0, text: "ok" })
    + sse("response.output_item.done", { output_index: 0, item }) + sse("response.completed", { response: done }) };
};
const messages = (sent) => {
  const message = { id: "msg_ual", type: "message", role: "assistant", model: sent.model, content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", stop_sequence: null, usage: messagesUsage };
  if (!sent.stream) return { json: message };
  return { stream: sse("message_start", { message: { ...message, content: [], stop_reason: null, usage: { ...messagesUsage, output_tokens: 1 } } })
    + sse("content_block_start", { index: 0, content_block: { type: "text", text: "" } })
    + sse("content_block_delta", { index: 0, delta: { type: "text_delta", text: "ok" } })
    + sse("content_block_stop", { index: 0 })
    + sse("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 340 } })
    + sse("message_stop", {}) };
};

// Gemini reports usageMetadata on every stream chunk; the last one holds the whole count.
const gemini = (stream) => {
  const answer = (parts, finishReason, usageMetadata) => ({ candidates: [{ content: { role: "model", parts }, ...(finishReason ? { finishReason } : {}), index: 0 }], usageMetadata, modelVersion: geminiModel });
  if (!stream) return { json: answer([{ text: "ok" }], "STOP", geminiUsage) };
  return { stream: sse(undefined, answer([{ text: "ok" }], undefined, { promptTokenCount: 1200, candidatesTokenCount: 1, totalTokenCount: 1201, cachedContentTokenCount: 200 }))
    + sse(undefined, answer([{ text: "" }], "STOP", geminiUsage)) };
};

// A streamed ual-late answer stops after its usage chunk until the journey lets it end, or 20 seconds pass.
const startUpstream = () => new Promise((resolve) => {
  const calls = []; const held = { release: () => {} };
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", () => {
      const sent = raw ? JSON.parse(raw) : {};
      const path = request.url.split("?")[0];
      const json = (status, body) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
      if (request.method === "GET" && path === "/gemini/v1beta/models") return json(200, { models: [{ name: `models/${geminiModel}` }] });
      if (request.method === "GET" && path.endsWith("/models")) return json(200, { object: "list", data: (path.startsWith("/anthropic/") ? anthropicModels : openaiModels).map((id) => ({ id, object: "model", type: "model" })) });
      const geminiMethod = /^\/gemini\/v1beta\/models\/([^/:]+):(generateContent|streamGenerateContent)$/.exec(path);
      if (geminiMethod) sent.model = decodeURIComponent(geminiMethod[1]);
      if (geminiMethod) sent.stream = geminiMethod[2] === "streamGenerateContent";
      const answer = path === "/openai/v1/chat/completions" ? chat(sent) : path === "/openai/v1/responses" ? responses(sent) : path === "/anthropic/v1/messages" ? messages(sent) : geminiMethod ? gemini(sent.stream) : undefined;
      if (answer === undefined) return json(404, { error: { message: "not found" } });
      calls.push({ path, model: sent.model, stream: sent.stream === true });
      if (answer.json) return json(200, answer.json);
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (sent.model !== "ual-late") return response.end(answer.stream);
      const [head, rest] = answer.stream.split(/(?=data: \[DONE\])/);
      response.write(head);
      const timer = setTimeout(() => held.release(), 20_000);
      held.release = () => { clearTimeout(timer); held.release = () => {}; response.end(rest); };
    });
  });
  server.listen(0, "127.0.0.1", () => resolve({ origin: `http://127.0.0.1:${server.address().port}`, calls, held, stop: () => new Promise((done) => server.close(done)) }));
});

/** One HTTP call to Connect, kept as evidence with the credential hidden. */
const call = async (ctx, name, url, { token, body, key }) => {
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": key, "anthropic-version": "2023-06-01" };
  const answer = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await answer.text();
  const path = ctx.save(`${name}.txt`, hide(`POST ${url}\nauthorization: Bearer ${token}\nidempotency-key: ${key}\n${JSON.stringify(body)}\n--- answered ${answer.status} ${answer.headers.get("content-type")}\n${text}`));
  if (answer.status !== 200) fail(`${name} answered ${answer.status}.`, path);
  return { text, path, stream: (answer.headers.get("content-type") ?? "").startsWith("text/event-stream") };
};

/** The usage objects an answer carries where its protocol puts them: the body's usage, or each event's. */
const usagesOf = (answer) => {
  const values = answer.stream
    ? answer.text.split(/\r?\n\r?\n/).map((frame) => frame.split(/\r?\n/).find((line) => line.startsWith("data:"))?.slice(5).trim()).filter((data) => data && data !== "[DONE]").map((data) => JSON.parse(data))
    : [JSON.parse(answer.text)];
  return values.map((value) => value.usage ?? value.response?.usage ?? value.usageMetadata).filter((usage) => usage && typeof usage === "object");
};

/** The text an answer says, read the way its protocol writes it. */
const saidIn = (answer) => {
  const geminiText = (value) => value.candidates?.[0]?.content?.parts?.map((part) => part.text ?? "").join("");
  if (!answer.stream) { const value = JSON.parse(answer.text); return value.choices?.[0]?.message?.content ?? value.content?.[0]?.text ?? value.output?.[0]?.content?.[0]?.text ?? geminiText(value); }
  return answer.text.split(/\r?\n\r?\n/).map((frame) => frame.split(/\r?\n/).find((line) => line.startsWith("data:"))?.slice(5).trim()).filter((data) => data && data !== "[DONE]")
    .map((data) => JSON.parse(data)).map((value) => value.choices?.[0]?.delta?.content ?? (value.type === "content_block_delta" ? value.delta?.text : undefined) ?? (value.type === "response.output_text.delta" ? value.delta : undefined) ?? geminiText(value) ?? "").join("");
};

// What each call asks: the path, the model, the shape it answers in, and whether it is relayed as asked or carried between dialects.
const asks = [
  { name: "chat", path: "/v1/chat/completions", model: "gpt-4o-mini", body: { messages: [{ role: "user", content: "Reply with the single word ok" }] }, way: "OpenAI Chat, relayed as asked" },
  { name: "responses", path: "/v1/responses", model: "gpt-4o-mini", body: { input: "Reply with the single word ok" }, way: "OpenAI Responses, relayed as asked" },
  { name: "messages", path: "/v1/messages", model: "claude-haiku-4-5", body: { max_tokens: 64, messages: [{ role: "user", content: "Reply with the single word ok" }] }, way: "Anthropic Messages, relayed as asked" },
  { name: "messages-from-chat", path: "/v1/messages", model: "gpt-4o-mini", body: { max_tokens: 64, messages: [{ role: "user", content: "Reply with the single word ok" }] }, way: "Anthropic Messages, carried from an OpenAI Chat upstream" },
  { name: "chat-from-messages", path: "/v1/chat/completions", model: "claude-haiku-4-5", body: { messages: [{ role: "user", content: "Reply with the single word ok" }] }, way: "OpenAI Chat, carried from an Anthropic Messages upstream" },
  { name: "gemini", gemini: true, model: geminiModel, body: { contents: [{ role: "user", parts: [{ text: "Reply with the single word ok" }] }] }, way: "Gemini, relayed as asked" },
  { name: "chat-from-gemini", path: "/v1/chat/completions", model: geminiModel, body: { messages: [{ role: "user", content: "Reply with the single word ok" }] }, way: "OpenAI Chat, carried from a Gemini upstream" },
  { name: "gemini-from-chat", gemini: true, model: "gpt-4o-mini", body: { contents: [{ role: "user", parts: [{ text: "Reply with the single word ok" }] }] }, way: "Gemini, carried from an OpenAI Chat upstream" },
];
// A Gemini call names its model and whether it streams in the address, as Gemini CLI and the Google SDKs write it.
const pathOf = (ask, stream) => ask.gemini ? `/v1beta/models/${ask.model}:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}` : ask.path;
const bodyOf = (ask, stream) => ask.gemini ? ask.body : stream ? { ...ask.body, model: ask.model, stream: true, ...(ask.path === "/v1/chat/completions" ? { stream_options: { include_usage: true } } : {}) } : { ...ask.body, model: ask.model };
const streamed = (ask) => bodyOf(ask, true);

// What gemini-2.5-flash's usage costs at the price Connect builds in: fresh input, cache reads and output, each at its rate per million.
const geminiPrice = JSON.parse(readFileSync(join(repo, "packages/connect/src/internal/persistence/model-prices-snapshot.json"), "utf8")).providers.google.models[geminiModel].cost;
const geminiExpected = ((geminiUsage.promptTokenCount - geminiUsage.cachedContentTokenCount) * geminiPrice.input + geminiUsage.cachedContentTokenCount * geminiPrice.cache_read + geminiUsage.candidatesTokenCount * geminiPrice.output) / 1_000_000;

/** The ledger's final attempt for each journey call, with the cost spend counts it at, written so a double reads back exactly. */
const ledger = async (ctx, name, keys) => {
  const db = join(ctx.data, "connect.sqlite");
  const line = `sqlite3 -json "${db}" "SELECT i.client_request_id AS key, i.invocation_id AS id, CASE WHEN coalesce(a.cost_usd, a.estimated_cost_usd) IS NULL THEN NULL ELSE printf('%.17g', coalesce(a.cost_usd, a.estimated_cost_usd)) END AS spent, a.price_source AS source, a.price_revision AS revision, a.input_tokens AS input, a.output_tokens AS output FROM invocation_attempts AS a JOIN invocations AS i USING (invocation_id) WHERE a.final = 1 AND a.status = 'settled' AND i.client_request_id IN (${keys.map((key) => `'${key}'`).join(", ")}) ORDER BY key"`;
  for (let tries = 0; ; tries += 1) {
    const read = await ctx.check(name, line);
    const rows = read.out.trim() ? JSON.parse(read.out) : [];
    if (rows.length === keys.length || tries >= 10) return { rows, path: read.path };
    await pause(500);
  }
};

/** Connect's own spend view, read by the owner: each call's cost as recorded, by invocation. */
const spendView = async (ctx, name) => {
  const to = new Date(Date.now() + 60_000).toISOString(); const from = new Date(Date.now() - 3_600_000).toISOString();
  const read = await ctx.check(name, `enclavis-connect control invocations.usage query '${JSON.stringify({ from, to, groupBy: "model", calls: 50 })}'`, ["UsageReportV1"]);
  const found = new Map();
  const walk = (value) => { if (Array.isArray(value)) value.forEach(walk); else if (value && typeof value === "object") { if (value.kind === "model" && typeof value.invocationId === "string") found.set(value.invocationId, value); Object.values(value).forEach(walk); } };
  walk(JSON.parse(read.out));
  return { calls: found, path: read.path };
};

export const steps = [
  {
    setup: "A scripted upstream serves gpt-4o-mini and an unpriced model in OpenAI Chat and Responses, and claude-haiku-4-5 in Anthropic Messages. Connect has them as connections, OpenCode attached, and has issued a delegation to call them.",
    run: async (ctx, state) => {
      state.upstream = await startUpstream();
      ctx.onStop(() => state.upstream.stop());
      state.door = `http://127.0.0.1:${ctx.env.ENCLAVIS_CONNECT_HARNESS_PORT}`;
      const paths = [];
      for (const [name, input] of [
        ["add-openai", { kind: "add_model", provider: "openai-compatible", endpoint: `${state.upstream.origin}/openai/v1`, label: "UAL OpenAI", credential: { kind: "none" } }],
        ["add-anthropic", { kind: "add_model", provider: "anthropic", endpoint: `${state.upstream.origin}/anthropic/v1`, label: "UAL Anthropic", wireProfile: "anthropic_api", credential: { kind: "none" } }],
        ["add-gemini", { kind: "add_model", provider: "google", endpoint: `${state.upstream.origin}/gemini/v1beta`, label: "UAL Gemini", wireProfile: "gemini_api", credential: { kind: "none" } }],
      ]) {
        const change = await ctx.change(name, "connections.add", input);
        paths.push(...change.paths);
        if (change.result.status !== "applied") fail(`${name} was not applied: ${change.result.reason ?? change.result.status}.`, change.paths);
      }
      // Connect has models and no tools, so OpenCode attaches for its models, as Connect's own set up does then.
      const attached = await ctx.change("attach-opencode", "agents.attach", { kind: "attach_model", agentId: "opencode" }, { timeoutMs: 300_000 });
      paths.push(...attached.paths);
      if (attached.result.status !== "applied") fail(`OpenCode was not attached: ${attached.result.reason ?? attached.result.status}.`, attached.paths);
      const line = `enclavis-connect control tokens.change commit '${JSON.stringify({ op: "delegate", agentId: "delegation", name: "Usage cost" })}' --confirm`;
      const issued = await ctx.type(line);
      try { const token = JSON.parse(issued.out).token; if (/^ecd_[A-Za-z0-9_-]{43}$/.test(token)) { state.token = token; secrets.push([token, "[delegation]"]); } } catch { /* checked below */ }
      const shown = ctx.save("issue-delegation.txt", hide(`$ ${line}\nexit ${issued.code}\n--- stdout\n${issued.out}\n--- stderr\n${issued.err}`));
      if (!state.token) fail("The delegation was not issued.", shown);
      state.run = Date.now().toString(36);
      return [...paths, shown];
    },
  },
  {
    user: "From another program: asks gpt-4o-mini, claude-haiku-4-5 and gemini-2.5-flash in OpenAI Chat, OpenAI Responses, Anthropic Messages and Gemini, relayed as asked and carried between dialects, and a model Connect has no price for. Each whole and streamed.",
    see: "Each answer says ok in its own shape. Its usage, or Gemini's usageMetadata, keeps the provider's figures and adds usage.enclavis: a cost above 0, priced_by connect, and the price source and revision. A gemini-2.5-flash answer costs its tokens times that model's price. The unpriced model's says cost_usd null with the reason no_price, never 0.",
    run: async (ctx, state) => {
      const paths = []; const problems = [];
      state.answered = [];
      const pass = await passFor(ctx);
      for (const ask of [...asks, { ...asks[0], name: "unpriced", model: "ual-unpriced", way: "OpenAI Chat, a model with no price" }]) for (const stream of [false, true]) {
        const name = `${ask.name}-${stream ? "stream" : "whole"}`;
        const key = `uc-${state.run}-${name}`;
        const answer = await call(ctx, name, `${state.door}${pathOf(ask, stream)}`, { token: ask.gemini ? pass : state.token, key, body: bodyOf(ask, stream) });
        paths.push(answer.path);
        if (answer.stream !== stream) fail(`${name} did not answer ${stream ? "as a stream" : "whole"}.`, answer.path);
        if (saidIn(answer).trim() !== "ok") fail(`${name} did not say ok in its own shape.`, answer.path);
        const figures = usagesOf(answer).filter((usage) => usage.enclavis !== undefined).at(-1);
        const cost = figures?.enclavis;
        const unpriced = ask.model === "ual-unpriced";
        if (cost === undefined) problems.push(`${name} (${ask.way}) carries no usage.enclavis`);
        else if (unpriced ? cost.cost_usd !== null || cost.reason !== "no_price" || cost.priced_by !== "connect"
          : !(typeof cost.cost_usd === "number" && cost.cost_usd > 0) || cost.priced_by !== "connect" || typeof cost.price_revision !== "string" || typeof cost.price_source !== "string")
          problems.push(`${name} (${ask.way}) carries ${JSON.stringify(cost)}`);
        else if (!["prompt_tokens", "input_tokens", "output_tokens", "promptTokenCount"].some((field) => typeof figures[field] === "number")) problems.push(`${name} lost the provider's own usage figures`);
        // Every Gemini upstream reports the same usage, so its answer costs the tokens times gemini-2.5-flash's price.
        else if (ask.model === geminiModel && Math.abs(cost.cost_usd - geminiExpected) > geminiExpected * 1e-12) problems.push(`${name} (${ask.way}) costs ${cost.cost_usd}, not the tokens times the price, ${geminiExpected}`);
        state.answered.push({ name, key, way: ask.way, unpriced, cost });
      }
      const summary = ctx.save("answers.txt", [...state.answered.map((each) => `${each.name}\t${each.way}\t${JSON.stringify(each.cost ?? "no usage.enclavis")}`), "", ...problems].join("\n"));
      if (problems.length > 0) fail(`${problems.length} of ${state.answered.length} answers do not carry the right usage.enclavis: ${problems.join("; ")}.`, summary, paths);
      if (state.upstream.calls.length < state.answered.length) fail("The upstream did not get every call.", summary);
      return [...paths, summary];
    },
  },
  {
    user: "From the terminal: reads the ledger and Connect's usage for those calls, then enclavis-connect docs.",
    see: "For every priced call, the ledger's recorded spend, cost_usd or else the estimate, is exactly usage.enclavis.cost_usd, with the same price source and revision, and Connect's usage view counts the same number. The unpriced calls hold their tokens and no cost. The docs say what usage.enclavis holds.",
    run: async (ctx, state) => {
      const { rows, path } = await ledger(ctx, "ledger", state.answered.map((each) => each.key));
      const view = await spendView(ctx, "usage-view");
      const lines = []; const wrong = [];
      for (const each of state.answered) {
        const row = rows.find((candidate) => candidate.key === each.key);
        const recorded = view.calls.get(row?.id);
        const viewed = recorded?.costUsd?.value ?? recorded?.estimatedCostUsd?.value;
        const same = row !== undefined && (each.unpriced
          ? row.spent === null && row.input > 0 && recorded !== undefined && viewed === undefined
          : row.spent !== null && Number(row.spent) === each.cost.cost_usd && row.revision === each.cost.price_revision && row.source === each.cost.price_source && viewed === each.cost.cost_usd);
        lines.push(`${same ? "same" : "DIFFERENT"}\t${each.name}\tanswer ${each.cost.cost_usd}\tledger ${row?.spent ?? "none"} ${row?.source ?? ""} ${row?.revision ?? ""} input ${row?.input ?? "none"}\tusage view ${viewed ?? "none"}`);
        if (!same) wrong.push(each.name);
      }
      const compared = ctx.save("answer-vs-ledger.txt", lines.join("\n"));
      if (wrong.length > 0) fail(`The answer's cost differs from what Connect recorded for: ${wrong.join(", ")}.`, compared, path, view.path);
      const docs = await ctx.check("docs", "enclavis-connect docs", ["usage.enclavis"]);
      return [path, view.path, compared, docs.path];
    },
  },
  {
    user: "From another program: streams a model Connect has no price for, ual-late. While the stream is still open after its usage chunk, a price for ual-late arrives in Connect's price table; then the stream ends. Then asks ual-late again, whole.",
    see: "The stream's usage.enclavis says cost_usd null with no_price, and the ledger records that call with no cost and no price source: Connect settles with the price it answered with, not a second one. The second call, after the price arrived, carries a cost above 0 from that price, so the price was in effect.",
    run: async (ctx, state) => {
      const key = `uc-${state.run}-late-stream`;
      const body = { ...streamed(asks[0]), model: "ual-late" };
      const url = `${state.door}/v1/chat/completions`;
      const answer = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${state.token}`, "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify(body) });
      const reader = answer.body.getReader(); const decoder = new TextDecoder();
      let text = ""; let priced;
      for (;;) {
        if (priced === undefined && text.includes('"enclavis"')) {
          priced = await ctx.check("late-price", `sqlite3 -cmd ".timeout 5000" "${join(ctx.data, "connect.sqlite")}" "INSERT OR REPLACE INTO model_prices (provider_key, model_id, input_per_million, output_per_million, cache_read_per_million, cache_write_per_million, reasoning_per_million, tiers_json, fetched_at, revision) VALUES ('openai', 'ual-late', 1, 2, NULL, NULL, NULL, '[]', '${new Date().toISOString()}', 'ual-late-price'); SELECT model_id, revision FROM model_prices WHERE model_id = 'ual-late'"`, ["ual-late|ual-late-price"]);
          state.upstream.held.release();
        }
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      const streamPath = ctx.save("late-stream.txt", hide(`POST ${url}\nauthorization: Bearer ${state.token}\nidempotency-key: ${key}\n${JSON.stringify(body)}\n--- answered ${answer.status}\n${text}`));
      const cost = usagesOf({ stream: true, text }).filter((usage) => usage.enclavis !== undefined).at(-1)?.enclavis;
      if (priced === undefined || cost?.cost_usd !== null || cost.reason !== "no_price") fail(`The ual-late stream did not answer cost_usd null with no_price before its price arrived: ${JSON.stringify(cost)}.`, streamPath);
      const { rows, path } = await ledger(ctx, "ledger-late", [key]);
      const row = rows[0];
      const compared = ctx.save("late-vs-ledger.txt", `answer ${JSON.stringify(cost)}\nledger ${JSON.stringify(row ?? "none")}\n`);
      if (row === undefined || row.spent !== null || row.source !== null || !(row.input > 0)) fail("The ledger priced the ual-late stream with a price its answer did not report.", compared, path, streamPath);
      const after = await call(ctx, "late-whole", url, { token: state.token, key: `uc-${state.run}-late-whole`, body: { ...asks[0].body, model: "ual-late" } });
      const later = usagesOf(after).at(-1)?.enclavis;
      if (!(later?.cost_usd > 0) || later.price_revision !== "ual-late-price") fail(`The price that arrived was not in effect for the next call: ${JSON.stringify(later)}.`, after.path, priced.path);
      return [streamPath, priced.path, path, compared, after.path];
    },
  },
  {
    user: "OpenCode, a standard client built on the AI SDK, asks gpt-4o-mini through Connect as an OpenAI compatible provider, claude-haiku-4-5 as an Anthropic provider and gemini-2.5-flash as a Google provider.",
    see: "Each answers ok, and OpenCode counts the tokens it read from the same usage that carries usage.enclavis. The ledger holds the calls, priced.",
    run: async (ctx, state) => {
      const since = new Date().toISOString();
      const file = join(ctx.dir, "delegation");
      writeFileSync(file, `${state.token}\n`, { mode: 0o600 });
      const passFile = join(ctx.dir, "pass");
      writeFileSync(passFile, `${await passFor(ctx)}\n`, { mode: 0o600 });
      const config = join(ctx.home, ".config/opencode/opencode.json");
      const held = JSON.parse((() => { try { return readFileSync(config, "utf8"); } catch { return "{}"; } })());
      writeFileSync(config, `${JSON.stringify({ $schema: "https://opencode.ai/config.json", ...held, provider: { ...held.provider,
        "ual-openai": { name: "Connect OpenAI", npm: "@ai-sdk/openai-compatible", options: { baseURL: `${state.door}/v1`, apiKey: `{file:${file}}`, includeUsage: true }, models: { "gpt-4o-mini": { name: "gpt-4o-mini" } } },
        "ual-anthropic": { name: "Connect Anthropic", npm: "@ai-sdk/anthropic", options: { baseURL: `${state.door}/v1`, apiKey: "unused", headers: { authorization: `Bearer {file:${file}}` } }, models: { "claude-haiku-4-5": { name: "claude-haiku-4-5" } } },
        "ual-google": { name: "Connect Google", npm: "@ai-sdk/google", options: { baseURL: `${state.door}/v1beta`, apiKey: "unused", headers: { authorization: `Bearer {file:${passFile}}` } }, models: { [geminiModel]: { name: geminiModel } } },
      } }, null, 2)}\n`, { mode: 0o600 });
      const before = state.upstream.calls.length;
      const paths = [];
      for (const model of ["ual-openai/gpt-4o-mini", "ual-anthropic/claude-haiku-4-5", `ual-google/${geminiModel}`]) {
        const ran = await ctx.check(`opencode-${model.split("/")[0]}`, `opencode run --format json -m ${model} "Reply with the single word ok"`, [/"text":"ok"/], { timeoutMs: 180_000 });
        const tokens = ran.out.split("\n").filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return undefined; } })
          .map((event) => event?.part?.tokens).filter(Boolean).at(-1);
        if (!(tokens?.output > 0)) fail(`OpenCode did not count the tokens from ${model}'s usage.`, ran.path);
        paths.push(ran.path);
      }
      const db = join(ctx.data, "connect.sqlite");
      const rows = await ctx.check("ledger-opencode", `sqlite3 "${db}" "SELECT a.upstream_model_id, coalesce(a.cost_usd, a.estimated_cost_usd) > 0 FROM invocation_attempts AS a JOIN invocations AS i USING (invocation_id) WHERE i.created_at >= '${since}' AND a.final = 1"`, ["gpt-4o-mini|1", "claude-haiku-4-5|1", `${geminiModel}|1`]);
      if (state.upstream.calls.length <= before) fail("OpenCode's calls did not reach the upstream through Connect.", paths);
      state.file = file;
      return [...paths, rows.path];
    },
  },
  {
    user: "Looks through the run folder's evidence and Connect's log for the credential.",
    see: "The credential shows nowhere. The same search finds the label, so it reads those files.",
    run: async (ctx) => {
      const files = [...readdirSync(ctx.evidence).map((name) => join(ctx.evidence, name)), join(ctx.dir, "daemon.log")];
      const texts = files.map((path) => { try { return [path, readFileSync(path, "utf8")]; } catch { return [path, ""]; } });
      const leaks = texts.filter(([, text]) => secrets.some(([secret]) => text.includes(secret))).map(([path]) => path);
      const found = texts.filter(([, text]) => text.includes("Usage cost")).length;
      const report = ctx.save("credential-search.txt", `searched ${texts.length} files\nfiles holding the credential: ${leaks.length}\n${leaks.join("\n")}\nfiles holding the label: ${found}\n`);
      if (leaks.length > 0) fail("The credential shows in the run folder.", report, leaks);
      if (found === 0) fail("The search did not find the label, so it did not read the files.", report);
      return report;
    },
  },
];
