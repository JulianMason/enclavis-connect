import { readFileSync } from "node:fs";
import { join } from "node:path";
import { steps as large } from "./phone-long-session.mjs";
import { delegatedModel, delegationProvider } from "../lib/delegation.mjs";
import { both, home, pause, rows, signs, tap } from "../lib/phone.mjs";
import { fail } from "../lib/scratch.mjs";
export { beforeStart } from "./phone-files.mjs";

export const title = "Phone: resume a large thread, read a new completion once and keep it read";
export const needs = ["opencode"];
const route = `${delegationProvider}/${delegatedModel}`;
const phrase = "港口 café 🌊";
const question = `Reply with exactly ${phrase} followed by a space and my original history marker. No tools.`;

// Read a second subscription on the same sealed link. A later history reload could otherwise
// hide corruption during streaming. Never replace the app's fetch, SSE reader or DOM.
async function subscribe(session) {
  const response = await fetch('/api/event');
  if (!response.ok || !response.headers.get('content-type')?.startsWith('text/event-stream')) return false;
  const reader = response.body.pipeThrough(new TextDecoderStream('utf-8', { fatal: true })).getReader();
  const probe = window.__phone.turn = { parts: [], close: () => reader.cancel() };
  void (async () => {
    let pending = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) { probe.failed = true; return; }
      const events = (pending + value).split('\n\n');
      pending = events.pop();
      for (const line of events) {
        if (!line.startsWith('data: ')) continue;
        const { type, data, id, created } = JSON.parse(line.slice(6));
        if (data.sessionID !== session) continue;
        if (type === 'session.text.delta') probe.parts.push({ id: data.assistantMessageID, text: data.delta });
        if (type === 'session.execution.succeeded') probe.finished = { id, created };
        if (type === 'session.execution.failed' || type === 'session.execution.interrupted') probe.failed = true;
        if (type === 'session.viewed') probe.viewed = data.idle;
      }
    }
  })().catch(() => { probe.failed = true; });
  return true;
}

export const steps = [
  // Retain the >128 KiB history, three unlocks and real resumed turn, before the separate admission exercise.
  ...large.slice(0, -1),
  {
    user: "Return Home. Request another turn over the paired phone link with the thread out of focus. Read it and unlock again.",
    see: "A new unread dot appears. The Unicode answer and original marker survive. Reading clears the dot across a fresh unlock.",
    run: async (ctx, state) => {
      const { browser, marker } = state;
      const list = await ctx.type("opencode session list --format json");
      const sessions = list.code === 0 && JSON.parse(list.out);
      if (sessions.length !== 1 || !/^ses_[a-zA-Z0-9]+$/.test(sessions[0].id)) fail("Expected one scratch session.");
      const id = sessions[0].id, wire = `ses.opencode.${id}`;
      const answer = `${phrase} ${marker}`;
      const observed = [];
      const waitFor = async (name, read) => {
        for (const until = Date.now() + 45_000; Date.now() < until; await pause(500)) {
          const time = await browser.evaluate(`fetch('/api/session/${wire}').then(async r => r.ok && (await r.json()).data.time)`);
          if (!time?.idle || (time.viewed >= time.idle) !== read) continue;
          if (!read && time.idle <= observed[0].idle) continue;
          if (read && observed.length && time.idle !== observed[1].idle) continue;
          const row = (await rows(browser)).find(r => r.session === wire);
          if (name !== "opened" && name !== "initial" && row?.dot !== !read) continue;
          observed.push({ name, idle: time.idle, viewed: time.viewed, dot: row?.dot });
          return ctx.save("viewed.json", JSON.stringify(observed));
        }
        fail(`Completion watermark or dot failed at ${name}.`, await browser.shot(name));
      };
      await waitFor("initial", true);
      await home(browser);
      if (!await browser.evaluate(`(${subscribe})('${wire}')`)) fail("Could not follow the real phone event stream.");
      // OpenCode's CLI can use a different event source. Submit through the same phone door without focusing the thread.
      const sent = await browser.evaluate(`fetch('/api/session/${wire}/prompt', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: ${JSON.stringify(question)}, metadata: { model: { providerID: '${delegationProvider}', modelID: '${delegatedModel}' } } })
      }).then(async r => r.ok && (await r.json()).data.id)`);
      if (!sent) fail('The sealed follow-up was not admitted.');
      for (const until = Date.now() + 240_000; Date.now() < until; await pause(300)) {
        if (await browser.evaluate('__phone.turn.finished || __phone.turn.failed')) break;
      }
      const stream = await browser.evaluate(`(() => {
        const { parts, finished, failed } = __phone.turn;
        return { finished, failed, deltas: parts.length, ids: [...new Set(parts.map(p => p.id))], text: parts.map(p => p.text).join('').trim() };
      })()`);
      const timing = ctx.save('stream.json', JSON.stringify({ finished: stream?.finished ?? false, failed: !!stream?.failed, deltas: stream?.deltas, exact: stream?.text === answer }));
      if (!stream?.finished || stream.failed || stream.ids.length !== 1 || stream.text !== answer) fail('Missing or corrupt Unicode stream.', timing, await browser.shot('stream-failed'));
      await waitFor("unread", false);
      const unread = await both(browser, "new-answer");
      await tap(browser, `[data-slot=enclavis-harness-logo][data-session="${wire}"]`);
      const shown = () => browser.evaluate(`[...document.querySelectorAll('[data-component=text-part] [data-slot=text-part-body]')].some(n => n.innerText.trim() === ${JSON.stringify(answer)} && !n.innerText.includes('�'))`);
      for (let i = 0; i < 100 && !await shown(); i++) await pause(300);
      if (!await shown()) fail("Missing or corrupted answer.", await browser.shot("unicode"));
      await waitFor("opened", true);
      for (let i = 0; i < 50 && await browser.evaluate('__phone.turn.viewed') !== observed[1].idle; i++) await pause(200);
      const event = await browser.evaluate('({ idle: __phone.turn.viewed, failed: !!__phone.turn.failed })');
      await browser.evaluate('__phone.turn.close()');
      const seen = ctx.save('view-event.json', JSON.stringify(event ?? null));
      if (event?.idle !== observed[1].idle || event.failed) fail('No matching session.viewed event over the sealed link.', seen);
      const opened = await both(browser, "long-return");
      const signed = await signs(browser, state);
      await browser.go(await browser.evaluate('location.origin + "/"'));
      await browser.click("Use passkey");
      await browser.see("All projects", { timeoutMs: 60_000 });
      const proof = await waitFor("reopened", true);
      if (await signs(browser, state) <= signed) fail("Expected a fresh unlock.");
      const file = join(ctx.dir, "history.json");
      const exported = await ctx.type('opencode session export --standalone "$SESSION" > "$FILE"', { env: { SESSION: id, FILE: file } });
      if (exported.code) fail("No native history.");
      const { info, messages } = JSON.parse(readFileSync(file, "utf8"));
      const users = messages.filter(m => m.type === "user"), replies = messages.filter(m => m.type === "assistant");
      const onRoute = model => `${model?.providerID}/${model?.id}` === route;
      const text = row => row.content.filter(p => p.type === "text").map(p => p.text).join("").trim();
      if (info.id !== id || users.length !== 4 || replies.length !== 4 || users[3].id !== sent || replies[3].id !== stream.ids[0] || Buffer.byteLength(users[1].text) <= 128 * 1024 || users[3].text !== question ||
          (info.model && !onRoute(info.model)) || messages.some(m => (m.model || m.type === 'model-switched') && !onRoute(m.model)) ||
          replies.some(m => m.error || !m.time?.completed || !onRoute(m.model)) || text(replies[2]) !== marker || text(replies[3]) !== answer) fail("Unexpected history, route or completed turns.", proof);
      // Check the projected completion ID against both the export and a single-row lookup.
      const idle = messages.findLast(m => m.type === 'idle');
      if (!idle || idle.id !== stream.finished.id?.replace(/^evt_/, 'msg_') || idle.time.created !== stream.finished.created || idle.outcome !== 'succeeded') fail('The stream and export describe different completion rows.', timing);
      // Two rows per request forces multiple native pages even for the short sequence of large turns.
      const history = await browser.evaluate(`(async () => {
        const path = '/api/session/${wire}/message';
        const response = await fetch(path + '/' + encodeURIComponent(${JSON.stringify(idle.id)}));
        if (!response.ok) return { status: response.status };
        const item = (await response.json()).data;
        const ids = [], sizes = [], visited = new Set();
        let cursor;
        do {
          const query = new URLSearchParams(cursor ? { limit: '2', cursor } : { limit: '2', order: 'desc' });
          const page = await fetch(path + '?' + query);
          if (!page.ok) return { status: page.status, sizes };
          const body = await page.json();
          if (!body.cursor || !Array.isArray(body.data) || body.data.length > 2) return { invalid: true, sizes };
          sizes.push(body.data.length);
          ids.push(...body.data.map(m => m.id));
          cursor = body.cursor.next;
          if (cursor && (typeof cursor !== 'string' || !cursor.startsWith('desc:'))) return { legacy: true, sizes };
          if (visited.has(cursor) || sizes.length > ${messages.length + 1}) return { loop: true, sizes };
          visited.add(cursor);
        } while (cursor);
        return { sizes, ids, idle: item?.type === 'idle' && item.id };
      })()`);
      const expected = messages.map(m => m.id).reverse();
      const pages = ctx.save('pages.json', JSON.stringify({ history, expected }));
      if (history?.idle !== idle.id || history.sizes.length < 2 || new Set(history.ids).size !== expected.length ||
          JSON.stringify(history.ids) !== JSON.stringify(expected)) fail('Paged history skipped, repeated or reordered rows.', pages, await browser.shot('pages-failed'));
      return [proof, timing, seen, pages, ...unread, ...opened, ...await both(browser, "still-read")];
    },
  },
];
