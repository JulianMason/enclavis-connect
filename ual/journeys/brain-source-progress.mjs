// Brain's progress per connected source, as the Enclavis web shows it. The cloud, paired as in cloud-pair, offers a
// Gmail and leases its token as in brain-sources. memory.sources answers counts only: found, read, observed, waiting
// and notes, with the newest note, and a state of reading, learning, following, paused or failed. A loopback stand in
// Gmail lists 3 mails a page over 5 pages and takes a second and a half for each mail. It answers 429 with
// Retry-After once, then 500 once for a mail on the last page. One listed mail is outside the owner's label, one is
// gone (404) and one is older than the first read's start: none of the three stays in found, so found ends as read.
// The mails are minutes old, so Brain learns them once they have gone quiet, after the first read.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startFixtures } from "../lib/fixtures.mjs";
import { fail } from "../lib/scratch.mjs";
import { notes } from "./brain-sources.mjs";
import { cloud, lease, startApi } from "./cloud-connections.mjs";
import { steps as pairing } from "./cloud-pair.mjs";

export const title = "Brain shows its progress per source";
export const needs = [];

const account = "ana@example.com";
const mailConn = "conn_ual_ana_gmail";
const model = "gpt-4o-mini";
const PAGE = 3;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const encode = (text) => Buffer.from(text).toString("base64url");
const words = ["lantern", "harbor", "willow", "cedar", "maple", "comet", "orchid", "pebble", "quartz", "meadow", "ember", "falcon"];
const kept = words.map((_, index) => `m${index + 1}`);

const readDb = (ctx, sql, ...args) => {
  ctx.checkIsolation();
  const database = new DatabaseSync(join(ctx.data, "connect.sqlite"), { readOnly: true });
  try { return database.prepare(sql).all(...args); } finally { database.close(); }
};
const keys = (ctx) => readDb(ctx, "SELECT item_key FROM brain_source_items ORDER BY item_key").map((row) => row.item_key.slice(mailConn.length + 1)).sort();
const cursorOf = (ctx) => JSON.parse(readDb(ctx, "SELECT cursor_json FROM brain_sources WHERE connection_id = ?", mailConn)[0]?.cursor_json ?? "{}");
const same = (one, two) => [...one].sort().join() === [...two].sort().join();

/** One memory.sources read, as the owner types it, and the Gmail source in it. */
const progress = async (ctx) => {
  const typed = await ctx.type("enclavis-connect control memory.sources query");
  let view; try { view = JSON.parse(typed.out); } catch { view = { said: typed.out + typed.err }; }
  return { view, source: view.sources?.find((each) => each.connectionId === mailConn) };
};
/** memory.sources, read again and again until test holds for the Gmail source or ms pass. Every read is kept. */
const watch = async (ctx, name, test, ms) => {
  const seen = [];
  let last;
  for (const end = Date.now() + ms; Date.now() < end; await pause(700)) {
    last = await progress(ctx);
    seen.push({ at: new Date().toISOString(), ...last.source ?? last.view });
    if (last.source !== undefined && test(last.source)) break;
  }
  return { seen, source: last?.source, held: last?.source !== undefined && test(last.source), path: ctx.save(`${name}.json`, JSON.stringify(seen, null, 2)) };
};
const rising = (values) => values.every((value, index) => index === 0 || value >= values[index - 1]) && new Set(values).size >= 3;

/** Newest first, a minute apart, as Gmail lists them: m1 to m12, with s1 outside INBOX, g1 gone and o1 older than 7 days. */
const mailsOf = (start) => {
  const order = ["m1", "m2", "m3", "m4", "m5", "m6", "m7", "s1", "m8", "g1", "m9", "m10", "m11", "m12"];
  const mails = order.map((id, index) => ({ id, at: start - index * 60_000, labels: id === "s1" ? ["SPAM"] : ["INBOX"], gone: id === "g1" }));
  mails.push({ id: "o1", at: start - 7 * 86_400_000 - 2 * 3_600_000, labels: ["INBOX"] });
  return mails.map((mail) => ({ ...mail, word: words[kept.indexOf(mail.id)] ?? mail.id }));
};
const message = (mail) => {
  const body = `Hi Ana,\n\nNote: The ${mail.word} plan starts on the first Monday.\n\nThanks\n-- \nSam\n`;
  return { id: mail.id, threadId: mail.id, labelIds: mail.labels, internalDate: String(mail.at), historyId: "300",
    payload: { mimeType: "text/plain", headers: [{ name: "Subject", value: `About the ${mail.word} plan` }, { name: "From", value: "Sam Rivers <sam@example.com>" }], body: { data: encode(body) } } };
};

/** Stand in Gmail. Its after: reads by day, as Gmail's does, so a mail just older than the start is listed too. */
const google = (state) => async (url, request, leased) => {
  const list = url.pathname === "/gmail/v1/users/me/messages", one = /^\/gmail\/v1\/users\/me\/messages\/([^/]+)$/.exec(url.pathname)?.[1];
  await pause(list || url.pathname.endsWith("/history") ? 500 : one ? 1500 : 0);
  if (!leased) return [401, { error: { code: 401 } }];
  const read = { path: url.pathname, query: url.search, at: Date.now(), status: 200 };
  state.reads.push(read);
  const answer = (status, body, headers) => { read.status = status; return [status, body, headers]; };
  if (url.pathname === "/gmail/v1/users/me/profile") return answer(200, { emailAddress: account, historyId: "300" });
  if (list) {
    const from = Number(/^p-(\d+)$/.exec(url.searchParams.get("pageToken") ?? "")?.[1] ?? 0);
    if (from === 3 * PAGE && !state.limited) { state.limited = true; return answer(429, { error: { code: 429, message: `Too many requests for ${account}.` } }, { "retry-after": "7" }); }
    const after = Number(/after:(\d+)/.exec(url.searchParams.get("q") ?? "")?.[1] ?? 0);
    const listed = state.mails.filter((mail) => mail.at / 1000 > after - 86_400).sort((a, b) => b.at - a.at);
    return answer(200, { messages: listed.slice(from, from + PAGE).map((mail) => ({ id: mail.id, threadId: mail.id })), ...(from + PAGE < listed.length ? { nextPageToken: `p-${from + PAGE}` } : {}) });
  }
  if (one) {
    const mail = state.mails.find((each) => each.id === one);
    if (mail === undefined || mail.gone) return answer(404, { error: { code: 404 } });
    if (one === "m11" && !state.broke) { state.broke = true; return answer(500, { error: { code: 500, message: `Backend error for ${account}.` } }); }
    return answer(200, message(mail));
  }
  if (url.pathname === "/gmail/v1/users/me/history") return answer(200, { history: [], historyId: "300" });
  return answer(404, { error: { code: 404 } });
};

export const beforeStart = async (ctx, state) => {
  state.token = `ya29.ual-${randomBytes(16).toString("hex")}`;
  state.reads = [];
  state.mails = mailsOf(Date.now());
  state.google = await startApi(() => state.token, google(state));
  ctx.onStop(() => state.google.stop());
  ctx.env.ENCLAVIS_CONNECT_PROVIDER_API_GMAIL = state.google.origin;
};

export const steps = [
  pairing[0],
  pairing[1],
  {
    user: `Brain has no model yet. The member's Enclavis offers this Mac a Gmail for ${account}. The owner keeps it to the INBOX label with memory.change, then reads memory.sources.`,
    see: "memory.sources lists the Gmail source, on, 7 days back, paused with lastError no_model, with nothing found or read.",
    run: async (ctx, state) => {
      const offered = await cloud(ctx, state, "offer", "connections.offer", "commit", { connections: [
        { connectionId: mailConn, service: "google-mail", serviceName: "Gmail", account, apiBases: [state.google.origin], scopes: ["https://www.googleapis.com/auth/gmail.readonly"], state: "ready" },
      ] });
      if (offered.status !== 200 || offered.body?.accepted !== 1) fail("Connect did not accept the offer.", offered.path);
      const filtered = await ctx.check("inbox-only", `enclavis-connect control memory.change commit '${JSON.stringify({ op: "source", connectionId: mailConn, filters: { labels: ["INBOX"] } })}' --confirm`, "MemoryChangedV1");
      const first = await ctx.check("sources-first", "enclavis-connect control memory.sources query", "MemorySourcesV1");
      const paused = await watch(ctx, "sources-no-model", (source) => source.lastError === "no_model", 150_000);
      const { source } = paused;
      if (!paused.held || source.state !== "paused" || !source.enabled || source.back !== 7 || source.found !== 0 || source.read !== 0 || source.foundDone || source.firstReadDone || source.newestNote !== null)
        fail("memory.sources does not show the Gmail source paused for no model.", first.path, paused.path);
      if (state.reads.length) fail("Connect read Gmail while Brain had no model.", ctx.save("no-model-reads.json", JSON.stringify(state.reads, null, 2)));
      return [offered.path, filtered.path, first.path, paused.path];
    },
  },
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
    user: "The cloud leases a token when Connect asks. The owner watches memory.sources while Brain reads.",
    see: "The source is reading: found and read climb a page at a time. Gmail then answers 429 with Retry-After 7 for the fourth page: the source is failed with provider_error and a retryAt 7 seconds on. The 8 mails read stay, the mail outside INBOX is not in found, and the cursor waits at the fourth page.",
    run: async (ctx, state) => {
      for (let round = 1; round <= 6 && !state.leased; round += 1) {
        const wanted = await cloud(ctx, state, `wants-${round}`, "connections.wants", "query", {});
        for (const want of wanted.body?.wants ?? []) {
          const leased = await lease(ctx, state, `lease-${round}`, want, 60);
          if (leased.status !== 200) fail("Connect did not take the lease.", leased.path);
          state.leased = true;
        }
      }
      if (!state.leased) fail("Connect never asked the cloud for a token.", ctx.save("lease-reads.json", JSON.stringify(state.reads, null, 2)));
      const watched = await watch(ctx, "sources-reading", (source) => source.lastError === "provider_error", 120_000);
      const reads = ctx.save("reading-reads.json", JSON.stringify(state.reads, null, 2));
      const reading = watched.seen.filter((each) => each.state === "reading");
      if (!rising(reading.map((each) => each.read)) || Math.max(...reading.map((each) => each.found)) < 8 || reading[0].found >= 8) fail("memory.sources did not show found and read climbing while Brain read.", watched.path, reads);
      const limited = state.reads.find((read) => read.status === 429), source = watched.source, wait = Date.parse(source?.retryAt) - limited?.at;
      if (!watched.held || source.state !== "failed" || !(wait >= 6_500 && wait <= 10_000)) fail("The 429 did not show failed with provider_error and a retryAt from Retry-After.", watched.path, reads);
      if (!same(keys(ctx), kept.slice(0, 8)) || source.read !== 8 || source.found !== 8 || source.foundDone || source.firstReadDone) fail("The mails read before the 429 were not kept, or found holds the mail outside INBOX.", watched.path, ctx.save("kept-at-429.json", JSON.stringify(keys(ctx))));
      const cursor = cursorOf(ctx), cursors = ctx.save("cursor-at-429.json", JSON.stringify(cursor, null, 2));
      if (cursor.page !== `p-${3 * PAGE}` || cursor.counted || cursor.history !== undefined) fail("The cursor did not wait at the page Gmail refused.", cursors);
      state.limited = limited;
      return [watched.path, reads, cursors];
    },
  },
  {
    user: "The owner waits.",
    see: "After retryAt Connect reads the refused page once more. A mail on the last page answers 500: provider_error again, with a later retryAt, and foundDone is true while firstReadDone is still false. Connect reads nothing until that retryAt. Then the mail is read, firstReadDone is true and the error is cleared. found equals read, 12: the gone mail and the old mail left found.",
    run: async (ctx, state) => {
      const broke = await watch(ctx, "sources-500", (source) => source.lastError === "provider_error" && source.retryAt !== null && Date.parse(source.retryAt) > state.limited.at + 9_000, 150_000);
      const failedAt = state.reads.find((read) => read.status === 500)?.at;
      if (!broke.held || !broke.source.foundDone || broke.source.firstReadDone || broke.source.read !== 10 || failedAt === undefined) fail("The 500 did not show provider_error with foundDone before firstReadDone.", broke.path, ctx.save("reads-500.json", JSON.stringify(state.reads, null, 2)));
      const retryAt = Date.parse(broke.source.retryAt);
      const done = await watch(ctx, "sources-read", (source) => source.firstReadDone && source.lastError === null, 240_000);
      const reads = ctx.save("first-read-reads.json", JSON.stringify(state.reads, null, 2));
      const refused = state.reads.filter((read) => read.query.includes(`pageToken=p-${3 * PAGE}`));
      if (refused.length !== 2 || refused[0].status !== 429 || refused[1].at < state.limited.at + 7_000) fail("Connect did not read the refused page again once, after its retryAt.", reads);
      if (state.reads.some((read) => read.at > failedAt && read.at < retryAt)) fail("Connect read Gmail before the source's retryAt.", reads);
      const { source } = done;
      if (!done.held || source.retryAt !== null || source.lastReadAt === null || !source.foundDone || source.found !== 12 || source.read !== 12) fail("The first read did not end with the error cleared and found equal to read.", done.path, reads);
      const kept12 = ctx.save("kept-first-read.json", JSON.stringify(keys(ctx)));
      if (!same(keys(ctx), kept)) fail("Connect did not keep exactly the 12 INBOX mails of the last 7 days.", kept12);
      return [broke.path, done.path, reads, kept12];
    },
  },
  {
    user: "The owner watches Brain learn the mails.",
    see: "The source is learning, with all 12 waiting and none observed. Once the mails have gone quiet Brain reads them: observed rises to found, waiting goes to 0, and the source is following with notes and its newest note.",
    run: async (ctx) => {
      const learning = await watch(ctx, "sources-learning", (source) => source.state === "learning", 30_000);
      if (!learning.held || learning.source.waiting !== 12 || learning.source.observed !== 0) fail("memory.sources did not show the source learning with the mails waiting.", learning.path);
      const following = await watch(ctx, "sources-following", (source) => source.state === "following", 900_000);
      const { source } = following;
      const observed = following.seen.map((each) => each.observed);
      if (!following.held || source.observed !== source.found || source.found !== 12 || source.waiting !== 0 || Math.min(...observed) !== 0) fail("Brain did not observe every mail found.", following.path);
      if (!(source.notes > 0) || !words.some((word) => source.newestNote?.text.includes(word)) || Number.isNaN(Date.parse(source.newestNote?.learnedAt))) fail("memory.sources does not show the source's notes and newest note.", following.path);
      return [learning.path, following.path];
    },
  },
  {
    user: "The owner reads Connect's log.",
    see: "Each brain_source_fetch_failed line holds only event, service and code, and one says provider_error for each refusal. No line holds the account's address or Gmail's words.",
    run: async (ctx) => {
      const lines = readFileSync(join(ctx.dir, "daemon.log"), "utf8").split("\n").filter((line) => line.includes("brain_source_fetch_failed"));
      const path = ctx.save("fetch-failed-lines.txt", lines.join("\n"));
      const parsed = lines.map((line) => { try { return JSON.parse(line.slice(line.indexOf("{"))); } catch { return {}; } });
      if (!parsed.every((each) => Object.keys(each).sort().join() === "code,event,service" && each.event === "brain_source_fetch_failed" && each.service === "google-mail")
        || parsed.filter((each) => each.code === "provider_error").length < 2 || lines.some((line) => line.includes("@") || /Too many|Backend error/.test(line))) fail("A fetch failure line holds more than its fixed fields.", path);
      return [path];
    },
  },
  {
    user: "The Enclavis web reads memory.sources over its link. The cloud tries the same read.",
    see: "The web gets MemorySourcesV1 with the Gmail source following and its counts. The cloud is refused with 403 connect_local_only.",
    run: async (ctx, state) => {
      // The web links again if the relay closed its link while Brain learned.
      let answer = await state.browser.evaluate(`control("memory.sources", "query", {})`);
      if (answer?.status === -1 && await state.browser.evaluate("window.connect()") === "linked") answer = await state.browser.evaluate(`control("memory.sources", "query", {})`);
      const path = ctx.save("web-memory-sources.json", JSON.stringify(answer, null, 2));
      const source = answer?.body?.sources?.find((each) => each.connectionId === mailConn);
      if (answer?.status !== 200 || answer.body.schema !== "MemorySourcesV1" || source?.state !== "following" || source.found !== 12) fail("The web could not read memory.sources.", path);
      const refused = await cloud(ctx, state, "cloud-memory-sources", "memory.sources", "query", {});
      if (refused.status !== 403 || refused.body?.error !== "connect_local_only") fail("The cloud read memory.sources.", refused.path);
      return [path, refused.path];
    },
  },
];
