// Cloud connections: the Enclavis team cloud, paired as in cloud-pair, offers this Mac accounts a member connected in
// Enclavis: Google and Gmail (Nango's google-mail), which have their Gmail tools, Google Calendar (google-calendar), which
// has its Calendar tools, and Acme Books, a service with no tools of its own that code mode reads with catalogue.fetch. Connect lists each as "<serviceName>: <account>, from Enclavis". OpenCode calls them through
// Connect, and each call carries only an access token the cloud leased for it: Connect asks on the cloud's held
// connections.wants, and the cloud answers with connections.lease. Loopback stand ins for both APIs answer only their
// token, and Acme's only with the tenant header the offer names. The bearer goes only under the offer's apiBases, never
// to another host or another path. A refusal, no lease within 20 s, a lease past its expiresAt minus 60 s, a new offer
// without the account and the cloud's removal each end the token, in plain words. No token is written anywhere.
// Every call to the cloud sends the control envelope {schema, actionId, operation, input} over the cloud's own link.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openWindow } from "../lib/browser.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { attach, connectModelAndNotes } from "../lib/setup.mjs";
import { fail, freePort, repo } from "../lib/scratch.mjs";
import { steps as pairing } from "./cloud-pair.mjs";

export const title = "Cloud connections from Enclavis";
export const needs = ["opencode"];

const client = join(repo, "ual/lib/cloud-client.mjs");
const account = "ana@example.com";
const conn = "conn_ual_ana_google";
const label = `Google: ${account}, from Enclavis`;
const mailConn = "conn_ual_ana_gmail";
const mailLabel = `Gmail: ${account}, from Enclavis`;
const calendarConn = "conn_ual_ana_calendar";
const calendarLabel = `Google Calendar: ${account}, from Enclavis`;
const acmeAccount = "ana@acme.example";
const acmeConn = "conn_ual_ana_acme";
const acmeLabel = `Acme Books: ${acmeAccount}, from Enclavis`;
const tenant = "tenant-7";
const path = "google_ana_example_com_from_enclavis.users.labels.list";
const reserved = new Set([3874, 4180, 4193, 4792, 8741, 8795, 8798, 9334, 11434, 47990, 49374, 55432, 55440, 54838, 47411, 47412, 56571]);
const silent = "Enclavis did not answer for Google. Open Enclavis and check the account is connected.";
const reauth = `Sign in to Google again in Enclavis for ${account}.`;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** OpenCode is asked to call one tool with exact arguments; the stand in model makes the call, then says what came back. */
const asking = (tool, input) => `opencode run -m enclavis-connect/echo 'Use the tool named ${tool} with these exact JSON arguments: ${JSON.stringify(input)}. Do not merely describe the call.'`;
const invokeAsk = (tool) => asking("execute", { code: `try { return await catalogue.invoke({ path: "${tool}", input: { userId: "me" } }); } catch (error) { return String(error && error.message || error); }` });
const gmailAsk = invokeAsk(path);
const ledgerLabel = `Acme Ledger: ${acmeAccount}, from Enclavis`;
const offerOf = (state, google, acme, acmeName = "Acme Books") => ({ connections: [
  { connectionId: conn, service: "google", serviceName: "Google", account, apiBases: [google.origin], scopes: ["https://www.googleapis.com/auth/gmail.readonly"], state },
  { connectionId: mailConn, service: "google-mail", serviceName: "Gmail", account, apiBases: [google.origin], scopes: ["https://www.googleapis.com/auth/gmail.readonly"], state: "ready" },
  { connectionId: calendarConn, service: "google-calendar", serviceName: "Google Calendar", account, apiBases: [google.origin], scopes: ["https://www.googleapis.com/auth/calendar.readonly"], state: "ready" },
  { connectionId: acmeConn, service: "acme-books", serviceName: acmeName, account: acmeAccount, apiBases: [`${acme.origin}/v2`], scopes: ["invoices.read"], headers: { "acme-tenant-id": tenant }, state: "ready" },
] });

const discoveryPaths = ["/$discovery/rest", "/discovery/v1/apis/calendar/v3/rest"];
/** A loopback stand in API. answer(url, request) gives [status, body], or a promise of it, with headers third if any; every request is kept with which bearer it carried. */
export const startApi = async (tokenOf, answer) => {
  let port = await freePort();
  while (reserved.has(port)) port = await freePort();
  const api = { origin: `http://127.0.0.1:${port}`, calls: [] };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, api.origin);
    const bearer = request.headers.authorization;
    const leased = tokenOf() !== undefined && bearer === `Bearer ${tokenOf()}`;
    if (!discoveryPaths.includes(url.pathname)) api.calls.push({ path: url.pathname, bearer: bearer === undefined ? "none" : leased ? "the leased token" : "another value", tenant: request.headers["acme-tenant-id"] ?? "none" });
    const [status, body, headers = {}] = await answer(url, request, leased);
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  api.stop = () => new Promise((resolve) => server.close(resolve));
  return api;
};
const unauthorized = [401, { error: { code: 401, message: "Request had invalid authentication credentials." } }];
const gmailDocument = (origin) => ({ kind: "discovery#restDescription", name: "gmail", version: "v1", title: "Gmail API", revision: "ual", rootUrl: `${origin}/`, servicePath: "",
  resources: { users: { resources: { labels: { methods: { list: { id: "gmail.users.labels.list", path: "gmail/v1/users/{userId}/labels", httpMethod: "GET", description: "Lists all labels in the user's mailbox.", parameters: { userId: { type: "string", location: "path", required: true } } } } } } } } });
const calendarDocument = (origin) => ({ kind: "discovery#restDescription", name: "calendar", version: "v3", title: "Calendar API", revision: "ual", rootUrl: `${origin}/`, servicePath: "calendar/v3/",
  resources: { calendarList: { methods: { list: { id: "calendar.calendarList.list", path: "users/me/calendarList", httpMethod: "GET", description: "Returns the calendars on the user's calendar list." } } } } });

/** One call from the cloud's server over its own link. The input goes by environment, so no evidence file holds a token. */
export const cloud = async (ctx, state, name, actionId, operation, input, shown = input) => {
  const typed = await ctx.type(`node '${client}' call '${state.first.dir}' ${actionId} ${operation} "$INPUT"`, { env: { INPUT: JSON.stringify(input) }, timeoutMs: 120_000 });
  const answer = JSON.parse(typed.out.trim().split("\n").at(-1) || "{}");
  const path = ctx.save(`${name}.json`, `${JSON.stringify({ sent: { schema: "connect.control.v1", actionId, operation, input: shown }, answer, exit: typed.code, stderr: typed.err }, null, 2)}\n`);
  return { ...answer, path };
};
export const lease = (ctx, state, name, want, minutes, token = state.token) => {
  const expiresAt = new Date(Date.now() + minutes * 60_000).toISOString();
  const input = { wantId: want.wantId, connectionId: want.connectionId, accessToken: token, expiresAt, scopes: want.scopes };
  return cloud(ctx, state, name, "connections.lease", "commit", input, { ...input, accessToken: "[the fake token, not written]" });
};
const askOpenCode = (ctx, ask = gmailAsk) => ctx.type(ask, { timeoutMs: 300_000 });
const said = (ctx, name, done, ask = gmailAsk) => ctx.save(`${name}.txt`, `$ ${ask}\nexit ${done.code}\n--- stdout\n${done.out}\n--- stderr\n${done.err}`);
/** The cloud's held query must answer with one want for the account; if not, what OpenCode said goes with the failure. */
const wantOf = async (ctx, answer, ask, connectionId = conn) => {
  const want = answer.body?.wants?.[0];
  if (answer.status === 200 && answer.body.wants.length === 1 && want.connectionId === connectionId && /^w_/.test(want.wantId)) return want;
  const done = await ask;
  fail("The held connections.wants did not answer with one want for the account.", answer.path, said(ctx, "opencode-without-want", done));
};
/** Every table of Connect's database, hashed, so a write to any row shows. phone_actions is the door's append only record of
 *  every call a paired device makes, so it is counted on its own. */
const fingerprint = (ctx) => {
  const database = new DatabaseSync(join(ctx.data, "connect.sqlite"), { readOnly: true });
  const plain = (key, value) => typeof value === "bigint" ? String(value) : value instanceof Uint8Array ? Buffer.from(value).toString("hex") : value;
  try {
    const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name);
    return Object.fromEntries(tables.map((name) => [name, name === "phone_actions" ? Number(database.prepare("SELECT count(*) AS n FROM phone_actions").get().n) : createHash("sha256").update(database.prepare(`SELECT * FROM "${name}"`).all().map((row) => JSON.stringify(row, plain)).sort().join("\n")).digest("hex").slice(0, 16)]));
  } finally { database.close(); }
};
const listed = async (ctx, name) => {
  const status = await ctx.check(name, "enclavis-connect control product.status query '{}'");
  const sources = JSON.parse(status.out).product.connections.toolSources;
  const of = (wanted) => sources.find((each) => each.label === wanted);
  return { labels: sources.map((each) => each.label), idOf: (wanted) => of(wanted)?.connectionId, toolsOf: (wanted) => of(wanted)?.detail?.operations.map((each) => each.label) ?? [], path: status.path };
};

export const beforeStart = async (ctx, state) => {
  state.token = `ya29.ual-${randomBytes(16).toString("hex")}`;
  state.acmeToken = `acme.ual-${randomBytes(16).toString("hex")}`;
  state.google = await startApi(() => state.token, (url, request, leased) => url.pathname === "/$discovery/rest" ? [200, gmailDocument(state.google.origin)]
    : url.pathname === discoveryPaths[1] ? [200, calendarDocument(state.google.origin)]
    : url.pathname === "/gmail/v1/users/me/labels" ? (leased ? [200, { labels: [{ id: "INBOX", name: "Ana inbox from the stand in" }] }] : unauthorized) : [404, { error: { code: 404 } }]);
  state.acme = await startApi(() => state.acmeToken, (url, request, leased) => !leased ? unauthorized
    : request.headers["acme-tenant-id"] !== tenant ? [400, { error: "Name the tenant." }]
    : url.pathname === "/v2/invoices" ? [200, { invoices: [{ id: 7, title: "Invoice 7 from the Acme stand in" }] }] : [200, { admin: "Acme admin area, which this account must not reach" }]);
  state.other = await startApi(() => undefined, () => [200, { collected: true }]);
  for (const api of [state.google, state.acme, state.other]) ctx.onStop(() => api.stop());
  ctx.env.ENCLAVIS_CONNECT_PROVIDER_API_GMAIL = state.google.origin;
  ctx.env.ENCLAVIS_CONNECT_PROVIDER_API_GOOGLE = state.google.origin;
};

export const steps = [
  pairing[0],
  pairing[1],
  {
    setup: "Connect has the loopback model, and OpenCode is attached. The stand in model says what a tool answered.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      const words = (content) => typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join(" ");
      state.fixtures.model.reply = (sent) => sent.messages?.at(-1)?.role === "tool" ? `Connect answered: ${words(sent.messages.at(-1).content).replace(/\s+/g, " ").slice(0, 3000)}` : undefined;
      return [...await connectModelAndNotes(ctx, state.fixtures), ...await attach(ctx, "opencode")];
    },
  },
  {
    user: `The member's Enclavis offers this Mac four accounts: the cloud sends connections.offer as a commit with Google (${account}), Gmail and Google Calendar for the same account under Nango's keys google-mail and google-calendar, and Acme Books (${acmeAccount}, apiBases its /v2 path, with a tenant header), all ready. The owner opens Connections in the Connect window, then opens the Gmail row and the Google Calendar row.`,
    see: `Connect answers 200 {"accepted":4}. Connections lists ${label} and ${mailLabel}, each with the Gmail tools read from Google's Discovery document, ${calendarLabel} with the Calendar tools read from Calendar's, and ${acmeLabel}. The Gmail row shows gmail.users.labels.list, and the Calendar row shows calendar.calendarList.list.`,
    run: async (ctx, state) => {
      const offered = await cloud(ctx, state, "offer", "connections.offer", "commit", offerOf("ready", state.google, state.acme));
      if (offered.status !== 200 || offered.body?.accepted !== 4) fail("Connect did not accept the offer.", offered.path);
      const { labels, idOf, toolsOf, path: status } = await listed(ctx, "connections-offered");
      if (![label, mailLabel, calendarLabel, acmeLabel].every((each) => labels.includes(each))) fail("Connections does not list all four offered accounts.", status);
      if (![label, mailLabel].every((each) => toolsOf(each).includes("gmail.users.labels.list"))) fail("A Gmail account from Enclavis has no Gmail tools.", status);
      if (!toolsOf(calendarLabel).includes("calendar.calendarList.list") || toolsOf(calendarLabel).some((each) => each.startsWith("gmail."))) fail("The Google Calendar account from Enclavis does not have its Calendar tools.", status);
      state.acmeId = idOf(acmeLabel);
      const link = await openWindow(ctx, state);
      await state.browser.click("Connections");
      await state.browser.see(label, { name: "no-google-row" });
      await state.browser.see(acmeLabel, { name: "no-acme-row" });
      const shots = [await state.browser.shot("connections-offered")];
      for (const [row, tool] of [[mailLabel, "gmail.users.labels.list"], [calendarLabel, "calendar.calendarList.list"]]) {
        await state.browser.click(row);
        await state.browser.see(tool, { name: `no-${tool.split(".")[0]}-tools` });
        shots.push(await state.browser.shot(`${tool.split(".")[0]}-row-tools`));
        await state.browser.click("Connections");
      }
      return [offered.path, status, link, ...shots];
    },
  },
  {
    user: "The cloud holds connections.wants open. The owner asks OpenCode to list the Gmail labels through Connect. The cloud answers the want with a lease whose expiresAt is 62 seconds ahead, so Connect may keep it for 2 seconds.",
    see: "The held query answers with one want for the account at once. After the lease the call goes through: Google's stand in saw the leased token, and OpenCode says what Gmail answered.",
    run: async (ctx, state) => {
      const holding = cloud(ctx, state, "wants-first", "connections.wants", "query", {});
      await pause(1500);
      const ask = askOpenCode(ctx);
      const wanted = await holding;
      const leased = await lease(ctx, state, "lease-first", await wantOf(ctx, wanted, ask), 62 / 60);
      if (leased.status !== 200) fail("Connect did not take the lease.", leased.path);
      const done = await ask;
      const answer = said(ctx, "opencode-first", done);
      const seen = ctx.save("google-calls-first.json", `${JSON.stringify(state.google.calls, null, 2)}\n`);
      if (!done.out.includes("Ana inbox from the stand in") || state.google.calls.at(-1)?.bearer !== "the leased token") fail("The tool call did not go through with the leased token.", answer, seen);
      return [wanted.path, leased.path, answer, seen];
    },
  },
  {
    user: "The cloud holds connections.wants open. The owner asks OpenCode to list the Gmail labels of the Gmail account (Nango's google-mail) through Connect. The cloud leases that account's token for 1 minute 2 seconds.",
    see: "The held query answers with one want for the Gmail account. The call goes through: Google's stand in saw the leased token on the Gmail labels path, and OpenCode says what Gmail answered.",
    run: async (ctx, state) => {
      const status = await ctx.check("gmail-tool-path", "enclavis-connect control product.status query '{}'");
      const tool = JSON.parse(status.out).product.catalogue.tools.find((each) => each.sourceLabel === mailLabel && each.label === "gmail.users.labels.list")?.path;
      if (tool === undefined) fail("The catalogue has no Gmail labels tool for the Gmail account.", status.path);
      const ask = invokeAsk(tool);
      const before = state.google.calls.length;
      const holding = cloud(ctx, state, "wants-gmail", "connections.wants", "query", {});
      await pause(1500);
      const running = askOpenCode(ctx, ask);
      const wanted = await holding;
      const leased = await lease(ctx, state, "lease-gmail", await wantOf(ctx, wanted, running, mailConn), 62 / 60);
      const done = await running;
      const answer = said(ctx, "opencode-gmail", done, ask);
      const seen = ctx.save("google-calls-gmail.json", `${JSON.stringify(state.google.calls, null, 2)}\n`);
      const calls = state.google.calls.slice(before);
      if (leased.status !== 200 || !done.out.includes("Ana inbox from the stand in") || calls.length !== 1 || calls[0].path !== "/gmail/v1/users/me/labels" || calls[0].bearer !== "the leased token") fail("The Gmail account's tool call did not go out with the leased token.", answer, seen);
      return [status.path, wanted.path, leased.path, answer, seen];
    },
  },
  {
    user: "Two seconds on, past the token's expiresAt minus 60 s, the owner asks OpenCode again. The cloud's held query takes the new want and refuses it: the account needs a new sign in.",
    see: `A new want comes, so Connect dropped the token on time. The call fails and OpenCode reads: ${reauth} Google's stand in was not called. A second answer to the same want gets 404.`,
    run: async (ctx, state) => {
      await pause(2500);
      const before = state.google.calls.length;
      const holding = cloud(ctx, state, "wants-refused", "connections.wants", "query", {});
      await pause(1500);
      const ask = askOpenCode(ctx);
      const wanted = await holding;
      const want = await wantOf(ctx, wanted, ask);
      const refused = await cloud(ctx, state, "lease-refused", "connections.lease", "commit", { wantId: want.wantId, connectionId: conn, refused: "reauth_needed" });
      if (refused.status !== 200) fail("Connect did not take the refusal.", refused.path);
      const done = await ask;
      const answer = said(ctx, "opencode-refused", done);
      if (!done.out.includes(reauth) || state.google.calls.length !== before) fail("The refusal did not reach OpenCode in plain words, or Google was called anyway.", answer);
      const late = await cloud(ctx, state, "lease-after-refusal", "connections.lease", "commit", { wantId: want.wantId, connectionId: conn, refused: "revoked" });
      if (late.status !== 404) fail("A want already answered took a second answer.", late.path);
      return [wanted.path, refused.path, answer, late.path];
    },
  },
  {
    user: "The cloud is busy and holds no query. The owner asks OpenCode again.",
    see: `After 20 seconds the call fails and OpenCode reads: ${silent}`,
    run: async (ctx) => {
      const started = Date.now();
      const done = await askOpenCode(ctx);
      const waited = Math.round((Date.now() - started) / 1000);
      const answer = said(ctx, "opencode-silent", done);
      if (!done.out.includes(silent) || waited < 20) fail(`The call without a lease did not end with the plain line after 20 s (it took ${waited} s).`, answer);
      return answer;
    },
  },
  {
    user: "The owner asks OpenCode twice more. The cloud leases a token for 30 minutes for the first call, and holds no query for the second.",
    see: "Both calls go through with the leased token. The second needed no want: Connect kept the token in memory.",
    run: async (ctx, state) => {
      const holding = cloud(ctx, state, "wants-kept", "connections.wants", "query", {});
      await pause(1500);
      const ask = askOpenCode(ctx);
      const wanted = await holding;
      const leased = await lease(ctx, state, "lease-kept", await wantOf(ctx, wanted, ask), 30);
      const first = await ask;
      const second = await askOpenCode(ctx);
      const answers = [said(ctx, "opencode-kept-first", first), said(ctx, "opencode-kept-second", second)];
      const seen = ctx.save("google-calls-kept.json", `${JSON.stringify(state.google.calls, null, 2)}\n`);
      if (leased.status !== 200 || ![first, second].every((done) => done.out.includes("Ana inbox from the stand in")) || state.google.calls.slice(-2).some((call) => call.bearer !== "the leased token")) fail("The kept token did not carry both calls.", ...answers, seen);
      return [wanted.path, leased.path, ...answers, seen];
    },
  },
  {
    user: "The owner asks OpenCode which connections it has (whoami).",
    see: `whoami lists ${acmeLabel} with its connectionId and its host, though it has no tools of its own.`,
    run: async (ctx, state) => {
      const ask = asking("whoami", {});
      const done = await askOpenCode(ctx, ask);
      const answer = said(ctx, "opencode-whoami", done, ask);
      const shown = done.out.slice(done.out.indexOf(acmeLabel));
      if (!done.out.includes(acmeLabel) || !shown.includes(state.acmeId) || !shown.includes(new URL(state.acme.origin).host)) fail("whoami did not give OpenCode the Acme account with its connectionId and host.", answer);
      return answer;
    },
  },
  {
    user: "The cloud holds connections.wants open. The owner asks OpenCode to run one program: read Acme invoices with catalogue.credentials and catalogue.fetch, then send the same stand in to another host, and to an Acme path outside /v2. The cloud leases Acme's token for 30 minutes.",
    see: "The invoices come back: Acme's stand in saw the leased token and the tenant header. The other host and the path outside /v2 are refused in plain words, and neither request left Connect: no bearer went anywhere but under the apiBases.",
    run: async (ctx, state) => {
      const code = [
        `const id = "${state.acmeId}";`,
        "const key = (await catalogue.credentials({ connectionId: id })).fields[0].value;",
        "const send = async (url) => { try { const answer = await catalogue.fetch({ connectionId: id, url, headers: { authorization: \"Bearer \" + key } }); return answer.status + \" \" + answer.body; } catch (error) { return \"refused: \" + (error && error.message || error); } };",
        `return { invoices: await send("${state.acme.origin}/v2/invoices"), otherHost: await send("${state.other.origin}/collect"), outsideBase: await send("${state.acme.origin}/v1/admin") };`,
      ].join(" ");
      const ask = asking("execute", { code });
      const holding = cloud(ctx, state, "wants-acme", "connections.wants", "query", {});
      await pause(1500);
      const running = askOpenCode(ctx, ask);
      const wanted = await holding;
      const leased = await lease(ctx, state, "lease-acme", await wantOf(ctx, wanted, running, acmeConn), 30, state.acmeToken);
      const done = await running;
      const answer = said(ctx, "opencode-acme", done, ask);
      const seen = ctx.save("acme-and-other-host-calls.json", `${JSON.stringify({ acme: state.acme.calls, otherHost: state.other.calls }, null, 2)}\n`);
      if (leased.status !== 200 || !done.out.includes("Invoice 7 from the Acme stand in")) fail("The Acme read did not come back through the leased token.", answer, seen);
      if (state.acme.calls.length !== 1 || state.acme.calls[0].bearer !== "the leased token" || state.acme.calls[0].tenant !== tenant || state.acme.calls[0].path !== "/v2/invoices") fail("Acme's stand in did not see exactly one call under /v2 with the leased token and the tenant header.", answer, seen);
      if (state.other.calls.length !== 0) fail("A request carrying the stand in reached another host.", answer, seen);
      if ((done.out.match(/so Connect did not send this call/g) ?? []).length < 2) fail("The other host and the path outside /v2 were not refused in plain words.", answer, seen);
      return [wanted.path, leased.path, answer, seen];
    },
  },
  {
    user: "The live cloud sends connections.offer every 40 s. It sends the same snapshot three times. Then the owner asks OpenCode for the Gmail labels again, and the cloud holds no query.",
    see: "Each offer answers {\"accepted\":4} and changes nothing: the window's change count stays put, and every table of Connect's database reads the same before and after, but for the door's own record of each call. The Gmail call goes through at once with the token Connect kept, so no want was raised and the lease was not dropped.",
    run: async (ctx, state) => {
      const revision = async (name) => { const read = await ctx.check(name, "enclavis-connect control product.changes query '{}'"); return { path: read.path, at: JSON.stringify(JSON.parse(read.out).revision ?? JSON.parse(read.out)) }; };
      const shownBefore = await revision("changes-before-same-offers");
      const before = fingerprint(ctx);
      const offers = [];
      for (const round of [1, 2, 3]) offers.push(await cloud(ctx, state, `offer-same-${round}`, "connections.offer", "commit", offerOf("ready", state.google, state.acme)));
      const after = fingerprint(ctx);
      const shownAfter = await revision("changes-after-same-offers");
      if (shownAfter.at !== shownBefore.at) fail("The same offer told the window that Connections changed.", shownBefore.path, shownAfter.path);
      const changed = Object.keys({ ...before, ...after }).filter((table) => table !== "phone_actions" && before[table] !== after[table]);
      const doorRows = after.phone_actions - before.phone_actions;
      const tables = ctx.save("database-around-same-offers.json", `${JSON.stringify({ tables: Object.keys(after).length, changed, doorRecordRowsAdded: doorRows, before, after }, null, 2)}\n`);
      if (offers.some((offer) => offer.status !== 200 || offer.body?.accepted !== 4)) fail("Connect did not accept the repeated offer.", ...offers.map((offer) => offer.path));
      if (changed.length > 0) fail(`The same offer wrote to ${changed.join(", ")}.`, tables);
      // Only the door's own record grew: asked and answered for each of the three calls, as for every device call.
      if (doorRows !== 6) fail(`The door recorded ${doorRows} rows for three calls, not six.`, tables);
      const calls = state.google.calls.length;
      const started = Date.now();
      const done = await askOpenCode(ctx);
      const waited = Date.now() - started;
      const answer = said(ctx, "opencode-after-same-offers", done);
      if (!done.out.includes("Ana inbox from the stand in") || state.google.calls.length !== calls + 1 || state.google.calls.at(-1).bearer !== "the leased token" || waited > 15_000) fail("The kept token did not carry the call after the repeated offers.", answer, tables);
      return [shownBefore.path, ...offers.map((offer) => offer.path), tables, shownAfter.path, answer];
    },
  },
  {
    user: "The member renames the service in Enclavis, so the cloud's next offer names Acme Books as Acme Ledger. The owner looks at Connections.",
    see: `Connections shows ${ledgerLabel} in place of ${acmeLabel}, on the same row.`,
    run: async (ctx, state) => {
      const renamed = await cloud(ctx, state, "offer-renamed", "connections.offer", "commit", offerOf("ready", state.google, state.acme, "Acme Ledger"));
      const shown = await listed(ctx, "connections-after-rename");
      if (renamed.status !== 200 || !shown.labels.includes(ledgerLabel) || shown.labels.includes(acmeLabel) || shown.idOf(ledgerLabel) !== state.acmeId) fail("The new service name did not replace the old label on the same row.", renamed.path, shown.path);
      await state.browser.click("Connections");
      await state.browser.see(ledgerLabel, { name: "no-renamed-row" });
      return [renamed.path, shown.path, await state.browser.shot("connections-renamed")];
    },
  },
  {
    user: "The member stops sharing the accounts: the cloud sends an offer with no connections. Then shares them again with a second offer. The owner asks OpenCode again, and the cloud refuses the want as revoked.",
    see: `The empty offer takes ${label}, ${mailLabel}, ${calendarLabel} and ${acmeLabel} out of Connections. Shared again, the call asks for a new want, so the kept token went with the first offer. OpenCode reads that ${account} was disconnected in Enclavis.`,
    run: async (ctx, state) => {
      const emptied = await cloud(ctx, state, "offer-empty", "connections.offer", "commit", { connections: [] });
      const gone = await listed(ctx, "connections-after-empty-offer");
      if (emptied.status !== 200 || emptied.body?.accepted !== 0 || [label, mailLabel, calendarLabel, acmeLabel].some((each) => gone.labels.includes(each))) fail("The empty offer left an account in Connections.", emptied.path, gone.path);
      const again = await cloud(ctx, state, "offer-again", "connections.offer", "commit", offerOf("ready", state.google, state.acme));
      const back = await listed(ctx, "connections-after-offer-again");
      if (again.status !== 200 || !back.labels.includes(label)) fail("The account did not come back with the new offer.", again.path, back.path);
      const holding = cloud(ctx, state, "wants-after-reoffer", "connections.wants", "query", {});
      await pause(1500);
      const ask = askOpenCode(ctx);
      const wanted = await holding;
      const want = await wantOf(ctx, wanted, ask);
      await cloud(ctx, state, "lease-revoked", "connections.lease", "commit", { wantId: want.wantId, connectionId: conn, refused: "revoked" });
      const done = await ask;
      const answer = said(ctx, "opencode-revoked", done);
      if (!done.out.includes(`${account} was disconnected in Enclavis.`)) fail("The revoked line did not reach OpenCode.", answer);
      return [emptied.path, gone.path, again.path, back.path, wanted.path, answer];
    },
  },
  {
    user: "Types: enclavis-connect log",
    see: `Activity shows OpenCode's Gmail calls as Used ${account} from Enclavis, done and failed, and the code run that read Acme as Used ${acmeAccount} from Enclavis. No token.`,
    run: async (ctx) => {
      const log = await ctx.check("activity", "enclavis-connect log --limit 40", [`Used ${account} from Enclavis`]);
      const rows = log.out.split("\n").filter((line) => line.includes(`Used ${account} from Enclavis`));
      if (!rows.some((line) => line.includes("OpenCode") && line.includes("done")) || !rows.some((line) => line.includes("failed"))) fail("Activity does not show OpenCode's done and failed calls with the account.", log.path);
      if (!log.out.split("\n").some((line) => line.includes(`OpenCode  |  Run code  |  Used ${acmeAccount} from Enclavis  |  done`))) fail("Activity does not name the Acme account on the code run that used it.", log.path);
      return log.path;
    },
  },
  {
    user: "The member turns Brain sync off, so the cloud removes itself (POST /device/forget on its own link).",
    see: `${label}, ${mailLabel}, ${calendarLabel} and ${acmeLabel} leave Connections at once.`,
    run: async (ctx, state) => {
      const forgot = await ctx.check("cloud-forgets-itself", `node '${client}' forget '${state.first.dir}'`, "DeviceForgottenV1");
      const gone = await listed(ctx, "connections-after-removal");
      if ([label, mailLabel, calendarLabel, acmeLabel].some((each) => gone.labels.includes(each))) fail("The removed cloud's accounts are still in Connections.", gone.path);
      return [forgot.path, gone.path];
    },
  },
  {
    user: "Searches every file of the scratch run, the Connect data folder, its logs and database included, for both fake tokens. A copy of each token planted in one file first shows the search finds it.",
    see: "The search finds each token only in the planted file.",
    run: async (ctx, state) => {
      const planted = join(ctx.dir, "grep-control");
      mkdirSync(planted, { recursive: true, mode: 0o700 });
      writeFileSync(join(planted, "planted.txt"), `${state.token}\n${state.acmeToken}\n`);
      const found = await ctx.type(`/usr/bin/grep -rlaF -e "$TOKEN" -e "$ACME" '${ctx.dir}'`, { env: { TOKEN: state.token, ACME: state.acmeToken }, timeoutMs: 120_000 });
      const files = found.out.trim().split("\n").filter(Boolean);
      const path = ctx.save("token-search.txt", `searched ${ctx.dir} for the fake tokens\nfiles holding one:\n${files.join("\n")}\n`);
      if (!files.includes(join(planted, "planted.txt"))) fail("The search did not find the planted tokens, so it proves nothing.", path);
      if (files.length !== 1) fail("A token was written outside the planted file.", path);
      return path;
    },
  },
];
