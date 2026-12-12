// Enclavis chat owns a webhook schedule for a Built tool, today_hook. A signed call to its public address
// at Enclavis wakes the tool with no model in the loop, which is how a Today prepare run starts. Enclavis
// chat can also call today_hook itself. When Connect cannot start its code runner, that call fails with a
// plain sentence that names the cause, and the call ends rather than staying dispatching. A stand in Enclavis on loopback carries the socket and the address.
import { createHmac, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fail } from "../lib/scratch.mjs";
import { signIn, startEnclavis } from "../lib/enclavis.mjs";

export const title = "A webhook wakes Enclavis chat's Built tool with no model";
export const needs = [];

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const rows = (ctx, sql, ...values) => {
  const database = new DatabaseSync(join(ctx.data, "connect.sqlite"), { readOnly: true });
  try { return database.prepare(sql).all(...values); } finally { database.close(); }
};
const tool = { schema: "EnclavisBuiltToolV1", name: "today_hook", description: "Starts a Today prepare run from a webhook", inputSchema: { type: "object" }, source: "return { seen: input };", hosts: [], class: "read", connections: [] };
// Standard Webhooks: v1,base64(HMAC-SHA256(key, id.timestamp.body)), the key being the bytes after whsec_.
const webhookSignature = (secret, id, timestamp, body) => `v1,${createHmac("sha256", Buffer.from(secret.slice("whsec_".length), "base64")).update(`${id}.${timestamp}.${body}`).digest("base64")}`;

/** Enclavis chat's own call to today_hook, as Enclavis sends it over the socket. */
const callHook = async (ctx, state, name) => {
  const payload = { schema: "InvocationRequestV1", clientRequestId: `today_${randomUUID()}`, address: state.address, catalogueRevision: state.revision, input: { from: "Enclavis chat" }, budgetMs: 15_000 };
  const answer = await state.enclavis.serve("invocation.start", payload, 30_000);
  return { answer, path: ctx.save(`${name}.json`, `${JSON.stringify({ sent: payload, answer }, null, 2)}\n`) };
};

export const steps = [
  {
    setup: "Connect is signed in to a stand in Enclavis on loopback. Enclavis chat is attached as a harness, as it is once signed in. The owner adds today_hook for Enclavis chat and makes it live.",
    run: async (ctx, state) => {
      state.enclavis = await startEnclavis();
      ctx.onStop(() => state.enclavis.stop());
      const evidence = await signIn(ctx, state.enclavis);
      for (let tries = 0; tries < 40 && rows(ctx, "SELECT 1 FROM attachments WHERE agent_id = 'enclavis-chat' AND lifecycle_state = 'attached'").length === 0; tries += 1) await pause(250);
      const added = await ctx.check("add-tool", `enclavis-connect control built_tools.add commit '${JSON.stringify({ text: JSON.stringify(tool), agentId: "enclavis-chat" })}' --confirm`, "today_hook");
      const live = await ctx.check("make-live", `enclavis-connect control built_tools.decide commit '${JSON.stringify({ name: "today_hook", version: 1, decision: "make_live" })}' --confirm`, []);
      return [...evidence, added.path, live.path];
    },
  },
  {
    user: "Makes a webhook trigger for today_hook to run as a harness that is not attached, then as Enclavis chat.",
    see: "The first is refused: Choose an attached harness to run it as. The second is made, with an address and a secret.",
    run: async (ctx, state) => {
      const create = { op: "create", tool: "today_hook", when: { kind: "webhook" } };
      // Positive control: the same create for a harness that is not attached is refused, so the next pass means something.
      const refused = await ctx.check("schedule-nobody", `enclavis-connect control schedules.change commit '${JSON.stringify({ ...create, agentId: "nobody" })}' --confirm`, "Choose an attached harness to run it as.", { code: "any" });
      const made = await ctx.check("schedule-enclavis-chat", `enclavis-connect control schedules.change commit '${JSON.stringify({ ...create, agentId: "enclavis-chat" })}' --confirm`, "ScheduleChangedV1");
      const result = JSON.parse(made.out);
      state.scheduleId = /\/webhooks\/([^/?]+)$/.exec(result.address ?? "")?.[1];
      state.secret = result.secret;
      if (!state.scheduleId || !state.secret) fail("The webhook trigger has no address or secret.", made.path);
      const owned = rows(ctx, "SELECT agent_id, status FROM schedules WHERE schedule_id = ?", state.scheduleId)[0];
      const shown = ctx.save("schedule-row.json", `${JSON.stringify(owned, null, 2)}\n`);
      if (owned?.agent_id !== "enclavis-chat" || owned.status !== "live") fail("The schedule is not Enclavis chat's, live.", shown);
      return [refused.path, made.path, shown];
    },
  },
  {
    user: "Turns on the trigger's public address at Enclavis, then a script sends a signed Standard Webhooks call to it. Then the same script sends one with a wrong signature.",
    see: "The signed call is accepted and today_hook runs as Enclavis chat, with no model and no question, with the call's body as its input. The wrong signature is refused with bad_signature and runs nothing.",
    run: async (ctx, state) => {
      const on = await ctx.check("public-on", `enclavis-connect control schedules.change commit '${JSON.stringify({ op: "public", scheduleId: state.scheduleId, public: { on: true } })}' --confirm`, "publicAddress");
      state.publicAddress = JSON.parse(on.out).publicAddress;
      const send = async (name, body, secret) => {
        const id = `msg_${randomUUID()}`; const timestamp = String(Math.floor(Date.now() / 1000));
        const answer = await fetch(state.publicAddress, { method: "POST", headers: { "content-type": "application/json", "webhook-id": id, "webhook-timestamp": timestamp, "webhook-signature": webhookSignature(secret, id, timestamp, body) }, body }).then((reply) => reply.json());
        return { answer, path: ctx.save(`${name}.json`, `${JSON.stringify({ body, answer }, null, 2)}\n`) };
      };
      const good = await send("call-signed", JSON.stringify({ today: "prepare", item: "inbox" }), state.secret);
      if (good.answer.status !== "accepted") fail(`The signed call was not accepted: ${good.answer.status} ${good.answer.code ?? ""}.`, good.path);
      const bad = await send("call-wrong-signature", JSON.stringify({ today: "prepare", item: "forged" }), `whsec_${Buffer.from("not the secret").toString("base64")}`);
      if (bad.answer.status !== "refused" || bad.answer.code !== "bad_signature") fail(`The wrong signature was not refused with bad_signature: ${bad.answer.status} ${bad.answer.code ?? ""}.`, bad.path);
      let runs = [];
      for (let tries = 0; tries < 80; tries += 1) {
        runs = rows(ctx, "SELECT r.result, r.reason, s.agent_id, i.result_inline AS answer, json_extract(i.policy_context, '$.action') AS policy FROM schedule_runs r JOIN schedules s USING (schedule_id) LEFT JOIN invocations i USING (invocation_id) WHERE s.schedule_id = ?", state.scheduleId);
        if (runs.some((run) => !["running", "waiting"].includes(run.result))) break;
        await pause(250);
      }
      const shown = ctx.save("runs.json", `${JSON.stringify(runs, null, 2)}\n`);
      if (runs.length !== 1) fail(`One run should start. ${runs.length} did.`, good.path, bad.path, shown);
      if (runs[0].result !== "succeeded" || runs[0].agent_id !== "enclavis-chat" || runs[0].policy !== "allow") fail(`The run should succeed as Enclavis chat with no question. It is ${runs[0].result} as ${runs[0].agent_id}, policy ${runs[0].policy}.`, shown);
      if (!String(runs[0].answer ?? "").includes("\"today\":\"prepare\"")) fail("The run's input did not carry the call's body.", shown);
      const status = await ctx.check("status", "enclavis-connect status", "pendingApprovals");
      if ((JSON.parse(status.out).pendingApprovals ?? []).length !== 0) fail("The webhook run asked a question.", status.path);
      return [on.path, good.path, bad.path, shown, status.path];
    },
  },
  {
    user: "Enclavis chat calls today_hook itself, as mac__Built_tools__today_hook.",
    see: "The call completes with today_hook's answer.",
    run: async (ctx, state) => {
      const page = await state.enclavis.serve("catalogue.search", { text: "today_hook" }, 10_000);
      const found = ctx.save("search.json", `${JSON.stringify(page, null, 2)}\n`);
      const item = page.items?.find((each) => JSON.stringify(each.address).includes("today_hook") || each.path?.includes("today_hook"));
      if (!item) fail("Enclavis chat's search did not list today_hook.", found);
      state.address = item.address;
      state.revision = Math.max(1, page.authorityRevision);
      const called = await callHook(ctx, state, "call-runner-present");
      if (called.answer.status !== "completed" || !JSON.stringify(called.answer).includes("Enclavis chat")) fail(`The call should complete with today_hook's answer. It answered ${called.answer.status} ${called.answer.reason ?? ""}.`, called.path);
      return [found, called.path];
    },
  },
  {
    user: "Connect restarts without its code runner files beside it, as the broken test install had, and Enclavis chat calls today_hook again.",
    see: "The call fails at once with the plain sentence: Connect could not start its code runner. Reinstall Connect. Its row in Connect ends failed, not dispatching.",
    run: async (ctx, state) => {
      const empty = join(ctx.dir, "no-runtime");
      mkdirSync(empty, { recursive: true });
      await ctx.stopConnect();
      ctx.env.ENCLAVIS_CONNECT_CONDUCTOR_RUNTIME_DIR = empty;
      await ctx.start();
      if (!(await state.enclavis.waitReady())) fail("Connect did not open its socket again after the restart.");
      const called = await callHook(ctx, state, "call-runner-missing");
      if (called.answer.status !== "failed" || !/Connect could not start its code runner/.test(called.answer.message ?? "")) fail(`The call should fail with the code runner sentence. It answered ${called.answer.status} ${called.answer.reason ?? ""}: ${called.answer.message ?? ""}`, called.path);
      const row = rows(ctx, "SELECT lifecycle_state, failure_message FROM invocations WHERE invocation_id = ?", called.answer.invocationId);
      const shown = ctx.save("runner-missing-row.json", `${JSON.stringify(row, null, 2)}\n`);
      if (row[0]?.lifecycle_state !== "failed") fail(`The call's row should end failed. It is ${row[0]?.lifecycle_state ?? "missing"}.`, shown);
      return [called.path, shown];
    },
  },
];
