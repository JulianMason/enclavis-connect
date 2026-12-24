// Linked web delegation: the Enclavis web that a Link Enclavis press paired is the owner's seat, so it
// issues a model delegation with no press in the Connect window. The delegation lasts at most an hour,
// whatever the web asks. Its answer carries the credential once, the credential lists this Connect's
// models, and Activity says the change came over the link and who asked. An ordinary phone is refused,
// and a program on the Mac still waits for the window. Revoke over the link ends the credential.
// The web here is Node 24 with sealed-link-web over the real relay. The model is a loopback stand in;
// no model runs. The credential is never saved as evidence: every file shows it as [delegation].
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startFixtures } from "../lib/fixtures.mjs";
import { pause, relay } from "../lib/phone.mjs";
import { fail, repo } from "../lib/scratch.mjs";
import { asWindow, programAskShown, takeSeat } from "../lib/window-seat.mjs";
import { pairPhone } from "./cloud-computer-pair.mjs";

export const title = "The linked Enclavis web delegates models with no press";
export const needs = [];

const WEB = "Enclavis web";
const LABEL = "Web laptop";
const HOUR = 3_600_000;
const web = await import(join(repo, "packages/sealed-link-web/dist/index.js"));
const secrets = [];
const hide = (text) => secrets.reduce((shown, secret) => shown.split(secret).join("[delegation]"), String(text));

const window = async (ctx, state, name, actionId, operation, input) => {
  const answer = await asWindow(ctx, state.seat, actionId, operation, input);
  return { ...answer, path: ctx.save(`${name}.txt`, `window: ${actionId} ${operation} ${JSON.stringify(input)}\n${answer.status}\n${answer.text}`) };
};
/** One control envelope from a paired device, kept with the credential hidden. */
const send = async (ctx, link, name, actionId, operation, input) => {
  let answer;
  try { answer = await web.controlAction(link, { actionId, operation, input }); } catch (error) { answer = { error: error.message, state: link.state }; }
  if (typeof answer.body?.result?.token === "string") secrets.push(answer.body.result.token);
  return { ...answer, path: ctx.save(`${name}.json`, hide(JSON.stringify({ sent: { actionId, operation, input }, answer }, null, 2))) };
};
/** One HTTP call to this Connect's model door, kept with the credential hidden. */
const models = async (ctx, state, name, token) => {
  const answer = await fetch(`${state.door}/v1/models`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  const text = await answer.text();
  return { status: answer.status, text, path: ctx.save(`${name}.txt`, hide(`GET /v1/models\nauthorization: ${token ? "Bearer [delegation]" : "none"}\n--- answered ${answer.status}\n${text}`)) };
};
/** The window presses Link Enclavis: a pairing marked as the Enclavis link. The web pairs and the owner types its six digits in the window. */
const linkEnclavis = async (ctx, state) => {
  const own = web.newKeyPair();
  const asked = await window(ctx, state, "link-pair", "devices.phone", "commit", { op: "pair", enclavis: true });
  const invite = web.readInvite(new URL(JSON.parse(asked.text).link).hash);
  let code;
  const paired = web.pairDevice(web.relayOf(relay), invite, own, WEB, (shown) => { code = shown; }).then((done) => done, (error) => ({ error: error.message }));
  for (let tries = 0; tries < 100 && code === undefined; tries += 1) await pause(300);
  if (!/^\d{6}$/.test(code ?? "")) fail("The web did not show six digits.", asked.path);
  let confirmed;
  for (let tries = 0; tries < 20; tries += 1) {
    confirmed = await window(ctx, state, "link-confirm", "devices.phone", "commit", { op: "confirm", code });
    if (!confirmed.text.includes("No phone is waiting")) break;
    await pause(300);
  }
  const done = await Promise.race([paired, pause(30_000).then(() => ({ error: "still waiting for Connect" }))]);
  const path = ctx.save("link-web.json", JSON.stringify(done, null, 2));
  if (confirmed.status !== 200 || done.deviceId === undefined) fail("The Enclavis web did not pair.", asked.path, confirmed.path, path);
  const link = web.createLink({ relay: web.relayOf(relay), route: invite.route, macKey: invite.macKey, own });
  ctx.onStop(() => link.close());
  return { link, deviceId: done.deviceId, paths: [asked.path, confirmed.path, path] };
};
/** What Connect keeps, read only: Activity's change rows, the live delegations, and the phone actions. */
const kept = (ctx, name) => {
  const db = new DatabaseSync(join(ctx.data, "connect.sqlite"), { readOnly: true });
  try {
    const found = {
      activity: db.prepare("SELECT value_json AS label, note FROM trust_changes WHERE scope = 'program' ORDER BY seq").all().map((row) => ({ label: JSON.parse(row.label), note: row.note })),
      delegations: db.prepare("SELECT token_id AS tokenId, name, created_at AS createdAt, expires_at AS expiresAt FROM harness_tokens WHERE agent_id = 'delegation' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)").all(new Date().toISOString()),
      actions: db.prepare("SELECT device_id AS device, stage, operation, status FROM phone_actions WHERE operation LIKE 'control:tokens.change%' ORDER BY rowid").all(),
    };
    const text = hide(JSON.stringify(found, null, 2));
    return { ...found, leaked: secrets.some((secret) => JSON.stringify(found).includes(secret)), path: ctx.save(`${name}.json`, text) };
  } finally { db.close(); }
};
const windowAsks = async (ctx, state, name) => {
  const read = await asWindow(ctx, state.seat, "browser_access.read", "query", {});
  const asks = (JSON.parse(read.text).asks ?? []).filter((item) => item.asker === "program");
  return { asks, path: ctx.save(`${name}.json`, JSON.stringify(asks, null, 2)) };
};
const delegate = (lifetimeMs) => ({ op: "delegate", agentId: "delegation", name: LABEL, lifetimeMs });

export const steps = [
  {
    setup: "A loopback model service with echo and echo-b. Connect restarts with its window beside it, the window takes its seat, the owner adds the service as Work models, and Connect points at the relay with the phone remote on.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      state.fixtures.model.ids = ["echo-b"];
      ctx.onStop(() => state.fixtures.stop());
      state.door = `http://127.0.0.1:${ctx.env.ENCLAVIS_CONNECT_HARNESS_PORT}`;
      const standIn = join(ctx.dir, "window-stand-in");
      writeFileSync(standIn, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      ctx.env.ENCLAVIS_CONNECT_WINDOW_PATH = standIn;
      await ctx.stopConnect();
      const started = await ctx.start();
      state.seat = await takeSeat(ctx);
      ctx.onStop(() => state.seat.release?.());
      if (state.seat.status !== 200) fail("The window did not get its seat.", ctx.save("seat.txt", `${state.seat.status}\n${state.seat.text ?? ""}`));
      const added = await ctx.change("add-model", "connections.add", { kind: "add_model", provider: "openai-compatible", endpoint: `${state.fixtures.origin}/v1`, label: "Work models", credential: { kind: "none" } });
      if (added.result.status !== "applied") fail("Adding Work models was not applied.", ...added.paths);
      let listed;
      for (let tries = 0; tries < 60 && !listed?.out.includes("echo-b"); tries += 1) {
        listed = await ctx.check("catalogue", `enclavis-connect control catalogue.search query '{"resourceKind":"model"}'`);
        if (!listed.out.includes("echo-b")) await pause(1_000);
      }
      if (!listed.out.includes("echo-b")) fail("Connect does not list echo-b.", listed.path);
      const relayed = await ctx.check("relay", `enclavis-connect devices relay wss://${relay}/relay`);
      for (let tries = 0; tries < 60 && JSON.parse((await ctx.type("enclavis-connect devices list")).out || "{}").listening !== true; tries += 1) await pause(500);
      const on = await ctx.check("phone-on", "enclavis-connect devices phone on --confirm");
      return [started, ...added.paths, listed.path, relayed.path, on.path];
    },
  },
  {
    user: `In the window: presses Link Enclavis. The web pairs as ${WEB}, and the owner types the six digits it shows. Then an ordinary phone pairs, also offering the name ${WEB}, with enclavis-connect devices phone pair --confirm.`,
    see: "Both are paired.",
    run: async (ctx, state) => {
      state.web = await linkEnclavis(ctx, state);
      state.phone = await pairPhone(ctx, "ordinary", WEB);
      return [...state.web.paths, ...state.phone.paths];
    },
  },
  {
    user: `Over the link: tokens.change commit {delegate, "${LABEL}", lifetime 2 hours}.`,
    see: "Connect answers approved at once with a HarnessTokenChangedV1 that carries the credential once. The delegation lasts one hour, not two. No ask shows in the window.",
    run: async (ctx, state) => {
      const sent = await send(ctx, state.web.link, "link-delegate", "tokens.change", "commit", delegate(2 * HOUR));
      const result = sent.body?.result;
      if (sent.status !== 200 || sent.body?.state !== "approved") fail("tokens.change delegate over the link did not answer approved at once.", sent.path);
      if (result?.schema !== "HarnessTokenChangedV1" || result.op !== "delegate" || !/^ecd_[A-Za-z0-9_-]{43}$/.test(result.token ?? "")) fail("The answer does not carry a delegation credential.", sent.path);
      const lasts = Date.parse(result.delegation?.expiresAt) - Date.parse(result.delegation?.createdAt);
      if (result.delegation?.label !== LABEL || lasts !== HOUR) fail(`The delegation lasts ${lasts} ms, not one hour.`, sent.path);
      state.token = result.token; state.tokenId = result.delegation.tokenId;
      const waiting = await windowAsks(ctx, state, "link-delegate-window-asks");
      if (waiting.asks.length !== 0) fail("The delegation over the link made an ask in the window.", waiting.path);
      return [sent.path, waiting.path];
    },
  },
  {
    user: "From another program: lists the models on this Connect's model door with the credential, then with none.",
    see: "With the credential the list names echo-b. With none the door answers 401.",
    run: async (ctx, state) => {
      const listed = await models(ctx, state, "delegation-models", state.token);
      if (listed.status !== 200 || !listed.text.includes("echo-b")) fail("The credential did not list the models.", listed.path);
      const none = await models(ctx, state, "no-credential-models");
      if (none.status !== 401) fail("The model door answered with no credential.", none.path);
      return [listed.path, none.path];
    },
  },
  {
    user: "In the window: reads Activity.",
    see: `Activity says: Let “${LABEL}” use your models for 1 hour. Asked by ${WEB}, approved by you over the Enclavis link <device id>. No credential is kept in Activity or the phone actions.`,
    run: async (ctx, state) => {
      const found = kept(ctx, "activity-after-delegate");
      const row = found.activity.at(-1);
      const words = `Let “${LABEL}” use your models for 1 hour. Asked by ${WEB}, approved by you over the Enclavis link ${state.web.deviceId}`;
      if (row?.label !== "Delegate your models" || row.note !== words) fail(`Activity does not say: ${words}`, found.path);
      if (found.leaked) fail("Connect kept the credential where Activity or the phone actions read it.", found.path);
      return [found.path];
    },
  },
  {
    user: "The ordinary phone, also named Enclavis web, sends the same delegation. Then a program on the Mac runs enclavis-connect delegate \"Local program\" --to-file local.key with no --confirm, and the owner presses Decline in the window.",
    see: "The ordinary phone gets 403 connect_local_only and no credential. The program's ask waits in the window with Connect's words and writes no file; after Decline there is still no file. Only the link's delegation is live.",
    run: async (ctx, state) => {
      const ordinary = await send(ctx, state.phone.link, "ordinary-delegate", "tokens.change", "commit", delegate(2 * HOUR));
      if (ordinary.status !== 403 || ordinary.body?.error !== "connect_local_only" || ordinary.body?.result !== undefined) fail("The ordinary phone was not refused the delegation.", ordinary.path);
      const file = join(ctx.work, "local.key");
      const running = ctx.type(`enclavis-connect delegate "Local program" --to-file ${file}`);
      const shown = await programAskShown(ctx, state, "local-program");
      if (shown.ask.lines?.[0] !== "Let “Local program” use your models for 1 hour") fail("The window did not show the program's ask in Connect's words.", shown.path);
      const before = ctx.save("local-before-press.txt", `local.key exists before the press: ${existsSync(file)}\n`);
      if (existsSync(file)) fail("The program got a credential before the press.", before);
      const declined = await window(ctx, state, "local-decline", "browser_access.change", "commit", { op: "decline", askId: shown.ask.askId });
      const ended = await running;
      const after = ctx.save("local-after-decline.txt", `$ enclavis-connect delegate "Local program" --to-file ${file}\nexit ${ended.code}\n--- stdout\n${hide(ended.out)}\n--- stderr\n${hide(ended.err)}\nlocal.key exists: ${existsSync(file)}\n`);
      if (declined.status !== 200 || existsSync(file) || /ecd_[A-Za-z0-9_-]{20}/.test(ended.out + ended.err)) fail("The declined program ask gave a credential.", declined.path, after);
      const found = kept(ctx, "delegations-after-controls");
      if (found.delegations.length !== 1 || found.delegations[0].tokenId !== state.tokenId) fail("A delegation other than the link's is live.", found.path);
      return [ordinary.path, shown.path, before, declined.path, after, found.path];
    },
  },
  {
    user: `Over the link: tokens.change commit {revoke, the delegation's id}. Then the program lists the models again with the old credential.`,
    see: `Connect answers approved with revoked true. The old credential gets 401, and Activity says: Revoke the model delegation “${LABEL}”, over the Enclavis link.`,
    run: async (ctx, state) => {
      const sent = await send(ctx, state.web.link, "link-revoke", "tokens.change", "commit", { op: "revoke", agentId: "delegation", tokenId: state.tokenId });
      if (sent.status !== 200 || sent.body?.state !== "approved" || sent.body?.result?.revoked !== true) fail("Revoke over the link did not answer approved and revoked.", sent.path);
      const listed = await models(ctx, state, "revoked-models", state.token);
      if (listed.status !== 401) fail("The revoked credential still lists the models.", listed.path);
      const found = kept(ctx, "activity-after-revoke");
      const row = found.activity.at(-1);
      const words = `Revoke the model delegation “${LABEL}”. Asked by ${WEB}, approved by you over the Enclavis link ${state.web.deviceId}`;
      if (row?.label !== "Revoke a model delegation" || row.note !== words || found.delegations.length !== 0) fail(`Activity does not say: ${words}`, found.path);
      return [sent.path, listed.path, found.path];
    },
  },
  {
    user: `Over the link: tokens.change commit {delegate, "${LABEL}", lifetime null}, which a program on the Mac would use for a delegation with no end. Then revokes it over the link.`,
    see: "Connect answers approved with a credential that still lasts one hour, never until revoked. After the revoke the credential gets 401.",
    run: async (ctx, state) => {
      const sent = await send(ctx, state.web.link, "link-delegate-no-end", "tokens.change", "commit", delegate(null));
      const result = sent.body?.result;
      const lasts = Date.parse(result?.delegation?.expiresAt) - Date.parse(result?.delegation?.createdAt);
      if (sent.status !== 200 || sent.body?.state !== "approved" || typeof result?.token !== "string" || lasts !== HOUR) fail(`The delegation with no end over the link lasts ${lasts} ms, not one hour.`, sent.path);
      const found = kept(ctx, "delegations-no-end-link");
      if (found.delegations.length !== 1 || found.delegations[0].expiresAt === null) fail("The link made a delegation with no end.", found.path);
      const revoked = await send(ctx, state.web.link, "link-revoke-no-end", "tokens.change", "commit", { op: "revoke", agentId: "delegation", tokenId: result.delegation.tokenId });
      const listed = await models(ctx, state, "revoked-no-end-models", result.token);
      if (revoked.body?.result?.revoked !== true || listed.status !== 401) fail("Revoke over the link did not end the credential.", revoked.path, listed.path);
      return [sent.path, found.path, revoked.path, listed.path];
    },
  },
];
