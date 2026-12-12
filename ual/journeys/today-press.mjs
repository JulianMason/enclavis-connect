// The owner presses Send on a Today item in Enclavis. Enclavis mints a press for that one call and sends
// it with Enclavis chat's call. Connect checks the press itself, takes it as the owner's yes, runs the call
// and writes it to Activity. A press used twice, too old, made for another call or signed with another key
// is refused with its reason, and a call with no press waits for the owner as before. No model is in the
// loop: a stand in Enclavis on loopback sends the calls over Connect's own socket.
import { randomUUID } from "node:crypto";
import { fail } from "../lib/scratch.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { connectNotes } from "../lib/setup.mjs";
import { signIn, startEnclavis } from "../lib/enclavis.mjs";

export const title = "A Send press in Enclavis approves one call";
export const needs = [];

/** Enclavis chat's call to add a note, with or without a press, and Connect's answer saved as evidence. */
const call = async (ctx, state, name, { text, press, clientRequestId = `today_${randomUUID()}`, budgetMs = 15_000 }) => {
  const input = { body: { text } };
  const payload = { schema: "InvocationRequestV1", clientRequestId, address: state.address, catalogueRevision: state.revision, input, budgetMs, ...(press === undefined ? {} : { press: press(clientRequestId, input) }) };
  const answer = await state.enclavis.serve("invocation.start", payload, budgetMs + 10_000);
  const path = ctx.save(`${name}.json`, `${JSON.stringify({ sent: payload, answer, notesSaved: state.fixtures.notes.saved.length }, null, 2)}\n`);
  return { answer, path, clientRequestId, press: payload.press };
};

export const steps = [
  {
    setup: "Connect is signed in to a stand in Enclavis on loopback, and Team notes is connected. Enclavis chat may use this Mac's tools, as it may by default.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      state.enclavis = await startEnclavis();
      ctx.onStop(() => state.enclavis.stop());
      const evidence = [...await signIn(ctx, state.enclavis), ...await connectNotes(ctx, state.fixtures)];
      const page = await state.enclavis.serve("catalogue.search", { text: "note" }, 10_000);
      const found = ctx.save("search.json", `${JSON.stringify(page, null, 2)}\n`);
      const item = page.items?.find((each) => each.address?.operationKey?.includes("add_note") || each.path?.endsWith("add_note"));
      if (!item) fail("Enclavis chat's search did not list Add a note.", found);
      if (item.effect !== "change") fail(`Add a note should be marked as a change. It is marked ${item.effect}.`, found);
      state.address = item.address;
      state.revision = Math.max(1, page.authorityRevision);
      return [...evidence, found];
    },
  },
  {
    user: "Presses Send on a Today item in Enclavis. Enclavis sends the call to add a note with a press it minted for that call.",
    see: "The note is saved with no question on the Mac. Activity shows the call as done by your press in Enclavis.",
    run: async (ctx, state) => {
      const first = await call(ctx, state, "press-good", { text: "Today reply one", press: (id, input) => state.enclavis.press(id, state.address, input) });
      state.first = first;
      if (first.answer.status !== "completed") fail(`The pressed call should complete. It answered ${first.answer.status}: ${first.answer.reason ?? ""} ${first.answer.message ?? ""}`, first.path);
      if (state.fixtures.notes.saved.length !== 1) fail(`Team notes should hold one note. It holds ${state.fixtures.notes.saved.length}.`, first.path);
      const log = await ctx.check("activity", "enclavis-connect log --limit 20", "by your press in Enclavis");
      const status = await ctx.check("status", "enclavis-connect status", "pendingApprovals");
      if ((JSON.parse(status.out).pendingApprovals ?? []).length !== 0) fail("A question still waits on the Mac after the press.", status.path);
      return [first.path, log.path, status.path];
    },
  },
  {
    user: "Something sends the same press again, then a press that is too old, a press made for other words, and a press signed with a key that is not the socket's.",
    see: "Each is refused with its reason and a plain sentence: press_replayed, press_expired, press_mismatch, press_invalid. No new note is saved.",
    run: async (ctx, state) => {
      const evidence = [];
      const expect = (result, reason, what) => {
        evidence.push(result.path);
        if (result.answer.status !== "failed" || result.answer.reason !== reason || !result.answer.message) fail(`${what} should fail with ${reason} and a sentence. It answered ${result.answer.status} ${result.answer.reason ?? ""}.`, result.path);
        if (state.fixtures.notes.saved.length !== 1) fail(`${what} saved a note. Team notes holds ${state.fixtures.notes.saved.length}.`, result.path);
      };
      const press = (overrides = {}) => (id, input) => state.enclavis.press(id, state.address, input, overrides);
      // The same call id, words and press as the call that went through.
      expect(await call(ctx, state, "press-replayed", { text: "Today reply one", clientRequestId: state.first.clientRequestId, press: () => state.first.press }), "press_replayed", "The same press again");
      expect(await call(ctx, state, "press-expired", { text: "Today reply two", press: press({ expiresAt: new Date(Date.now() - 60_000).toISOString() }) }), "press_expired", "A press past its time");
      expect(await call(ctx, state, "press-mismatch", { text: "Today reply three", press: (id) => state.enclavis.press(id, state.address, { body: { text: "something else" } }) }), "press_mismatch", "A press made for other words");
      expect(await call(ctx, state, "press-invalid", { text: "Today reply four", press: press({ bearer: "not-the-socket-token" }) }), "press_invalid", "A press with another key");
      return evidence;
    },
  },
  {
    user: "Enclavis chat sends a call to add a note with no press, as a model would.",
    see: "The call waits for the owner in Connect, as the owner's settings say. Nobody answers, so it ends: permission_denied, with a plain sentence. No note is saved.",
    run: async (ctx, state) => {
      const pending = call(ctx, state, "no-press", { text: "Today reply five", budgetMs: 8_000 });
      let status;
      for (let tries = 0; tries < 10; tries += 1) {
        status = await ctx.check(`status-waiting-${tries}`, "enclavis-connect status", "pendingApprovals");
        if ((JSON.parse(status.out).pendingApprovals ?? []).length > 0) break;
      }
      const bare = await pending;
      if ((JSON.parse(status.out).pendingApprovals ?? []).length === 0) fail("The call with no press did not wait for the owner.", status.path, bare.path);
      if (bare.answer.status !== "failed" || bare.answer.reason !== "permission_denied" || !bare.answer.message) fail(`A call with no press should end unanswered. It answered ${bare.answer.status} ${bare.answer.reason ?? ""}.`, bare.path);
      if (state.fixtures.notes.saved.length !== 1) fail(`A call with no press saved a note. Team notes holds ${state.fixtures.notes.saved.length}.`, bare.path);
      return [status.path, bare.path];
    },
  },
];
