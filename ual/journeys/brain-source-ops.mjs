// Brain says which connected service item an agent opened. The Enclavis team cloud, paired as in cloud-pair, offers this
// Mac a Gmail and a Google Drive account and leases a token for each call, as in google-tools. OpenCode reads through
// Connect's Google tools. Each read of one item that Google answers with a 2xx puts one source op in brain.changes,
// with ids only: no subject, no text. Listing tools, searches and failed reads put none. Sync Brain with Enclavis holds
// the op while it is off and sends it when it is on again. A connected services turn names the item it came from.
// A loopback stand in serves Gmail and Drive and answers only the leased token.
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { startFixtures } from "../lib/fixtures.mjs";
import { attach, connectModelAndNotes } from "../lib/setup.mjs";
import { fail, freePort } from "../lib/scratch.mjs";
import { notes } from "./brain-sources.mjs";
import { cloud, lease } from "./cloud-connections.mjs";
import { steps as pairing } from "./cloud-pair.mjs";

export const title = "Brain source ops for opened service items";
export const needs = ["opencode"];

const account = "ana@example.com";
const model = "gpt-4o-mini";
const mail = { connectionId: "conn_ual_ana_gmail", service: "google-mail", serviceName: "Gmail" };
const drive = { connectionId: "conn_ual_ana_drive", service: "google-drive", serviceName: "Google Drive" };
const labelOf = (each) => `${each.serviceName}: ${account}, from Enclavis`;
const pathOf = (each, tool) => `${labelOf(each).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "")}.${tool}`;
const reserved = new Set([3874, 4180, 4193, 4792, 8741, 8795, 8798, 9334, 11434, 47990, 49374, 55432, 55440, 54838, 47411, 47412, 56571]);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const b64 = (text) => Buffer.from(text).toString("base64url");
const words = (content) => typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join(" ");
// Words only Google's answers hold. None may reach brain.changes in a source op.
const secret = ["Lighthouse budget", "Meet at the lighthouse", "Lighthouse plan text"];
const opKeys = "at,connectionId,how,itemId,op,origin,seq,service";

const thread = { id: "t1", messages: [{ id: "m1", threadId: "t1", snippet: secret[1], labelIds: ["INBOX"], payload: { mimeType: "text/plain",
  headers: [{ name: "Subject", value: secret[0] }, { name: "From", value: "Bo <bo@example.com>" }, { name: "To", value: account }, { name: "Date", value: "Mon, 21 Dec 2026 09:00:00 +0000" }],
  body: { data: b64(`${secret[1]} on Friday.`) } } }] };
const file = { id: "d1", name: secret[0], mimeType: "application/vnd.google-apps.document", modifiedTime: "2026-12-20T08:00:00Z", webViewLink: "https://docs.example/d1" };

/** The stand in Google: t1 and d1 answer 200, t404 answers 404, t500 answers 500. Only the leased token gets in. */
const startGoogle = async (tokenOf) => {
  let port = await freePort();
  while (reserved.has(port)) port = await freePort();
  const api = { origin: `http://127.0.0.1:${port}`, calls: [] };
  const answer = (route) => {
    if (route === "GET /gmail/v1/users/me/threads") return [200, { threads: [{ id: "t1" }] }];
    if (route === "GET /gmail/v1/users/me/threads/t1") return [200, thread];
    if (route === "GET /gmail/v1/users/me/threads/t404") return [404, { error: { code: 404, message: "Requested entity was not found." } }];
    if (route === "GET /gmail/v1/users/me/threads/t500") return [500, { error: { code: 500, message: "Backend Error" } }];
    // Brain's own reader of the account finds an empty mailbox.
    if (route === "GET /gmail/v1/users/me/profile") return [200, { emailAddress: account, historyId: "1" }];
    if (route === "GET /gmail/v1/users/me/messages") return [200, { messages: [], resultSizeEstimate: 0 }];
    if (route === "GET /gmail/v1/users/me/history") return [200, { history: [], historyId: "1" }];
    if (route === "GET /drive/v3/files") return [200, { files: [file] }];
    if (route === "GET /drive/v3/files/d1") return [200, file];
    if (route === "GET /drive/v3/files/d1/export") return [200, secret[2]];
    return [404, { error: { code: 404 } }];
  };
  const server = createServer((request, response) => {
    const url = new URL(request.url, api.origin);
    const leased = tokenOf() !== undefined && request.headers.authorization === `Bearer ${tokenOf()}`;
    const discovery = url.pathname.includes("discovery");
    const [status, value] = discovery ? [404, { error: { code: 404 } }] : leased ? answer(`${request.method} ${url.pathname}`) : [401, { error: { code: 401 } }];
    if (!discovery) api.calls.push({ request: `${request.method} ${url.pathname}`, leased, status });
    response.writeHead(status, { "content-type": typeof value === "string" ? "text/plain" : "application/json" });
    response.end(typeof value === "string" ? value : JSON.stringify(value));
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  api.stop = () => new Promise((resolve) => server.close(resolve));
  return api;
};

/** The cloud's held connections.wants, asked again and again, leasing the fake token to every want, until stop(). */
const leaser = (ctx, state) => {
  let on = true, round = 0;
  const loop = (async () => {
    while (on) {
      round += 1;
      const wanted = await cloud(ctx, state, `wants-${round}`, "connections.wants", "query", {});
      for (const want of wanted.body?.wants ?? []) await lease(ctx, state, `lease-${round}-${want.connectionId}`, want, 30);
      if (wanted.status !== 200) await pause(1000);
    }
  })();
  return () => { on = false; return loop; };
};
/** OpenCode runs one program in Connect's execute; the stand in model makes the call, then says what came back. */
const run = async (ctx, name, code) => {
  const ask = `opencode run -m enclavis-connect/echo 'Use the tool named execute with these exact JSON arguments: ${JSON.stringify({ code })}. Do not merely describe the call.'`;
  const done = await ctx.type(ask, { timeoutMs: 300_000 });
  return ctx.save(`${name}.txt`, `$ ${ask}\nexit ${done.code}\n--- stdout\n${done.out}\n--- stderr\n${done.err}`);
};
// Strings in a program are in backticks: OpenCode quotes the ask for its title, and a double quote in the code does not survive it.
const quoted = (text) => `\`${text}\``;
const invoke = (each, tool, input) => `try { return JSON.stringify(await catalogue.invoke({ path: ${quoted(pathOf(each, tool))}, input: { ${Object.entries(input).map(([key, value]) => `${key}: ${quoted(value)}`).join(", ")} } })).slice(0, 200); } catch (error) { return String(error && error.message || error); }`;
/** OpenCode calls one tool; the stand in must have seen the request it makes, with the leased token and the status wanted. */
const call = async (ctx, state, name, each, tool, input, request, status) => {
  const before = state.google.calls.length;
  const said = await run(ctx, name, invoke(each, tool, input));
  const made = state.google.calls.slice(before);
  const seen = ctx.save(`${name}-google.json`, `${JSON.stringify(made, null, 2)}\n`);
  if (!made.some((one) => one.request === request && one.leased && one.status === status)) fail(`${tool} did not reach the stand in Google with the leased token and get ${status} for ${request}.`, said, seen);
  return [said, seen];
};

/** Every change after the cloud's cursor, all pages. The cursor moves on unless Sync is off. */
const pull = async (ctx, state, name) => {
  const pages = [];
  for (let more = true; more;) {
    const read = await cloud(ctx, state, `${name}-${pages.length + 1}`, "brain.changes", "query", { after: state.cursor, limit: 500 });
    if (read.status !== 200 || read.body?.schema !== "BrainChangesV1") fail("brain.changes did not answer BrainChangesV1.", read.path);
    pages.push(read);
    if (!read.body.paused) state.cursor = read.body.cursor;
    more = read.body.more === true && !read.body.paused;
  }
  const changes = pages.flatMap((read) => read.body.changes);
  return { changes, sources: changes.filter((each) => each.op === "source"), last: pages.at(-1).body, paths: pages.map((read) => read.path) };
};
/** Exactly one source op, with ids only, for the item opened. */
const oneSource = (got, each, itemId, ...evidence) => {
  const [op] = got.sources;
  const shaped = got.sources.length === 1 && Object.keys(op).sort().join() === opKeys && op.how === "opened" && op.connectionId === each.connectionId
    && op.service === each.service && op.itemId === itemId && typeof op.origin === "string" && !Number.isNaN(Date.parse(op.at));
  if (!shaped) fail(`brain.changes does not hold exactly one source op {connectionId, service, itemId: ${itemId}, at, how: opened}.`, ...got.paths, ...evidence);
  if (secret.some((text) => JSON.stringify(got.sources).includes(text))) fail("A source op carries text from the item.", ...got.paths);
};
const noSource = (got, why, ...evidence) => { if (got.sources.length !== 0) fail(why, ...got.paths, ...evidence); };
const readDb = (ctx, sql) => {
  ctx.checkIsolation();
  const database = new DatabaseSync(join(ctx.data, "connect.sqlite"), { readOnly: true });
  try { return database.prepare(sql).all(); } finally { database.close(); }
};

export const beforeStart = async (ctx, state) => {
  state.token = `ya29.ual-${randomBytes(16).toString("hex")}`;
  state.google = await startGoogle(() => state.token);
  ctx.onStop(() => state.google.stop());
  ctx.env.ENCLAVIS_CONNECT_PROVIDER_API_GMAIL = state.google.origin;
  ctx.env.ENCLAVIS_CONNECT_PROVIDER_API_GOOGLE = state.google.origin;
};

export const steps = [
  pairing[0],
  pairing[1],
  {
    setup: `Connect has a loopback model, also named ${model}, which the owner picks for Brain, and OpenCode is attached. As ${model} it writes a note for each "Note:" sentence Brain gives it; to OpenCode it says what a tool answered.`,
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      state.fixtures.model.ids = [model];
      // Brain asks for the model by name; OpenCode asks the echo model, which makes the call it is asked for.
      state.fixtures.model.reply = (sent) => sent.model === model ? notes(sent) ?? "<observations></observations>"
        : sent.messages?.at(-1)?.role === "tool" ? `Connect answered: ${words(sent.messages.at(-1).content).replace(/\s+/g, " ").slice(0, 2000)}` : undefined;
      const added = await connectModelAndNotes(ctx, state.fixtures);
      const picked = await ctx.check("pick-model", `enclavis-connect control memory.change commit '{"op":"model","observer":"${model}","reflector":"${model}"}' --confirm`, "MemoryChangedV1");
      return [...added, picked.path, ...await attach(ctx, "opencode")];
    },
  },
  {
    user: `The member's Enclavis offers this Mac Gmail and Google Drive for ${account}, and holds connections.wants to lease a token to each want. The cloud pulls Brain from the start with brain.changes.`,
    see: "Connect accepts both. Sync Brain with Enclavis is on, and brain.changes holds no source op.",
    run: async (ctx, state) => {
      const offered = await cloud(ctx, state, "offer", "connections.offer", "commit", { connections: [mail, drive].map((each) => ({ ...each, account, apiBases: [state.google.origin], scopes: [`https://www.googleapis.com/auth/${each.service}`], state: "ready" })) });
      if (offered.status !== 200 || offered.body?.accepted !== 2) fail("Connect did not accept the offer.", offered.path);
      const stop = leaser(ctx, state);
      ctx.onStop(stop);
      state.cursor = null;
      const got = await pull(ctx, state, "changes-start");
      if (got.last.paused !== false) fail("Sync Brain with Enclavis is not on.", ...got.paths);
      noSource(got, "brain.changes holds a source op before any read.");
      return [offered.path, ...got.paths];
    },
  },
  {
    user: "OpenCode lists the Google tools, searches the inbox with mail_search and searches Drive with drive_search. The cloud asks brain.changes from its cursor.",
    see: "Google answers each search with 200. brain.changes holds no source op.",
    run: async (ctx, state) => {
      const listed = await run(ctx, "opencode-lists", `const out = []; for (const label of [${[mail, drive].map(labelOf).map(quoted).join(", ")}]) { const page = await catalogue.search({ resourceKind: ${quoted("tool")}, sourceLabel: label, limit: 50 }); for (const item of page.items) out.push((await catalogue.describe({ path: item.path })).path ?? item.path); } return out.join(${quoted(" ")});`);
      const searched = [...await call(ctx, state, "opencode-mail-search", mail, "mail_search", { query: "" }, "GET /gmail/v1/users/me/threads", 200),
        ...await call(ctx, state, "opencode-drive-search", drive, "drive_search", { query: "plan" }, "GET /drive/v3/files", 200)];
      const got = await pull(ctx, state, "changes-after-search");
      noSource(got, "A listing or a search put a source op in brain.changes.", listed, ...searched);
      return [listed, ...searched, ...got.paths];
    },
  },
  {
    user: "OpenCode reads thread t1 with mail_read. The cloud asks brain.changes from its cursor.",
    see: `Google answers 200. brain.changes holds exactly one source op: {connectionId: ${mail.connectionId}, service: google-mail, itemId: t1, at, how: opened}, with no subject and no text.`,
    run: async (ctx, state) => {
      const read = await call(ctx, state, "opencode-mail-read", mail, "mail_read", { threadId: "t1" }, "GET /gmail/v1/users/me/threads/t1", 200);
      const got = await pull(ctx, state, "changes-after-mail-read");
      oneSource(got, mail, "t1", ...read);
      return [...read, ...got.paths];
    },
  },
  {
    user: "OpenCode reads Drive file d1 with drive_read. The cloud asks brain.changes from its cursor.",
    see: `Google answers 200. brain.changes holds exactly one source op for ${drive.connectionId}, google-drive, d1, opened, with no name and no text.`,
    run: async (ctx, state) => {
      const read = await call(ctx, state, "opencode-drive-read", drive, "drive_read", { fileId: "d1" }, "GET /drive/v3/files/d1/export", 200);
      const got = await pull(ctx, state, "changes-after-drive-read");
      oneSource(got, drive, "d1", ...read);
      return [...read, ...got.paths];
    },
  },
  {
    user: "OpenCode reads thread t404, which Google answers 404, then thread t500, which Google answers 500. The cloud asks brain.changes from its cursor.",
    see: "brain.changes holds no source op.",
    run: async (ctx, state) => {
      const failed = [...await call(ctx, state, "opencode-read-404", mail, "mail_read", { threadId: "t404" }, "GET /gmail/v1/users/me/threads/t404", 404),
        ...await call(ctx, state, "opencode-read-500", mail, "mail_read", { threadId: "t500" }, "GET /gmail/v1/users/me/threads/t500", 500)];
      const got = await pull(ctx, state, "changes-after-failed-reads");
      noSource(got, "A failed read put a source op in brain.changes.", ...failed);
      return [...failed, ...got.paths];
    },
  },
  {
    user: "The owner turns Sync Brain with Enclavis off: memory.change {op: cloud_sync, enabled: false}. OpenCode reads thread t1 again, and the cloud asks brain.changes. Then the owner turns Sync on, and the cloud asks again.",
    see: "While Sync is off, brain.changes is paused, sends no change and says it holds some. When Sync is on again, brain.changes sends exactly one source op for t1, opened.",
    run: async (ctx, state) => {
      const off = await ctx.check("sync-off", `enclavis-connect control memory.change commit '{"op":"cloud_sync","enabled":false}' --confirm`, "TrustChangedV1");
      const read = await call(ctx, state, "opencode-mail-read-paused", mail, "mail_read", { threadId: "t1" }, "GET /gmail/v1/users/me/threads/t1", 200);
      const paused = await pull(ctx, state, "changes-paused");
      const held = ctx.save("held-source-rows.json", `${JSON.stringify(readDb(ctx, "SELECT seq, source_json FROM memory_changes WHERE source_json IS NOT NULL ORDER BY seq"), null, 2)}\n`);
      if (paused.last.paused !== true || paused.changes.length !== 0 || !(paused.last.held >= 1)) fail("brain.changes sent changes, or held none, while Sync Brain with Enclavis was off.", ...paused.paths, held, ...read);
      const on = await ctx.check("sync-on", `enclavis-connect control memory.change commit '{"op":"cloud_sync","enabled":true}' --confirm`, "TrustChangedV1");
      const got = await pull(ctx, state, "changes-after-sync-on");
      oneSource(got, mail, "t1", held);
      return [off.path, ...read, ...paused.paths, held, on.path, ...got.paths];
    },
  },
  {
    user: "The cloud sends brain.observe {source: service} with Gmail item cloud-1, which it read itself. The owner waits for Brain to learn from it, and the cloud asks brain.changes from its cursor.",
    see: `brain.changes holds the connected services turn for cloud-1, and it carries source {connectionId: ${mail.connectionId}, service: google-mail, itemId: cloud-1}.`,
    run: async (ctx, state) => {
      // An hour old, so Brain reads it at once: it reads a session after ten quiet minutes.
      const item = { connectionId: mail.connectionId, service: mail.service, itemId: "cloud-1", at: new Date(Date.now() - 3_600_000).toISOString(), kind: "email", title: "Desk move", text: "Note: The beacon desk moved upstairs.", link: "https://mail.google.com/mail/u/0/#all/cloud-1" };
      const observed = await cloud(ctx, state, "observe", "brain.observe", "commit", { source: "service", items: [item] });
      if (observed.status !== 200 || observed.body?.accepted?.join() !== `${mail.connectionId}:cloud-1`) fail("brain.observe did not accept the item.", observed.path);
      const kept = () => readDb(ctx, "SELECT count(*) AS n FROM memory_kept_turns WHERE agent_id = 'connected-services' AND user_text LIKE '%beacon%'")[0].n > 0;
      for (const end = Date.now() + 300_000; !kept() && Date.now() < end;) await pause(3000);
      const got = await pull(ctx, state, "changes-after-observe");
      const turn = got.changes.find((each) => each.op === "turn" && each.agentId === "connected-services" && each.user.includes("beacon"));
      if (!isDeepStrictEqual(turn?.source, { connectionId: mail.connectionId, service: mail.service, itemId: "cloud-1" })) fail("The connected services turn does not carry source {connectionId, service, itemId: cloud-1}.", observed.path, ...got.paths);
      return [observed.path, ...got.paths];
    },
  },
];
