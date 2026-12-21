// Web settings: the Enclavis web, paired with Connect as a phone with no passkey, reads Connect's
// settings and asks for changes over the real relay, through controlAction (@enclavis/sealed-link-web).
// A change never runs from the web: the owner says yes or no in the Connect window, and Activity says
// that Enclavis web asked. The window is a stand in that passes Connect's peer check
// (ENCLAVIS_CONNECT_WINDOW_PATH), holds the window seat on the socket and answers with the seat's key.
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";
import { openBrowser, openWindow } from "../lib/browser.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { csp, pause, phoneSteps, relay } from "../lib/phone.mjs";
import { fail, repo } from "../lib/scratch.mjs";
import { asWindow, programAskShown, takeSeat } from "../lib/window-seat.mjs";

export const title = "Connect settings from the Enclavis web";
export const needs = [];

const page = `https://${relay}/web-settings-check`;
const ASK_MS = 5 * 60_000;
const SHELL = "Ask before a harness runs a command";

// The web app's page: it pairs with the invite after #, with no passkey, links, and sends control actions.
const pageScript = `
import { controlAction, createLink, LinkEnded, newKeyPair, pairDevice, readInvite, relayOf } from "@enclavis/sealed-link-web";

const invite = readInvite(location.hash);
const own = newKeyPair();
const relay = relayOf(location.host);
let link;
window.paired = pairDevice(relay, invite, own, "Enclavis web", (code) => { window.code = code; }).then(({ deviceId }) => { window.deviceId = deviceId; return "paired"; }, (error) => "not paired: " + error.message);
// Each time the link drops, the page reads again at once, as a settings page does, and keeps what failed.
window.drops = [];
const read = (on) => controlAction(on, { actionId: "trust.read", operation: "query", input: {} });
window.connect = () => {
  link?.close();
  const made = createLink({ relay, route: invite.route, macKey: invite.macKey, own }, (now) => {
    if (now === "offline" && made === link) window.drops.push(read(made).then((answer) => ({ status: answer.status }), (error) => ({ typed: error instanceof LinkEnded, code: error.code ?? null, message: error.message })));
  });
  link = made;
  return link.connect().then(() => "linked");
};
window.stateOf = () => link.state;
window.control = (actionId, operation, input) => controlAction(link, { actionId, operation, input }).catch((error) => ({ status: -1, body: error.message }));
`;

/** A loopback model service with two models. Every call but the model list goes to the stock stand in. */
const twoModels = (fixtures) => new Promise((resolve) => {
  const server = createServer((request, response) => {
    const parts = [];
    request.on("data", (chunk) => parts.push(chunk));
    request.on("end", async () => {
      if (request.method === "GET" && request.url.endsWith("/models")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ object: "list", data: ["echo-a", "echo-b"].map((id) => ({ id, object: "model", owned_by: "ual" })) }));
        return;
      }
      const sent = Buffer.concat(parts);
      const answer = await fetch(`${fixtures.origin}${request.url}`, { method: request.method, headers: { "content-type": "application/json" }, ...sent.length ? { body: sent } : {} });
      response.writeHead(answer.status, { "content-type": answer.headers.get("content-type") ?? "application/json" });
      // echo-b answers without usage, as some providers do. A prompt that says "priced" gets the cost a provider reports.
      const call = sent.length > 0 && answer.headers.get("content-type")?.includes("json") ? JSON.parse(sent.toString()) : undefined;
      const priced = JSON.stringify(call?.messages ?? "").includes("priced");
      if (call?.model !== "echo-b" && !priced) { response.end(Buffer.from(await answer.arrayBuffer())); return; }
      const body = await answer.json();
      response.end(JSON.stringify({ ...body, usage: call.model === "echo-b" ? undefined : { ...body.usage, cost: 0.0125 } }));
    });
  });
  server.listen(0, "127.0.0.1", () => resolve({ origin: `http://127.0.0.1:${server.address().port}`, stop: () => new Promise((done) => server.close(done)) }));
});

/** One control action from the web app, kept as evidence with what it sent. */
const web = async (ctx, state, name, actionId, operation, input) => {
  const answer = await state.browser.evaluate(`control(${JSON.stringify(actionId)}, ${JSON.stringify(operation)}, ${JSON.stringify(input)})`);
  return { ...answer, path: ctx.save(`${name}.json`, JSON.stringify({ sent: { actionId, operation, input }, answer }, null, 2)) };
};
const outcome = (ctx, state, name, askId) => web(ctx, state, name, "remote_change.read", "query", { askId });
/** Reads the outcome until it is no longer waiting. */
const settled = async (ctx, state, name, askId) => {
  for (const deadline = Date.now() + 30_000; Date.now() < deadline; await pause(300)) {
    const read = await outcome(ctx, state, name, askId);
    if (read.status !== 200 || read.body?.state !== "waiting") return read;
  }
  fail("The change still waits 30 seconds after the owner's answer.", ctx.save(`${name}-stuck.txt`, askId));
};
const snapshot = async (ctx, state, name) => {
  const read = await web(ctx, state, name, "connections.snapshot", "query", {});
  const model = read.body?.models?.find((each) => each.connectionId === state.connectionId);
  if (read.status !== 200 || model === undefined) fail("The web app could not read its connections.", read.path);
  return { model, path: read.path };
};
/** Activity's rows for program and device asks, read only. */
const activity = (ctx) => {
  const database = new DatabaseSync(join(ctx.data, "connect.sqlite"), { readOnly: true });
  const rows = database.prepare("SELECT value_json AS label, note FROM trust_changes WHERE scope = 'program' ORDER BY at, rowid").all();
  database.close();
  return rows;
};
const windowAnswer = (ctx, state, op, askId) => asWindow(ctx, state.seat, "browser_access.change", "commit", { op, askId });

/** The web app asks for one change; the window shows it named for Enclavis web in Connect's words. */
const asked = async (ctx, state, name, actionId, operation, input, words) => {
  const sent = await web(ctx, state, name, actionId, operation, input);
  if (sent.status !== 200 || sent.body?.state !== "waiting" || typeof sent.body.askId !== "string") fail(`${actionId} did not answer waiting with an ask id.`, sent.path);
  const shown = await programAskShown(ctx, state, name);
  if (shown.ask.who !== "Enclavis web" || shown.ask.lines.join("|") !== words) fail(`The window does not show "Enclavis web asks to ${words}".`, shown.path, sent.path);
  return { askId: sent.body.askId, paths: [sent.path, shown.path] };
};
/** The owner answers in the window, and the web reads the outcome. An approved one reads the same again until the ask expires; any other is read once. */
const answered = async (ctx, state, name, askId, op) => {
  const pressed = await windowAnswer(ctx, state, op, askId);
  const pressPath = ctx.save(`${name}-press.txt`, `${op}: ${pressed.status}\n${pressed.text}`);
  if (pressed.status !== 200) fail(`The window's ${op} was refused.`, pressPath);
  const read = await settled(ctx, state, `${name}-outcome`, askId);
  const again = await outcome(ctx, state, `${name}-outcome-again`, askId);
  if (op === "approve" ? again.status !== 200 || JSON.stringify(again.body) !== JSON.stringify(read.body) : again.status !== 404) fail(op === "approve" ? "An approved outcome did not read the same again." : "A declined outcome could be read twice.", again.path);
  return { read, paths: [pressPath, read.path, again.path] };
};
const noted = (ctx, name, before, note) => {
  const rows = activity(ctx);
  const path = ctx.save(`${name}-activity.json`, JSON.stringify(rows.slice(before), null, 2));
  if (rows.length !== before + 1 || rows.at(-1).note !== note) fail(`Activity does not hold one new row: ${note}`, path);
  return path;
};

/** Journey 1: the web reads each setting, and a call off its list is refused. */
const readsAll = async (ctx, state, tag) => {
  const trust = await web(ctx, state, `${tag}-trust-read`, "trust.read", "query", {});
  if (trust.status !== 200 || trust.body?.schema !== "TrustReadV1" || !Array.isArray(trust.body.settings)) fail("trust.read did not answer TrustReadV1.", trust.path);
  const connections = await web(ctx, state, `${tag}-snapshot`, "connections.snapshot", "query", {});
  const work = connections.body?.models?.find((each) => each.label === "Work models");
  if (connections.status !== 200 || connections.body.schema !== "ConnectionSnapshotV1" || work === undefined) fail("connections.snapshot did not list Work models.", connections.path);
  state.connectionId = work.connectionId;
  state.first ??= work.modelKey ?? "echo-a";
  state.other ??= state.first === "echo-b" ? "echo-a" : "echo-b";
  const catalogue = await web(ctx, state, `${tag}-catalogue`, "catalogue.search", "query", { resourceKind: "model" });
  if (catalogue.status !== 200 || !JSON.stringify(catalogue.body).includes("echo-b")) fail("catalogue.search did not list the models.", catalogue.path);
  const preview = await web(ctx, state, `${tag}-trust-preview`, "trust.preview", "query", { scope: "home", key: "ask_shell", value: false });
  if (preview.status !== 200 || preview.body?.schema !== "TrustPreviewV1" || preview.body.label !== SHELL) fail("trust.preview did not answer TrustPreviewV1.", preview.path);
  const approvals = await web(ctx, state, `${tag}-agent-approvals`, "agent_approvals.read", "query", {});
  if (approvals.status !== 200 || approvals.body?.schema !== "AgentApprovalsV1") fail("agent_approvals.read did not answer AgentApprovalsV1.", approvals.path);
  const notices = await web(ctx, state, `${tag}-notices`, "notices.read", "query", {});
  if (notices.status !== 200 || notices.body?.schema !== "NoticesReadV1") fail("notices.read did not answer NoticesReadV1.", notices.path);
  const refused = await web(ctx, state, `${tag}-tokens-refused`, "tokens.read", "query", {});
  if (refused.status !== 403 || refused.body?.error !== "connect_local_only") fail("tokens.read was not refused with 403 connect_local_only.", refused.path);
  const database = new DatabaseSync(join(ctx.data, "connect.sqlite"), { readOnly: true });
  const record = database.prepare("SELECT stage, operation, status FROM phone_actions WHERE device_id = ? AND operation IN ('control:trust.read', 'control:tokens.read') ORDER BY seq").all(state.deviceId);
  database.close();
  const kept = ctx.save(`${tag}-phone-record.json`, JSON.stringify(record, null, 2));
  if (!record.some((row) => row.operation === "control:trust.read" && row.stage === "answered" && row.status === 200) || !record.some((row) => row.operation === "control:tokens.read" && row.stage === "answered" && row.status === 403)) fail("Connect's phone record lacks the read or the refusal.", kept);
  return [trust.path, connections.path, catalogue.path, preview.path, approvals.path, notices.path, refused.path, kept];
};

/** Scrolls the button the expression finds to the middle of the window and presses it with a real mouse. */
const pressFound = async (browser, found, what) => {
  const box = await browser.evaluate(`(() => {
    const button = ${found};
    if (!button) return null; button.scrollIntoView({ block: "center" });
    const box = button.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  })()`);
  if (!box) fail(`The window has no ${what}.`, await browser.shot("no-button"));
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await browser.send("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: "left", clickCount: 1 });
  await pause(300);
};
/** Presses the button with these words in the Settings row that names the device. */
const pressInRow = (browser, row, words) => pressFound(browser, `(() => {
  const line = [...document.querySelectorAll("[data-find=set-phone] .changed")].find((each) => each.innerText.includes(${JSON.stringify(row)}));
  return line && [...line.querySelectorAll("button")].find((each) => each.innerText.trim() === ${JSON.stringify(words)});
})()`, `${words} on the ${row} line`);
/** Presses the control with this accessible name. */
const pressNamed = (browser, name) => pressFound(browser, `document.querySelector(${JSON.stringify(`[aria-label="${name}"]`)})`, name);
/** Where a sheet sits: its title's box, the page header's bottom, the viewport, whether the title is what shows at its centre, and the box its scrim covers. */
const sheetPlace = (browser, title) => browser.evaluate(`(() => {
  const dialog = [...document.querySelectorAll("[role=dialog]")].find((each) => each.getAttribute("aria-label") === ${JSON.stringify(title)});
  const heading = dialog && [...dialog.querySelectorAll("h3")].find((each) => each.innerText.trim() === ${JSON.stringify(title)});
  const head = document.querySelector(".page-head");
  if (!heading || !head) return null;
  const box = heading.getBoundingClientRect();
  const atCentre = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
  const scrim = dialog.closest(".sheet-scrim").getBoundingClientRect();
  return { title: [box.top, box.bottom, box.left, box.right].map(Math.round), header: Math.round(head.getBoundingClientRect().bottom), viewport: [innerWidth, innerHeight], onTop: heading.contains(atCentre), scrim: [scrim.top, scrim.bottom, scrim.left, scrim.right].map(Math.round) };
})()`);

export const steps = [
  {
    setup: "A loopback model service with two models, echo-a and echo-b. Connect restarts with its window beside it, the window takes its seat, and the owner adds the service as Work models.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      state.models = await twoModels(state.fixtures);
      ctx.onStop(() => Promise.all([state.models.stop(), state.fixtures.stop()]));
      const standIn = join(ctx.dir, "window-stand-in");
      writeFileSync(standIn, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      ctx.env.ENCLAVIS_CONNECT_WINDOW_PATH = standIn;
      await ctx.stopConnect();
      const started = await ctx.start();
      state.seat = await takeSeat(ctx);
      ctx.onStop(() => state.seat.release?.());
      if (state.seat.status !== 200) fail("The window did not get its seat.", ctx.save("seat.txt", `${state.seat.status}\n${state.seat.text ?? ""}`));
      const added = await ctx.change("add-model", "connections.add", { kind: "add_model", provider: "openai-compatible", endpoint: `${state.models.origin}/v1`, label: "Work models", credential: { kind: "none" } });
      if (added.result.status !== "applied") fail("Adding Work models was not applied.", ...added.paths);
      let models;
      for (let tries = 0; tries < 60; tries += 1) {
        models = await ctx.check("catalogue", `enclavis-connect control catalogue.search query '{"resourceKind":"model"}'`);
        if (models.out.includes("echo-a") && models.out.includes("echo-b")) break;
        await pause(1_000);
      }
      if (!models.out.includes("echo-b")) fail("Connect does not list both models.", models.path);
      const bundled = await build({ stdin: { contents: pageScript, resolveDir: join(repo, "apps/phone"), loader: "js" }, bundle: true, format: "esm", write: false, target: "es2022" });
      state.script = bundled.outputFiles[0].text;
      return [started, ...added.paths, models.path];
    },
  },
  phoneSteps[1],
  {
    user: "Opens the pairing link in the Enclavis web, which offers no passkey, then types the six digits it shows on the Mac: enclavis-connect devices phone confirm <code>.",
    see: "The web shows six digits, Connect says it is paired, and the web links to the Mac over the relay.",
    run: async (ctx, state) => {
      const browser = state.browser = await openBrowser(ctx);
      browser.root.on("Fetch.requestPaused", ({ requestId, request }) => {
        const script = new URL(request.url).pathname.endsWith(".js");
        const body = script ? state.script : "<!doctype html><title>Web settings check</title><script type=module src=/web-settings-check.js></script>";
        browser.root.send("Fetch.fulfillRequest", { requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: script ? "text/javascript" : "text/html" }, { name: "content-security-policy", value: csp }], body: Buffer.from(body).toString("base64") }).catch(() => {});
      });
      await browser.root.send("Fetch.enable", { patterns: [{ urlPattern: `${page}*`, requestStage: "Request" }] });
      await browser.go(`${page}${new URL(state.link).hash}`);
      let code;
      for (let tries = 0; tries < 100 && !code; tries += 1) { await pause(300); code = await browser.evaluate("window.code"); }
      if (!/^\d{6}$/.test(code ?? "")) fail("The web did not show six digits.", ctx.save("pair-page.txt", String(code)));
      const confirmed = await ctx.check("phone-confirm", `enclavis-connect devices phone confirm ${code} --confirm`, "The phone is paired");
      const paired = await browser.evaluate("window.paired");
      const linked = await browser.evaluate("window.connect()");
      if (paired !== "paired" || linked !== "linked") fail(`The web was ${paired}, ${linked}.`, confirmed.path);
      state.deviceId = await browser.evaluate("window.deviceId");
      return [confirmed.path, ctx.save("pair.txt", `six digits: ${code}\nweb: ${paired}, ${linked}\n`)];
    },
  },
  {
    user: "Journey 1. The web reads Connect's settings: trust.read, connections.snapshot, catalogue.search for models, trust.preview, agent_approvals.read and notices.read. Then it sends tokens.read, which is not on its list.",
    see: "Each read answers 200 with its schema, and the model list holds echo-a and echo-b. tokens.read is refused with 403 connect_local_only. Connect's phone record holds both, by the device.",
    run: (ctx, state) => readsAll(ctx, state, "j1"),
  },
  {
    user: "The owner's laptop asks through a model delegation: echo-a twice, once reporting a cost of $0.0125 and once only tokens, and echo-b, which reports no usage. The web then reads today's usage with invocations.usage, by model with a day series, and by agent.",
    see: "Both reads answer 200 UsageReportV1. The totals hold costUsd 0.0125 and count one unpriced answer with no price and one with no usage. By model, echo-a costs 0.0125 and echo-b has no cost; the day bucket has 3 calls and costUsd 0.0125, split the same way. By agent, Usage laptop (delegation) costs 0.0125.",
    run: async (ctx, state) => {
      const issued = await ctx.type(`enclavis-connect control tokens.change commit '${JSON.stringify({ op: "delegate", agentId: "delegation", name: "Usage laptop" })}' --confirm`);
      const token = JSON.parse(issued.out).token;
      const hidden = (text) => String(text).split(token).join("[delegation]");
      const issuedPath = ctx.save("usage-delegation.txt", hidden(`exit ${issued.code}\n${issued.out}\n${issued.err}`));
      if (issued.code !== 0 || typeof token !== "string") fail("The delegation was not issued.", issuedPath);
      const door = `http://127.0.0.1:${ctx.env.ENCLAVIS_CONNECT_HARNESS_PORT}/v1`;
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const ids = (await (await fetch(`${door}/models`, { headers })).json()).data?.map((model) => model.id) ?? [];
      const answers = [];
      for (const [name, words] of [["echo-a", "Reply with the single word ok, priced"], ["echo-a", "Reply with the single word ok"], ["echo-b", "Reply with the single word ok"]]) {
        const model = ids.find((id) => id.endsWith(name));
        const answer = await fetch(`${door}/chat/completions`, { method: "POST", headers, body: JSON.stringify({ model, messages: [{ role: "user", content: words }] }) });
        answers.push(`${model}: ${answer.status} ${hidden(await answer.text())}`);
        if (answer.status !== 200) fail(`${name} did not answer through the delegation.`, ctx.save("usage-asks.txt", answers.join("\n")));
      }
      const asksPath = ctx.save("usage-asks.txt", `models: ${ids.join(", ")}\n${answers.join("\n")}`);
      const day = new Date(); day.setUTCHours(0, 0, 0, 0);
      const from = day.toISOString(), to = new Date(day.getTime() + 86_400_000).toISOString();
      const byModel = await web(ctx, state, "usage-by-model", "invocations.usage", "query", { from, to, groupBy: "model", series: { boundaries: [from, to], splitBy: "model" } });
      const byAgent = await web(ctx, state, "usage-by-agent", "invocations.usage", "query", { from, to, groupBy: "harness" });
      const report = byModel.body, bucket = report?.series?.buckets?.[0];
      const cost = (group) => `${group?.key ?? "all"}=${group?.costUsd?.value}`;
      if (byModel.status !== 200 || report.schema !== "UsageReportV1" || report.totals.costUsd.value !== 0.0125 || JSON.stringify(report.totals.unpricedByReason) !== JSON.stringify({ no_price: 1, no_usage: 1 })) fail("The usage totals do not hold the reported cost, one no_price and one no_usage answer.", byModel.path, asksPath);
      if (report.groups.map(cost).sort().join(",") !== "echo-a=0.0125,echo-b=undefined" || bucket?.calls !== 3 || bucket.costUsd !== 0.0125 || bucket.splits?.map((split) => `${split.key}=${split.costUsd}`).sort().join(",") !== "echo-a=0.0125,echo-b=0") fail("The usage by model lacks the cost per model or per day.", byModel.path);
      if (byAgent.status !== 200 || byAgent.body?.groups?.length !== 1 || byAgent.body.groups[0].label !== "Usage laptop (delegation)" || byAgent.body.groups[0].costUsd?.value !== 0.0125) fail("The usage by agent does not give the delegation its cost.", byAgent.path);
      return [issuedPath, asksPath, byModel.path, byAgent.path];
    },
  },
  {
    user: `Journey 2. The web asks to use the other model for Work models. The owner sees the ask in the Connect window and its notice, and presses Approve. The web reads the outcome before and after.`,
    see: "The web gets waiting with an ask id, and the outcome reads waiting before Approve. The window says Enclavis web asks to use the model for Work models, and the notice says Enclavis web asks for your yes. After Approve the outcome is approved with the applied result, once. The snapshot shows the new model, and Activity says: Asked by Enclavis web, approved by you in the app.",
    run: async (ctx, state) => {
      const before = activity(ctx).length;
      const words = `Use ${state.other} for Work models`;
      const ask = await asked(ctx, state, "j2-select", "connections.select_model", "prepare", { kind: "select_model", connectionId: state.connectionId, modelKey: state.other }, words);
      const waiting = await outcome(ctx, state, "j2-before-approve", ask.askId);
      if (waiting.status !== 200 || waiting.body?.state !== "waiting") fail("The outcome before Approve is not waiting.", waiting.path);
      const notices = await asWindow(ctx, state.seat, "notices.read", "query", {});
      const notice = JSON.parse(notices.text).notices?.find((each) => each.id === "ask-waiting");
      const noticePath = ctx.save("j2-notice.json", JSON.stringify(notice ?? null, null, 2));
      if (notice?.title !== "Enclavis web asks for your yes") fail("The notice does not name Enclavis web.", noticePath);
      const done = await answered(ctx, state, "j2-approve", ask.askId, "approve");
      if (done.read.body?.state !== "approved" || done.read.body.result?.status !== "applied") fail("The outcome is not approved with the applied change.", ...done.paths);
      const after = await snapshot(ctx, state, "j2-snapshot");
      if (after.model.modelKey !== state.other) fail(`Work models still uses ${after.model.modelKey}.`, after.path);
      state.passed = true;
      return [...ask.paths, waiting.path, noticePath, ...done.paths, after.path, noted(ctx, "j2", before, `${words}. Asked by Enclavis web, approved by you in the app`)];
    },
  },
  {
    user: `Journey 2, the other changes. The web asks to turn off "${SHELL}" and the owner approves. The owner makes a Toolkit, Review kit. The web asks to turn Work models off and to stop letting Review kit's model approve its own changes, and the owner declines each. Then the web asks the same for a Toolkit that is not on the Mac.`,
    see: "Each ask shows in the window in Connect's own words, named for Enclavis web, and names Review kit by its label, never its id. The trust change is approved and trust.read shows it off. The two declined changes change nothing, and Activity names Enclavis web for each. The unknown Toolkit is refused with 409 ask_refused: That Toolkit is not on this Mac.",
    run: async (ctx, state) => {
      let rows = activity(ctx).length;
      const shellWords = `Turn off “${SHELL}”`;
      const shell = await asked(ctx, state, "j2-trust", "trust.change", "commit", { scope: "home", key: "ask_shell", value: false }, shellWords);
      const shellDone = await answered(ctx, state, "j2-trust-approve", shell.askId, "approve");
      if (shellDone.read.body?.state !== "approved" || shellDone.read.body.result?.schema !== "TrustChangedV1") fail("The trust change is not approved.", ...shellDone.paths);
      const trust = await web(ctx, state, "j2-trust-after", "trust.read", "query", {});
      if (trust.body?.home?.ask_shell !== false) fail("trust.read does not show the setting off.", trust.path);
      const evidence = [...shell.paths, ...shellDone.paths, trust.path, noted(ctx, "j2-trust", rows, `${shellWords}. Asked by Enclavis web, approved by you in the app`)];
      const kit = await ctx.change("j2-kit", "toolkits.configure", { kind: "create", slug: "review-kit", label: "Review kit", defaultAction: "allow", capabilities: [], rules: [] });
      if (kit.result.status !== "applied") fail("Review kit was not made.", ...kit.paths);
      evidence.push(...kit.paths);
      for (const [name, actionId, input, words] of [
        ["j2-model-off", "models.set_enabled", { connectionId: state.connectionId, enabled: false }, "Turn Work models off"],
        ["j2-toolkit", "agent_approvals.change", { toolkitId: kit.result.toolkitId, on: false }, "Stop letting the model behind “Review kit” approve its own plain changes"],
      ]) {
        rows = activity(ctx).length;
        const ask = await asked(ctx, state, name, actionId, "commit", input, words);
        const done = await answered(ctx, state, `${name}-decline`, ask.askId, "decline");
        if (done.read.body?.state !== "declined") fail(`${actionId} is not declined.`, ...done.paths);
        evidence.push(...ask.paths, ...done.paths, noted(ctx, name, rows, `${words}. Asked by Enclavis web, declined by you in the app`));
      }
      const unknown = await web(ctx, state, "j2-toolkit-unknown", "agent_approvals.change", "commit", { toolkitId: "ual-kit", on: false });
      if (unknown.status !== 409 || unknown.body?.error !== "ask_refused" || unknown.body.message !== "That Toolkit is not on this Mac.") fail("An unknown Toolkit was not refused as not on this Mac.", unknown.path);
      const after = await snapshot(ctx, state, "j2-declined-snapshot");
      if (after.model.enabled !== true) fail("A declined change turned Work models off.", after.path);
      return [...evidence, unknown.path, after.path];
    },
  },
  {
    user: `Journey 3. The web asks to go back to the first model, and the owner presses Decline in the window.`,
    see: "The outcome is declined, Work models keeps the model, and Activity says: Asked by Enclavis web, declined by you in the app.",
    run: async (ctx, state) => {
      const before = activity(ctx).length;
      const words = `Use ${state.first} for Work models`;
      const ask = await asked(ctx, state, "j3-select", "connections.select_model", "prepare", { kind: "select_model", connectionId: state.connectionId, modelKey: state.first }, words);
      const done = await answered(ctx, state, "j3-decline", ask.askId, "decline");
      if (done.read.body?.state !== "declined") fail("The outcome is not declined.", ...done.paths);
      const after = await snapshot(ctx, state, "j3-snapshot");
      if (after.model.modelKey !== state.other) fail("A declined change moved the model.", after.path);
      return [...ask.paths, ...done.paths, after.path, noted(ctx, "j3", before, `${words}. Asked by Enclavis web, declined by you in the app`)];
    },
  },
  {
    user: "Journey 4. On the same link, the web sends connections.select_model with kind add_model, then with one key more than a model choice.",
    see: "Both are refused with 403 connect_local_only, and nothing is asked. Journey 2 passed on this link.",
    run: async (ctx, state) => {
      if (state.passed !== true) fail("Journey 2 did not pass on this link, so a refusal proves nothing.");
      const credential = await web(ctx, state, "j4-add-model", "connections.select_model", "prepare", { kind: "add_model", provider: "openai-compatible", endpoint: `${state.models.origin}/v1`, credential: { kind: "none" } });
      const extra = await web(ctx, state, "j4-extra-key", "connections.select_model", "prepare", { kind: "select_model", connectionId: state.connectionId, modelKey: state.first, label: "x" });
      for (const refused of [credential, extra]) if (refused.status !== 403 || refused.body?.error !== "connect_local_only") fail("A credential change was not refused with 403 connect_local_only.", refused.path);
      const shown = await asWindow(ctx, state.seat, "browser_access.read", "query", {});
      const window = ctx.save("j4-window.json", shown.text);
      if (JSON.parse(shown.text).asks?.some((each) => each.asker === "program")) fail("A refused change was asked.", window);
      return [credential.path, extra.path, window];
    },
  },
  {
    user: "Journey 5. The owner makes a Toolkit, Gone kit, and in the window lets the model behind it and behind the Default Toolkit approve its own plain changes, then deletes Gone kit. The web reads agent_approvals.read, and asks to stop letting Gone kit's model approve its own changes; the owner declines. With the window open, the web asks to turn Work models off, then asks a second change while the first waits. The owner declines. Then the Connect window quits, and the web asks the same change again.",
    see: "agent_approvals.read names the Default Toolkit Default, and gives the deleted Gone kit no label. The ask for Gone kit names a deleted Toolkit, never its id. With the window, the change waits and a second change is refused with 409 ask_open. With no window and no phone with a passkey, the change answers declined with no_local_seat at once. Nothing is asked and Activity gains no row.",
    run: async (ctx, state) => {
      const kit = await ctx.change("j5-kit", "toolkits.configure", { kind: "create", slug: "gone-kit", label: "Gone kit", defaultAction: "allow", capabilities: [], rules: [] });
      if (kit.result.status !== "applied") fail("Gone kit was not made.", ...kit.paths);
      for (const toolkitId of ["default", kit.result.toolkitId]) {
        const on = await asWindow(ctx, state.seat, "agent_approvals.change", "commit", { toolkitId, on: true });
        if (on.status !== 200) fail(`The window could not turn agent approvals on for ${toolkitId}.`, ctx.save(`j5-approvals-${toolkitId}.txt`, `${on.status}\n${on.text}`));
      }
      const gone = await ctx.change("j5-kit-delete", "toolkits.configure", { kind: "delete", toolkitId: kit.result.toolkitId, generation: kit.result.generation });
      if (gone.result.status !== "applied") fail("Gone kit was not deleted.", ...gone.paths);
      const approvals = await web(ctx, state, "j5-agent-approvals", "agent_approvals.read", "query", {});
      const listed = approvals.body?.toolkits ?? [];
      const named = listed.find((each) => each.toolkitId === "default");
      const unnamed = listed.find((each) => each.toolkitId === kit.result.toolkitId);
      if (approvals.status !== 200 || named?.label !== "Default" || unnamed === undefined || "label" in unnamed) fail("agent_approvals.read does not name Default, or names the deleted Toolkit.", approvals.path);
      const goneAsk = await asked(ctx, state, "j5-gone", "agent_approvals.change", "commit", { toolkitId: kit.result.toolkitId, on: false }, "Stop letting the model behind a deleted Toolkit approve its own plain changes");
      const goneDone = await answered(ctx, state, "j5-gone-decline", goneAsk.askId, "decline");
      const change = { connectionId: state.connectionId, enabled: false };
      const ask = await asked(ctx, state, "j5-with-window", "models.set_enabled", "commit", change, "Turn Work models off");
      const second = await web(ctx, state, "j5-second", "trust.change", "commit", { scope: "home", key: "ask_shell", value: true });
      if (second.status !== 409 || second.body?.error !== "ask_open") fail("A second change while one waits was not refused with 409 ask_open.", second.path);
      const done = await answered(ctx, state, "j5-decline", ask.askId, "decline");
      state.seat.release();
      await pause(2_000);
      const before = activity(ctx).length;
      const closed = await web(ctx, state, "j5-no-window", "models.set_enabled", "commit", change);
      if (closed.status !== 200 || closed.body?.state !== "declined" || closed.body.reason !== "no_local_seat" || closed.body.askId !== undefined) fail("With no seat the change did not answer declined, no_local_seat.", closed.path);
      const rows = ctx.save("j5-activity.txt", `rows before ${before}, after ${activity(ctx).length}\n`);
      if (activity(ctx).length !== before) fail("A change with no seat wrote Activity.", rows);
      state.seat = await takeSeat(ctx);
      if (state.seat.status !== 200) fail("The window did not get its seat back.");
      const shown = await asWindow(ctx, state.seat, "browser_access.read", "query", {});
      const window = ctx.save("j5-window.json", shown.text);
      if (JSON.parse(shown.text).asks?.some((each) => each.asker === "program")) fail("A change with no seat left an ask.", window);
      const after = await snapshot(ctx, state, "j5-snapshot");
      if (after.model.enabled !== true) fail("Work models was turned off.", after.path);
      return [...kit.paths, ...gone.paths, approvals.path, ...goneAsk.paths, ...goneDone.paths, ...ask.paths, second.path, ...done.paths, closed.path, rows, window, after.path];
    },
  },
  {
    user: `Journey 8. The web asks to turn "${SHELL}" back on, and no one answers for five minutes.`,
    see: "The outcome reads waiting, then expired after five minutes, once. The window no longer shows the ask, Activity gains no row, and the setting stays off.",
    run: async (ctx, state) => {
      const before = activity(ctx).length;
      const ask = await asked(ctx, state, "j8-ask", "trust.change", "commit", { scope: "home", key: "ask_shell", value: true }, `Turn on “${SHELL}”`);
      const waiting = await outcome(ctx, state, "j8-waiting", ask.askId);
      if (waiting.body?.state !== "waiting") fail("The outcome is not waiting.", waiting.path);
      await pause(ASK_MS + 5_000);
      const expired = await outcome(ctx, state, "j8-expired", ask.askId);
      if (expired.status !== 200 || expired.body?.state !== "expired") fail("The outcome is not expired after five minutes.", expired.path);
      const again = await outcome(ctx, state, "j8-again", ask.askId);
      if (again.status !== 404) fail("The expired outcome could be read twice.", again.path);
      const shown = await asWindow(ctx, state.seat, "browser_access.read", "query", {});
      const window = ctx.save("j8-window.json", shown.text);
      if (JSON.parse(shown.text).asks?.some((each) => each.asker === "program")) fail("The window still shows the expired ask.", window);
      const trust = await web(ctx, state, "j8-trust", "trust.read", "query", {});
      const rows = ctx.save("j8-activity.txt", `rows before ${before}, after ${activity(ctx).length}\n`);
      if (activity(ctx).length !== before || trust.body?.home?.ask_shell !== false) fail("An expired change changed something.", rows, trust.path);
      return [...ask.paths, waiting.path, expired.path, again.path, window, trust.path, rows];
    },
  },
  {
    user: "Journey 6. Turns the phone remote off: enclavis-connect devices phone off --confirm. The web reads trust.read. Then turns it on again and runs journey 1 again.",
    see: "The link ends, and the read the page sends as it drops fails with LinkEnded, code phone_remote_off. The link comes back by itself, and the read gets 409 phone_remote_off. Turned on again, journey 1 passes.",
    run: async (ctx, state) => {
      await state.browser.evaluate("window.drops = []");
      const off = await ctx.check("j6-off", "enclavis-connect devices phone off --confirm");
      for (let tries = 0; tries < 40 && await state.browser.evaluate("window.drops.length") === 0; tries += 1) await pause(250);
      const drops = await state.browser.evaluate("Promise.all(window.drops)");
      const dropPath = ctx.save("j6-drop.json", JSON.stringify(drops, null, 2));
      if (!drops.some((each) => each.typed === true && each.code === "phone_remote_off")) fail("The link did not end with LinkEnded phone_remote_off.", dropPath, off.path);
      let read;
      for (let tries = 0; tries < 40 && read?.status !== 409; tries += 1) { await pause(250); read = await web(ctx, state, "j6-off-read", "trust.read", "query", {}); }
      const linked = await state.browser.evaluate("stateOf()");
      if (read.status !== 409 || read.body?.error?.code !== "phone_remote_off" || linked !== "linked") fail("The link did not come back by itself with the read refused 409 phone_remote_off.", read.path, dropPath);
      const on = await ctx.check("j6-on", "enclavis-connect devices phone on --confirm");
      const again = await readsAll(ctx, state, "j6-j1");
      return [off.path, dropPath, read.path, on.path, ...again];
    },
  },
  {
    user: "The owner opens Settings in the Connect window, scrolls to the Phone section, clicks Remove on the Enclavis web line, then Keep it, and the Phone remote switch, then Keep it. Then on Permissions clicks the switch Ask on scheduled runs, then Keep it. Then on Models clicks Revoke on Usage laptop, then Keep it.",
    see: "Each sheet opens over the whole window with its title fully on screen, below the page header and not covered: Remove Enclavis web?, Turn off the phone remote?, Turn off Ask on scheduled runs and Revoke Usage laptop?. Keep it changes nothing.",
    run: async (ctx, state) => {
      state.win = { browser: await openBrowser(ctx, { profile: join(ctx.dir, "window-profile"), log: join(ctx.dir, "window-browser.log") }) };
      const link = await openWindow(ctx, state.win);
      const { browser } = state.win;
      const ask = "Ask on scheduled runs";
      const sheets = [
        { page: "Settings", ready: "Enclavis web", title: "Remove Enclavis web?", open: () => pressInRow(browser, "Enclavis web", "Remove") },
        { page: "Settings", ready: "Enclavis web", title: "Turn off the phone remote?", open: () => browser.click("Phone remote") },
        { page: "Permissions", ready: ask, title: `Turn off ${ask}`, open: () => pressNamed(browser, `${ask} for every harness`) },
        { page: "Models", ready: "Usage laptop", title: "Revoke Usage laptop?", open: () => pressNamed(browser, "Revoke Usage laptop") },
      ];
      const paths = [link];
      const wrong = [];
      for (const { page, ready, title, open } of sheets) {
        await browser.click(page);
        await browser.see(ready, { name: `win-no-${page.toLowerCase()}`, timeoutMs: 30_000 });
        await pause(600);
        await open();
        await browser.see(title, { name: "win-no-sheet" });
        await pause(800);
        const place = await sheetPlace(browser, title);
        const name = `sheet-${title.toLowerCase().replace(/\W+/g, "-").replace(/-$/, "")}`;
        const shot = await browser.shot(name);
        const said = ctx.save(`${name}.json`, JSON.stringify({ page, title, ...place }, null, 2));
        paths.push(shot, said);
        const [top, bottom, left, right] = place?.title ?? [];
        const whole = place && place.scrim.join() === [0, place.viewport[1], 0, place.viewport[0]].join();
        if (!place || !place.onTop || !whole || top < place.header || bottom > place.viewport[1] || left < 0 || right > place.viewport[0]) wrong.push(`${page}: ${title}`);
        await browser.click("Keep it");
        await pause(400);
      }
      if (wrong.length) fail(`These sheets do not cover the window with the title on screen below the header: ${wrong.join("; ")}.`, ...paths);
      return paths;
    },
  },
  {
    user: "Journey 7. The web reads trust.read, then the owner removes Enclavis web in the Connect window.",
    see: "Before, the read answers 200. After the removal the web's link ends as removed, and Connect lists the device as removed.",
    run: async (ctx, state) => {
      const before = await web(ctx, state, "j7-before", "trust.read", "query", {});
      if (before.status !== 200) fail("Before the removal the read did not answer 200.", before.path);
      const removed = await asWindow(ctx, state.seat, "devices.remove", "commit", { deviceId: state.deviceId });
      const press = ctx.save("j7-remove.txt", `${removed.status}\n${removed.text}`);
      if (removed.status !== 200) fail("The window could not remove the web.", press);
      for (let tries = 0; tries < 40 && await state.browser.evaluate("stateOf()") !== "removed"; tries += 1) await pause(250);
      const linkState = await state.browser.evaluate("stateOf()");
      const listed = await ctx.check("j7-list", "enclavis-connect devices list");
      const device = JSON.parse(listed.out).devices.find((each) => each.deviceId === state.deviceId);
      const seen = ctx.save("j7-state.json", JSON.stringify({ linkState, removedAt: device?.removedAt ?? null }, null, 2));
      if (linkState !== "removed" || !device?.removedAt) fail("The web's link did not end as removed.", seen, listed.path);
      return [before.path, press, seen, listed.path];
    },
  },
];
