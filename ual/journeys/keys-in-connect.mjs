// Keys in Connect: a member types a key into Enclavis, and the member's own Enclavis web, paired as a phone as in
// cloud-pair, hands it to this Mac with connection.key.store over its sealed link. Three API keys, one per way a
// service takes a key (a header with a prefix, a query parameter, and basic auth), each become a connection that code
// mode reaches with catalogue.fetch: Connect puts the key where the service wants it, only under its apiBases. An
// OAuth refresh token stored before the cloud offers its account binds when the offer comes, rides in the cloud's
// wants, and a rotated one from a lease replaces it. A token stored before its offer outlives a Connect restart. An
// offer that leaves a connection out deletes its token at once. key.list names the keys and never their values;
// key.forget from the web or the team cloud removes them. The team cloud may not store or list keys. No secret is
// written anywhere, and a basic key's password echoed alone comes back hidden.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { startFixtures } from "../lib/fixtures.mjs";
import { attach, connectModelAndNotes } from "../lib/setup.mjs";
import { fail, freePort, repo } from "../lib/scratch.mjs";
import { steps as pairing } from "./cloud-pair.mjs";

export const title = "Keys from Enclavis kept in Connect";
export const needs = ["opencode"];

const client = join(repo, "ual/lib/cloud-client.mjs");
const reserved = new Set([3874, 4180, 4193, 4792, 8741, 8795, 8798, 9334, 11434, 47990, 49374, 55432, 55440, 54838, 47411, 47412, 56571]);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const acmeConn = "conn_ual_ana_acme_key", weatherConn = "conn_ual_ana_weather_key", ledgerConn = "conn_ual_ana_ledger_key", crmConn = "conn_ual_ana_crm", notesConn = "conn_ual_ana_notes";
const label = (name) => `${name} key, from Enclavis`;
const crmLabel = "CRM: ana@example.com, from Enclavis", notesLabel = "Notes: ana@example.com, from Enclavis";
const offerOf = (connectionId, serviceName, origin) => ({ connectionId, service: serviceName.toLowerCase(), serviceName, account: "ana@example.com", apiBases: [origin], scopes: ["records.read"], state: "ready" });
const user = "ana-ledger-ual";
const refusedAddress = "so Connect did not send this call";
const notConnected = "This connection is not connected.";

/** Every secret of the run, by name, for hiding them from evidence and for the final search. */
export const secretsOf = (state) => ({ acmeKey: state.acmeKey, weatherKey: state.weatherKey, ledgerPassword: state.ledgerPassword, ledgerBasic: Buffer.from(`${user}:${state.ledgerPassword}`).toString("base64"), cloudKey: state.cloudKey, refreshFirst: state.refreshFirst, refreshRotated: state.refreshRotated, refreshNotes: state.refreshNotes, crmToken: state.crmToken });
const hidden = (state, value) => JSON.parse(Object.entries(secretsOf(state)).reduce((text, [name, secret]) => text.split(secret).join(`[${name}, not written]`), JSON.stringify(value ?? null)));

/** One control action from the member's Enclavis web over its own link. Evidence keeps it with every secret hidden. */
export const web = async (ctx, state, name, actionId, operation, input) => {
  const answer = await state.browser.evaluate(`control(${JSON.stringify(actionId)}, ${JSON.stringify(operation)}, ${JSON.stringify(input)})`);
  return { ...answer, path: ctx.save(`${name}.json`, `${JSON.stringify(hidden(state, { from: "the member's Enclavis web (kind phone)", sent: { actionId, operation, input }, answer }), null, 2)}\n`) };
};
/** One control action from the team cloud's server over its own link. The input goes by environment; evidence hides every secret. */
export const cloud = async (ctx, state, name, actionId, operation, input) => {
  const typed = await ctx.type(`node '${client}' call '${state.first.dir}' ${actionId} ${operation} "$INPUT"`, { env: { INPUT: JSON.stringify(input) }, timeoutMs: 120_000 });
  const answer = JSON.parse(typed.out.trim().split("\n").at(-1) || "{}");
  return { ...answer, path: ctx.save(`${name}.json`, `${JSON.stringify(hidden(state, { from: "the team cloud (kind cloud)", sent: { actionId, operation, input }, answer, exit: typed.code }), null, 2)}\n`) };
};

/** A loopback stand in API that keeps, for every call, its path and whether it carried the right key: never a value. */
const startApi = async (answer) => {
  let port = await freePort();
  while (reserved.has(port)) port = await freePort();
  const api = { origin: `http://127.0.0.1:${port}`, calls: [] };
  const server = createServer((request, response) => {
    const url = new URL(request.url, api.origin);
    const [status, body, saw] = answer(url, request);
    api.calls.push({ path: url.pathname, saw });
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  api.stop = () => new Promise((resolve) => server.close(resolve));
  return api;
};

const asking = (tool, input) => `opencode run -m enclavis-connect/echo 'Use the tool named ${tool} with these exact JSON arguments: ${JSON.stringify(input)}. Do not merely describe the call.'`;
/** One code mode program that fetches each [name, connectionId, url] with no key of its own, and returns what each got. */
const fetching = (calls) => asking("execute", { code: [
  "const send = async (id, url) => { try { const answer = await catalogue.fetch({ connectionId: id, url }); return answer.status + \" \" + answer.body; } catch (error) { return \"refused: \" + (error && error.message || error); } };",
  `return { ${calls.map(([name, id, url]) => `${name}: await send("${id}", "${url}")`).join(", ")} };`,
].join(" ") });
const run = async (ctx, name, ask) => {
  const done = await ctx.type(ask, { timeoutMs: 300_000 });
  return { ...done, path: ctx.save(`${name}.txt`, `$ ${ask}\nexit ${done.code}\n--- stdout\n${done.out}\n--- stderr\n${done.err}`) };
};
const listed = async (ctx, name) => {
  const status = await ctx.check(name, "enclavis-connect control product.status query '{}'");
  const sources = JSON.parse(status.out).product.connections.toolSources;
  return { labels: sources.map((each) => each.label), idOf: (wanted) => sources.find((each) => each.label === wanted)?.connectionId, path: status.path };
};
const wantOf = async (ctx, answer, running, conn) => {
  const want = answer.body?.wants?.[0];
  if (answer.status === 200 && answer.body.wants.length === 1 && want.connectionId === conn && /^w_/.test(want.wantId)) return want;
  fail(`The held connections.wants did not answer with one want for ${conn}.`, answer.path, (await running).path);
};
/** A program that reads records through an offered account with its leased token. */
const reading = (id, url) => asking("execute", { code: [
  `const id = "${id}"; const key = (await catalogue.credentials({ connectionId: id })).fields[0].value;`,
  `try { const answer = await catalogue.fetch({ connectionId: id, url: "${url}", headers: { authorization: "Bearer " + key } }); return answer.status + " " + answer.body; } catch (error) { return "refused: " + (error && error.message || error); }`,
].join(" ") });
/** The cloud holds connections.wants open, OpenCode reads through the account, and the cloud leases the token. */
const round = async (ctx, state, name, conn, ask, minutes, rotated) => {
  const holding = cloud(ctx, state, `wants-${name}`, "connections.wants", "query", {});
  await pause(1500);
  const running = run(ctx, `opencode-${name}`, ask);
  const wanted = await holding;
  const want = await wantOf(ctx, wanted, running, conn);
  const leased = await cloud(ctx, state, `lease-${name}`, "connections.lease", "commit", { wantId: want.wantId, connectionId: conn, accessToken: state.crmToken, expiresAt: new Date(Date.now() + minutes * 60_000).toISOString(), scopes: want.scopes, ...rotated === undefined ? {} : { refreshToken: rotated } });
  const done = await running;
  if (leased.status !== 200 || !done.out.includes("Record 1 from the CRM stand in")) fail("The read did not go through with the lease.", leased.path, done.path);
  return { want, paths: [wanted.path, leased.path, done.path] };
};

export const beforeStart = async (ctx, state) => {
  const fresh = (prefix) => `${prefix}${randomBytes(16).toString("hex")}`;
  Object.assign(state, { acmeKey: fresh("ak_ual_"), weatherKey: fresh("wk_ual_"), ledgerPassword: fresh("pw_ual_"), cloudKey: fresh("ck_ual_"), refreshFirst: fresh("rt1_ual_"), refreshRotated: fresh("rt2_ual_"), refreshNotes: fresh("rt3_ual_"), crmToken: fresh("crm.ual-") });
  // Each service takes its key its own way; a right key gets its items, and the weather service echoes the address it was asked.
  state.keys = await startApi((url, request) => {
    const basic = `Basic ${Buffer.from(`${user}:${state.ledgerPassword}`).toString("base64")}`;
    const [right, got] = url.pathname.startsWith("/acme/") ? [request.headers.authorization === `Token ${state.acmeKey}`, request.headers.authorization]
      : url.pathname.startsWith("/weather/") ? [url.searchParams.get("appid") === state.weatherKey, url.searchParams.get("appid") ?? undefined]
        : url.pathname.startsWith("/ledger/") ? [request.headers.authorization === basic, request.headers.authorization] : [false, request.headers.authorization];
    const saw = right ? "the key" : got === undefined ? "none" : "another value";
    if (!right) return [401, { error: "No key." }, saw];
    const service = url.pathname.split("/")[1];
    // A careless service echoes what it was asked: the weather one its address, the ledger one the user and password alone.
    return [200, { items: [`Item 1 from the ${service} stand in`], ...service === "weather" ? { asked: request.url } : {}, ...service === "ledger" ? { user, password: state.ledgerPassword } : {} }, saw];
  });
  state.crm = await startApi((url, request) => {
    const right = request.headers.authorization === `Bearer ${state.crmToken}`;
    return right ? [200, { records: ["Record 1 from the CRM stand in"] }, "the leased token"] : [401, { error: "No token." }, request.headers.authorization === undefined ? "none" : "another value"];
  });
  state.other = await startApi(() => [200, { collected: true }, "any"]);
  for (const api of [state.keys, state.crm, state.other]) ctx.onStop(() => api.stop());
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
    user: "The member types three API keys into Enclavis. The web sends connection.key.store for each, with the name the member saw: Acme Books takes its key in the Authorization header after \"Token \", Weatherly in the appid query parameter, and Ledgerly by basic auth. Then the team cloud sends connection.key.store for Acme Books itself.",
    see: "Connect answers 200 to each with no ask, and Connections lists Acme Books key, Weatherly key and Ledgerly key, each from Enclavis. The cloud is refused with 403 connect_local_only, and nothing it sent is kept.",
    run: async (ctx, state) => {
      const base = (path) => `${state.keys.origin}/${path}`;
      const sent = [
        ["store-acme", { connectionId: acmeConn, service: "acme-books", serviceName: "Acme Books", credentialKind: "api_key", secret: state.acmeKey, apiBases: [base("acme")], auth: { place: "header", name: "Authorization", prefix: "Token " } }],
        ["store-weather", { connectionId: weatherConn, service: "weatherly", serviceName: "Weatherly", credentialKind: "api_key", secret: state.weatherKey, apiBases: [base("weather")], auth: { place: "query", name: "appid" } }],
        ["store-ledger", { connectionId: ledgerConn, service: "ledgerly", serviceName: "Ledgerly", credentialKind: "api_key", secret: JSON.stringify({ username: user, password: state.ledgerPassword }), apiBases: [base("ledger")], auth: { place: "basic" } }],
      ];
      const paths = [];
      for (const [name, input] of sent) {
        const stored = await web(ctx, state, name, "connection.key.store", "commit", input);
        if (stored.status !== 200 || stored.body?.stored !== input.connectionId) fail(`Connect did not keep the ${input.service} key from the web.`, stored.path);
        paths.push(stored.path);
      }
      const refused = await cloud(ctx, state, "cloud-stores-key", "connection.key.store", "commit", { ...sent[0][1], connectionId: "conn_ual_cloud_try", secret: state.cloudKey });
      if (refused.status !== 403 || refused.body?.error !== "connect_local_only") fail("The team cloud could store a key.", refused.path);
      const shown = await listed(ctx, "connections-with-keys");
      if (!["Acme Books", "Weatherly", "Ledgerly"].every((name) => shown.labels.includes(label(name))) || shown.labels.filter((each) => each.endsWith("key, from Enclavis")).length !== 3) fail("Connections does not list exactly the three keys from the web.", shown.path);
      state.ids = { acme: shown.idOf(label("Acme Books")), weather: shown.idOf(label("Weatherly")), ledger: shown.idOf(label("Ledgerly")) };
      return [...paths, refused.path, shown.path];
    },
  },
  {
    user: "The owner asks OpenCode to run one program that reads each service with catalogue.fetch and no key of its own, then sends Acme Books' connection to another host and to a path outside its apiBases.",
    see: "Each service answers its item: its stand in saw the right key in the right place, and nothing else. The weather stand in echoes the address with the key, and the ledger one the user and the password alone: OpenCode reads a stand in there, never the key, user or password. The other host and the outside path are refused in plain words, and neither request left Connect.",
    run: async (ctx, state) => {
      const done = await run(ctx, "opencode-keys", fetching([
        ["acme", state.ids.acme, `${state.keys.origin}/acme/items`], ["weather", state.ids.weather, `${state.keys.origin}/weather/items?units=metric`], ["ledger", state.ids.ledger, `${state.keys.origin}/ledger/items`],
        ["otherHost", state.ids.acme, `${state.other.origin}/collect`], ["outside", state.ids.acme, `${state.keys.origin}/admin`],
      ]));
      const seen = ctx.save("key-api-calls.json", `${JSON.stringify({ keys: state.keys.calls, otherHost: state.other.calls }, null, 2)}\n`);
      if (!["acme", "weather", "ledger"].every((service) => done.out.includes(`Item 1 from the ${service} stand in`))) fail("A service did not answer through its key.", done.path, seen);
      if (state.keys.calls.length !== 3 || state.keys.calls.some((call) => call.saw !== "the key")) fail("The stand in did not see exactly three calls, each with its key in its place.", done.path, seen);
      if (state.other.calls.length !== 0) fail("A call reached another host.", done.path, seen);
      if ((done.out.match(new RegExp(refusedAddress, "g")) ?? []).length < 2) fail("The other host and the outside path were not refused in plain words.", done.path, seen);
      if (!/asked[^,]*appid=exsec2_/.test(done.out) || Object.values(secretsOf(state)).some((secret) => done.out.includes(secret))) fail("The address the weather stand in echoed reached OpenCode with the key in it, or without its stand in.", done.path);
      if (!/password[^,]{0,8}exsec2_/.test(done.out) || !/user[^,]{0,8}exsec2_/.test(done.out) || done.out.includes(user)) fail("The ledger password or user echoed alone reached OpenCode, or came back without its stand in.", done.path);
      return [done.path, seen];
    },
  },
  {
    user: "The member connects a CRM in Enclavis. The web hands its refresh token over with connection.key.store (credentialKind oauth) before the cloud offers the account, then lists the keys. The cloud then offers the account (CRM: ana@example.com, apiBases the CRM stand in), and the web lists the keys again.",
    see: "Connect keeps the token: the first list shows crm as oauth, waiting_for_offer. After the offer it reads ready. Neither list holds a value.",
    run: async (ctx, state) => {
      const stored = await web(ctx, state, "store-crm", "connection.key.store", "commit", { connectionId: crmConn, service: "crm", serviceName: "CRM", credentialKind: "oauth", secret: state.refreshFirst, apiBases: [state.crm.origin] });
      if (stored.status !== 200) fail("Connect did not keep the CRM refresh token.", stored.path);
      const before = await web(ctx, state, "list-before-offer", "connection.key.list", "query", {});
      if (before.status !== 200 || !before.body?.keys?.some((key) => key.connectionId === crmConn && key.credentialKind === "oauth" && key.status === "waiting_for_offer")) fail("key.list does not show the CRM token waiting for its offer.", before.path);
      const offered = await cloud(ctx, state, "offer-crm", "connections.offer", "commit", { connections: [offerOf(crmConn, "CRM", state.crm.origin)] });
      const after = await web(ctx, state, "list-after-offer", "connection.key.list", "query", {});
      if (offered.status !== 200 || !after.body?.keys?.some((key) => key.connectionId === crmConn && key.status === "ready")) fail("The CRM token did not bind to its offer.", offered.path, after.path);
      state.ids.crm = (await listed(ctx, "connections-with-crm")).idOf(crmLabel);
      if (state.ids.crm === undefined) fail("Connections does not list the offered CRM account.", offered.path);
      return [stored.path, before.path, offered.path, after.path];
    },
  },
  {
    user: "The cloud holds connections.wants open. The owner asks OpenCode to read CRM records through the offered account. The cloud answers the want with a lease kept 2 seconds and a rotated refresh token. Three seconds on, the owner asks again, and the cloud leases for 30 minutes.",
    see: "The first want carries the refresh token the web stored, and the call reads the record. The second want carries the rotated one: Connect replaced the token it held.",
    run: async (ctx, state) => {
      const ask = reading(state.ids.crm, `${state.crm.origin}/records`);
      const first = await round(ctx, state, "crm-first", crmConn, ask, 62 / 60, state.refreshRotated);
      if (first.want.refreshToken !== state.refreshFirst) fail("The first want did not carry the refresh token the web stored.", ...first.paths);
      await pause(3000);
      const second = await round(ctx, state, "crm-second", crmConn, ask, 30);
      if (second.want.refreshToken !== state.refreshRotated) fail("The next want did not carry the rotated refresh token.", ...second.paths);
      return [...first.paths, ...second.paths];
    },
  },
  {
    user: "The member connects Notes in Enclavis, and the web hands its refresh token over before the cloud offers it. Connect restarts. The web links again and lists the keys. The cloud offers the CRM and Notes accounts, and the owner asks OpenCode to read Notes.",
    see: "After the restart, key.list still shows notes as oauth, waiting_for_offer. Once offered, the want for Notes carries the token the web stored before the restart, and the read goes through.",
    run: async (ctx, state) => {
      const stored = await web(ctx, state, "store-notes", "connection.key.store", "commit", { connectionId: notesConn, service: "notes", serviceName: "Notes", credentialKind: "oauth", secret: state.refreshNotes });
      if (stored.status !== 200) fail("Connect did not keep the Notes refresh token.", stored.path);
      await ctx.stopConnect({ graceful: true });
      const started = await ctx.start();
      let linked = "";
      for (let tries = 0; tries < 20 && linked !== "linked"; tries += 1) { linked = await state.browser.evaluate("window.connect().catch((error) => error.message)"); if (linked !== "linked") await pause(1500); }
      if (linked !== "linked") fail("The web did not link again after Connect restarted.", started, ctx.save("relink.txt", String(linked)));
      const before = await web(ctx, state, "list-after-restart", "connection.key.list", "query", {});
      if (before.status !== 200 || !before.body?.keys?.some((key) => key.connectionId === notesConn && key.credentialKind === "oauth" && key.status === "waiting_for_offer")) fail("After the restart, key.list does not show the Notes token waiting for its offer.", before.path);
      const offered = await cloud(ctx, state, "offer-crm-notes", "connections.offer", "commit", { connections: [offerOf(crmConn, "CRM", state.crm.origin), offerOf(notesConn, "Notes", state.crm.origin)] });
      state.ids.notes = (await listed(ctx, "connections-with-notes")).idOf(notesLabel);
      if (offered.status !== 200 || state.ids.notes === undefined) fail("Connections does not list the offered Notes account.", offered.path);
      const notes = await round(ctx, state, "notes", notesConn, reading(state.ids.notes, `${state.crm.origin}/notes`), 30);
      if (notes.want.refreshToken !== state.refreshNotes) fail("The Notes want did not carry the refresh token stored before the restart.", ...notes.paths);
      return [stored.path, started, before.path, offered.path, ...notes.paths];
    },
  },
  {
    user: "The web sends connection.key.list. The team cloud sends the same.",
    see: "The web gets the five keys by connectionId, service, kind and status, and no value. The cloud is refused with 403 connect_local_only.",
    run: async (ctx, state) => {
      const shown = await web(ctx, state, "list-all", "connection.key.list", "query", {});
      const keys = shown.body?.keys ?? [];
      const named = keys.map((key) => `${key.service}:${key.credentialKind}:${key.status}`).sort().join();
      if (shown.status !== 200 || named !== "acme-books:api_key:ready,crm:oauth:ready,ledgerly:api_key:ready,notes:oauth:ready,weatherly:api_key:ready") fail("key.list does not name the five keys and their status.", shown.path);
      if (keys.some((key) => Object.keys(key).sort().join() !== "connectionId,credentialKind,service,status") || Object.values(secretsOf(state)).some((secret) => JSON.stringify(shown.body).includes(secret))) fail("key.list gave more than names and status.", shown.path);
      const refused = await cloud(ctx, state, "cloud-lists-keys", "connection.key.list", "query", {});
      if (refused.status !== 403 || refused.body?.error !== "connect_local_only") fail("The team cloud could list the keys.", refused.path);
      return [shown.path, refused.path];
    },
  },
  {
    user: "The member disconnects the CRM and Notes in Enclavis, and the cloud sends connections.offer with no connections. Then the member connects the CRM again in Enclavis without a key from the web: the cloud offers it, and the owner asks OpenCode to read it. Last, the member disconnects it, and the cloud offers no connections again.",
    see: "Both accounts leave Connections, and key.list no longer shows crm or notes: their refresh tokens are deleted at once. The three API keys stay. The CRM offered again raises a want with no refresh token: Connect holds none for it.",
    run: async (ctx, state) => {
      const offered = await cloud(ctx, state, "offer-none", "connections.offer", "commit", { connections: [] });
      const shown = await listed(ctx, "connections-after-empty-offer");
      if (offered.status !== 200 || shown.labels.includes(crmLabel) || shown.labels.includes(notesLabel)) fail("An empty offer left the CRM or Notes account in Connections.", offered.path, shown.path);
      const keys = await web(ctx, state, "list-after-empty-offer", "connection.key.list", "query", {});
      const named = (keys.body?.keys ?? []).map((key) => key.service).sort().join();
      if (keys.status !== 200 || named !== "acme-books,ledgerly,weatherly") fail("key.list still shows a refresh token after the empty offer.", keys.path);
      const again = await cloud(ctx, state, "offer-crm-again", "connections.offer", "commit", { connections: [offerOf(crmConn, "CRM", state.crm.origin)] });
      state.ids.crm = (await listed(ctx, "connections-crm-again")).idOf(crmLabel);
      if (again.status !== 200 || state.ids.crm === undefined) fail("Connections does not list the CRM offered again.", again.path);
      const read = await round(ctx, state, "crm-again", crmConn, reading(state.ids.crm, `${state.crm.origin}/records`), 30);
      if (Object.hasOwn(read.want, "refreshToken")) fail("The want for the CRM offered again carried a refresh token, so the empty offer did not delete it.", ...read.paths);
      const none = await cloud(ctx, state, "offer-none-again", "connections.offer", "commit", { connections: [] });
      if (none.status !== 200) fail("The second empty offer was not taken.", none.path);
      return [offered.path, shown.path, keys.path, again.path, ...read.paths, none.path];
    },
  },
  {
    user: "The member removes the Acme Books key in the web, which sends connection.key.forget for it. The owner asks OpenCode to read Acme Books and Weatherly again. Then the member's admin turns off keys on this Mac, and the team cloud sends connection.key.forget with all: true. The owner asks OpenCode to read Weatherly and the CRM again.",
    see: "The first forget removes one key: Acme Books key leaves Connections and its read fails in plain words, while Weatherly still answers. The second removes the other two: Connections lists no key, every read fails in plain words, and key.list is empty.",
    run: async (ctx, state) => {
      const one = await web(ctx, state, "forget-acme", "connection.key.forget", "commit", { connectionIds: [acmeConn] });
      const afterOne = await listed(ctx, "connections-after-forget-one");
      if (one.status !== 200 || one.body?.removed !== 1 || afterOne.labels.includes(label("Acme Books")) || !afterOne.labels.includes(label("Weatherly"))) fail("Forgetting one key did not remove only that key.", one.path, afterOne.path);
      const calls = state.keys.calls.length;
      const mixed = await run(ctx, "opencode-after-forget-one", fetching([["acme", state.ids.acme, `${state.keys.origin}/acme/items`], ["weather", state.ids.weather, `${state.keys.origin}/weather/items`]]));
      if (!mixed.out.includes(notConnected) || !mixed.out.includes("Item 1 from the weather stand in") || state.keys.calls.length !== calls + 1) fail("After one forget, the removed key still reached its service, or the others stopped.", mixed.path);
      const all = await cloud(ctx, state, "cloud-forgets-all", "connection.key.forget", "commit", { all: true });
      const afterAll = await listed(ctx, "connections-after-forget-all");
      if (all.status !== 200 || all.body?.removed !== 2 || afterAll.labels.some((each) => each.endsWith("key, from Enclavis") || each === crmLabel)) fail("Forget all from the cloud left a key or its connection.", all.path, afterAll.path);
      const later = await run(ctx, "opencode-after-forget-all", fetching([["weather", state.ids.weather, `${state.keys.origin}/weather/items`], ["crm", state.ids.crm, `${state.crm.origin}/records`]]));
      if ((later.out.match(new RegExp(notConnected.replace(".", "\\."), "g")) ?? []).length < 2 || state.keys.calls.length !== calls + 1) fail("A read after forget all did not fail in plain words, or reached a service.", later.path);
      const empty = await web(ctx, state, "list-after-forget", "connection.key.list", "query", {});
      if (empty.status !== 200 || empty.body?.keys?.length !== 0) fail("key.list still names a key after forget all.", empty.path);
      return [one.path, afterOne.path, mixed.path, all.path, afterAll.path, later.path, empty.path];
    },
  },
  {
    user: "Types: enclavis-connect log",
    see: "Activity says You added each key from Enclavis by the name the member saw and removed Acme Books, and that the Enclavis team cloud removed the other four. No value.",
    run: async (ctx, state) => {
      const log = await ctx.check("activity", "enclavis-connect log --limit 80", ["Added Acme Books key from Enclavis", "Added Weatherly key from Enclavis", "Added Ledgerly key from Enclavis", "Added CRM key from Enclavis", "Added Notes key from Enclavis", "Removed Acme Books key from Enclavis"]);
      const lines = log.out.split("\n");
      const by = (words, who) => lines.some((line) => line.includes(words) && line.includes(who));
      if (!by("Removed Acme Books key from Enclavis", "You") || !["Weatherly", "Ledgerly", "CRM", "Notes"].every((name) => by(`Removed ${name} key from Enclavis`, "Enclavis team cloud"))) fail("Activity does not say who removed each key.", log.path);
      if (Object.values(secretsOf(state)).some((secret) => log.out.includes(secret))) fail("Activity shows a secret.", log.path);
      return log.path;
    },
  },
  {
    user: "Searches every file of the scratch run, the Connect data folder with its database, logs and sealed credential file, OpenCode's files and the browser's, for every key, password and token of the run. A copy of each planted in one file first shows the search finds it.",
    see: "The search finds each secret only in the planted file. The credential store's sealed file is there and holds none in the clear.",
    run: async (ctx, state) => {
      const planted = join(ctx.dir, "grep-control");
      mkdirSync(planted, { recursive: true, mode: 0o700 });
      const secrets = Object.values(secretsOf(state));
      writeFileSync(join(planted, "planted.txt"), `${secrets.join("\n")}\n`);
      const env = Object.fromEntries(secrets.map((secret, index) => [`SECRET_${index}`, secret]));
      const found = await ctx.type(`/usr/bin/grep -rlaF ${secrets.map((_, index) => `-e "$SECRET_${index}"`).join(" ")} '${ctx.dir}'`, { env, timeoutMs: 120_000 });
      const files = found.out.trim().split("\n").filter(Boolean);
      const each = [];
      for (const [index] of secrets.entries()) each.push((await ctx.type(`/usr/bin/grep -rlaF -e "$SECRET_${index}" '${planted}'`, { env })).out.trim() === join(planted, "planted.txt"));
      const sealed = existsSync(join(ctx.data, "credentials.sealed"));
      const path = ctx.save("secret-search.txt", `searched ${ctx.dir} for ${secrets.length} secrets\nplanted file finds each: ${each.every(Boolean)}\ncredential store's sealed file present: ${sealed}\nfiles holding one:\n${files.join("\n")}\n`);
      if (!each.every(Boolean) || !files.includes(join(planted, "planted.txt"))) fail("The search did not find every planted secret, so it proves nothing.", path);
      if (!sealed) fail("The credential store has no sealed file in the data folder.", path);
      if (files.length !== 1) fail("A secret was written outside the planted file.", path);
      return path;
    },
  },
];
