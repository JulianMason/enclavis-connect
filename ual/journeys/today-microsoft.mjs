// Microsoft Graph tells a Today Built tool about new Outlook mail. Connect makes the Graph subscription for
// the trigger's public address with the owner's Outlook connection and a clientState only it holds. Graph
// checks the address with a validation token first. A notice with the clientState runs the tool, without the
// clientState in its input; a notice with another clientState is refused. Connect makes the subscription
// again a day before it ends. A stand in Enclavis on loopback carries the socket, the public address and
// Graph's API, and answers Graph's validation token as Enclavis must; no Microsoft sign in is used.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fail } from "../lib/scratch.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { mailTrigger, startEnclavis } from "../lib/enclavis.mjs";

export const title = "Microsoft Graph tells a Today Built tool about new mail";
export const needs = [];

const KEY = "eyJ.ual-graph-key";
const DAY_MS = 86_400_000;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const open = (ctx, readOnly) => new DatabaseSync(join(ctx.data, "connect.sqlite"), { readOnly, timeout: 5_000 });
const rows = (ctx, sql, ...values) => { const database = open(ctx, true); try { return database.prepare(sql).all(...values); } finally { database.close(); } };
const write = (ctx, sql, ...values) => { const database = open(ctx, false); try { database.prepare(sql).run(...values); } finally { database.close(); } };
const route = (ctx, state) => rows(ctx, "SELECT setup_state, setup_hook, setup_next_at, setup_said, public_url FROM webhook_routes WHERE schedule_id = ?", state.scheduleId)[0];
const made = (state) => state.enclavis.graph.calls.filter((call) => call.method === "POST");
const until = async (check) => { for (let tries = 0; tries < 120; tries += 1) { if (check()) return true; await pause(250); } return false; };

/** A Graph change notification as Graph posts it to the public address. */
const notify = async (ctx, state, name, clientState) => {
  const subscription = [...state.enclavis.graph.subscriptions.values()][0];
  const body = JSON.stringify({ value: [{ subscriptionId: subscription.id, subscriptionExpirationDateTime: subscription.expirationDateTime, changeType: "created", resource: "Users/owner/Messages/AAMk-ual", clientState, tenantId: "ual-tenant", resourceData: { "@odata.type": "#Microsoft.Graph.Message", id: "AAMk-ual" } }] });
  const answer = await fetch(state.publicAddress, { method: "POST", headers: { "content-type": "application/json" }, body }).then((reply) => reply.json());
  return { answer, path: ctx.save(`${name}.json`, `${JSON.stringify({ body, answer }, null, 2)}\n`) };
};

export const steps = [
  {
    setup: "Connect is signed in to a stand in Enclavis on loopback, with Microsoft's sign in set up. The owner's Outlook mail is connected. Enclavis chat owns mail_hook, a live Built tool, and a webhook trigger for it.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      state.enclavis = await startEnclavis();
      ctx.onStop(() => state.enclavis.stop());
      const trigger = await mailTrigger(ctx, state.enclavis, state.fixtures, "microsoft", KEY);
      state.scheduleId = trigger.scheduleId;
      state.connectionId = trigger.connectionId;
      return trigger.evidence;
    },
  },
  {
    user: "Turns on the trigger's public address for Microsoft with the Outlook connection.",
    see: "Connect makes one Graph subscription to new inbox mail, for the public address, with the owner's key and a clientState, ending in three days. Graph's validation token is answered, so Graph keeps the subscription, and the trigger shows it as registered.",
    run: async (ctx, state) => {
      const on = await ctx.check("public-microsoft", `enclavis-connect control schedules.change commit '${JSON.stringify({ op: "public", scheduleId: state.scheduleId, public: { on: true, provider: "microsoft", setup: { connection: state.connectionId, target: "" } } })}' --confirm`, "publicAddress");
      state.publicAddress = JSON.parse(on.out).publicAddress;
      const shown = ctx.save("subscription.json", `${JSON.stringify({ calls: state.enclavis.graph.calls, subscriptions: [...state.enclavis.graph.subscriptions.values()], route: route(ctx, state) }, null, 2)}\n`);
      const posts = made(state);
      const body = posts[0]?.body ?? {};
      const days = (Date.parse(body.expirationDateTime) - Date.now()) / DAY_MS;
      if (posts.length !== 1 || posts[0].bearer !== `Bearer ${KEY}` || body.notificationUrl !== state.publicAddress || body.resource !== "me/mailFolders('Inbox')/messages" || body.changeType !== "created") fail("Connect did not make one inbox subscription for the public address with the owner's key.", shown);
      if (!(days > 2.9 && days <= 3)) fail(`The subscription should end in three days. It ends in ${days.toFixed(2)}.`, shown);
      if (typeof body.clientState !== "string" || body.clientState.length < 32) fail("The subscription has no clientState.", shown);
      if (state.enclavis.graph.subscriptions.size !== 1) fail("Graph refused the subscription: its validation token was not answered.", shown);
      if (route(ctx, state)?.setup_state !== "registered") fail("The trigger does not show the subscription as registered.", shown);
      return [on.path, shown];
    },
  },
  {
    user: "Graph posts a notice of new mail with the subscription's clientState, then a notice with another clientState.",
    see: "The first is accepted and runs mail_hook once, and its input has the notice without the clientState. The second is refused with bad_signature and runs nothing.",
    run: async (ctx, state) => {
      const secret = [...state.enclavis.graph.subscriptions.values()][0].clientState;
      const good = await notify(ctx, state, "notice-good", secret);
      if (good.answer.status !== "accepted") fail(`The notice was not accepted: ${good.answer.status} ${good.answer.code ?? ""}.`, good.path);
      const bad = await notify(ctx, state, "notice-wrong-client-state", "not-the-client-state");
      if (bad.answer.status !== "refused" || bad.answer.code !== "bad_signature") fail(`A wrong clientState was not refused with bad_signature: ${bad.answer.status} ${bad.answer.code ?? ""}.`, bad.path);
      let runs = [];
      await until(() => { runs = rows(ctx, "SELECT r.result, i.result_inline AS answer FROM schedule_runs r LEFT JOIN invocations i USING (invocation_id) WHERE r.schedule_id = ?", state.scheduleId); return runs.length >= 1 && runs.every((run) => !["running", "waiting"].includes(run.result)); });
      const shown = ctx.save("runs.json", `${JSON.stringify(runs, null, 2)}\n`);
      if (runs.length !== 1 || runs[0].result !== "succeeded") fail(`One run should succeed. ${runs.length} ran.`, shown);
      if (!String(runs[0].answer).includes("AAMk-ual") || String(runs[0].answer).includes("clientState") || String(runs[0].answer).includes(secret)) fail("The run's input should carry the notice without its clientState.", shown);
      return [good.path, bad.path, shown];
    },
  },
  {
    user: "An hour passes and Connect checks the subscription, which Graph holds for days more. Later the subscription has under a day left and Connect checks it again.",
    see: "The first check reads the subscription from Graph and leaves it. The second deletes the old subscription and makes a new one for the same address, with the same clientState, so Graph's notices keep passing.",
    run: async (ctx, state) => {
      const past = new Date(Date.now() - 1_000).toISOString();
      const [id] = route(ctx, state).setup_hook.split(" ");
      // Positive control: a check of a subscription with days left asks Graph and makes nothing new.
      write(ctx, "UPDATE webhook_routes SET setup_next_at = ? WHERE schedule_id = ?", past, state.scheduleId);
      const moved = await until(() => Date.parse(route(ctx, state)?.setup_next_at ?? "") > Date.now() + 30 * 60_000);
      const held = ctx.save("check-holds.json", `${JSON.stringify({ calls: state.enclavis.graph.calls, route: route(ctx, state) }, null, 2)}\n`);
      if (!moved || made(state).length !== 1 || !state.enclavis.graph.calls.some((call) => call.method === "GET" && call.id === id)) fail("A check of a subscription with days left did not read it from Graph and leave it.", held);
      write(ctx, "UPDATE webhook_routes SET setup_hook = ?, setup_next_at = ? WHERE schedule_id = ?", `${id} ${Date.now() + 12 * 3_600_000}`, past, state.scheduleId);
      const renewed = await until(() => made(state).length === 2 && route(ctx, state)?.setup_state === "registered" && !route(ctx, state).setup_hook.startsWith(id));
      const shown = ctx.save("check-renews.json", `${JSON.stringify({ calls: state.enclavis.graph.calls, subscriptions: [...state.enclavis.graph.subscriptions.values()], route: route(ctx, state) }, null, 2)}\n`);
      if (!renewed || !state.enclavis.graph.calls.some((call) => call.method === "DELETE" && call.id === id)) fail("Connect did not delete the old subscription and make a new one.", shown);
      const [first, second] = made(state).map((call) => call.body);
      if (second.clientState !== first.clientState || second.notificationUrl !== state.publicAddress || state.enclavis.graph.subscriptions.size !== 1) fail("The new subscription should keep the address and the clientState, and replace the old one.", shown);
      const after = await notify(ctx, state, "notice-after-renew", second.clientState);
      if (after.answer.status !== "accepted") fail(`A notice on the new subscription was not accepted: ${after.answer.status} ${after.answer.code ?? ""}.`, after.path);
      return [held, shown, after.path];
    },
  },
];
