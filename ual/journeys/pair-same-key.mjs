// Pairing again with the same key: the Enclavis web pairs with the member's stable link key, so
// that key comes back when the person removed the web and links again, and when a second tab
// links while the first pairing is live. The web here is Node 24 with sealed-link-web and a
// fixed key, over the real relay; the owner types the six digits with devices phone confirm.
// A removed web pairs afresh under its old device id with reads only and none of its old
// passkey, a live web answers with its own device id and no second row, removal still ends it,
// and a key paired as a cloud is refused as a phone with a plain line.
import { createHash, generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pause, relay } from "../lib/phone.mjs";
import { fail, repo } from "../lib/scratch.mjs";

export const title = "Pair the Enclavis web again with the same key";
export const needs = [];

const WEB = "Enclavis web";
const web = await import(join(repo, "packages/sealed-link-web/dist/index.js"));
const fixed = (seed) => web.keyPairFrom(new Uint8Array(createHash("sha256").update(seed).digest()));
const keyText = (own) => Buffer.from(own.publicKey).toString("base64url");

// A passkey as a phone offers it: a COSE P-256 public key, with an id.
const passkey = () => {
  const { x, y } = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ format: "jwk" });
  const cose = Buffer.concat([Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]), Buffer.from(x, "base64url"), Buffer.from([0x22, 0x58, 0x20]), Buffer.from(y, "base64url")]);
  return { id: Buffer.from("ual-passkey").toString("base64url"), publicKey: cose.toString("base64url") };
};

/** The owner asks for a phone link, the web pairs with it as Enclavis web, and the owner types the six digits. */
const pairWeb = async (ctx, name, own, { offer, confirmCode = 0 } = {}) => {
  const asked = await ctx.check(`${name}-pair`, "enclavis-connect devices phone pair --confirm", `https://${relay}/pair#p=`);
  const invite = web.readInvite(new URL(asked.out.match(/https:\/\/\S+/)[0]).hash);
  let code;
  const paired = web.pairDevice(web.relayOf(relay), invite, own, WEB, (shown) => { code = shown; }, offer).then((done) => ({ deviceId: done.deviceId }), (error) => ({ error: error.message }));
  for (let tries = 0; tries < 100 && code === undefined; tries += 1) await pause(300);
  if (!/^\d{6}$/.test(code ?? "")) fail("The web did not show six digits.", asked.path);
  const confirmed = await ctx.check(`${name}-confirm`, `enclavis-connect devices phone confirm ${code} --confirm`, [], { code: confirmCode });
  const answer = await Promise.race([paired, pause(30_000).then(() => ({ error: "still waiting for Connect" }))]);
  return { answer, invite, confirmed, paths: [asked.path, confirmed.path, ctx.save(`${name}-web.json`, JSON.stringify(answer, null, 2))] };
};
const linkOf = (invite, own) => web.createLink({ relay: web.relayOf(relay), route: invite.route, macKey: invite.macKey, own });
/** One connections.snapshot on a link, or how the link refused. */
const snapshot = async (ctx, name, link) => {
  let said;
  try { const answer = await web.controlAction(link, { actionId: "connections.snapshot", operation: "query", input: {} }); said = { status: answer.status, schema: answer.body?.schema }; }
  catch (error) { said = { error: error.message, state: link.state }; }
  return { ...said, path: ctx.save(`${name}.json`, JSON.stringify(said, null, 2)) };
};
const rowsFor = async (ctx, name, publicKey) => {
  const listed = await ctx.check(name, "enclavis-connect devices list");
  return { rows: JSON.parse(listed.out).devices.filter((each) => each.publicKey === publicKey), path: listed.path };
};
/** What the scratch Connect keeps for a device, read only: its passkey, its team role and its Activity rows. */
const kept = (ctx, name, deviceId) => {
  const db = new DatabaseSync(join(ctx.data, "connect.sqlite"), { readOnly: true });
  try {
    const found = {
      passkeys: db.prepare("SELECT COUNT(*) AS n FROM phone_passkeys WHERE device_id = ?").get(deviceId).n,
      roles: db.prepare("SELECT COUNT(*) AS n FROM team_members WHERE device_id = ?").get(deviceId).n,
      activity: db.prepare("SELECT value_json AS said, note FROM trust_changes WHERE key = 'phone_change' ORDER BY seq").all().map((row) => `${JSON.parse(row.said)}: ${row.note}`),
    };
    return { ...found, path: ctx.save(`${name}.json`, JSON.stringify(found, null, 2)) };
  } finally { db.close(); }
};

export const steps = [
  {
    setup: "Connect points at the relay with the phone remote on. The web holds a fixed key, the same in every tab.",
    run: async (ctx, state) => {
      const relayed = await ctx.check("relay", `enclavis-connect devices relay wss://${relay}/relay`);
      const on = await ctx.check("phone-on", "enclavis-connect devices phone on --confirm");
      state.own = fixed("ual pair-same-key web");
      state.key = keyText(state.own);
      return [relayed.path, on.path];
    },
  },
  {
    user: "Pairs the Enclavis web, which offers a passkey, and types the six digits it shows.",
    see: "The confirm says the phone is paired. The web links and connections.snapshot answers 200. Connect lists one row for the key.",
    run: async (ctx, state) => {
      const first = await pairWeb(ctx, "first", state.own, { offer: passkey() });
      if (first.answer.deviceId === undefined) fail("The web did not pair.", first.paths);
      state.deviceId = first.answer.deviceId;
      state.invite = first.invite;
      state.firstLink = linkOf(state.invite, state.own);
      const read = await snapshot(ctx, "first-snapshot", state.firstLink);
      if (read.status !== 200) fail("The paired web could not read Connect.", read.path);
      const { rows, path } = await rowsFor(ctx, "first-devices", state.key);
      if (rows.length !== 1 || rows[0].deviceId !== state.deviceId || rows[0].kind !== "phone") fail("Connect does not list one web for the key.", path);
      const held = kept(ctx, "first-kept", state.deviceId);
      if (held.passkeys !== 1) fail("Connect did not keep the web's passkey.", held.path);
      return [...first.paths, read.path, path, held.path];
    },
  },
  {
    user: "Removes the Enclavis web in Connect, then links it again from the same browser with the same key, with no passkey this time.",
    see: "The removed link is refused. The confirm exits 0 and the web pairs with the same device id as before. It links and reads Connect. Its reach is reads, its old passkey is gone, it has no team role, and Activity shows Paired a phone twice.",
    run: async (ctx, state) => {
      const removed = await ctx.check("remove", `enclavis-connect devices remove ${state.deviceId}`);
      const refused = await snapshot(ctx, "removed-snapshot", state.firstLink);
      state.firstLink.close();
      if (refused.status !== undefined || refused.state !== "removed") fail("The removed web still reads Connect.", refused.path);
      const again = await pairWeb(ctx, "again", state.own);
      if (again.answer.deviceId !== state.deviceId) fail("Pairing the same key again did not finish with the same device id.", again.paths);
      state.secondLink = linkOf(state.invite, state.own);
      const read = await snapshot(ctx, "again-snapshot", state.secondLink);
      if (read.status !== 200) fail("The web paired again could not read Connect.", read.path);
      const { rows, path } = await rowsFor(ctx, "again-devices", state.key);
      if (rows.length !== 1 || rows[0].deviceId !== state.deviceId || rows[0].removedAt || rows[0].reach !== "reads" || rows[0].kind !== "phone") fail("The web paired again is not one live row with reads only.", path);
      const held = kept(ctx, "again-kept", state.deviceId);
      if (held.passkeys !== 0 || held.roles !== 0 || held.activity.filter((each) => each === `Paired a phone: ${WEB}`).length !== 2) fail("Something the removed web held came back, or Activity does not show the second pairing.", held.path);
      return [removed.path, refused.path, ...again.paths, read.path, path, held.path];
    },
  },
  {
    user: "While that pairing is live, opens a second tab, which pairs again with the same key.",
    see: "The confirm exits 0 with the same device id. Connect still lists exactly one row for the key, with reads. The second tab's link reads Connect, and so does the first tab's.",
    run: async (ctx, state) => {
      const tab = await pairWeb(ctx, "tab", state.own);
      if (tab.answer.deviceId !== state.deviceId) fail("The second tab did not finish with the live device id.", tab.paths);
      state.thirdLink = linkOf(state.invite, state.own);
      const read = await snapshot(ctx, "tab-snapshot", state.thirdLink);
      const before = await snapshot(ctx, "first-tab-snapshot", state.secondLink);
      if (read.status !== 200 || before.status !== 200) fail("A tab could not read Connect after the second pairing.", read.path, before.path);
      const { rows, path } = await rowsFor(ctx, "tab-devices", state.key);
      if (rows.length !== 1 || rows[0].deviceId !== state.deviceId || rows[0].reach !== "reads") fail("The second tab made a second row or changed the first.", path);
      return [...tab.paths, read.path, before.path, path];
    },
  },
  {
    user: "Removes the Enclavis web in Connect again.",
    see: "Both tabs are refused as removed.",
    run: async (ctx, state) => {
      const removed = await ctx.check("remove-again", `enclavis-connect devices remove ${state.deviceId}`);
      const one = await snapshot(ctx, "removed-tab-one", state.secondLink);
      const two = await snapshot(ctx, "removed-tab-two", state.thirdLink);
      state.secondLink.close(); state.thirdLink.close();
      if (one.state !== "removed" || two.state !== "removed") fail("A removed web still reads Connect.", one.path, two.path);
      return [removed.path, one.path, two.path];
    },
  },
  {
    user: "A member's web, paired as a phone, pairs the team cloud with a key. A phone then pairs with that same key.",
    see: "The cloud pairs. The phone confirm is refused with a plain line that names the cloud, the phone stops waiting, and the key stays one cloud row.",
    run: async (ctx, state) => {
      const member = fixed("ual pair-same-key member");
      const paired = await pairWeb(ctx, "member", member);
      if (paired.answer.deviceId === undefined) fail("The member's web did not pair.", paired.paths);
      const link = linkOf(paired.invite, member);
      const cloud = fixed("ual pair-same-key cloud");
      const asked = await web.controlAction(link, { actionId: "devices.pair_cloud", operation: "commit", input: { publicKey: keyText(cloud), name: "Enclavis team cloud" } });
      link.close();
      const cloudSaved = ctx.save("cloud-pair.json", JSON.stringify({ status: asked.status, schema: asked.body?.schema }, null, 2));
      if (asked.status !== 200) fail("The cloud did not pair.", cloudSaved);
      const reused = await pairWeb(ctx, "reused", cloud, { confirmCode: 1 });
      if (!(reused.confirmed.out + reused.confirmed.err).includes("That key is already paired as a cloud.")) fail("The phone confirm with a cloud's key was not refused with a plain line.", reused.paths);
      if (reused.answer.deviceId !== undefined || reused.answer.error === "still waiting for Connect") fail("The phone with a cloud's key paired, or still waits.", reused.paths);
      const { rows, path } = await rowsFor(ctx, "reused-devices", keyText(cloud));
      if (rows.length !== 1 || rows[0].kind !== "cloud" || rows[0].removedAt) fail("The cloud's row changed.", path);
      return [...paired.paths, cloudSaved, ...reused.paths, path];
    },
  },
];
