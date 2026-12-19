// Cloud pairing with no terminal: the Enclavis team cloud makes its own key pair, and a member's
// Enclavis web, paired as a phone, passes only the public key to devices.pair_cloud and hands the
// answer back. The cloud's own transport, Node 24 with sealed-link-web and no browser
// (ual/lib/cloud-client.mjs), links with its private key over the real relay and pulls Brain's changes. A second pair replaces the first, the cloud itself and an
// unpaired key cannot pair a cloud, the cloud can remove itself, Remove in the window stops it, and Activity names who paired it and that it removed itself.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { openBrowser, openWindow } from "../lib/browser.mjs";
import { csp, pause, relay } from "../lib/phone.mjs";
import { fail, repo } from "../lib/scratch.mjs";

export const title = "Cloud pairing from the Enclavis web";
export const needs = [];

const CLOUD = "Enclavis team cloud";
const page = `https://${relay}/cloud-pair-check`;
const client = join(repo, "ual/lib/cloud-client.mjs");

// The Enclavis web's page: it pairs as a phone with the invite after #, links, and sends control actions.
const pageScript = `
import { controlAction, createLink, newKeyPair, pairDevice, readInvite, relayOf } from "@enclavis/sealed-link-web";
const invite = readInvite(location.hash);
const own = newKeyPair();
const relay = relayOf(location.host);
let link;
window.paired = pairDevice(relay, invite, own, "Enclavis web", (code) => { window.code = code; }).then(() => "paired", (error) => "not paired: " + error.message);
window.connect = () => { link = createLink({ relay, route: invite.route, macKey: invite.macKey, own }, () => undefined); return link.connect().then(() => "linked"); };
window.control = (actionId, operation, input) => controlAction(link, { actionId, operation, input }).catch((error) => ({ status: -1, body: error.message }));
`;
const web = async (ctx, state, name, actionId, operation, input) => {
  const answer = await state.browser.evaluate(`control(${JSON.stringify(actionId)}, ${JSON.stringify(operation)}, ${JSON.stringify(input)})`);
  return { ...answer, path: ctx.save(`${name}.json`, JSON.stringify({ sent: { actionId, operation, input }, answer }, null, 2)) };
};

/** A cloud server: a folder holding its own key pair, made by the cloud. Only the public half leaves it. */
const cloudKey = async (ctx, name) => {
  const dir = join(ctx.dir, name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const made = await ctx.check(`${name}-makes-key`, `node '${client}' key '${dir}'`, '"publicKey"');
  return { dir, publicKey: JSON.parse(made.out).publicKey, path: made.path };
};
const keyText = /^[A-Za-z0-9_-]{43}$/;
/** The web passes the cloud's public key to devices.pair_cloud and hands the answer back, checked field by field. */
const pairCloud = async (ctx, state, name, cloud) => {
  const asked = await web(ctx, state, name, "devices.pair_cloud", "commit", { publicKey: cloud.publicKey, name: CLOUD });
  const material = asked.body ?? {};
  const shaped = asked.status === 200 && Object.keys(material).sort().join() === "deviceId,macKey,relay,route,schema" && material.schema === "CloudPairingV1"
    && /^device-[0-9a-f-]{36}$/.test(material.deviceId) && material.relay === `wss://${relay}/relay` && keyText.test(material.route) && keyText.test(material.macKey);
  if (!shaped) fail("devices.pair_cloud did not answer what the cloud needs to link, and only that.", asked.path);
  writeFileSync(join(cloud.dir, "material.json"), JSON.stringify(material));
  return { material, path: asked.path };
};
const cloudCalls = async (ctx, name, dir, actionId, operation, input) => {
  const typed = await ctx.check(name, `node '${client}' call '${dir}' ${actionId} ${operation} '${JSON.stringify(input)}'`, [], { code: "any" });
  return { ...JSON.parse(typed.out.trim().split("\n").at(-1)), path: typed.path };
};
const removedText = "This device was removed from Connect on your Mac. Pair it again to use it.";
const cloudForgets = async (ctx, name, dir) => {
  const typed = await ctx.check(name, `node '${client}' forget '${dir}'`, [], { code: "any" });
  return { ...JSON.parse(typed.out.trim().split("\n").at(-1)), path: typed.path };
};
/** The Phone section of Settings in the Connect window, scrolled into view, as its words. */
const phoneSection = (browser) => browser.evaluate(`(() => { const section = document.querySelector("[data-find=set-phone]"); section?.scrollIntoView({ block: "start" }); return section?.innerText ?? ""; })()`);
const liveClouds = async (ctx, name) => {
  const listed = await ctx.check(name, "enclavis-connect devices list");
  return { clouds: JSON.parse(listed.out).devices.filter((each) => each.kind === "cloud" && !each.removedAt), path: listed.path };
};

/** Presses the button with these words in the Settings row that names the device. */
const pressInRow = async (browser, row, words) => {
  const box = await browser.evaluate(`(() => {
    const line = [...document.querySelectorAll("[data-find=set-phone] .changed")].find((each) => each.innerText.includes(${JSON.stringify(row)}));
    const button = line && [...line.querySelectorAll("button")].find((each) => each.innerText.trim() === ${JSON.stringify(words)});
    if (!button) return null; button.scrollIntoView({ block: "center" });
    const box = button.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  })()`);
  if (!box) fail(`Settings has no ${words} on the ${row} line.`, await browser.shot("no-row-button"));
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await browser.send("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: "left", clickCount: 1 });
  await pause(300);
};

export const steps = [
  {
    setup: "Connect points at the relay with the phone remote on, and the Enclavis web's page is built from sealed-link-web.",
    run: async (ctx, state) => {
      const relayed = await ctx.check("relay", `enclavis-connect devices relay wss://${relay}/relay`);
      const on = await ctx.check("phone-on", "enclavis-connect devices phone on --confirm");
      const bundled = await build({ stdin: { contents: pageScript, resolveDir: join(repo, "apps/phone"), loader: "js" }, bundle: true, format: "esm", write: false, target: "es2022" });
      state.script = bundled.outputFiles[0].text;
      return [relayed.path, on.path];
    },
  },
  {
    user: "The owner pairs the member's Enclavis web as a phone (devices phone pair, then the six digits). The member turns on Brain sync in the web: the cloud server makes its own key, and the web sends devices.pair_cloud with the public half.",
    see: "Connect answers at once with no ask: CloudPairingV1 with the device id, the relay, the Mac's route and link key, and nothing else.",
    run: async (ctx, state) => {
      const link = await openWindow(ctx, state);
      const { browser } = state;
      const pair = await ctx.check("phone-pair", "enclavis-connect devices phone pair --confirm", `https://${relay}/pair#p=`);
      const pairing = pair.out.match(/https:\/\/\S+/)[0];
      browser.root.on("Fetch.requestPaused", ({ requestId, request }) => {
        const script = new URL(request.url).pathname.endsWith(".js");
        const body = script ? state.script : "<!doctype html><title>Cloud pair check</title><script type=module src=/cloud-pair-check.js></script>";
        browser.root.send("Fetch.fulfillRequest", { requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: script ? "text/javascript" : "text/html" }, { name: "content-security-policy", value: csp }], body: Buffer.from(body).toString("base64") }).catch(() => {});
      });
      await browser.root.send("Fetch.enable", { patterns: [{ urlPattern: `${page}*`, requestStage: "Request" }] });
      await browser.go(`${page}${new URL(pairing).hash}`);
      let code;
      for (let tries = 0; tries < 100 && !code; tries += 1) { await pause(300); code = await browser.evaluate("window.code"); }
      if (!/^\d{6}$/.test(code ?? "")) fail("The web did not show six digits.", ctx.save("pair-page.txt", String(code)));
      const confirmed = await ctx.check("phone-confirm", `enclavis-connect devices phone confirm ${code} --confirm`, "The phone is paired");
      if (await browser.evaluate("window.paired") !== "paired" || await browser.evaluate("window.connect()") !== "linked") fail("The web did not pair and link.", confirmed.path);
      state.first = await cloudKey(ctx, "c1");
      const first = await pairCloud(ctx, state, "pair-cloud-first", state.first);
      state.firstId = first.material.deviceId;
      return [link, pair.path, confirmed.path, state.first.path, first.path];
    },
  },
  {
    user: "The cloud's server, Node 24 with sealed-link-web and no browser, links with its own private key and the answer, and asks brain.changes from the start.",
    see: "The cloud links over the relay and gets BrainChangesV1. Connect lists one device of kind cloud, the one the answer named.",
    run: async (ctx, state) => {
      const read = await cloudCalls(ctx, "cloud-one-changes", state.first.dir, "brain.changes", "query", { after: null, limit: 10 });
      if (read.status !== 200 || read.body?.schema !== "BrainChangesV1") fail("The cloud did not get Brain's changes.", read.path);
      const { clouds, path } = await liveClouds(ctx, "devices-one");
      if (clouds.length !== 1 || clouds[0].deviceId !== state.firstId) fail("Connect does not list the one cloud.", path);
      return [read.path, path];
    },
  },
  {
    user: "The member turns Brain sync on again in the web. A new cloud server makes its own key, and the web sends devices.pair_cloud with it.",
    see: "The new cloud gets Brain's changes. The first cloud is refused as removed, and Connect lists one live cloud, the new one.",
    run: async (ctx, state) => {
      state.second = await cloudKey(ctx, "c2");
      const second = await pairCloud(ctx, state, "pair-cloud-second", state.second);
      state.material = second.material;
      const read = await cloudCalls(ctx, "cloud-two-changes", state.second.dir, "brain.changes", "query", { after: null, limit: 10 });
      if (read.status !== 200 || read.body?.schema !== "BrainChangesV1") fail("The new cloud did not get Brain's changes.", read.path);
      const old = await cloudCalls(ctx, "cloud-one-replaced", state.first.dir, "brain.changes", "query", { after: null, limit: 10 });
      if (old.state !== "removed" || old.error !== removedText) fail("The first cloud still reaches Brain.", old.path);
      const { clouds, path } = await liveClouds(ctx, "devices-two");
      if (clouds.length !== 1 || clouds[0].deviceId !== second.material.deviceId) fail("Connect does not list only the new cloud.", path);
      return [state.second.path, second.path, read.path, old.path, path];
    },
  },
  {
    user: "The cloud itself sends devices.pair_cloud, then invocations.usage. A server with a key Connect never paired tries the same. The web sends a malformed key, an extra field, and the live cloud's key again. The owner types enclavis-connect control devices.pair_cloud commit.",
    see: "The cloud is refused both with 403 connect_local_only. The unpaired key cannot link. The web's three are refused with 422 and a plain line. The terminal does not know the action. Still one live cloud.",
    run: async (ctx, state) => {
      const third = await cloudKey(ctx, "c3");
      const input = { publicKey: third.publicKey, name: CLOUD };
      const self = await cloudCalls(ctx, "cloud-asks-pair", state.second.dir, "devices.pair_cloud", "commit", input);
      if (self.status !== 403 || self.body?.error !== "connect_local_only") fail("The cloud could pair a cloud.", self.path);
      const day = new Date(); day.setUTCHours(0, 0, 0, 0);
      const usage = await cloudCalls(ctx, "cloud-asks-usage", state.second.dir, "invocations.usage", "query", { from: day.toISOString(), to: new Date(day.getTime() + 86_400_000).toISOString(), groupBy: "model" });
      if (usage.status !== 403 || usage.body?.error !== "connect_local_only") fail("The cloud could read usage.", usage.path);
      writeFileSync(join(third.dir, "material.json"), JSON.stringify(state.material));
      const unpaired = await cloudCalls(ctx, "unpaired-asks-pair", third.dir, "devices.pair_cloud", "commit", input);
      if (unpaired.status !== undefined || unpaired.state !== "removed") fail("A key Connect never paired reached the Mac.", unpaired.path);
      const sent = [
        ["web-bad-key", { publicKey: "not-a-key", name: CLOUD }, "publicKey must be an X25519 public key, 32 bytes in base64url with no padding."],
        ["web-extra-field", { ...input, privateKey: "x" }, "Send devices.pair_cloud as a commit with publicKey and name only."],
        ["web-same-key", { publicKey: state.second.publicKey, name: CLOUD }, "That key is already paired."],
      ];
      const refusals = [];
      for (const [name, each, message] of sent) {
        const refused = await web(ctx, state, name, "devices.pair_cloud", "commit", each);
        if (refused.status !== 422 || refused.body?.message !== message) fail("The web's malformed pairing was not refused with a plain line.", refused.path);
        refusals.push(refused.path);
      }
      const local = await ctx.check("terminal-asks-pair", "enclavis-connect control devices.pair_cloud commit '{}' --confirm", [], { code: "any" });
      if (local.code === 0) fail("The terminal ran devices.pair_cloud.", local.path);
      const { clouds, path } = await liveClouds(ctx, "devices-after-refusals");
      if (clouds.length !== 1 || clouds[0].deviceId !== state.material.deviceId) fail("A refused caller changed the clouds.", path);
      return [third.path, self.path, usage.path, unpaired.path, ...refusals, local.path, path];
    },
  },
  {
    user: "The member turns Brain sync off in the web, so the live cloud removes itself: its server sends POST /device/forget with no body on its own link. It then asks brain.changes again. The owner opens Settings in the Connect window. Then the member turns Brain sync on again, and a new cloud pairs.",
    see: "The cloud gets 200 DeviceForgottenV1 with its own device id, and its next brain.changes is refused as removed. Connect lists no live cloud, and the Phone section lists Enclavis web but no Enclavis team cloud. The new cloud gets Brain's changes. Before the fix the forget was refused with 403 connect_window_required.",
    run: async (ctx, state) => {
      const forgot = await cloudForgets(ctx, "cloud-forgets-itself", state.second.dir);
      if (forgot.status !== 200 || forgot.body?.schema !== "DeviceForgottenV1" || forgot.body?.deviceId !== state.material.deviceId) fail("The cloud could not remove itself.", forgot.path);
      const after = await cloudCalls(ctx, "cloud-after-forget", state.second.dir, "brain.changes", "query", { after: null, limit: 10 });
      if (after.state !== "removed" || after.error !== removedText) fail("The cloud that removed itself still reaches Brain.", after.path);
      const { clouds, path } = await liveClouds(ctx, "devices-after-forget");
      if (clouds.length !== 0) fail("Connect still lists a cloud after it removed itself.", path);
      state.win = { browser: await openBrowser(ctx, { profile: join(ctx.dir, "window-profile"), log: join(ctx.dir, "window-browser.log") }) };
      const link = await openWindow(ctx, state.win);
      const { browser } = state.win;
      await browser.click("Settings");
      await browser.see("Phone remote", { name: "win-no-phone-section" });
      let shown = await phoneSection(browser);
      for (let tries = 0; tries < 50 && !shown.includes("Enclavis web"); tries += 1) { await pause(300); shown = await phoneSection(browser); }
      const listed = ctx.save("settings-after-forget.txt", shown);
      const shot = await browser.shot("win-settings-after-forget");
      if (!shown.includes("Enclavis web") || shown.includes(CLOUD)) fail("The Phone section still lists the cloud that removed itself, or lists nothing.", listed, shot);
      state.second = await cloudKey(ctx, "c4");
      const again = await pairCloud(ctx, state, "pair-cloud-again", state.second);
      state.material = again.material;
      const read = await cloudCalls(ctx, "cloud-four-changes", state.second.dir, "brain.changes", "query", { after: null, limit: 10 });
      if (read.status !== 200 || read.body?.schema !== "BrainChangesV1") fail("The cloud paired again did not get Brain's changes.", read.path);
      return [forgot.path, after.path, path, link, listed, shot, state.second.path, again.path, read.path];
    },
  },
  {
    user: "The owner opens Settings in the Connect window, finds Enclavis team cloud in the Phone section, clicks its Remove and Remove again to confirm.",
    see: "The line reads Enclavis team cloud, Syncs Brain, with Remove. The sheet says Brain stops syncing to it at once. After Remove the line is gone, the cloud is refused as removed, and Connect lists no cloud.",
    run: async (ctx, state) => {
      const { browser } = state.win;
      await browser.click("Home");
      await browser.click("Settings");
      await browser.see("Phone remote", { name: "no-phone-section" });
      await browser.evaluate(`document.querySelector("[data-find=set-phone]").scrollIntoView({ block: "start" })`);
      await browser.see("Syncs Brain.", { name: "no-cloud-line" });
      const listed = await browser.shot("settings-cloud");
      await pressInRow(browser, CLOUD, "Remove");
      await browser.see("Brain stops syncing to it at once.", { name: "no-remove-ask" });
      const asked = await browser.shot("remove-ask");
      await browser.click("Remove");
      const shown = () => browser.evaluate(`document.querySelector("[data-find=set-phone]").innerText.includes(${JSON.stringify(CLOUD)})`);
      for (let tries = 0; tries < 50 && await shown(); tries += 1) await pause(300);
      if (await shown()) fail("Settings still lists the cloud after Remove.", await browser.shot("still-listed"));
      const gone = await cloudCalls(ctx, "cloud-after-remove", state.second.dir, "brain.changes", "query", { after: null, limit: 10 });
      if (gone.state !== "removed" || gone.error !== removedText) fail("The removed cloud still reaches Brain.", gone.path);
      const { clouds, path } = await liveClouds(ctx, "devices-after-remove");
      if (clouds.length !== 0) fail("Connect still lists a cloud after Remove.", path);
      return [listed, asked, gone.path, path, await browser.shot("settings-removed")];
    },
  },
  {
    user: "Clicks Activity.",
    see: "Activity says Enclavis web paired the Enclavis team cloud, and that the Enclavis team cloud removed itself.",
    run: async (ctx, state) => {
      const { browser } = state.win;
      await browser.click("Activity");
      const shown = await browser.see("Paired Enclavis team cloud", { name: "no-cloud-row" });
      const page = ctx.save("activity-page.txt", shown);
      if (!shown.includes("Enclavis web")) fail("Activity does not say who paired the cloud.", page);
      const row = await browser.evaluate(`(() => {
        const rows = [...document.querySelectorAll("main *")].filter((each) => each.innerText?.includes("Removed itself") && each.innerText.includes(${JSON.stringify(CLOUD)}));
        rows.sort((one, other) => one.innerText.length - other.innerText.length);
        return rows[0]?.innerText ?? "";
      })()`);
      const said = ctx.save("activity-removed-itself.txt", row);
      if (row === "" || row.includes("Paired")) fail("Activity does not say the Enclavis team cloud removed itself.", said, page);
      return [page, said, await browser.shot("activity")];
    },
  },
];
