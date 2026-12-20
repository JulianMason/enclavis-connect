// Google tools in Connect: the Enclavis team cloud, paired as in cloud-pair, offers this Mac a member's Gmail
// (Nango's google-mail) and Google Calendar (google-calendar), then Google Drive (google-drive). Connect serves the
// cloud assistant's eight Google tools itself, with the cloud's names, descriptions, input schemas and answers:
// mail_search, mail_read, mail_send, mail_archive, calendar_events, calendar_add, drive_search and drive_read.
// OpenCode lists them and calls each through Connect. Every call carries only the token the cloud leased for it, to a
// loopback stand in for Google, and Activity shows each use. connect.status tells the cloud which Google tools Connect
// serves now; a phone kind device may not ask it. With no offer the tools are gone. No token is written anywhere.
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { startFixtures } from "../lib/fixtures.mjs";
import { attach, connectModelAndNotes } from "../lib/setup.mjs";
import { fail, freePort, repo } from "../lib/scratch.mjs";
import { steps as pairing } from "./cloud-pair.mjs";

export const title = "Google tools served by Connect";
export const needs = ["opencode"];

const client = join(repo, "ual/lib/cloud-client.mjs");
const account = "ana@example.com";
const mail = { connectionId: "conn_ual_ana_gmail", service: "google-mail", serviceName: "Gmail" };
const calendar = { connectionId: "conn_ual_ana_calendar", service: "google-calendar", serviceName: "Google Calendar" };
const drive = { connectionId: "conn_ual_ana_drive", service: "google-drive", serviceName: "Google Drive" };
const labelOf = (each) => `${each.serviceName}: ${account}, from Enclavis`;
const pathOf = (each, tool) => `${labelOf(each).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "")}.${tool}`;
const reserved = new Set([3874, 4180, 4193, 4792, 8741, 8795, 8798, 9334, 11434, 47990, 49374, 55432, 55440, 54838, 47411, 47412, 56571]);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const b64 = (text) => Buffer.from(text).toString("base64url");

// The cloud assistant's tools, as its MCP server lists them, with Connect's one line guard on mail and event headers.
const line = (maxLength, minLength) => ({ type: "string", maxLength, ...(minLength === undefined ? {} : { minLength }), pattern: "^[^\\r\\n]*$" });
const id = { type: "string", minLength: 1, maxLength: 200 };
const when = { type: "string", maxLength: 40 };
const orNull = (schema) => ({ anyOf: [schema, { type: "null" }] });
const object = (properties, required) => ({ type: "object", properties, required, additionalProperties: true });
const tools = {
  mail_search: { owner: mail, description: "Search the member's Gmail with Gmail search words, such as is:unread or from:ana. Empty query lists the inbox. Use mail_read to read one thread.", inputSchema: object({ query: { type: "string", maxLength: 300 } }, ["query"]) },
  mail_read: { owner: mail, description: "Read every message in one Gmail thread.", inputSchema: object({ threadId: id }, ["threadId"]) },
  mail_send: { owner: mail, description: "Send a mail from the member's Gmail. Give threadId to reply in that thread; the subject then follows the thread. to and cc are addresses separated by commas.", inputSchema: object({ threadId: orNull(id), to: line(1000, 3), cc: orNull(line(1000)), subject: orNull(line(300)), body: { type: "string", minLength: 1, maxLength: 20000 } }, ["to", "body"]) },
  mail_archive: { owner: mail, description: "Take a Gmail thread out of the inbox and mark it read. It stays in All Mail.", inputSchema: object({ threadId: id }, ["threadId"]) },
  calendar_events: { owner: calendar, description: "List the member's Google Calendar events between two times (RFC 3339, such as 2026-12-21T00:00:00Z).", inputSchema: object({ from: when, to: when }, ["from", "to"]) },
  calendar_add: { owner: calendar, description: "Add an event to the member's Google Calendar and invite the attendees. start and end are RFC 3339 times with an offset.", inputSchema: object({ title: line(300, 1), start: when, end: when, attendees: { type: "array", items: line(320), maxItems: 50 }, description: orNull({ type: "string", maxLength: 8000 }) }, ["title", "start", "end", "attendees"]) },
  drive_search: { owner: drive, description: "Search the member's Google Drive by words in the files. Empty query lists the newest files. Use drive_read to read one.", inputSchema: object({ query: { type: "string", maxLength: 200 } }, ["query"]) },
  drive_read: { owner: drive, description: "Read the text of one Google Drive file. Docs and Slides come as text, Sheets as CSV.", inputSchema: object({ fileId: id }, ["fileId"]) },
};

// What the stand in Google holds, and what each tool must answer from it, in the cloud's shapes.
const headers = (pairs) => Object.entries(pairs).map(([name, value]) => ({ name, value }));
const thread = { id: "t1", messages: [
  { id: "m1", threadId: "t1", snippet: "Can we meet", labelIds: ["INBOX"], payload: { mimeType: "multipart/alternative", headers: headers({ Subject: "Plan for Friday", From: "Bo <bo@example.com>", To: account, Date: "Mon, 21 Dec 2026 09:00:00 +0000", "Message-ID": "<m1@example.com>" }), parts: [{ mimeType: "text/plain", body: { data: b64("Can we meet Friday?") } }] } },
  { id: "m2", threadId: "t1", snippet: "Friday works", labelIds: ["INBOX", "UNREAD"], payload: { mimeType: "text/html", headers: headers({ Subject: "Re: Plan for Friday", From: "Cy <cy@example.com>", To: account, Cc: "bo@example.com", Date: "Mon, 21 Dec 2026 10:00:00 +0000", "Message-ID": "<m2@example.com>", References: "<m1@example.com>" }), body: { data: b64("<p>Friday works &amp; suits me</p><script>x()</script>") } } },
] };
const summary = { threadId: "t1", subject: "Plan for Friday", from: "Cy <cy@example.com>", date: "Mon, 21 Dec 2026 10:00:00 +0000", snippet: "Friday works", unread: true, messages: 2 };
const events = [
  { id: "e1", summary: "Standup", start: { dateTime: "2026-12-21T09:00:00Z" }, end: { dateTime: "2026-12-21T09:15:00Z" }, location: "Room 2", attendees: [{ email: "bo@example.com" }, {}], htmlLink: "https://calendar.example/e1" },
  { id: "e2", start: { date: "2026-12-21" }, end: { date: "2026-12-22" } },
];
const file = { id: "d1", name: "Plan", mimeType: "application/vnd.google-apps.document", modifiedTime: "2026-12-20T08:00:00Z", webViewLink: "https://docs.example/d1" };
const fileItem = { fileId: "d1", name: "Plan", kind: "application/vnd.google-apps.document", modifiedAt: "2026-12-20T08:00:00Z", link: "https://docs.example/d1" };
const added = { title: "Review", start: "2026-12-23T10:00:00+00:00", end: "2026-12-23T10:30:00+00:00", attendees: ["bo@example.com"], description: "Go over the plan" };
const calls = [
  { tool: "mail_search", input: { query: "" }, request: "GET /gmail/v1/users/me/threads", expected: { threads: [summary] } },
  { tool: "mail_read", input: { threadId: "t1" }, request: "GET /gmail/v1/users/me/threads/t1", expected: { thread: summary, messages: [
    { from: "Bo <bo@example.com>", to: account, cc: "", date: "Mon, 21 Dec 2026 09:00:00 +0000", text: "Can we meet Friday?" },
    { from: "Cy <cy@example.com>", to: account, cc: "bo@example.com", date: "Mon, 21 Dec 2026 10:00:00 +0000", text: "Friday works & suits me" }] } },
  { tool: "mail_send", input: { threadId: "t1", to: "cy@example.com", body: "Friday at ten." }, request: "POST /gmail/v1/users/me/messages/send", expected: { sent: true, threadId: "t1" } },
  { tool: "mail_archive", input: { threadId: "t1" }, request: "POST /gmail/v1/users/me/threads/t1/modify", expected: { archived: true } },
  { tool: "calendar_events", input: { from: "2026-12-21T00:00:00Z", to: "2026-12-22T00:00:00Z" }, request: "GET /calendar/v3/calendars/primary/events", expected: { events: [
    { eventId: "e1", title: "Standup", start: "2026-12-21T09:00:00Z", end: "2026-12-21T09:15:00Z", location: "Room 2", attendees: ["bo@example.com"], link: "https://calendar.example/e1" },
    { eventId: "e2", title: "", start: "2026-12-21", end: "2026-12-22", location: "", attendees: [], link: "" }] } },
  { tool: "calendar_add", input: added, request: "POST /calendar/v3/calendars/primary/events", expected: { event: { eventId: "e3", title: "Review", start: added.start, end: added.end, location: "", attendees: ["bo@example.com"], link: "https://calendar.example/e3" } } },
  { tool: "drive_search", input: { query: "plan" }, request: "GET /drive/v3/files", expected: { files: [fileItem] } },
  { tool: "drive_read", input: { fileId: "d1" }, request: "GET /drive/v3/files/d1/export", expected: { file: fileItem, text: "Plan text from the stand in Drive", note: "" } },
];

/** The stand in Google. It answers only the leased token, and keeps what each request asked, never the token. */
const startGoogle = async (tokenOf) => {
  let port = await freePort();
  while (reserved.has(port)) port = await freePort();
  const api = { origin: `http://127.0.0.1:${port}`, calls: [] };
  const answer = (method, url, body) => {
    const query = Object.fromEntries(url.searchParams);
    const route = `${method} ${url.pathname}`;
    if (route === "GET /gmail/v1/users/me/threads") return query.q === "in:inbox" && query.maxResults === "15" ? [200, { threads: [{ id: "t1" }] }] : [400, { error: "q in:inbox and maxResults 15" }];
    if (route === "GET /gmail/v1/users/me/threads/t1") return [200, thread];
    if (route === "POST /gmail/v1/users/me/messages/send") {
      const raw = Buffer.from(body.raw ?? "", "base64url").toString("utf8");
      const [head, text] = raw.split("\r\n\r\n");
      const want = ["To: cy@example.com", "Subject: Re: Plan for Friday", "In-Reply-To: <m2@example.com>", "References: <m1@example.com> <m2@example.com>", "Content-Type: text/plain; charset=UTF-8"];
      return want.every((each) => head.split("\r\n").includes(each)) && Buffer.from(text ?? "", "base64").toString("utf8") === "Friday at ten." && body.threadId === "t1" ? [200, { id: "m3", threadId: "t1" }] : [400, { error: "not a reply in t1" }];
    }
    if (route === "POST /gmail/v1/users/me/threads/t1/modify") return isDeepStrictEqual(body, { removeLabelIds: ["INBOX", "UNREAD"] }) ? [200, { id: "t1" }] : [400, { error: "remove INBOX and UNREAD" }];
    if (route === "GET /calendar/v3/calendars/primary/events") return query.timeMin === "2026-12-21T00:00:00Z" && query.timeMax === "2026-12-22T00:00:00Z" && query.singleEvents === "true" && query.orderBy === "startTime" ? [200, { items: events }] : [400, { error: "times" }];
    if (route === "POST /calendar/v3/calendars/primary/events") {
      const sent = { summary: added.title, start: { dateTime: added.start }, end: { dateTime: added.end }, attendees: [{ email: "bo@example.com" }], description: added.description };
      return query.sendUpdates === "all" && isDeepStrictEqual(body, sent) ? [200, { id: "e3", ...sent, htmlLink: "https://calendar.example/e3" }] : [400, { error: "event" }];
    }
    if (route === "GET /drive/v3/files") return query.q === "fullText contains 'plan' and trashed = false" && query.pageSize === "15" && query.orderBy === undefined ? [200, { files: [file] }] : [400, { error: "drive q" }];
    if (route === "GET /drive/v3/files/d1") return [200, file];
    if (route === "GET /drive/v3/files/d1/export") return query.mimeType === "text/plain" ? [200, "Plan text from the stand in Drive"] : [400, { error: "export type" }];
    return [404, { error: { code: 404 } }];
  };
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const url = new URL(request.url, api.origin);
      let body = {};
      try { body = chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { body = {}; }
      const bearer = request.headers.authorization;
      const leased = tokenOf() !== undefined && bearer === `Bearer ${tokenOf()}`;
      // Discovery documents are fetched with no token; the stand in has none, so only the assistant tools show.
      const discovery = url.pathname.includes("discovery");
      if (!discovery) api.calls.push({ request: `${request.method} ${url.pathname}`, bearer: bearer === undefined ? "none" : leased ? "the leased token" : "another value" });
      const [status, value] = discovery ? [404, { error: { code: 404 } }] : leased ? answer(request.method, url, body) : [401, { error: { code: 401, message: "Request had invalid authentication credentials." } }];
      response.writeHead(status, { "content-type": typeof value === "string" ? "text/plain" : "application/json" });
      response.end(typeof value === "string" ? value : JSON.stringify(value));
    });
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  api.stop = () => new Promise((resolve) => server.close(resolve));
  return api;
};

/** One call from the cloud's server over its own link. The input goes by environment, so no evidence file holds a token. */
const cloud = async (ctx, state, name, actionId, operation, input, shown = input) => {
  const typed = await ctx.type(`node '${client}' call '${state.first.dir}' ${actionId} ${operation} "$INPUT"`, { env: { INPUT: JSON.stringify(input) }, timeoutMs: 120_000 });
  const answer = JSON.parse(typed.out.trim().split("\n").at(-1) || "{}");
  const path = ctx.save(`${name}.json`, `${JSON.stringify({ sent: { schema: "connect.control.v1", actionId, operation, input: shown }, answer, exit: typed.code, stderr: typed.err }, null, 2)}\n`);
  return { ...answer, path };
};
const offerOf = (state, accounts) => ({ connections: accounts.map((each) => ({ ...each, account, apiBases: [state.google.origin], scopes: [`https://www.googleapis.com/auth/${each.service}`], state: "ready" })) });
/** The cloud's held connections.wants, asked again and again, leasing the fake token for 30 minutes to every want. */
const leaser = (ctx, state) => {
  let on = true, round = 0;
  const leased = [];
  const loop = (async () => {
    while (on) {
      round += 1;
      const wanted = await cloud(ctx, state, `wants-${round}`, "connections.wants", "query", {});
      for (const want of wanted.body?.wants ?? []) {
        const input = { wantId: want.wantId, connectionId: want.connectionId, accessToken: state.token, expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(), scopes: want.scopes };
        leased.push(await cloud(ctx, state, `lease-${round}-${want.connectionId}`, "connections.lease", "commit", input, { ...input, accessToken: "[the fake token, not written]" }));
      }
      if (wanted.status !== 200) await pause(1000);
    }
  })();
  return { leased, stop: async () => { on = false; await loop; } };
};
/** OpenCode runs one program in Connect's execute; the stand in model makes the call, then says what came back. */
const run = (ctx, name, code) => {
  const ask = `opencode run -m enclavis-connect/echo 'Use the tool named execute with these exact JSON arguments: ${JSON.stringify({ code })}. Do not merely describe the call.'`;
  return ctx.type(ask, { timeoutMs: 300_000 }).then((done) => ({ done, path: ctx.save(`${name}.txt`, `$ ${ask}\nexit ${done.code}\n--- stdout\n${done.out}\n--- stderr\n${done.err}`) }));
};
// The program's answer travels URI encoded between two marks, so the harness's own quoting cannot change it.
const wrap = (value) => `"GOT:" + encodeURIComponent(JSON.stringify(${value})) + ":END"`;
const unwrap = (out) => { const found = /GOT:([^:\s]*):END/.exec(out); try { return found === null ? undefined : JSON.parse(decodeURIComponent(found[1])); } catch { return undefined; } };
const listCode = (labels) => `const out = {}; for (const label of ${JSON.stringify(labels)}) { const page = await catalogue.search({ resourceKind: "tool", sourceLabel: label, limit: 50 }); for (const item of page.items) { const described = await catalogue.describe({ path: item.path }); out[item.path] = { description: described.description, inputSchema: described.inputSchema }; } } return ${wrap("out")};`;
/** What OpenCode lists for the Google accounts, path by path. */
const listed = async (ctx, name, labels) => {
  const { done, path } = await run(ctx, name, listCode(labels));
  const seen = unwrap(done.out);
  if (seen === undefined) fail("OpenCode did not get a list back from Connect.", path);
  return { seen, path };
};
// Connect's governance asks the owner before any call that changes something (a POST), as for every other source.
const writes = new Set(["mail_send", "mail_archive", "calendar_add"]);
/** Waits until Connect lists the write as waiting for the owner, then allows it once from the owner terminal. */
const allowOnce = async (ctx, tool, asking) => {
  for (let tries = 0; tries < 90; tries += 1) {
    const status = await ctx.type("enclavis-connect status");
    const held = (JSON.parse(status.out || "{}").pendingApprovals ?? []).find((each) => JSON.stringify(each).includes(tool));
    if (held !== undefined) {
      const listed = ctx.save(`${tool}-waiting.txt`, `$ enclavis-connect status\n${status.out}`);
      const decision = JSON.stringify({ invocationId: held.invocationId, continuationId: held.continuationId, decision: "approve" });
      const allowed = await ctx.type(`enclavis-connect control invocations.resume resume '${decision}' --confirm`, { timeoutMs: 120_000 });
      const path = ctx.save(`${tool}-allowed.txt`, `$ enclavis-connect control invocations.resume resume '${decision}' --confirm\nexit ${allowed.code}\n${allowed.out}\n${allowed.err}`);
      if (allowed.code !== 0) fail(`The owner could not allow ${tool}.`, listed, path);
      return [listed, path];
    }
    const ended = await Promise.race([asking, pause(2_000)]);
    if (ended) fail(`OpenCode ended before Connect asked the owner about ${tool}.`, ended.path);
  }
  fail(`Connect did not ask the owner about ${tool} in three minutes.`);
};
const expectedFor = (owners) => Object.fromEntries(Object.entries(tools).filter(([, tool]) => owners.includes(tool.owner)).map(([name, tool]) => [pathOf(tool.owner, name), { description: tool.description, inputSchema: tool.inputSchema }]));
const status = async (ctx, state, name) => {
  const asked = await cloud(ctx, state, name, "connect.status", "query", {});
  const body = asked.body ?? {};
  const shaped = asked.status === 200 && Object.keys(body).sort().join() === "at,schema,tools" && body.schema === "ConnectStatusV1" && !Number.isNaN(Date.parse(body.at)) && Object.keys(body.tools ?? {}).join() === "google" && Array.isArray(body.tools.google);
  if (!shaped) fail("connect.status did not answer ConnectStatusV1 with at and tools.google.", asked.path);
  return { google: [...body.tools.google].sort(), path: asked.path };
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
    user: "Before any offer, the cloud asks connect.status, as it does before each of its own Google calls. The member's Enclavis web, a phone kind device, asks the same.",
    see: "The cloud gets ConnectStatusV1 with an empty tools.google, so it would make the call itself. The web is refused with 403.",
    run: async (ctx, state) => {
      const before = await status(ctx, state, "status-before-offer");
      if (before.google.length !== 0) fail("connect.status lists Google tools before any offer.", before.path);
      const phone = await state.browser.evaluate("control(\"connect.status\", \"query\", {})");
      const refused = ctx.save("status-from-phone.json", `${JSON.stringify({ sent: { actionId: "connect.status", operation: "query", input: {} }, answer: phone }, null, 2)}\n`);
      if (phone?.status !== 403) fail("A phone kind device got an answer to connect.status.", refused);
      return [before.path, refused];
    },
  },
  {
    setup: "Connect has the loopback model, and OpenCode is attached. The stand in model says what a tool answered.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      const words = (content) => typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join(" ");
      state.fixtures.model.reply = (sent) => sent.messages?.at(-1)?.role === "tool" ? `Connect answered: ${words(sent.messages.at(-1).content).replace(/\s+/g, " ").slice(0, 60000)}` : undefined;
      return [...await connectModelAndNotes(ctx, state.fixtures), ...await attach(ctx, "opencode")];
    },
  },
  {
    user: `The member's Enclavis offers this Mac Gmail and Google Calendar for ${account} (Nango's google-mail and google-calendar), ready. OpenCode lists the tools of both accounts and of a Drive account, with their descriptions and input schemas. The cloud asks connect.status.`,
    see: "OpenCode sees mail_search, mail_read, mail_send and mail_archive on the Gmail account and calendar_events and calendar_add on the Calendar account, each with the cloud's description and input schema, and no Drive tools. connect.status lists the same six names.",
    run: async (ctx, state) => {
      const offered = await cloud(ctx, state, "offer-mail-calendar", "connections.offer", "commit", offerOf(state, [mail, calendar]));
      if (offered.status !== 200 || offered.body?.accepted !== 2) fail("Connect did not accept the offer.", offered.path);
      const { seen, path } = await listed(ctx, "opencode-lists-six", [mail, calendar, drive].map(labelOf));
      const shown = ctx.save("tools-seen-six.json", `${JSON.stringify({ seen, expected: expectedFor([mail, calendar]) }, null, 2)}\n`);
      if (!isDeepStrictEqual(seen, expectedFor([mail, calendar]))) fail("OpenCode does not see exactly the six Gmail and Calendar tools with the cloud's descriptions and schemas.", path, shown);
      const after = await status(ctx, state, "status-after-offer");
      if (!isDeepStrictEqual(after.google, ["calendar_add", "calendar_events", "mail_archive", "mail_read", "mail_search", "mail_send"])) fail("connect.status does not list the six tools Connect serves.", after.path);
      return [offered.path, path, shown, after.path];
    },
  },
  {
    user: "The member also connects Google Drive in Enclavis, so the next offer adds it. OpenCode lists the tools again, and the cloud asks connect.status.",
    see: "OpenCode now sees all eight tools, drive_search and drive_read on the Drive account. connect.status lists all eight.",
    run: async (ctx, state) => {
      const offered = await cloud(ctx, state, "offer-with-drive", "connections.offer", "commit", offerOf(state, [mail, calendar, drive]));
      if (offered.status !== 200 || offered.body?.accepted !== 3) fail("Connect did not accept the offer with Drive.", offered.path);
      const { seen, path } = await listed(ctx, "opencode-lists-eight", [mail, calendar, drive].map(labelOf));
      const shown = ctx.save("tools-seen-eight.json", `${JSON.stringify({ seen, expected: expectedFor([mail, calendar, drive]) }, null, 2)}\n`);
      if (!isDeepStrictEqual(seen, expectedFor([mail, calendar, drive]))) fail("OpenCode does not see exactly the eight Google tools.", path, shown);
      const after = await status(ctx, state, "status-with-drive");
      if (!isDeepStrictEqual(after.google, Object.keys(tools).sort())) fail("connect.status does not list the eight tools.", after.path);
      return [offered.path, path, shown, after.path];
    },
  },
  {
    user: "The cloud holds connections.wants open and leases the member's token to each want. The owner asks OpenCode to use each of the eight tools in turn: search the inbox, read the thread, reply in it, archive it, list a day's events, add an event, search Drive for plan and read the file.",
    see: "Each call reaches the stand in Google with the leased token, at the path the cloud's own tool uses, and OpenCode gets back the cloud's answer shape: threads, a thread with its messages, sent, archived, events, the new event, files and the file's text.",
    run: async (ctx, state) => {
      const lessor = leaser(ctx, state);
      const evidence = [];
      try {
        for (const call of calls) {
          const before = state.google.calls.length;
          const code = `try { const done = await catalogue.invoke({ path: "${pathOf(tools[call.tool].owner, call.tool)}", input: ${JSON.stringify(call.input)} }); return ${wrap("done")}; } catch (error) { return String(error && error.message || error); }`;
          const asking = run(ctx, `opencode-${call.tool}`, code);
          if (writes.has(call.tool)) evidence.push(...await allowOnce(ctx, call.tool, asking));
          const { done, path } = await asking;
          evidence.push(path);
          const got = unwrap(done.out);
          // Code mode hands a program the tool's answer as inline JSON, in Connect's canonical key order.
          const inline = got?.output?.kind === "inline_json" ? got.output.canonicalJson : undefined;
          const answer = inline === undefined ? got?.output ?? got : JSON.parse(inline);
          const made = state.google.calls.slice(before);
          const seen = ctx.save(`google-saw-${call.tool}.json`, `${JSON.stringify({ requests: made, answer, expected: call.expected }, null, 2)}\n`);
          evidence.push(seen);
          if (made.length === 0 || made.some((each) => each.bearer !== "the leased token")) fail(`${call.tool} did not reach Google with the leased token.`, path, seen);
          if (!made.some((each) => each.request === call.request)) fail(`${call.tool} did not make the request the cloud's tool makes (${call.request}).`, path, seen);
          if (!isDeepStrictEqual(answer, call.expected)) fail(`${call.tool} did not answer in the cloud's shape.`, path, seen);
        }
      } finally { await lessor.stop(); }
      const leases = ctx.save("leases.json", `${JSON.stringify(lessor.leased.map((each) => ({ status: each.status, path: each.path })), null, 2)}\n`);
      if (lessor.leased.length === 0 || lessor.leased.some((each) => each.status !== 200)) fail("The cloud's leases were not taken.", leases);
      return [...evidence, leases];
    },
  },
  {
    user: "Types: enclavis-connect log",
    see: `Activity shows each of the eight tools in words (Mail search, Mail read, Mail send, Mail archive, Calendar events, Calendar add, Drive search, Drive read) as OpenCode's, done, with Used ${account} from Enclavis; the three writes say approved by you.`,
    run: async (ctx) => {
      const log = await ctx.check("activity", "enclavis-connect log --limit 60", [`Used ${account} from Enclavis`]);
      // Activity names each tool in words: mail_search is Mail search.
      const said = (tool) => `${tool[0].toUpperCase()}${tool.slice(1).replace("_", " ")}`;
      const missing = Object.keys(tools).filter((tool) => !log.out.includes(`OpenCode  |  ${said(tool)}  |  Used ${account} from Enclavis  |  done`));
      if (missing.length > 0) fail(`Activity does not show ${missing.join(", ")} as a done use of ${account} from Enclavis.`, log.path);
      const unasked = [...writes].filter((tool) => !new RegExp(`OpenCode {2}\\| {2}${said(tool)} {2}\\| {2}Used .* {2}\\| {2}done {2}\\| {2}\\d+ ms {2}\\| {2}approved by you`).test(log.out));
      if (unasked.length > 0) fail(`Activity does not show ${unasked.join(", ")} as approved by you.`, log.path);
      return log.path;
    },
  },
  {
    user: "The team cloud sends activity.key_uses with no cursor.",
    see: "Eight uses, one per tool in the order OpenCode called them, each naming its Enclavis connection and service, OpenCode, the computer and the tool's name as the action. No value.",
    run: async (ctx, state) => {
      const got = await cloud(ctx, state, "key-uses", "activity.key_uses", "query", { after: null, limit: 50 });
      const uses = got.body?.uses ?? [];
      const owners = calls.map((call) => tools[call.tool].owner);
      if (got.status !== 200 || uses.map((use) => use.action).join() !== calls.map((call) => call.tool).join()) fail("activity.key_uses does not hold exactly one use per Google tool, in order.", got.path);
      if (uses.some((use, at) => use.connectionId !== owners[at].connectionId || use.service !== owners[at].service || use.who !== "OpenCode" || use.where !== "computer" || use.status !== "answered")) fail("A Google tool use does not name its connection, service, OpenCode, the computer and its answer.", got.path);
      return got.path;
    },
  },
  {
    user: "The member stops sharing the accounts: the cloud sends an offer with no connections. OpenCode lists the Google tools again, and the cloud asks connect.status.",
    see: "OpenCode sees no Google tools, and connect.status lists none, so the cloud makes its own calls again.",
    run: async (ctx, state) => {
      const emptied = await cloud(ctx, state, "offer-empty", "connections.offer", "commit", { connections: [] });
      if (emptied.status !== 200 || emptied.body?.accepted !== 0) fail("Connect did not accept the empty offer.", emptied.path);
      const { seen, path } = await listed(ctx, "opencode-lists-none", [mail, calendar, drive].map(labelOf));
      if (Object.keys(seen).length !== 0) fail("OpenCode still sees Google tools with no offer.", path);
      const after = await status(ctx, state, "status-after-empty-offer");
      if (after.google.length !== 0) fail("connect.status still lists Google tools with no offer.", after.path);
      return [emptied.path, path, after.path];
    },
  },
  {
    user: "Searches every file of the scratch run, the Connect data folder, its logs and database included, and every answer OpenCode printed, for the fake token. A copy of the token planted in one file first shows the search finds it.",
    see: "The search finds the token only in the planted file.",
    run: async (ctx, state) => {
      const planted = join(ctx.dir, "grep-control");
      mkdirSync(planted, { recursive: true, mode: 0o700 });
      writeFileSync(join(planted, "planted.txt"), `${state.token}\n`);
      const found = await ctx.type(`/usr/bin/grep -rlaF -e "$TOKEN" '${ctx.dir}'`, { env: { TOKEN: state.token }, timeoutMs: 120_000 });
      const files = found.out.trim().split("\n").filter(Boolean);
      const path = ctx.save("token-search.txt", `searched ${ctx.dir} for the fake token\nfiles holding it:\n${files.join("\n")}\n`);
      if (!files.includes(join(planted, "planted.txt"))) fail("The search did not find the planted token, so it proves nothing.", path);
      if (files.length !== 1) fail("The token was written outside the planted file.", path);
      return path;
    },
  },
];
