import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { steps as remote } from "./phone-remote.mjs";
import { unlockRepeatedly } from "./phone-login.mjs";
import { pause, phoneSteps, stopShown, tap, write } from "../lib/phone.mjs";
import { fail } from "../lib/scratch.mjs";
import { delegatedModel, delegationProvider } from "../lib/delegation.mjs";
export { beforeStart } from "./phone-live-reconnect.mjs";

const route = `${delegationProvider}/${delegatedModel}`;

export const title = "Phone: short follow-up on a large OpenCode session, once";
export const needs = ["opencode"];
export const steps = [
  {
    setup: `Seed a scratch OpenCode session on ${route} with more than 128 KiB of prior text.`,
    run: async (ctx, state) => {
      await remote[0].run(ctx, state);
      state.marker = randomBytes(8).toString("hex");
      const seed = `Remember this history marker: ${state.marker}. Ignore the padding. Do not use tools. Reply only OK. `;
      const history = await ctx.check("long-history", `node -e 'process.stdout.write("${seed}" + "abcdef ".repeat(21000))' | opencode run --continue -m ${route}`, [], { timeoutMs: 240000 });
      const list = await ctx.check("history-list", "opencode session list --format json");
      const sessions = JSON.parse(list.out);
      if (sessions.length !== 1 || !/^ses_[a-zA-Z0-9]+$/.test(sessions[0].id)) fail("Expected one isolated OpenCode session.", list.path);
      const file = join(ctx.dir, "seed-history.json");
      const saved = await ctx.type('opencode session export --standalone "$SESSION" > "$FILE"', { env: { SESSION: sessions[0].id, FILE: file } });
      if (saved.code) fail("Could not confirm persisted history.");
      const { info, messages } = JSON.parse(readFileSync(file, "utf8"));
      const users = messages.filter(row => row.type === "user");
      const replies = messages.filter(row => row.type === "assistant");
      const bytes = Buffer.byteLength(users.at(-1)?.text ?? "");
      if (info.id !== sessions[0].id || users.length !== 2 || bytes <= 128 * 1024 || !users[1].text.includes(state.marker)
        || replies.length !== 2 || replies.some(row => row.error || !row.time?.completed || `${row.model?.providerID}/${row.model?.id}` !== route)) {
        fail(`Expected two completed ${delegatedModel} turns with over 128 KiB persisted in the second prompt.`);
      }
      return [history.path, ctx.save("history-size.json", JSON.stringify({ bytes, route, turns: users.length }))];
    },
  },
  ...remote.slice(1, phoneSteps.length + 2),
  unlockRepeatedly,
  {
    user: "Taps the long session.",
    see: "The most recent prompt contains the marker from the seeded history.",
    run: async (ctx, { browser, marker }) => {
      await tap(browser, "[data-slot=enclavis-harness-logo]");
      await browser.see(marker, { timeoutMs: 30000, name: "no-marker" });
      return browser.shot("long-thread");
    },
  },
  {
    user: "Sends a short follow-up in the existing thread.",
    see: "The model sees the old history and the phone shows the resumed answer.",
    run: async (ctx, { browser, marker }) => {
      const question = "Reply with only the history marker from my previous message. Do not use tools.";
      await write(browser, question);
      for (const deadline = Date.now() + 240000; Date.now() < deadline;) {
        const text = await browser.text();
        const at = text.lastIndexOf(question);
        if (at >= 0 && text.slice(at + question.length).includes(marker) && !await stopShown(browser)) return browser.shot("resumed");
        await pause(400);
      }
      fail("The resumed answer did not show the history marker.", await browser.shot("missing-follow-up"));
    },
  },
  {
    user: "Checks admission with oversized display metadata, a repeated admission id, and genuinely oversized UTF-8 text.",
    see: "Only one additional prompt reaches the Mac. Oversized text is refused without truncation.",
    run: async (ctx, { browser }) => {
      const statuses = await browser.evaluate(`(async () => {
        const { data } = await (await fetch('/api/session?limit=1&order=desc&parentID=null')).json();
        const send = async (body) => (await fetch('/api/session/' + data[0].id + '/prompt', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).status;
        const id = 'msg_' + (BigInt(Date.now()) * 4096n).toString(16).padStart(12, '0') + 'PhoneLongTest1';
        const prompt = { id, text: 'Reply with the single word ok', metadata: { comments: [{ preview: 'x'.repeat(140000) }] } };
        return [await send(prompt), await send(prompt), await send({ text: '界'.repeat(50000) })];
      })()`);
      if (String(statuses) !== "200,409,400") fail(`Unexpected admission statuses: ${statuses}`);
      const count = await ctx.check("admissions", `sqlite3 "${join(ctx.data, "connect.sqlite")}" "SELECT count(*) FROM phone_actions WHERE operation='session.prompt.guarded' AND stage='asked'"`);
      if (count.out.trim() !== "2") fail("Wrong number of prompt admissions.", count.path);
      return count.path;
    },
  },
];
