// Gmail pushes new inbox mail to a Built tool that prepares Today. Connect sets up the Gmail watch on the
// owner's Pub/Sub topic with the owner's Gmail connection. Each push names only a history id: Connect reads
// the new mail from Gmail itself, from the last history id it read, and runs the tool with it. A push sent
// again runs nothing. Connect makes the watch again a day before Gmail ends it, and keeps the last history
// id it read, so no mail is lost. A stand in Enclavis on loopback carries the socket, the public address
// and Gmail's API; no Google sign in is used.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fail } from "../lib/scratch.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { mailTrigger, startEnclavis } from "../lib/enclavis.mjs";

export const title = "Gmail pushes new mail to a Today Built tool";
export const needs = [];

const KEY = "ya29.ual-gmail-key";
const TOPIC = "projects/ual-today/topics/inbox";
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const open = (ctx, readOnly) => new DatabaseSync(join(ctx.data, "connect.sqlite"), { readOnly, timeout: 5_000 });
const rows = (ctx, sql, ...values) => { const database = open(ctx, true); try { return database.prepare(sql).all(...values); } finally { database.close(); } };
const write = (ctx, sql, ...values) => { const database = open(ctx, false); try { database.prepare(sql).run(...values); } finally { database.close(); } };
const route = (ctx, state) => rows(ctx, "SELECT setup_state, setup_hook, setup_next_at, setup_said, public_url FROM webhook_routes WHERE schedule_id = ?", state.scheduleId)[0];
const runs = (ctx, state) => rows(ctx, "SELECT r.run_id, r.result, i.result_inline AS answer FROM schedule_runs r LEFT JOIN invocations i USING (invocation_id) WHERE r.schedule_id = ? ORDER BY r.run_id", state.scheduleId);
const watches = (state) => state.enclavis.gmail.calls.filter((call) => call.what === "watch");

/** Gmail's Pub/Sub push as the topic's push subscription sends it to the public address. */
const push = async (ctx, state, name, messageId) => {
  const body = JSON.stringify({ message: { messageId, data: Buffer.from(JSON.stringify({ emailAddress: "owner@example.com", historyId: state.enclavis.gmail.historyId })).toString("base64") }, subscription: "projects/ual-today/subscriptions/connect" });
  const answer = await fetch(state.publicAddress, { method: "POST", headers: { "content-type": "application/json" }, body }).then((reply) => reply.json());
  return { answer, path: ctx.save(`${name}.json`, `${JSON.stringify({ body, answer }, null, 2)}\n`) };
};
/** Waits until the trigger holds count runs that have ended, and saves them. */
const ended = async (ctx, state, name, count) => {
  let found = [];
  for (let tries = 0; tries < 80; tries += 1) {
    found = runs(ctx, state);
    if (found.length >= count && found.every((run) => !["running", "waiting"].includes(run.result))) break;
    await pause(250);
  }
  return { found, path: ctx.save(`${name}.json`, `${JSON.stringify(found, null, 2)}\n`) };
};
/** Waits up to thirty seconds for a hook check, which runs on each five second webhook tick once setup_next_at is past. */
const checked = async (ctx, state, until) => {
  for (let tries = 0; tries < 120; tries += 1) { if (until()) return true; await pause(250); }
  return false;
};

export const steps = [
  {
    setup: "Connect is signed in to a stand in Enclavis on loopback, with Google's sign in set up. The owner's Gmail is connected. Enclavis chat owns mail_hook, a live Built tool, and a webhook trigger for it.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      state.enclavis = await startEnclavis();
      ctx.onStop(() => state.enclavis.stop());
      const made = await mailTrigger(ctx, state.enclavis, state.fixtures, "gmail", KEY);
      state.scheduleId = made.scheduleId;
      state.connectionId = made.connectionId;
      return made.evidence;
    },
  },
  {
    user: "Turns on the trigger's public address for Gmail with no watch, then with the Gmail connection and the Pub/Sub topic.",
    see: "The first is refused: Gmail sends only to a watch Connect sets up. The second makes a Gmail watch on the topic with the owner's Gmail key, and the trigger shows the watch as registered.",
    run: async (ctx, state) => {
      // Positive control: Gmail with no watch is refused, so the watch below is what lets Gmail send.
      const refused = await ctx.check("public-gmail-no-watch", `enclavis-connect control schedules.change commit '${JSON.stringify({ op: "public", scheduleId: state.scheduleId, public: { on: true, provider: "gmail" } })}' --confirm`, "Gmail sends only to a watch Connect sets up", { code: "any" });
      if (watches(state).length !== 0) fail("A refused Gmail address still made a watch.", refused.path);
      const on = await ctx.check("public-gmail", `enclavis-connect control schedules.change commit '${JSON.stringify({ op: "public", scheduleId: state.scheduleId, public: { on: true, provider: "gmail", setup: { connection: state.connectionId, target: TOPIC } } })}' --confirm`, "publicAddress");
      state.publicAddress = JSON.parse(on.out).publicAddress;
      const shown = ctx.save("watch.json", `${JSON.stringify({ calls: state.enclavis.gmail.calls, route: route(ctx, state) }, null, 2)}\n`);
      const watch = watches(state);
      if (watch.length !== 1 || watch[0].topicName !== TOPIC || watch[0].bearer !== `Bearer ${KEY}`) fail("Connect did not make one Gmail watch on the topic with the owner's key.", shown);
      if (route(ctx, state)?.setup_state !== "registered" || !route(ctx, state).setup_hook.startsWith("5000 ")) fail("The trigger does not hold the watch from history id 5000.", shown);
      return [refused.path, on.path, shown];
    },
  },
  {
    user: "New mail m1 comes to the inbox and Gmail pushes. The same push comes again. Then a push comes with no new mail. Then mail m2 comes and Gmail pushes.",
    see: "The first push runs mail_hook once with m1, read from Gmail from history id 5000. The push sent again is refused as replayed and reads nothing. The push with no new mail is accepted and runs nothing. The last push runs mail_hook with m2 only.",
    run: async (ctx, state) => {
      state.enclavis.gmail.mail("m1");
      const first = await push(ctx, state, "push-m1", "ps-1");
      if (first.answer.status !== "accepted") fail(`The push was not accepted: ${first.answer.status} ${first.answer.code ?? ""}.`, first.path);
      const one = await ended(ctx, state, "runs-after-m1", 1);
      if (one.found.length !== 1 || one.found[0].result !== "succeeded" || !String(one.found[0].answer).includes("\"m1\"")) fail("The push did not run mail_hook once with m1.", one.path);
      const reads = state.enclavis.gmail.calls.filter((call) => call.what === "history");
      if (reads.length !== 1 || reads[0].startHistoryId !== "5000") fail("Connect did not read Gmail's history once, from 5000.", one.path);
      const again = await push(ctx, state, "push-m1-again", "ps-1");
      if (again.answer.status !== "refused" || again.answer.code !== "replayed") fail(`The same push again was not refused as replayed: ${again.answer.status} ${again.answer.code ?? ""}.`, again.path);
      if (state.enclavis.gmail.calls.filter((call) => call.what === "history").length !== 1) fail("The push sent again read Gmail.", again.path);
      const quiet = await push(ctx, state, "push-no-mail", "ps-2");
      if (quiet.answer.status !== "accepted") fail(`The push with no new mail was not accepted: ${quiet.answer.status} ${quiet.answer.code ?? ""}.`, quiet.path);
      state.enclavis.gmail.mail("m2");
      const second = await push(ctx, state, "push-m2", "ps-3");
      if (second.answer.status !== "accepted") fail(`The push for m2 was not accepted: ${second.answer.status} ${second.answer.code ?? ""}.`, second.path);
      const two = await ended(ctx, state, "runs-after-m2", 2);
      if (two.found.length !== 2) fail(`Two runs should have started, one for m1 and one for m2. ${two.found.length} did.`, two.path);
      if (!String(two.found[1].answer).includes("\"m2\"") || String(two.found[1].answer).includes("\"m1\"")) fail("The last run did not carry m2 alone.", two.path);
      return [first.path, one.path, again.path, quiet.path, second.path, two.path];
    },
  },
  {
    user: "An hour passes and Connect checks the watch, which Gmail holds for six more days. Later the watch has under a day left and Connect checks it again. Mail m3 came meanwhile.",
    see: "The first check leaves the watch as it is. The second stops the old watch, makes a new one, and keeps the last history id it read, so the next push runs mail_hook with m3.",
    run: async (ctx, state) => {
      const past = new Date(Date.now() - 1_000).toISOString();
      // Positive control: a check of a watch with days left makes no new watch.
      write(ctx, "UPDATE webhook_routes SET setup_next_at = ? WHERE schedule_id = ?", past, state.scheduleId);
      const moved = await checked(ctx, state, () => Date.parse(route(ctx, state)?.setup_next_at ?? "") > Date.now() + 30 * 60_000);
      const held = ctx.save("check-holds.json", `${JSON.stringify({ calls: state.enclavis.gmail.calls, route: route(ctx, state) }, null, 2)}\n`);
      if (!moved || watches(state).length !== 1) fail("A check of a watch with days left did not leave it as it was.", held);
      const read = route(ctx, state).setup_hook.split(" ")[0];
      state.enclavis.gmail.mail("m3");
      write(ctx, "UPDATE webhook_routes SET setup_hook = ?, setup_next_at = ? WHERE schedule_id = ?", `${read} ${Date.now() + 12 * 3_600_000}`, past, state.scheduleId);
      const renewed = await checked(ctx, state, () => watches(state).length === 2 && route(ctx, state)?.setup_state === "registered");
      const shown = ctx.save("check-renews.json", `${JSON.stringify({ read, calls: state.enclavis.gmail.calls, route: route(ctx, state) }, null, 2)}\n`);
      if (!renewed || !state.enclavis.gmail.calls.some((call) => call.what === "stop")) fail("Connect did not stop the old watch and make a new one.", shown);
      const [kept, ends] = route(ctx, state).setup_hook.split(" ");
      if (kept !== read || !(Number(ends) - Date.now() > 6 * 86_400_000)) fail(`The new watch should keep history id ${read} and end in seven days. It holds ${route(ctx, state).setup_hook}.`, shown);
      const third = await push(ctx, state, "push-m3", "ps-4");
      const three = await ended(ctx, state, "runs-after-m3", 3);
      if (third.answer.status !== "accepted" || three.found.length !== 3 || !String(three.found[2].answer).includes("\"m3\"")) fail("The push after the new watch did not run mail_hook with m3.", third.path, three.path);
      return [held, shown, third.path, three.path];
    },
  },
];
