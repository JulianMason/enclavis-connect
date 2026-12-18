// Sealed WebSocket: a web app paired with Connect opens WebSockets to a service on the Mac over the
// real relay, through createSealedWebSocket (@enclavis/sealed-link-web). The services are
// loopback stand ins this journey starts. Connect learns of them only from the scratch setting
// ENCLAVIS_CONNECT_SCRATCH_WEBSOCKETS, which a Connect on its default data folder ignores.
import { createRequire } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";
import { openBrowser } from "../lib/browser.mjs";
import { csp, pause, phoneSteps, relay } from "../lib/phone.mjs";
import { fail, freePort, repo } from "../lib/scratch.mjs";

export const title = "Sealed WebSocket";
export const needs = [];

const { WebSocketServer } = createRequire(join(repo, "packages/connect/package.json"))("ws");
const page = `https://${relay}/sealed-ws-check`;
const setting = "ENCLAVIS_CONNECT_SCRATCH_WEBSOCKETS";

/** A loopback WebSocket service that keeps every connection it sees, and answers each message with what answer makes of it. */
const service = (port, answer) => {
  const seen = [];
  const server = new WebSocketServer({ host: "127.0.0.1", port, handleProtocols: (asked) => asked.has("enclavis.echo.v1") ? "enclavis.echo.v1" : false });
  server.on("connection", (socket, request) => {
    const entry = { path: request.url, protocol: socket.protocol, closed: null };
    seen.push(entry);
    socket.on("message", (data, binary) => {
      if (!binary && String(data) === "close please") socket.close(4002, "server done");
      else socket.send(answer(data, binary), { binary });
    });
    socket.on("close", (code, reason) => { entry.closed = { code, reason: String(reason) }; });
  });
  return { seen, open: () => seen.filter((each) => each.closed === null).length, stop: () => new Promise((resolve) => { for (const client of server.clients) client.terminate(); server.close(resolve); }) };
};

// The page the web app runs: it pairs with the invite after #, links, and opens WebSockets on that link.
// A second web app, paired later in the same page with a key of its own, is the device the first must not touch.
const pageScript = `
import { createLink, createSealedWebSocket, forgetDevice, newKeyPair, pairDevice, readInvite, relayOf } from "@enclavis/sealed-link-web";

const invite = readInvite(location.hash);
const own = newKeyPair();
const relay = relayOf(location.host);
let link;
// No passkey: the web app pairs as the phone does, but sends no passkey data.
window.paired = pairDevice(relay, invite, own, "Enclavis web", (code) => { window.code = code; }).then(({ deviceId }) => { window.deviceId = deviceId; return "paired"; }, (error) => "not paired: " + error.message);
window.connect = () => { link = createLink({ relay, route: invite.route, macKey: invite.macKey, own }); return link.connect().then(() => "linked"); };
const second = {};
window.pairSecond = (hash) => {
  second.invite = readInvite(hash); second.own = newKeyPair();
  second.paired = pairDevice(relay, second.invite, second.own, "Enclavis web", (code) => { second.code = code; }).then(({ deviceId }) => { second.deviceId = deviceId; return "paired"; }, (error) => "not paired: " + error.message);
  return true;
};
window.second = second;
window.connectSecond = () => { second.link = createLink({ relay, route: second.invite.route, macKey: second.invite.macKey, own: second.own }); return second.link.connect().then(() => "linked"); };
const which = (name) => name === "second" ? second.link : link;
window.stateOf = (name) => which(name).state;
window.forget = (name) => forgetDevice(which(name)).then(() => "forgotten", (error) => "refused: " + error.message);
/** One request on a link, answered as status and body text. */
window.ask = (name, method, path, body) => which(name).request(method, path, body).then((answer) => ({ status: answer.status, body: new TextDecoder().decode(answer.body) }), (error) => ({ status: -1, body: error.message }));

const bytesOf = (data) => typeof data === "string" ? new TextEncoder().encode(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
const describe = (data) => ({ kind: typeof data === "string" ? "text" : data instanceof ArrayBuffer ? "ArrayBuffer" : data.constructor.name, bytes: bytesOf(data).length });
const same = (sent, back) => {
  if ((typeof sent === "string") !== (typeof back === "string")) return false;
  const one = bytesOf(sent); const two = bytesOf(back);
  return one.length === two.length && one.every((byte, at) => byte === two[at]);
};
const big = new Uint8Array(150000).map((_, at) => (at * 31 + 7) & 0xff);
window.messages = () => ["hello over the sealed link", Uint8Array.of(0, 1, 2, 250, 255).buffer, big, big.subarray(10, 70010), "harbour light ".repeat(10000), ""];

/** Opens a WebSocket, sends each message, waits for as many back, then closes, asks the service to close, or drops the link. */
window.exchange = (path, { send = [], closeWith = [], ending = "close", protocols = [] } = {}) => new Promise((resolve) => {
  const socket = createSealedWebSocket(link, path, protocols);
  const seen = { path, constants: [socket.CONNECTING, socket.OPEN, socket.CLOSING, socket.CLOSED], binaryType: socket.binaryType, opened: false, protocol: "", errors: [], received: [] };
  const done = () => { clearTimeout(timer); resolve({ ...seen, received: seen.received.map(describe), results: send.map((each, at) => ({ sent: describe(each), back: seen.received[at] === undefined ? null : describe(seen.received[at]), same: seen.received[at] !== undefined && same(each, seen.received[at]) })) }); };
  const timer = setTimeout(() => { seen.timedOut = true; done(); }, 60000);
  const after = () => { if (ending === "drop link") link.close(); else if (ending === "service closes") socket.send("close please"); else socket.close(...closeWith); };
  socket.onopen = () => { seen.opened = true; seen.protocol = socket.protocol; seen.stateWhenOpen = socket.readyState; for (const each of send) socket.send(each); if (send.length === 0) after(); };
  socket.onmessage = (event) => { seen.received.push(event.data); if (seen.received.length === send.length) after(); };
  socket.addEventListener("error", (event) => seen.errors.push(event.message ?? "error"));
  socket.addEventListener("close", (event) => { seen.close = { code: event.code, reason: event.reason, wasClean: event.wasClean, state: socket.readyState }; done(); });
});
/** Opens a WebSocket and closes it at once, before the Mac can answer, so its stream is reset. */
window.openAndDrop = (path) => new Promise((resolve) => {
  const socket = createSealedWebSocket(link, path);
  socket.onclose = (event) => resolve({ code: event.code, wasClean: event.wasClean });
  socket.close();
});
`;

/** Every way the answers differ from what was sent. None means each message came back whole and unchanged. */
const differences = (result) => result.results.flatMap((each, at) => each.same ? [] : [`message ${at + 1} (${each.sent.kind}, ${each.sent.bytes} bytes) came back as ${each.back === null ? "nothing" : `${each.back.kind}, ${each.back.bytes} bytes, with other bytes`}`]);

const exchange = async (ctx, state, name, path, options) => {
  const result = await state.browser.evaluate(`exchange(${JSON.stringify(path)}, ${options.send ? `{ ...${JSON.stringify({ ...options, send: undefined })}, send: messages() }` : JSON.stringify(options)})`);
  return { result, path: ctx.save(`${name}.json`, JSON.stringify(result, null, 2)) };
};

const refused = (result) => !result.opened && result.close?.code === 1006 && result.close.wasClean === false && result.errors.some((error) => error.includes("(403)") && error.includes("connect_window_required"));

export const steps = [
  {
    setup: "Three loopback WebSocket services: echo, one that alters every message, and one Connect is never told of. Connect restarts with only echo (/echo) and alter (/alter) in its scratch setting.",
    run: async (ctx, state) => {
      const [echoPort, alterPort, hiddenPort] = [await freePort(), await freePort(), await freePort()];
      state.echo = service(echoPort, (data) => data);
      state.alter = service(alterPort, (data, binary) => binary ? Buffer.from(data).map((byte, at) => at === 0 ? byte ^ 1 : byte) : `altered ${data}`);
      state.hidden = service(hiddenPort, (data) => data);
      ctx.onStop(() => Promise.all([state.echo.stop(), state.alter.stop(), state.hidden.stop()]));
      ctx.env[setting] = JSON.stringify({ echo: { port: echoPort, paths: ["/echo"] }, alter: { port: alterPort, paths: ["/alter"] } });
      await ctx.stopConnect();
      const started = await ctx.start();
      // The web app's page: @enclavis/sealed-link-web as a browser bundles it.
      const bundled = await build({ stdin: { contents: pageScript, resolveDir: join(repo, "apps/phone"), loader: "js" }, bundle: true, format: "esm", write: false, target: "es2022" });
      state.script = bundled.outputFiles[0].text;
      return [started, ctx.save("scratch-setting.txt", `${setting}=${ctx.env[setting]}\nservice Connect is not told of: 127.0.0.1:${hiddenPort}\n`), ctx.save("page-bundle.txt", `${state.script.length} bytes\n`)];
    },
  },
  phoneSteps[1],
  {
    user: "Opens the pairing link in the web app, then types the six digits it shows on the Mac: enclavis-connect devices phone confirm <code>.",
    see: "The web app shows six digits, Connect says it is paired, and the web app links to the Mac over the relay.",
    run: async (ctx, state) => {
      const browser = state.browser = await openBrowser(ctx);
      browser.root.on("Fetch.requestPaused", ({ requestId, request }) => {
        const script = new URL(request.url).pathname.endsWith(".js");
        const body = script ? state.script : "<!doctype html><title>Sealed WebSocket check</title><script type=module src=/sealed-ws-check.js></script>";
        browser.root.send("Fetch.fulfillRequest", { requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: script ? "text/javascript" : "text/html" }, { name: "content-security-policy", value: csp }], body: Buffer.from(body).toString("base64") }).catch(() => {});
      });
      await browser.root.send("Fetch.enable", { patterns: [{ urlPattern: `${page}*`, requestStage: "Request" }] });
      await browser.go(`${page}${new URL(state.link).hash}`);
      let code;
      for (let tries = 0; tries < 100 && !code; tries += 1) { await pause(300); code = await browser.evaluate("window.code"); }
      if (!/^\d{6}$/.test(code ?? "")) fail("The web app did not show six digits.", ctx.save("pair-page.txt", String(await browser.evaluate("String(window.code)"))));
      const confirmed = await ctx.check("phone-confirm", `enclavis-connect devices phone confirm ${code} --confirm`, "The phone is paired");
      const paired = await browser.evaluate("window.paired");
      if (paired !== "paired") fail(`The web app was ${paired}.`, confirmed.path);
      const linked = await browser.evaluate("window.connect()");
      if (linked !== "linked") fail("The web app did not link to the Mac.", confirmed.path);
      return [confirmed.path, ctx.save("pair.txt", `six digits: ${code}\nweb app: ${paired}, ${linked}\n`)];
    },
  },
  {
    user: "Lists the paired devices: enclavis-connect devices list.",
    see: "The web app is listed as a phone by the device id pairDevice gave it, under the name it offered, Enclavis web, since the owner typed none. Connect keeps no passkey for it, since it sent none.",
    run: async (ctx, state) => {
      const deviceId = state.deviceId = await state.browser.evaluate("window.deviceId");
      const listed = await ctx.check("devices-list", "enclavis-connect devices list");
      const device = JSON.parse(listed.out).devices.find((each) => each.deviceId === deviceId);
      if (device?.kind !== "phone" || device.removedAt) fail(`Connect does not list ${deviceId} as the paired web app.`, listed.path);
      if (device.name !== "Enclavis web") fail(`Connect lists the web app as ${device.name}, not the name it offered.`, listed.path);
      // Read only. The control: the same read finds the device's own row, so no passkey row is not a wrong file.
      const database = new DatabaseSync(join(ctx.data, "connect.sqlite"), { readOnly: true });
      const rows = (table) => database.prepare(`SELECT count(*) AS n FROM ${table} WHERE device_id = ?`).get(deviceId).n;
      const seen = { deviceId, pairedDeviceRows: rows("paired_devices"), passkeyRows: rows("phone_passkeys") };
      database.close();
      const saved = ctx.save("passkey-less.json", JSON.stringify(seen, null, 2));
      if (seen.pairedDeviceRows !== 1) fail("The read did not find the paired web app's row.", saved, listed.path);
      if (seen.passkeyRows !== 0) fail("Connect keeps a passkey for a web app that sent none.", saved);
      return [listed.path, saved];
    },
  },
  {
    user: "The web app opens a WebSocket to /echo asking for enclavis.echo.v1, sends text and binary (two over 60,000 bytes, one a view at an offset, and an empty text), then closes with 4001 \"done\".",
    see: "The WebSocket opens with enclavis.echo.v1. Every message comes back whole, the same kind and the same bytes. It closes cleanly with 4001 \"done\", and the echo service saw that close.",
    run: async (ctx, state) => {
      const { result, path } = await exchange(ctx, state, "echo", "/echo", { send: true, closeWith: [4001, "done"], protocols: ["enclavis.echo.v1", "other.v1"] });
      const wrong = differences(result);
      if (!result.opened || result.protocol !== "enclavis.echo.v1" || result.stateWhenOpen !== 1) fail(`The WebSocket did not open with enclavis.echo.v1 (${result.protocol}).`, path);
      if (result.constants.join() !== "0,1,2,3" || result.binaryType !== "arraybuffer") fail("The WebSocket's constants or binaryType are not a browser WebSocket's.", path);
      if (wrong.length) fail(`The echo came back changed:\n${wrong.join("\n")}`, path);
      if (result.close?.code !== 4001 || result.close.reason !== "done" || !result.close.wasClean || result.close.state !== 3) fail("The WebSocket did not close cleanly with 4001 done.", path);
      const served = state.echo.seen.at(-1);
      const heard = ctx.save("echo-service.json", JSON.stringify(state.echo.seen, null, 2));
      if (served?.path !== "/echo" || served.protocol !== "enclavis.echo.v1" || served.closed?.code !== 4001 || served.closed.reason !== "done") fail("The echo service did not see the close with 4001 done.", heard, path);
      return [path, heard];
    },
  },
  {
    user: "The web app opens /echo again and asks the service to close it.",
    see: "The service closes with 4002 \"server done\" and the web app's WebSocket closes cleanly with that code and reason.",
    run: async (ctx, state) => {
      const { result, path } = await exchange(ctx, state, "service-closes", "/echo", { ending: "service closes" });
      if (result.close?.code !== 4002 || result.close.reason !== "server done" || !result.close.wasClean) fail("The web app did not see the service's close.", path);
      return path;
    },
  },
  {
    user: "The web app opens a WebSocket to /echo-hidden, a path the echo service has but Connect was not told of, and to /secret, which only the service Connect is not told of serves.",
    see: "Connect refuses both with 403: the WebSocket never opens, an error says 403, and it closes with 1006. Neither service sees a new connection.",
    run: async (ctx, state) => {
      const before = { echo: state.echo.seen.length, hidden: state.hidden.seen.length };
      const evidence = [];
      for (const [name, asked] of [["refused-path", "/echo-hidden"], ["refused-target", "/secret"]]) {
        const { result, path } = await exchange(ctx, state, name, asked, {});
        evidence.push(path);
        if (!refused(result)) fail(`${asked} was not refused with 403.`, path);
      }
      await pause(1_000);
      const services = ctx.save("refused-services.json", JSON.stringify({ before, after: { echo: state.echo.seen.length, hidden: state.hidden.seen.length } }, null, 2));
      if (state.echo.seen.length !== before.echo || state.hidden.seen.length !== before.hidden) fail("A service saw a connection Connect should have refused.", services, ...evidence);
      return [...evidence, services];
    },
  },
  {
    user: "The web app opens /alter and runs the same echo check.",
    see: "The check fails there: every message comes back changed. This shows the echo check can fail.",
    run: async (ctx, state) => {
      const { result, path } = await exchange(ctx, state, "alter", "/alter", { send: true, closeWith: [4001, "done"], protocols: ["enclavis.echo.v1"] });
      const wrong = differences(result);
      const found = ctx.save("alter-differences.txt", `${wrong.length} of ${result.results.length} messages differ\n${wrong.join("\n")}\n`);
      if (!result.opened || wrong.length !== result.results.length) fail("The echo check did not catch the service that alters each message.", found, path);
      return [path, found];
    },
  },
  {
    user: "The web app closes one WebSocket to /echo before the Mac answers, then opens another and drops the whole link while it is open.",
    see: "The first closes with 1006. When the link drops, the second closes with 1006 and the echo service sees its connection end. The service holds no connection open.",
    run: async (ctx, state) => {
      const early = await state.browser.evaluate(`openAndDrop("/echo")`);
      const { result, path } = await exchange(ctx, state, "drop-link", "/echo", { send: true, ending: "drop link" });
      for (let tries = 0; tries < 30 && state.echo.open() > 0; tries += 1) await pause(300);
      const heard = ctx.save("drop-service.json", JSON.stringify({ early, open: state.echo.open(), seen: state.echo.seen }, null, 2));
      if (early.code !== 1006 || early.wasClean) fail("A WebSocket closed before it opened did not close with 1006.", heard);
      if (result.close?.code !== 1006 || result.close.wasClean) fail("The WebSocket did not close with 1006 when the link dropped.", path);
      if (state.echo.open() !== 0) fail("The echo service still holds a connection after the link dropped.", heard, path);
      return [path, heard];
    },
  },
  {
    user: "Restarts Connect without the scratch setting, as an installed Connect runs, and the web app links again and opens /echo.",
    see: "Connect refuses /echo with 403, and the echo service sees no new connection.",
    run: async (ctx, state) => {
      delete ctx.env[setting];
      await ctx.stopConnect();
      const started = await ctx.start();
      const before = state.echo.seen.length;
      let linked;
      for (let tries = 0; tries < 10 && linked !== "linked"; tries += 1) {
        linked = await state.browser.evaluate("window.connect().catch((error) => error.message)");
        if (linked !== "linked") await pause(1_000);
      }
      if (linked !== "linked") fail(`The web app did not link again: ${linked}`, started);
      const { result, path } = await exchange(ctx, state, "no-setting", "/echo", {});
      if (!refused(result)) fail("/echo was not refused with 403 once the scratch setting was gone.", path);
      if (state.echo.seen.length !== before) fail("The echo service saw a connection with no setting.", path);
      return [started, path];
    },
  },
  {
    user: "Asks for a second pairing link and types a name for the device: enclavis-connect devices phone pair --name 'Kitchen iPad' --confirm. A second web app, which offers the name Enclavis web, pairs with it and links.",
    see: "The owner's name wins: the second web app is listed as Kitchen iPad, and the first is still Enclavis web.",
    run: async (ctx, state) => {
      const pair = await ctx.check("second-pair", "enclavis-connect devices phone pair --name 'Kitchen iPad' --confirm", `https://${relay}/pair#p=`);
      await state.browser.evaluate(`pairSecond(${JSON.stringify(new URL(pair.out.match(/https:\/\/\S+/)[0]).hash)})`);
      let code;
      for (let tries = 0; tries < 100 && !code; tries += 1) { await pause(300); code = await state.browser.evaluate("window.second.code"); }
      if (!/^\d{6}$/.test(code ?? "")) fail("The second web app did not show six digits.", pair.path);
      const confirmed = await ctx.check("second-confirm", `enclavis-connect devices phone confirm ${code} --confirm`, "The phone is paired");
      if (await state.browser.evaluate("window.second.paired") !== "paired" || await state.browser.evaluate("connectSecond()") !== "linked") fail("The second web app did not pair and link.", confirmed.path);
      state.secondId = await state.browser.evaluate("window.second.deviceId");
      const listed = await ctx.check("second-list", "enclavis-connect devices list");
      const devices = JSON.parse(listed.out).devices;
      const named = (id) => devices.find((each) => each.deviceId === id)?.name;
      if (named(state.secondId) !== "Kitchen iPad") fail(`The owner named the second web app Kitchen iPad, but Connect lists ${named(state.secondId)}.`, listed.path);
      if (named(state.deviceId) !== "Enclavis web") fail("The first web app lost its name.", listed.path);
      return [pair.path, confirmed.path, listed.path];
    },
  },
  {
    user: "The first web app tries to remove the second: its own removal request names the second's device id, and it asks Connect for devices.remove of the second through /phone/control.",
    see: "Both are refused: the removal request with 400 forget_self_only, the control action with 403. Both web apps stay listed and linked.",
    run: async (ctx, state) => {
      const named = await state.browser.evaluate(`ask("first", "POST", "/device/forget", { deviceId: ${JSON.stringify(state.secondId)} })`);
      const control = await state.browser.evaluate(`ask("first", "POST", "/phone/control", { schema: "connect.control.v1", operation: "commit", actionId: "devices.remove", input: { deviceId: ${JSON.stringify(state.secondId)} } })`);
      const listed = await ctx.check("other-list", "enclavis-connect devices list");
      const devices = JSON.parse(listed.out).devices;
      const states = { first: await state.browser.evaluate(`stateOf("first")`), second: await state.browser.evaluate(`stateOf("second")`) };
      const evidence = ctx.save("remove-other.json", JSON.stringify({ named, control, states, devices: devices.map(({ deviceId, name, removedAt }) => ({ deviceId, name, removedAt })) }, null, 2));
      if (named.status !== 400 || !named.body.includes("forget_self_only")) fail("A removal request that names another device was not refused with 400.", evidence);
      if (control.status !== 403 || !control.body.includes("connect_local_only")) fail("A web app could ask Connect to remove another device.", evidence);
      if (devices.some((each) => [state.deviceId, state.secondId].includes(each.deviceId) && each.removedAt) || states.first !== "linked" || states.second !== "linked") fail("A refused removal touched a device.", evidence, listed.path);
      return [evidence, listed.path];
    },
  },
  {
    user: "The first web app removes itself with forgetDevice, then tries to link again. The owner lists the devices and reads Activity: enclavis-connect control invocations.tool_calls query '{\"tool\":\"Removed itself\"}'.",
    see: "The removal succeeds and the web app's link ends as removed, and a new link with its key ends as removed too. Connect lists the first web app as removed and the second as paired and still linked. Activity shows Enclavis web with Removed itself, and the phone record holds both the removal and the earlier refusal.",
    run: async (ctx, state) => {
      const forgot = await state.browser.evaluate(`forget("first")`);
      for (let tries = 0; tries < 20 && await state.browser.evaluate(`stateOf("first")`) !== "removed"; tries += 1) await pause(250);
      const after = await state.browser.evaluate(`stateOf("first")`);
      // A removed key may finish the handshake before the Mac's Removed frame lands, so the link state is what counts.
      await state.browser.evaluate("window.connect().catch((error) => error.message)");
      for (let tries = 0; tries < 20 && await state.browser.evaluate(`stateOf("first")`) !== "removed"; tries += 1) await pause(250);
      const again = await state.browser.evaluate(`stateOf("first")`);
      const listed = await ctx.check("forget-list", "enclavis-connect devices list");
      const devices = JSON.parse(listed.out).devices;
      const first = devices.find((each) => each.deviceId === state.deviceId);
      const second = devices.find((each) => each.deviceId === state.secondId);
      const secondState = await state.browser.evaluate(`stateOf("second")`);
      const activity = await ctx.check("forget-activity", `enclavis-connect control invocations.tool_calls query '{"tool":"Removed itself"}'`, "Removed itself");
      const rows = JSON.parse(activity.out).entries?.filter((each) => each.tool?.label === "Removed itself") ?? [];
      const database = new DatabaseSync(join(ctx.data, "connect.sqlite"), { readOnly: true });
      const record = database.prepare("SELECT device_id, stage, operation, target, body_bytes, status FROM phone_actions WHERE operation = 'forget' ORDER BY seq").all();
      database.close();
      const evidence = ctx.save("forget-first.json", JSON.stringify({ forgot, after, again, first, second, secondState, activity: rows.map((each) => ({ agent: each.agent, tool: each.tool?.label })), record }, null, 2));
      if (forgot !== "forgotten" || after !== "removed" || again !== "removed") fail("The web app did not remove itself, or its link did not end as removed.", evidence);
      if (!first?.removedAt) fail("Connect still lists the web app that removed itself.", evidence, listed.path);
      if (second === undefined || second.removedAt || secondState !== "linked") fail("Removing the first web app touched the second.", evidence, listed.path);
      if (!rows.some((each) => each.agent?.label === "Enclavis web")) fail("Activity does not show Enclavis web with Removed itself.", evidence, activity.path);
      const mine = record.filter((each) => each.device_id === state.deviceId);
      if (!mine.some((each) => each.stage === "answered" && each.status === 200 && each.body_bytes === 0) || !mine.some((each) => each.stage === "answered" && each.status === 400)) fail("The phone record lacks the removal or the refusal.", evidence);
      return [evidence, listed.path, activity.path];
    },
  },
  {
    user: "Turns the phone remote off: enclavis-connect devices phone off --confirm. The second web app links again, asks for its projects, then removes itself with forgetDevice.",
    see: "The link opens with the remote off, and the projects ask gets 409 phone_remote_off, so the remote is truly off. The removal still succeeds, and Connect lists Kitchen iPad as removed.",
    run: async (ctx, state) => {
      const off = await ctx.check("phone-off", "enclavis-connect devices phone off --confirm");
      let linked;
      for (let tries = 0; tries < 10 && linked !== "linked"; tries += 1) { linked = await state.browser.evaluate("connectSecond().catch((error) => error.message)"); if (linked !== "linked") await pause(1_000); }
      const projects = await state.browser.evaluate(`ask("second", "GET", "/api/project")`);
      const forgot = await state.browser.evaluate(`forget("second")`);
      for (let tries = 0; tries < 20 && await state.browser.evaluate(`stateOf("second")`) !== "removed"; tries += 1) await pause(250);
      const after = await state.browser.evaluate(`stateOf("second")`);
      const listed = await ctx.check("off-list", "enclavis-connect devices list");
      const second = JSON.parse(listed.out).devices.find((each) => each.deviceId === state.secondId);
      const evidence = ctx.save("forget-off.json", JSON.stringify({ linked, projects, forgot, after, second }, null, 2));
      if (linked !== "linked" || projects.status !== 409 || !projects.body.includes("phone_remote_off")) fail("The remote was not off for a linked web app, so this would prove nothing.", evidence, off.path);
      if (forgot !== "forgotten" || after !== "removed" || !second?.removedAt) fail("The web app could not remove itself while the phone remote is off.", evidence, listed.path);
      return [off.path, evidence, listed.path];
    },
  },
];
