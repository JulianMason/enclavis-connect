// Brain learns from connected services. The Enclavis team cloud, paired as in cloud-pair, offers this Mac a Gmail
// and a Google Calendar account, and leases a token for each call as in cloud-connections. Connect reads each
// source itself: the last 7 days first, then only what changed, by Gmail's history id and Calendar's sync token.
// Each mail and event joins Brain's queue once, as Personal, and Brain's own learning step makes it a Brain item.
// Personal items go to the cloud in brain.changes, as everything does. The cloud may also send items itself with brain.observe
// {source: "service"}. A loopback stand in serves Gmail and Calendar and answers only the leased token. No token
// is written anywhere. The stand in serves one item a page and takes a second for each list page: Connect saves its
// page token after each page, goes on next run once a run's time is spent, and moves its history id and sync token only at the end.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startFixtures } from "../lib/fixtures.mjs";
import { fail } from "../lib/scratch.mjs";
import { cloud, lease, startApi } from "./cloud-connections.mjs";
import { steps as pairing } from "./cloud-pair.mjs";

export const title = "Brain learns from connected services";
export const needs = [];

const account = "ana@example.com";
const mailConn = "conn_ual_ana_gmail";
const calendarConn = "conn_ual_ana_calendar";
const model = "gpt-4o-mini";
const DAY = 86_400_000;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const minute = (ms) => Math.floor(ms / 60_000) * 60_000;
const encode = (text) => Buffer.from(text).toString("base64url");
const words = (content) => typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join(" ");

/** Connect's own records, read only. */
const readDb = (ctx, sql, ...args) => {
  ctx.checkIsolation();
  const database = new DatabaseSync(join(ctx.data, "connect.sqlite"), { readOnly: true });
  try { return database.prepare(sql).all(...args); } finally { database.close(); }
};
const keys = (ctx) => readDb(ctx, "SELECT item_key FROM brain_source_items ORDER BY item_key").map((row) => row.item_key);
const queued = (ctx, word) => readDb(ctx, "SELECT count(*) AS n FROM memory_turns WHERE agent_id = 'connected-services' AND user_text LIKE ?", `%${word}%`)[0].n;
const learned = (ctx) => readDb(ctx, "SELECT text, project, agent_ids_json FROM memory_items WHERE state = 'active' AND agent_ids_json LIKE '%connected-services%'");
const cursorOf = (ctx, id) => JSON.parse(readDb(ctx, "SELECT cursor_json FROM brain_sources WHERE connection_id = ?", id)[0]?.cursor_json ?? "{}");
/** Each cursor Connect keeps for both sources, as it changes, until stop(). */
const watchCursors = (ctx) => {
  const seen = { mail: [], calendar: [] };
  const look = () => { for (const [name, id] of [["mail", mailConn], ["calendar", calendarConn]]) { const now = cursorOf(ctx, id); if (JSON.stringify(seen[name].at(-1)) !== JSON.stringify(now)) seen[name].push(now); } };
  const timer = setInterval(look, 1000);
  look();
  return { seen, stop: () => { clearInterval(timer); look(); return seen; } };
};
/** Reads of one kind are each asked once. */
const paced = (reads) => new Set(reads.map((read) => read.query)).size === reads.length;
const until = async (test, ms) => { for (const end = Date.now() + ms; Date.now() < end; await pause(2000)) if (test()) return true; return test(); };
const brainRead = async (ctx, name) => { const read = await ctx.check(name, "enclavis-connect control memory.read query", "MemoryReadV1"); return { view: JSON.parse(read.out), path: read.path }; };

/** A mail with a fact, a quoted reply and a signature: only the fact may reach Brain. */
const mailOf = (id, days, word, historyId, ago = days * DAY) => ({ id, historyId, at: minute(Date.now() - ago) - days * 60_000, word,
  subject: `About the ${word} plan`, body: `Hi Ana,\n\nNote: The ${word} plan starts on the first Monday.\n\n> Quoted-${word} from an older mail\n\nThanks\n-- \nSam Signature-${word}\n` });
const fillerOf = (id, ago, historyId) => ({ id, historyId, at: minute(Date.now() - ago), subject: `Hello ${id}`, body: `Hi Ana,\n\nA short hello, ${id}.\n` });
const eventOf = (id, days, word, ago = days * DAY) => ({ id, updated: new Date(minute(Date.now() - ago) - (days + 30) * 60_000).toISOString(), word, summary: `${word} review`,
  description: `Note: The ${word} review is in room four.` });
const message = (mail) => ({ id: mail.id, threadId: mail.id, labelIds: ["INBOX"], internalDate: String(mail.at), historyId: String(mail.historyId),
  payload: { mimeType: "multipart/alternative", headers: [{ name: "Subject", value: mail.subject }, { name: "From", value: "Sam Rivers <sam@example.com>" }],
    parts: [{ mimeType: "text/plain", body: { data: encode(mail.body) } }, { mimeType: "text/html", body: { data: encode(`<p>${mail.body}</p>`) } }] } });
const event = (each) => ({ id: each.id, status: "confirmed", summary: each.summary, description: each.description, updated: each.updated,
  start: { dateTime: each.updated }, end: { dateTime: each.updated }, htmlLink: `https://calendar.google.com/calendar/event?eid=${each.id}` });

/** One item a page: the page token is the offset into the list its query names. */
const paging = (url, list) => {
  const from = Number(/^p-(\d+)$/.exec(url.searchParams.get("pageToken") ?? "")?.[1] ?? 0);
  return { items: list.slice(from, from + 1), ...(from + 1 < list.length ? { nextPageToken: `p-${from + 1}` } : {}) };
};

/** Stand in Gmail and Calendar. Gmail keeps its after: filter and history; Calendar lists every event without a sync token. A list page takes a second. */
const google = (state) => (url, request, leased) => /\/(messages|history|events)$/.test(url.pathname) ? pause(1100).then(() => answerOf(state, url, leased)) : answerOf(state, url, leased);
const answerOf = (state, url, leased) => {
  if (!leased) return [401, { error: { code: 401 } }];
  state.reads.push({ path: url.pathname, query: url.search, at: Date.now() });
  const { mails, events } = state;
  if (url.pathname === "/gmail/v1/users/me/profile") return [200, { emailAddress: account, historyId: String(state.historyId) }];
  if (url.pathname === "/gmail/v1/users/me/messages") {
    const after = Number(/after:(\d+)/.exec(url.searchParams.get("q") ?? "")?.[1] ?? 0);
    const { items, nextPageToken } = paging(url, mails.filter((mail) => mail.at / 1000 > after).sort((one, two) => two.at - one.at));
    return [200, { messages: items.map((mail) => ({ id: mail.id, threadId: mail.id })), nextPageToken, resultSizeEstimate: mails.length }];
  }
  const one = /^\/gmail\/v1\/users\/me\/messages\/([^/]+)$/.exec(url.pathname);
  if (one) { const mail = mails.find((each) => each.id === one[1]); return mail ? [200, message(mail)] : [404, { error: { code: 404 } }]; }
  if (url.pathname === "/gmail/v1/users/me/history") {
    const start = Number(url.searchParams.get("startHistoryId"));
    const { items, nextPageToken } = paging(url, mails.filter((mail) => mail.historyId > start).sort((one, two) => one.historyId - two.historyId));
    return [200, { history: items.map((mail) => ({ id: String(mail.historyId), messagesAdded: [{ message: { id: mail.id, threadId: mail.id } }] })), nextPageToken, historyId: String(state.historyId) }];
  }
  if (url.pathname === "/calendar/v3/calendars/primary/events") {
    const token = url.searchParams.get("syncToken");
    if (token !== null && !/^sync-\d+$/.test(token)) return [410, { error: { code: 410, message: "Sync token is no longer valid." } }];
    const { items, nextPageToken } = paging(url, events.slice(token === null ? 0 : Number(token.slice(5))));
    return [200, { items: items.map(event), ...(nextPageToken === undefined ? { nextSyncToken: `sync-${events.length}` } : { nextPageToken }) }];
  }
  return [404, { error: { code: 404 } }];
};

/** Brain's learning step as a scripted model: each "Note:" sentence becomes one Personal note at its item's minute. */
export const notes = (sent) => {
  const system = words(sent.messages?.[0]?.content), prompt = words(sent.messages?.at(-1)?.content);
  if (system.startsWith("Identify semantic repeats")) return "<observations></observations>";
  if (!prompt.endsWith("Write the new notes.")) return undefined;
  const turns = [...prompt.matchAll(/\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2})\] person to [^:\n]+: ([\s\S]*?)(?=\n\n(?:\(T\d+\)\n)?\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\] person to |\n<\/conversation>)/g)];
  const bullets = turns.flatMap(([, stamp, text]) => { const fact = /Note: ([^.\n]+)\./.exec(text)?.[1]; return fact ? [`* medium (${stamp}) [general] {Service note} ${fact}`] : []; });
  return `<observations>\n${bullets.join("\n")}\n</observations>`;
};
const prompts = (state) => state.fixtures.model.calls.map((sent) => words(sent.messages?.at(-1)?.content)).filter((text) => text.endsWith("Write the new notes."));

/** The cloud holds connections.wants and leases a token for each want, until both sources have one. */
const leaseBoth = async (ctx, state, name) => {
  const leased = new Set();
  for (let round = 1; round <= 6 && leased.size < 2; round += 1) {
    const wanted = await cloud(ctx, state, `${name}-wants-${round}`, "connections.wants", "query", {});
    for (const want of wanted.body?.wants ?? []) {
      const answer = await lease(ctx, state, `${name}-lease-${want.connectionId}`, want, 60);
      if (answer.status !== 200) fail("Connect did not take a lease.", answer.path);
      leased.add(want.connectionId);
    }
  }
  if (leased.size < 2) fail("Connect did not ask the cloud for a token for both sources.", ctx.save(`${name}-reads.json`, JSON.stringify(state.reads, null, 2)));
};
const serviceItem = (itemId, word, extra = {}) => ({ connectionId: mailConn, service: "google-mail", itemId, at: new Date(minute(Date.now() - 2 * DAY) - 7 * 60_000).toISOString(), kind: "email",
  title: `From the cloud: ${word}`, text: `Note: The ${word} desk moved upstairs.`, link: `https://mail.google.com/mail/u/0/#all/${itemId}`, ...extra });
const observe = (ctx, state, name, items) => cloud(ctx, state, name, "brain.observe", "commit", { source: "service", items });

export const beforeStart = async (ctx, state) => {
  state.token = `ya29.ual-${randomBytes(16).toString("hex")}`;
  state.reads = [];
  // 20 newer mails come first in Gmail's list, and 23 events more than 7 days old first in Calendar's, so the facts are on the last pages.
  state.fillers = Array.from({ length: 20 }, (_, index) => `f${index + 1}`);
  state.mails = [...state.fillers.map((id, index) => fillerOf(id, 2 * 3_600_000 + index * 7 * 60_000, 80 + index)), mailOf("m1", 1, "lantern", 101), mailOf("m3", 3, "harbor", 102), mailOf("m6", 6, "willow", 103), mailOf("m8", 8, "quartz", 98), mailOf("m10", 10, "meadow", 97)];
  state.historyId = 200;
  state.events = [...Array.from({ length: 23 }, (_, index) => eventOf(`o${index + 1}`, 20 + index, `old${index + 1}`)), eventOf("e2", 2, "cedar"), eventOf("e5", 5, "maple"), eventOf("e9", 9, "granite")];
  state.google = await startApi(() => state.token, google(state));
  ctx.onStop(() => state.google.stop());
  ctx.env.ENCLAVIS_CONNECT_PROVIDER_API_GMAIL = state.google.origin;
  ctx.env.ENCLAVIS_CONNECT_PROVIDER_API_GOOGLE = state.google.origin;
};

export const steps = [
  pairing[0],
  pairing[1],
  {
    setup: `Connect has a loopback model named ${model}, and the owner picks it for Brain. It writes one Personal note for each "Note:" sentence it reads.`,
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      state.fixtures.model.ids = [model];
      state.fixtures.model.reply = notes;
      const added = await ctx.change("add-model", "connections.add", { kind: "add_model", provider: "openai-compatible", endpoint: `${state.fixtures.origin}/v1`, label: "UAL model", modelKey: model, credential: { kind: "none" } });
      if (added.result.status !== "applied") fail("Adding the model was not applied.", ...added.paths);
      const picked = await ctx.check("pick-model", `enclavis-connect control memory.change commit '{"op":"model","observer":"${model}","reflector":"${model}"}' --confirm`, "MemoryChangedV1");
      return [...added.paths, picked.path];
    },
  },
  {
    user: `The member's Enclavis offers this Mac a Gmail and a Google Calendar account for ${account}. The owner reads Brain.`,
    see: "Connect accepts both. memory.read lists both sources, on, 7 days back, with no items yet.",
    run: async (ctx, state) => {
      const offered = await cloud(ctx, state, "offer", "connections.offer", "commit", { connections: [
        { connectionId: mailConn, service: "google-mail", serviceName: "Gmail", account, apiBases: [state.google.origin], scopes: ["https://www.googleapis.com/auth/gmail.readonly"], state: "ready" },
        { connectionId: calendarConn, service: "google-calendar", serviceName: "Google Calendar", account, apiBases: [state.google.origin], scopes: ["https://www.googleapis.com/auth/calendar.readonly"], state: "ready" },
      ] });
      if (offered.status !== 200 || offered.body?.accepted !== 2) fail("Connect did not accept the offer.", offered.path);
      const { view, path } = await brainRead(ctx, "brain-sources");
      const shown = (view.sources ?? []).map((each) => `${each.connectionId}:${each.service}:${each.enabled}:${each.back}:${each.items}`).sort().join();
      if (shown !== `${calendarConn}:google-calendar:true:7:0,${mailConn}:google-mail:true:7:0`) fail("memory.read does not list both sources on, 7 days back.", path);
      return [offered.path, path];
    },
  },
  {
    user: "The cloud holds connections.wants and leases a token for each source Connect asks for. Then the owner waits for Brain.",
    see: "Connect reads the last 7 days only: 23 mails and 2 events, never the 8, 9 and 10 day old ones. Connect keeps its page token after each page, and each page is read once. Gmail's history id and Calendar's sync token are kept only after the last page. Each item joins the queue once, with no quoted reply or signature, and each fact becomes a Personal Brain item. Each read is kept as a use of the leased token by Brain, never its value.",
    run: async (ctx, state) => {
      const watch = watchCursors(ctx);
      await leaseBoth(ctx, state, "backfill");
      const want = ["e2", "e5"].map((id) => `${calendarConn}:${id}@${state.events.find((each) => each.id === id).updated}`).concat(["m1", "m3", "m6", ...state.fillers].map((id) => `${mailConn}:${id}`)).sort();
      await until(() => keys(ctx).join() === want.join() && state.reads.filter((read) => read.path.startsWith("/calendar/") && !read.query.includes("syncToken")).length >= state.events.length, 240_000);
      const seen = watch.stop();
      const reads = ctx.save("backfill-reads.json", JSON.stringify(state.reads, null, 2));
      const kept = ctx.save("backfill-keys.json", JSON.stringify(keys(ctx), null, 2));
      const cursors = ctx.save("backfill-cursors.json", JSON.stringify(seen, null, 2));
      if (keys(ctx).join() !== want.join()) fail("Connect did not keep exactly the 7 days of mail and events.", kept, reads, cursors);
      const lists = state.reads.filter((read) => read.path === "/gmail/v1/users/me/messages"), listed = state.reads.filter((read) => read.path.startsWith("/calendar/") && !read.query.includes("syncToken"));
      if (!paced(lists) || lists.length !== 23 || !paced(listed) || listed.length !== state.events.length) fail("Connect did not read each page once.", reads);
      const mailEnd = seen.mail.at(-1), calendarEnd = seen.calendar.at(-1);
      if (!seen.mail.some((each) => each.page !== undefined && each.next === "200" && each.history === undefined) || mailEnd.history !== "200" || mailEnd.page !== undefined || mailEnd.next !== undefined
        || seen.mail.some((each) => each.history !== undefined && each.page !== undefined)) fail("Gmail's history id was kept before the last page, or the page token was not kept.", cursors);
      if (!seen.calendar.some((each) => each.calendarPages?.primary !== undefined && each.calendars?.primary === undefined) || calendarEnd.calendars?.primary !== `sync-${state.events.length}` || calendarEnd.calendarPages?.primary !== undefined
        || seen.calendar.some((each) => each.calendars?.primary !== undefined && each.calendarPages?.primary !== undefined)) fail("Calendar's sync token was kept before the last page, or the page token was not kept.", cursors);
      const after = Number(/after%3A(\d+)/.exec(state.reads.find((read) => read.path === "/gmail/v1/users/me/messages")?.query ?? "")?.[1]);
      if (!(Math.abs(after * 1000 - (Date.now() - 7 * DAY)) < 10 * 60_000)) fail("Connect did not ask Gmail for 7 days of mail.", reads);
      const facts = ["lantern", "harbor", "willow", "cedar", "maple"];
      await until(() => facts.every((word) => learned(ctx).some((item) => item.text.includes(word))), 480_000);
      const items = ctx.save("brain-items.json", JSON.stringify(learned(ctx), null, 2));
      const asked = ctx.save("observer-prompts.txt", prompts(state).join("\n\n=====\n\n"));
      if (!facts.every((word) => learned(ctx).some((item) => item.text.includes(word) && item.project === null))) fail("The items did not become Personal Brain items.", items, asked);
      const all = prompts(state).join("\n");
      if (["quartz", "meadow", "granite", "Quoted-", "Signature-"].some((word) => all.includes(word)) || !all.includes("[email from google-mail]") || !all.includes("[event from google-calendar]")) fail("Brain read an old item, a quoted reply or a signature.", asked);
      const uses = readDb(ctx, "SELECT connection_id, said, who, action, status FROM key_uses ORDER BY seq");
      const used = ctx.save("key-uses.json", JSON.stringify(uses, null, 2));
      if (![[mailConn, "/gmail/"], [calendarConn, "/calendar/"]].every(([id, path]) => uses.some((use) => use.connection_id === id && use.who === "Brain" && use.action.startsWith(`brain.source GET ${path}`) && use.status === "200")) || JSON.stringify(uses).includes(state.token)) fail("Activity does not show Brain's use of each leased token.", used);
      return [reads, kept, cursors, items, asked, used];
    },
  },
  {
    user: "21 new mails come to Gmail and an event changes in Calendar. The owner waits.",
    see: "Connect reads only what changed after its cursor: Calendar with its sync token, and Gmail's history from the id it kept, a page at a time, each page once. The history id moves on only after the last page, and the run after that starts from the new id. Nothing reads the 7 days again. The new mail and event become Brain items.",
    run: async (ctx, state) => {
      const from = state.reads.length, synced = `syncToken=sync-${state.events.length}`;
      const watch = watchCursors(ctx);
      state.historyId = 221;
      const added = Array.from({ length: 20 }, (_, index) => `h${index + 1}`);
      state.mails.push(...added.map((id, index) => fillerOf(id, (25 + index) * 60_000, 201 + index)), mailOf("m-new", 0, "comet", 221, 20 * 60_000));
      state.events.push(eventOf("e-new", 0, "orchid", 20 * 60_000));
      const want = [...added.map((id) => `${mailConn}:${id}`), `${mailConn}:m-new`, `${calendarConn}:e-new@${state.events.at(-1).updated}`];
      await until(() => want.every((key) => keys(ctx).includes(key)), 240_000);
      await until(() => state.reads.slice(from).some((read) => read.query.includes("startHistoryId=221")), 120_000);
      const seen = watch.stop();
      const reads = ctx.save("change-reads.json", JSON.stringify(state.reads.slice(from), null, 2));
      const cursors = ctx.save("change-cursors.json", JSON.stringify(seen, null, 2));
      if (!want.every((key) => keys(ctx).includes(key))) fail("Connect did not pick up the change after its cursor.", reads, cursors);
      const later = state.reads.slice(from), history = later.filter((read) => read.path === "/gmail/v1/users/me/history" && read.query.includes("startHistoryId=200"));
      if (later.some((read) => read.path === "/gmail/v1/users/me/messages" || read.path === "/gmail/v1/users/me/profile")
        || later.some((read) => read.path.startsWith("/calendar/") && !read.query.includes("syncToken=sync-")) || !later.some((read) => read.query.includes(synced))) fail("Connect read the 7 days again instead of following its cursor.", reads);
      if (!paced(history) || history.length !== 21 || !later.some((read) => read.query.includes("startHistoryId=221"))) fail("Connect did not read Gmail's history pages each once, then go on from the new id.", reads);
      if (!seen.mail.some((each) => each.history === "200" && each.next === "221" && each.page !== undefined) || seen.mail.some((each) => each.history === "221" && each.page !== undefined) || seen.mail.at(-1).history !== "221") fail("Gmail's history id moved on before the last page.", cursors);
      await until(() => ["comet", "orchid"].every((word) => learned(ctx).some((item) => item.text.includes(word))), 480_000);
      const items = ctx.save("brain-items-change.json", JSON.stringify(learned(ctx), null, 2));
      if (!["comet", "orchid"].every((word) => learned(ctx).some((item) => item.text.includes(word)))) fail("The change did not become a Brain item.", items);
      return [reads, cursors, items];
    },
  },
  {
    user: "The cloud sends brain.observe {source: \"service\"}: the first mail again, a new item it read itself, an item for an account it never offered, one too large, then one with an http link and one with 51 items.",
    see: "The repeat is accepted and queues nothing. The new item is accepted and queued. The other account is refused not_linked, the large one too_large, and the last two get 400.",
    run: async (ctx, state) => {
      const before = keys(ctx).length;
      const repeat = await observe(ctx, state, "observe-repeat", [serviceItem("m1", "lantern")]);
      if (repeat.status !== 200 || repeat.body?.schema !== "BrainObservedV1" || repeat.body.accepted.join() !== `${mailConn}:m1` || repeat.body.refused.length || queued(ctx, "lantern") !== 0 || keys(ctx).length !== before)
        fail("A repeated item was queued again.", repeat.path, ctx.save("repeat-queue.json", JSON.stringify(readDb(ctx, "SELECT at, user_text FROM memory_turns WHERE agent_id = 'connected-services'"), null, 2)));
      const mixed = await observe(ctx, state, "observe-mixed", [serviceItem("cloud-1", "pebble"), serviceItem("x-1", "nobody", { connectionId: "conn_ual_nobody" }), serviceItem("big-1", "boulder", { text: "a".repeat(8001) })]);
      const codes = mixed.body?.refused?.map((each) => `${each.itemKey}=${each.code}`).join();
      if (mixed.status !== 200 || mixed.body.accepted.join() !== `${mailConn}:cloud-1` || codes !== `conn_ual_nobody:x-1=not_linked,${mailConn}:big-1=too_large`) fail("brain.observe did not answer each item as it should.", mixed.path);
      if (queued(ctx, "pebble") !== 1 && !learned(ctx).some((item) => item.text.includes("pebble"))) fail("The cloud's item was not queued.", mixed.path);
      const http = await observe(ctx, state, "observe-http", [serviceItem("h-1", "plain", { link: "http://mail.example.com/1" })]);
      const many = await observe(ctx, state, "observe-51", Array.from({ length: 51 }, (_, index) => serviceItem(`n-${index}`, "many")));
      if (http.status !== 400 || many.status !== 400) fail("brain.observe took an http link or 51 items.", http.path, many.path);
      return [repeat.path, mixed.path, http.path, many.path];
    },
  },
  {
    user: "The owner turns the Gmail source off: memory.change {op: \"source\", enabled: false}. A new mail comes. A minute later the cloud sends a Gmail item.",
    see: "memory.read shows the Gmail source off. Connect reads Gmail no more, while it still reads Calendar. The cloud's item is refused source_off.",
    run: async (ctx, state) => {
      const off = await ctx.check("source-off", `enclavis-connect control memory.change commit '${JSON.stringify({ op: "source", connectionId: mailConn, enabled: false })}' --confirm`, "MemoryChangedV1");
      const { view, path } = await brainRead(ctx, "brain-source-off");
      if (view.sources.find((each) => each.connectionId === mailConn)?.enabled !== false) fail("memory.read does not show the Gmail source off.", path);
      const since = Date.now();
      state.historyId = 222;
      state.mails.push(mailOf("m-off", 0, "ember", 222, 15 * 60_000));
      await pause(75_000);
      const later = state.reads.filter((read) => read.at > since);
      const reads = ctx.save("off-reads.json", JSON.stringify(later, null, 2));
      if (later.some((read) => read.path.startsWith("/gmail/")) || !later.some((read) => read.path.startsWith("/calendar/")) || keys(ctx).includes(`${mailConn}:m-off`)) fail("Connect still read the Gmail source after it was turned off.", reads);
      const refused = await observe(ctx, state, "observe-off", [serviceItem("cloud-2", "ember")]);
      if (refused.status !== 200 || refused.body.accepted.length || refused.body.refused.map((each) => each.code).join() !== "source_off") fail("brain.observe did not refuse the item with source_off.", refused.path);
      return [off.path, path, reads, refused.path];
    },
  },
  {
    user: "The cloud pulls Brain from the start with brain.changes.",
    see: "The answer holds every service item Brain learned, each as Personal, with no project.",
    run: async (ctx, state) => {
      await until(() => learned(ctx).some((item) => item.text.includes("pebble")), 150_000);
      const items = learned(ctx), kept = ctx.save("brain-items-end.json", JSON.stringify(items, null, 2));
      if (items.length < 8) fail("Brain lost its service items.", kept);
      const read = await cloud(ctx, state, "brain-changes", "brain.changes", "query", { after: null, limit: 500 });
      const sent = read.body?.changes?.filter((each) => each.op === "upsert").map((each) => each.item) ?? [];
      if (read.status !== 200 || read.body?.schema !== "BrainChangesV1" || !items.every((item) => sent.some((each) => each.text === item.text && each.project === null))) fail("brain.changes did not send every service item as Personal.", read.path, kept);
      return [read.path, kept];
    },
  },
];
