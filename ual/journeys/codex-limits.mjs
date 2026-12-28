// A harness that reaches its Codex plan only through Connect asks Connect for the plan's limits: GET /v1/limits on
// the model door, with the same key it sends for model calls. Connect answers the windows it recorded from the
// plan's own answer headers, for the plans the caller's models run on, with no secret, address or account.
// A model delegation asks the plan in the Messages dialect too. chatgpt.com is a stand in here: Connect reaches it
// through a loopback proxy that ends TLS with a scratch CA.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createSecureServer } from "node:https";
import { join } from "node:path";
import { fail, freePort } from "../lib/scratch.mjs";

export const title = "A harness reads its Codex plan limits from Connect";
export const needs = ["codex"];

const secrets = [];
const hide = (text) => secrets.reduce((shown, [secret, name]) => shown.split(secret).join(name), String(text));
const keep = (secret, name) => { secrets.push([secret, name]); return secret; };
const jwt = (claims) => ["{\"alg\":\"none\"}", JSON.stringify(claims)].map((part) => Buffer.from(part).toString("base64url")).concat("sig").join(".");
const far = Math.floor(Date.now() / 1000) + 30 * 86_400;
const email = "member@example.com";
const account = "acct-ual-limits";
const sse = (name, body) => `event: ${name}\ndata: ${JSON.stringify({ type: name, ...body })}\n\n`;
const usage = { input_tokens: 12, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 13 };
const responses = (model) => {
  const item = { type: "message", id: "msg_ual", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] };
  const done = { id: "resp_ual", object: "response", created_at: 0, status: "completed", model, output: [item], usage };
  return sse("response.created", { response: { ...done, status: "in_progress", output: [], usage: null } })
    + sse("response.output_item.added", { output_index: 0, item: { ...item, content: [] } })
    + sse("response.output_text.delta", { output_index: 0, item_id: item.id, content_index: 0, delta: "ok" })
    + sse("response.output_text.done", { output_index: 0, item_id: item.id, content_index: 0, text: "ok" })
    + sse("response.output_item.done", { output_index: 0, item }) + sse("response.completed", { response: done });
};

/** A scratch CA and a chatgpt.com certificate it signs, so Connect's own TLS check passes against the stand in. */
const certificates = (folder) => {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const openssl = (...args) => execFileSync("/usr/bin/openssl", args, { cwd: folder, stdio: "ignore" });
  writeFileSync(join(folder, "ca.cnf"), "[req]\ndistinguished_name=dn\nx509_extensions=ca\n[dn]\n[ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\n");
  writeFileSync(join(folder, "leaf.cnf"), "subjectAltName=DNS:chatgpt.com\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n");
  openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "2", "-subj", "/CN=UAL stand in CA", "-config", "ca.cnf");
  openssl("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "leaf.key", "-out", "leaf.csr", "-subj", "/CN=chatgpt.com");
  openssl("x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "leaf.pem", "-days", "2", "-extfile", "leaf.cnf");
  return { ca: join(folder, "ca.pem"), key: readFileSync(join(folder, "leaf.key")), cert: readFileSync(join(folder, "leaf.pem")) };
};

/** The Codex plan's stand in, reached only through a proxy that tunnels chatgpt.com:443 and refuses every other host. */
const startPlan = async (folder) => {
  const { ca, key, cert } = certificates(folder);
  const seen = { calls: [], refused: [], other: [], sent: undefined };
  let used = 30;
  const plan = createSecureServer({ key, cert }, (request, response) => {
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", () => {
      const path = request.url.split("?")[0];
      if (request.method === "GET" && path === "/backend-api/codex/models") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ models: [{ slug: "gpt-ual", visibility: "list" }] }));
        return;
      }
      if (request.method === "POST" && path === "/backend-api/codex/responses") {
        used += 7;
        const sent = { "x-codex-primary-used-percent": String(used), "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-after-seconds": "3600",
          "x-codex-secondary-used-percent": "12", "x-codex-secondary-window-minutes": "10080", "x-codex-secondary-reset-after-seconds": "86400" };
        seen.sent = { at: Date.now(), headers: sent };
        seen.calls.push({ path, authorization: request.headers.authorization, account: request.headers["chatgpt-account-id"] });
        response.writeHead(200, { "content-type": "text/event-stream", ...sent });
        response.end(responses(JSON.parse(raw || "{}").model ?? "gpt-ual"));
        return;
      }
      seen.other.push(`${request.method} ${path}`);
      response.writeHead(404, { "content-type": "application/json" });
      response.end("{\"error\":{\"message\":\"not found\"}}");
    });
  });
  const proxy = createServer((request, response) => { seen.refused.push(`${request.method} ${request.url}`); response.writeHead(403); response.end(); });
  proxy.on("connect", (request, socket, head) => {
    if (request.url !== "chatgpt.com:443") { seen.refused.push(`CONNECT ${request.url}`); socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"); return; }
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length > 0) socket.unshift(head);
    plan.emit("connection", socket);
  });
  const port = await freePort();
  await new Promise((resolve) => proxy.listen(port, "127.0.0.1", resolve));
  return { ca, seen, proxy: `http://127.0.0.1:${port}`, stop: () => new Promise((done) => { proxy.closeAllConnections?.(); proxy.close(() => done()); }) };
};

/** A key connection's stand in on loopback: OpenAI Responses, with the OpenAI rate limit headers. */
const startKeyModel = async () => {
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", () => {
      const path = request.url.split("?")[0];
      if (request.method === "GET" && path === "/v1/models") { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ object: "list", data: [{ id: "ual-key-model", object: "model" }] })); return; }
      if (request.method === "POST" && path === "/v1/responses") {
        response.writeHead(200, { "content-type": "text/event-stream", "x-ratelimit-limit-requests": "100", "x-ratelimit-remaining-requests": "40", "x-ratelimit-reset-requests": "30s" });
        response.end(responses(JSON.parse(raw || "{}").model ?? "ual-key-model"));
        return;
      }
      response.writeHead(404); response.end();
    });
  });
  const port = await freePort();
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return { origin: `http://127.0.0.1:${port}`, stop: () => new Promise((done) => { server.closeAllConnections?.(); server.close(() => done()); }) };
};

/** One HTTP call to Connect's model door, kept as evidence with every secret hidden. */
const call = async (ctx, name, url, { token, method = "GET", body } = {}) => {
  const headers = { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) };
  const answer = await fetch(url, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await answer.text();
  const path = ctx.save(`${name}.txt`, hide(`${method} ${url}\nauthorization: ${token ? `Bearer ${token}` : "none"}\n${body ? `${JSON.stringify(body)}\n` : ""}--- answered ${answer.status}\n${text}`));
  return { status: answer.status, text, path };
};
const expect = (result, status, what) => { if (result.status !== status) fail(`${what} answered ${result.status}, not ${status}.`, result.path); return result.path; };
const limitsOf = (result) => { try { const body = JSON.parse(result.text); return body.schema === "ProviderLimitsV1" && Array.isArray(body.connections) ? body : undefined; } catch { return undefined; } };

const issue = async (ctx, name, models) => {
  const line = `enclavis-connect control tokens.change commit '${JSON.stringify({ op: "delegate", agentId: "delegation", name, models })}' --confirm`;
  const issued = await ctx.type(line);
  let token;
  try { token = JSON.parse(issued.out).token; if (/^ecd_[A-Za-z0-9_-]{43}$/.test(token)) keep(token, `[delegation ${name}]`); else token = undefined; } catch { /* checked below */ }
  const path = ctx.save(`issue-${name.toLowerCase().replace(/\W+/g, "-")}.txt`, hide(`$ ${line}\nexit ${issued.code}\n--- stdout\n${issued.out}\n--- stderr\n${issued.err}`));
  if (token === undefined) fail(`The delegation ${name} was not issued.`, path);
  return { token, path };
};

export const beforeStart = async (ctx, state) => {
  const access = keep(jwt({ exp: far, sub: "ual" }), "[codex access]");
  const idToken = keep(jwt({ email, exp: far, "https://api.openai.com/auth": { chatgpt_plan_type: "pro", chatgpt_account_id: account } }), "[codex id]");
  const refresh = keep(`rt-ual-${Date.now().toString(36)}`, "[codex refresh]");
  state.access = access;
  mkdirSync(join(ctx.home, ".codex"), { recursive: true, mode: 0o700 });
  writeFileSync(join(ctx.home, ".codex/auth.json"), JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: { id_token: idToken, access_token: access, refresh_token: refresh, account_id: account }, last_refresh: new Date().toISOString() }, null, 2), { mode: 0o600 });
  state.plan = await startPlan(join(ctx.dir, "stand-in-ca"));
  ctx.onStop(() => state.plan.stop());
  state.key = await startKeyModel();
  ctx.onStop(() => state.key.stop());
  ctx.env.HTTPS_PROXY = state.plan.proxy;
  ctx.env.NODE_EXTRA_CA_CERTS = state.plan.ca;
};

export const steps = [
  {
    setup: "Codex is signed in to a ChatGPT plan on this Mac. Connect adds that plan from Codex's sign in, and a key model on loopback, then attaches Codex. chatgpt.com is a stand in that answers with the x-codex plan headers.",
    run: async (ctx, state) => {
      state.door = `http://127.0.0.1:${ctx.env.ENCLAVIS_CONNECT_HARNESS_PORT}`;
      const paths = [];
      for (const [name, input] of [
        ["add-codex-plan", { kind: "add_model", provider: "OpenAI Codex", endpoint: "https://chatgpt.com/backend-api/codex", credential: { kind: "harness_sign_in", source: "codex" } }],
        ["add-key-model", { kind: "add_model", provider: "openai-compatible", endpoint: `${state.key.origin}/v1`, label: "UAL key model", credential: { kind: "none" } }],
      ]) {
        const change = await ctx.change(name, "connections.add", input);
        paths.push(...change.paths);
        if (change.result.status !== "applied") fail(`${name} was not applied: ${change.result.reason ?? change.result.status} ${change.result.cause ?? ""}`, change.paths);
      }
      const attached = await ctx.change("attach-codex", "agents.attach", { kind: "attach_model", agentId: "codex" }, { timeoutMs: 300_000 });
      paths.push(...attached.paths);
      if (attached.result.status !== "applied") fail(`Codex was not attached: ${attached.result.reason ?? attached.result.status}.`, attached.paths);
      const read = await ctx.type("enclavis-connect token codex");
      const pass = read.out.trim();
      if (!/^[A-Za-z0-9_-]{43}$/.test(pass)) fail(`Connect gave no pass for Codex: ${read.err.trim()}`);
      state.pass = keep(pass, "[codex pass]");
      const listed = await call(ctx, "models-codex", `${state.door}/v1/models`, { token: state.pass });
      paths.push(expect(listed, 200, "The model list"));
      const ids = (JSON.parse(listed.text).data ?? []).map((row) => row.id);
      state.planModel = ids.find((id) => id.includes("gpt-ual"));
      state.keyModel = ids.find((id) => id.includes("ual-key-model"));
      if (!state.planModel || !state.keyModel) fail("Connect does not list both the plan model and the key model.", listed.path);
      return paths;
    },
  },
  {
    user: `With the key Codex sends, asks the plan model one question through Connect's model door, then asks GET /v1/limits.`,
    see: "The answer says ok and reached the plan with Codex's sign in. /v1/limits answers ProviderLimitsV1 with the plan alone: provider OpenAI Codex, its product, source answer, and two plan windows, 300 and 10080 minutes, whose used shares are the percents the plan's last answer sent. The key model is not listed. No secret, address, account or email is in it.",
    run: async (ctx, state) => {
      const before = state.plan.seen.calls.length;
      const asked = await call(ctx, "ask-plan-model", `${state.door}/v1/responses`, { token: state.pass, method: "POST", body: { model: state.planModel, input: "Reply with the single word ok", stream: true } });
      expect(asked, 200, "The plan model call");
      if (!asked.text.includes("\"delta\":\"ok\"")) fail("The plan model did not say ok.", asked.path);
      const reached = state.plan.seen.calls.slice(before);
      if (reached.length !== 1 || reached[0].authorization !== `Bearer ${state.access}` || reached[0].account !== account) fail("The call did not reach the plan with Codex's sign in.", asked.path);
      const keyAsked = await call(ctx, "ask-key-model", `${state.door}/v1/responses`, { token: state.pass, method: "POST", body: { model: state.keyModel, input: "Reply with the single word ok", stream: true } });
      expect(keyAsked, 200, "The key model call");
      const limits = await call(ctx, "limits-codex", `${state.door}/v1/limits`, { token: state.pass });
      expect(limits, 200, "GET /v1/limits");
      const body = limitsOf(limits);
      if (body === undefined || body.connections.length !== 1) fail("GET /v1/limits did not answer ProviderLimitsV1 with one plan.", limits.path);
      const [plan] = body.connections;
      const sent = state.plan.seen.sent.headers;
      const window = (minutes) => plan.windows.find((each) => each.windowMinutes === minutes && each.measure === "plan");
      const matches = (each, percent) => each !== undefined && Math.abs(each.usedShare * 100 - Number(percent)) < 1e-9 && !Number.isNaN(Date.parse(each.resetAt ?? ""));
      const shown = ctx.save("limits-vs-sent.txt", `sent by the plan's last answer\n${JSON.stringify(sent, null, 2)}\nanswered by /v1/limits\n${JSON.stringify(plan, null, 2)}\n`);
      if (plan.provider !== "OpenAI Codex" || typeof plan.product !== "string" || plan.source !== "answer" || !matches(window(300), sent["x-codex-primary-used-percent"]) || !matches(window(10080), sent["x-codex-secondary-used-percent"]))
        fail("The windows /v1/limits answered are not the ones the plan's last answer sent.", shown, limits.path);
      const leaked = [state.access, state.pass, email, account, "chatgpt.com", "backend-api", state.key.origin].filter((text) => limits.text.includes(text));
      if (leaked.length > 0) fail(`GET /v1/limits carries ${leaked.length} secret, account or address values.`, limits.path);
      return [asked.path, keyAsked.path, limits.path, shown];
    },
  },
  {
    user: "Asks GET /v1/limits with no key, then with a key Connect never issued.",
    see: "Both are refused with 401 and no limits.",
    run: async (ctx, state) => {
      const none = await call(ctx, "limits-no-key", `${state.door}/v1/limits`);
      const wrong = await call(ctx, "limits-wrong-key", `${state.door}/v1/limits`, { token: "A".repeat(43) });
      const paths = [expect(none, 401, "GET /v1/limits with no key"), expect(wrong, 401, "GET /v1/limits with a key Connect never issued")];
      if ([none, wrong].some((each) => each.text.includes("ProviderLimitsV1"))) fail("A refused call carried limits.", paths);
      return paths;
    },
  },
  {
    user: "The owner issues two model delegations, one for the key model only and one for the plan model only. Each asks GET /v1/limits.",
    see: "The key model's delegation gets ProviderLimitsV1 with no plans, since none of its models runs on one. The plan model's delegation gets the plan with the same windows Codex saw.",
    run: async (ctx, state) => {
      const keyOnly = await issue(ctx, "Key model only", [state.keyModel]);
      const planOnly = await issue(ctx, "Plan model only", [state.planModel]);
      const codexView = await call(ctx, "limits-codex-again", `${state.door}/v1/limits`, { token: state.pass });
      const keyView = await call(ctx, "limits-key-delegation", `${state.door}/v1/limits`, { token: keyOnly.token });
      const planView = await call(ctx, "limits-plan-delegation", `${state.door}/v1/limits`, { token: planOnly.token });
      const paths = [keyOnly.path, planOnly.path, expect(codexView, 200, "Codex's view"), expect(keyView, 200, "The key model delegation's view"), expect(planView, 200, "The plan model delegation's view")];
      if (limitsOf(keyView)?.connections.length !== 0) fail("The key model's delegation sees a plan none of its models runs on.", keyView.path);
      const plan = limitsOf(planView)?.connections;
      if (plan?.length !== 1 || JSON.stringify(plan) !== JSON.stringify(limitsOf(codexView)?.connections)) fail("The plan model's delegation does not see the plan Codex sees.", planView.path, codexView.path);
      state.planOnly = planOnly.token;
      return paths;
    },
  },
  {
    user: "With the plan model's delegation, another program asks the plan model in the Messages dialect: POST /v1/messages.",
    see: "Connect carries the call to the plan as Responses and answers a Messages reply that says ok.",
    run: async (ctx, state) => {
      const before = state.plan.seen.calls.length;
      const asked = await call(ctx, "delegation-messages", `${state.door}/v1/messages`, { token: state.planOnly, method: "POST", body: { model: state.planModel, max_tokens: 64, messages: [{ role: "user", content: "Reply with the single word ok" }] } });
      expect(asked, 200, "The delegated Messages call");
      let answer; try { answer = JSON.parse(asked.text); } catch { /* checked below */ }
      if (answer?.type !== "message" || answer.content?.[0]?.text !== "ok") fail("The delegated Messages call did not get a Messages reply that says ok.", asked.path);
      if (state.plan.seen.calls.length !== before + 1) fail("The delegated Messages call did not reach the plan.", asked.path);
      return asked.path;
    },
  },
  {
    user: "Looks through the run folder's evidence and Connect's log for the keys and the sign in.",
    see: "None shows. The same search finds the stand in's model name, so it read the files. The proxy refused every host but chatgpt.com.",
    run: async (ctx, state) => {
      const files = [...readdirSync(ctx.evidence).map((name) => join(ctx.evidence, name)), join(ctx.dir, "daemon.log")];
      const texts = files.map((path) => { try { return [path, readFileSync(path, "utf8")]; } catch { return [path, ""]; } });
      const leaks = texts.filter(([, text]) => secrets.some(([secret]) => text.includes(secret))).map(([path]) => path);
      const found = texts.filter(([, text]) => text.includes("gpt-ual")).length;
      const report = ctx.save("secret-search.txt", `searched ${texts.length} files\nfiles holding a key or the sign in: ${leaks.length}\n${leaks.join("\n")}\nfiles holding gpt-ual: ${found}\nproxy refused: ${JSON.stringify(state.plan.seen.refused)}\nplan stand in, other paths asked: ${JSON.stringify(state.plan.seen.other)}\n`);
      if (leaks.length > 0) fail("A key or the sign in shows in the run folder.", report, leaks);
      if (found === 0) fail("The search did not find the model name, so it did not read the files.", report);
      return report;
    },
  },
];
