// Pair a cloud computer with no code: the member's cloud computer, a Debian bookworm container here,
// runs the Linux x64 build of Connect, makes its own key with remote key and gives only the public half.
// The member's phone, Node 24 with sealed-link-web over the real relay, sends devices.pair_computer.
// The owner approves once in the window, the phone reads the ComputerPairingV1 with remote_change.read,
// and the guest adopts it, runs remote run and drives the Mac's Browser at full reach with no ask. Reads
// stops it again. The same key answers at once with no ask, the guest itself and a cloud cannot ask, a
// declined ask pairs nothing, and a second approved computer replaces the first, never a code paired device.
// Needs Docker, Google Chrome in /Applications, Chrome for Testing (UAL_CHROMIUM, else Playwright's copy)
// and UAL_LINUX_TARBALL: the Linux x64 tarball of this commit.
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pause, relay } from "../lib/phone.mjs";
import { fail, repo } from "../lib/scratch.mjs";
import { asWindow, programAskShown, takeSeat } from "../lib/window-seat.mjs";
import { DATA, DEBIAN, docker, dockerEnv, GUEST, guest, guestClient, navigate, PORT, run, steps as reach, tabs } from "./mac-reach-guest.mjs";

export const title = "Pair a cloud computer from the phone";
export const needs = [];

const PHONE = "Member phone";
const CODED = "Code paired laptop";
const PAGE = "https://example.com";
const web = await import(join(repo, "packages/sealed-link-web/dist/index.js"));
const client = join(repo, "ual/lib/cloud-client.mjs");
const keyText = /^[A-Za-z0-9_-]{43}$/;

/** The owner offers a phone link, the phone pairs with it, and the owner types the six digits. */
export const pairPhone = async (ctx, name, label) => {
  const own = web.newKeyPair();
  const asked = await ctx.check(`${name}-pair`, "enclavis-connect devices phone pair --confirm", `https://${relay}/pair#p=`);
  const invite = web.readInvite(new URL(asked.out.match(/https:\/\/\S+/)[0]).hash);
  let code;
  const paired = web.pairDevice(web.relayOf(relay), invite, own, label, (shown) => { code = shown; }).then((done) => done, (error) => ({ error: error.message }));
  for (let tries = 0; tries < 100 && code === undefined; tries += 1) await pause(300);
  if (!/^\d{6}$/.test(code ?? "")) fail("The phone did not show six digits.", asked.path);
  const confirmed = await ctx.check(`${name}-confirm`, `enclavis-connect devices phone confirm ${code} --confirm`);
  const done = await Promise.race([paired, pause(30_000).then(() => ({ error: "still waiting for Connect" }))]);
  const path = ctx.save(`${name}-phone.json`, JSON.stringify(done, null, 2));
  if (done.deviceId === undefined) fail("The phone did not pair.", asked.path, confirmed.path, path);
  const link = web.createLink({ relay: web.relayOf(relay), route: invite.route, macKey: invite.macKey, own });
  ctx.onStop(() => link.close());
  return { link, deviceId: done.deviceId, paths: [asked.path, confirmed.path, path] };
};
/** One control action from a phone, as Connect answered it. */
export const phone = async (ctx, link, name, actionId, operation, input) => {
  let answer;
  try { answer = await web.controlAction(link, { actionId, operation, input }); } catch (error) { answer = { error: error.message, state: link.state }; }
  return { ...answer, path: ctx.save(`${name}.json`, JSON.stringify({ sent: { actionId, operation, input }, answer }, null, 2)) };
};
export const pairComputer = (ctx, state, name, publicKey) => phone(ctx, state.phone.link, name, "devices.pair_computer", "commit", { publicKey, name: ` ${GUEST} ` });
/** The phone reads its ask until the owner's answer has run. */
export const outcome = async (ctx, state, name, askId) => {
  for (let tries = 0; tries < 60; tries += 1) {
    const read = await phone(ctx, state.phone.link, name, "remote_change.read", "query", { askId });
    if (read.status !== 200 || read.body?.state !== "waiting") return read;
    await pause(500);
  }
  fail("The ask never settled.", ctx.save(`${name}-waiting.txt`, "Still waiting after 30 seconds."));
};
export const windowAnswer = async (ctx, state, name, op, askId) => {
  const pressed = await asWindow(ctx, state.seat, "browser_access.change", "commit", { op, askId });
  const path = ctx.save(`${name}-press.txt`, `${op}: ${pressed.status}\n${pressed.text}`);
  if (pressed.status !== 200) fail(`The window's ${op} was refused.`, path);
  return path;
};
export const shaped = (result) => result !== null && typeof result === "object" && Object.keys(result).sort().join() === "deviceId,macKey,relay,route,schema" && result.schema === "ComputerPairingV1"
  && /^device-[0-9a-f-]{36}$/.test(result.deviceId) && result.relay === `wss://${relay}/relay` && keyText.test(result.route) && keyText.test(result.macKey);
const devices = async (ctx, name) => {
  const listed = await ctx.check(name, "enclavis-connect devices list");
  return { rows: JSON.parse(listed.out).devices, path: listed.path };
};
/** The program asks waiting for the window now. */
const waitingAsks = async (ctx, state, name) => {
  const read = await asWindow(ctx, state.seat, "browser_access.read", "query", {});
  const asks = (JSON.parse(read.text).asks ?? []).filter((item) => item.asker === "program");
  return { asks, path: ctx.save(`${name}.json`, JSON.stringify(asks, null, 2)) };
};
const activity = (ctx, name) => {
  const database = new DatabaseSync(join(ctx.data, "connect.sqlite"), { readOnly: true });
  const rows = database.prepare("SELECT value_json AS label, note FROM trust_changes WHERE scope = 'program' ORDER BY at, rowid").all().filter((row) => JSON.parse(row.label) === "Pair your cloud computer");
  database.close();
  return { rows, path: ctx.save(`${name}.json`, JSON.stringify(rows, null, 2)) };
};

/** One cloud computer: a Debian container with Connect for Linux unpacked, idle until a line runs in it. */
export const startGuest = async (ctx, state, n, env = {}) => {
  const tarball = process.env.UAL_LINUX_TARBALL;
  state.install = `/opt/${basename(tarball).replace(/\.tar\.gz$/, "")}`;
  const container = `cloud-computer-${process.pid}-${n}`;
  const folder = join(ctx.dir, "guest");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, "mac-mcp.mjs"), guestClient);
  ctx.onStop(() => run(docker, ["rm", "-f", container], dockerEnv, 60_000));
  const started = await run(docker, ["run", "-d", "--rm", "--init", "--platform", "linux/amd64", "--name", container, ...Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]), "-v", `${dirname(tarball)}:/tarball:ro`, "-v", `${folder}:/guest:ro`, DEBIAN, "sleep", "infinity"], dockerEnv);
  if (started.code !== 0) fail("The guest container did not start.", ctx.save(`guest-${n}-start.txt`, started.out + started.err));
  const unpacked = await inGuest(ctx, state, container, `guest-${n}-unpack`, `tar -xzf /tarball/${basename(tarball)} -C /opt && mkdir -p -m 700 ${DATA}`);
  if (unpacked.code !== 0) fail("Connect for Linux did not unpack in the guest.", unpacked.path);
  return container;
};
/** One line typed in the guest, with Connect for Linux on its PATH and its own data folder. */
export const inGuest = async (ctx, state, container, name, line, data = DATA) => {
  const done = await run(docker, ["exec", container, "sh", "-c", `export PATH=${state.install}/bin:$PATH ENCLAVIS_CONNECT_DATA_DIR=${data}\n${line}`], dockerEnv);
  return { ...done, path: ctx.save(`${name}.txt`, `guest$ ${line}\nexit ${done.code}\n--- stdout\n${done.out}\n--- stderr\n${done.err}`) };
};
export const guestKey = async (ctx, state, container, name) => {
  const made = await inGuest(ctx, state, container, name, "enclavis-connect remote key");
  let publicKey;
  try { publicKey = JSON.parse(made.out).publicKey; } catch { /* checked below */ }
  if (made.code !== 0 || !keyText.test(publicKey ?? "")) fail("remote key did not print a public key.", made.path);
  return { publicKey, path: made.path };
};
/** The guest adopts what the phone read, keeps its token at mode 600 and starts remote run in the background. */
export const adoptAndRun = async (ctx, state, container, name, result) => {
  const adopted = await inGuest(ctx, state, container, `${name}-adopt`, `enclavis-connect remote adopt '${JSON.stringify(result)}' && (umask 077; enclavis-connect remote token > ${DATA}/mac-token)`);
  if (adopted.code !== 0 || !adopted.out.includes("This computer is paired with your Connect.")) fail("remote adopt did not pair the guest.", adopted.path);
  const line = `exec enclavis-connect remote run --port ${PORT} > /workspace/remote-run.log 2>&1`;
  await run(docker, ["exec", "-d", container, "sh", "-c", `export PATH=${state.install}/bin:$PATH ENCLAVIS_CONNECT_DATA_DIR=${DATA}\n${line}`], dockerEnv);
  let said = "";
  for (let tries = 0; tries < 120 && !said.includes("Linked to your Mac."); tries += 1) { await pause(500); said = (await run(docker, ["exec", container, "cat", "/workspace/remote-run.log"], dockerEnv)).out; }
  const log = ctx.save(`${name}-remote-run.txt`, `guest$ ${line}\n${said}`);
  if (!said.includes(`Tools: http://127.0.0.1:${PORT}/mcp`) || !said.includes("Linked to your Mac.")) fail("remote run did not link to the Mac.", adopted.path, log);
  return [adopted.path, log];
};
/** A sealed link with a key and what devices.pair_* answered, as ual/lib/cloud-client.mjs keeps them. */
const keyFolder = (ctx, name, privateKeyHex, material) => {
  const dir = join(ctx.dir, name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (privateKeyHex !== undefined) writeFileSync(join(dir, "key.json"), JSON.stringify({ privateKey: privateKeyHex }), { mode: 0o600 });
  if (material !== undefined) writeFileSync(join(dir, "material.json"), JSON.stringify(material));
  return dir;
};
const clientCalls = async (ctx, name, dir, input) => {
  const typed = await ctx.check(name, `node '${client}' call '${dir}' devices.pair_computer commit '${JSON.stringify(input)}'`, [], { code: "any" });
  return { ...JSON.parse(typed.out.trim().split("\n").at(-1)), path: typed.path };
};

export const steps = [
  {
    setup: "Connect restarts with its window beside it and the window takes its seat. Connect points at the relay with the phone remote on.",
    run: async (ctx, state) => {
      const standIn = join(ctx.dir, "window-stand-in");
      writeFileSync(standIn, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      ctx.env.ENCLAVIS_CONNECT_WINDOW_PATH = standIn;
      await ctx.stopConnect();
      const started = await ctx.start();
      state.seat = await takeSeat(ctx);
      ctx.onStop(() => state.seat.release?.());
      if (state.seat.status !== 200) fail("The window did not get its seat.", ctx.save("seat.txt", `${state.seat.status}\n${state.seat.text ?? ""}`));
      const relayed = await ctx.check("relay", `enclavis-connect devices relay wss://${relay}/relay`);
      for (let tries = 0; tries < 60 && JSON.parse((await ctx.type("enclavis-connect devices list")).out || "{}").listening !== true; tries += 1) await pause(500);
      const on = await ctx.check("phone-on", "enclavis-connect devices phone on --confirm");
      return [started, relayed.path, on.path];
    },
  },
  reach[0],
  reach[1],
  {
    user: `Pairs the phone as ${PHONE} and types the six digits it shows.`,
    see: "The phone is paired.",
    run: async (ctx, state) => { state.phone = await pairPhone(ctx, "phone", PHONE); return state.phone.paths; },
  },
  {
    user: `In the guest (Debian bookworm, x86_64): unpacks Connect for Linux, then with ENCLAVIS_CONNECT_DATA_DIR=${DATA} types enclavis-connect remote key twice.`,
    see: "Both print the same {\"publicKey\"} of 43 characters, and the key file is mode 600.",
    run: async (ctx, state) => {
      state.container = await startGuest(ctx, state, 1);
      const first = await guestKey(ctx, state, state.container, "guest-key");
      const again = await guestKey(ctx, state, state.container, "guest-key-again");
      const mode = await inGuest(ctx, state, state.container, "guest-key-mode", `stat -c '%a %n' ${DATA}/paired-mac.json`);
      if (again.publicKey !== first.publicKey) fail("remote key gave a second key.", first.path, again.path);
      if (!mode.out.startsWith("600 ")) fail("The key file is not mode 600.", mode.path);
      state.key = first.publicKey;
      return [first.path, again.path, mode.path];
    },
  },
  {
    user: `On the phone: devices.pair_computer commit {publicKey: <the guest's key>, name: "${GUEST}"}.`,
    see: `Connect answers {state: waiting, askId}. The window asks: ${PHONE} asks to pair your cloud computer "${GUEST}". No device has the key yet.`,
    run: async (ctx, state) => {
      const sent = await pairComputer(ctx, state, "pair-computer", state.key);
      if (sent.status !== 200 || sent.body?.state !== "waiting" || typeof sent.body.askId !== "string") fail("devices.pair_computer did not answer waiting with an ask id.", sent.path);
      state.askId = sent.body.askId;
      const shown = await programAskShown(ctx, state, "pair-computer");
      if (shown.ask.who !== PHONE || !shown.ask.lines[0]?.startsWith(`Pair your cloud computer “${GUEST}”. It gets full reach`)) fail("The window does not show the phone's ask to pair the cloud computer.", shown.path);
      const { rows, path } = await devices(ctx, "devices-before-approve");
      if (rows.some((each) => each.publicKey === state.key)) fail("A device was added before the owner approved.", path);
      return [sent.path, shown.path, path];
    },
  },
  {
    user: "In the window: Approve. Then on the phone: remote_change.read {askId}, twice. A second phone reads the same ask.",
    see: "The phone reads approved with result ComputerPairingV1 {deviceId, relay, route, macKey}, the same twice. The second phone gets 404. Connect lists the guest as a device at reach full, and Activity says the phone asked and you approved.",
    run: async (ctx, state) => {
      const pressed = await windowAnswer(ctx, state, "approve", "approve", state.askId);
      const read = await outcome(ctx, state, "approved-read", state.askId);
      if (read.status !== 200 || read.body?.state !== "approved" || !shaped(read.body.result)) fail("remote_change.read did not answer the ComputerPairingV1.", read.path);
      const again = await phone(ctx, state.phone.link, "approved-read-again", "remote_change.read", "query", { askId: state.askId });
      if (JSON.stringify(again.body) !== JSON.stringify(read.body)) fail("The approved result did not read the same again.", again.path);
      state.result = read.body.result;
      const other = await pairPhone(ctx, "second-phone", "Second phone");
      const stranger = await phone(ctx, other.link, "second-phone-read", "remote_change.read", "query", { askId: state.askId });
      if (stranger.status !== 404) fail("A phone that did not ask could read the ask.", stranger.path);
      const { rows, path } = await devices(ctx, "devices-after-approve");
      const row = rows.find((each) => each.publicKey === state.key);
      if (row?.deviceId !== state.result.deviceId || row.kind !== "device" || row.reach !== "full" || row.name !== GUEST || row.removedAt) fail("Connect does not list the guest as a device at reach full.", path);
      const noted = activity(ctx, "activity-approved");
      if (noted.rows.length !== 1 || !noted.rows[0].note.includes(`paired before. Asked by ${PHONE}, approved by you`)) fail("Activity does not say the phone asked and you approved.", noted.path);
      return [pressed, read.path, again.path, ...other.paths, stranger.path, path, noted.path];
    },
  },
  {
    user: `In the guest: enclavis-connect remote adopt '<the ComputerPairingV1>', keeps remote token at mode 600, runs remote run --port ${PORT}, then tools/list and the search tool for Browser's navigate.`,
    see: `remote adopt says this computer is paired. remote run says Tools: http://127.0.0.1:${PORT}/mcp and Linked to your Mac. tools/list lists the Mac's tools and search finds navigate.`,
    run: async (ctx, state) => {
      const ran = await adoptAndRun(ctx, state, state.container, "guest", state.result);
      const listed = await guest(ctx, state, "tools-list", { method: "tools/list" });
      if (listed.said.status !== 200 || !(listed.said.body?.result?.tools ?? []).some((tool) => tool.name === "invoke")) fail("tools/list did not list Connect's tools.", listed.path);
      const found = await guest(ctx, state, "search-navigate", { method: "tools/call", params: { name: "search", arguments: { text: "navigate" } } });
      state.navigate = /([A-Za-z0-9_-]+\.navigate)\b/.exec(found.text)?.[1];
      if (!state.navigate) fail("search did not find Browser's navigate tool.", found.path);
      return [...ran, listed.path, found.path];
    },
  },
  {
    user: `From the guest: invoke {path: <navigate>, input: {url: "${PAGE}/?step=full"}}. The owner presses nothing.`,
    see: "No approval waits on the Mac. The answer carries Example Domain, the member's browser has the page open, and Activity says allowed by your setting.",
    run: async (ctx, state) => {
      const evidence = await navigate(ctx, state, "full", false);
      const log = await ctx.check("activity-navigate", "enclavis-connect log --tool navigate --limit 10", [GUEST, /navigate/i]);
      const row = log.out.split("\n").find((line) => line.includes(GUEST) && /navigate/i.test(line) && line.includes("|  done"));
      if (!row?.includes("allowed by your setting") || row.includes("approved by you")) fail("Activity does not say your setting allowed the call.", log.path);
      return [...evidence, log.path];
    },
  },
  {
    user: "On the Mac: enclavis-connect devices reach <the guest's device> reads. From the guest: navigate again.",
    see: "Connect refuses: the device reaches read tools only. The member's browser opens nothing.",
    run: async (ctx, state) => {
      const set = await ctx.check("reach-reads", `enclavis-connect devices reach ${state.result.deviceId} reads --confirm`);
      const url = `${PAGE}/?step=reads`;
      const asked = await guest(ctx, state, "navigate-at-reads", { method: "tools/call", params: { name: "invoke", arguments: { path: state.navigate, input: { url } } } });
      const seen = ctx.save("member-tabs-after-reads.json", JSON.stringify(await tabs(state), null, 2));
      if (!/read tools only|DEVICE_READS_ONLY/.test(asked.text)) fail("Connect did not refuse the browser at reach reads.", asked.path);
      if ((await tabs(state)).some((each) => each.startsWith(url))) fail("The member's browser opened the page anyway.", seen);
      return [set.path, asked.path, seen];
    },
  },
  {
    user: "On the phone: devices.pair_computer with the guest's key again.",
    see: "Connect answers the same ComputerPairingV1 at once. No ask shows in the window and reach stays reads.",
    run: async (ctx, state) => {
      const sent = await pairComputer(ctx, state, "pair-same-key", state.key);
      if (sent.status !== 200 || JSON.stringify(sent.body) !== JSON.stringify(state.result)) fail("The same key did not answer the same ComputerPairingV1 at once.", sent.path);
      const waiting = await waitingAsks(ctx, state, "asks-after-same-key");
      if (waiting.asks.length !== 0) fail("The same key made an ask.", waiting.path);
      const { rows, path } = await devices(ctx, "devices-after-same-key");
      if (rows.find((each) => each.deviceId === state.result.deviceId)?.reach !== "reads") fail("The same key changed the device's reach.", path);
      return [sent.path, waiting.path, path];
    },
  },
  {
    user: "The guest's own key links to the Mac and sends devices.pair_computer. Then a team cloud paired by the phone with devices.pair_cloud sends it.",
    see: "Connect refuses both with 403: the guest at the link, the cloud with connect_local_only. No ask shows.",
    run: async (ctx, state) => {
      const held = await inGuest(ctx, state, state.container, "guest-held-key", `cat ${DATA}/paired-mac.json`);
      const ownHex = Buffer.from(JSON.parse(held.out).privateKey, "base64url").toString("hex");
      const own = await clientCalls(ctx, "guest-asks", keyFolder(ctx, "guest-link", ownHex, state.result), { publicKey: state.key, name: GUEST });
      if (own.status !== 403) fail("The guest itself was not refused.", own.path);
      const cloudDir = keyFolder(ctx, "team-cloud");
      const made = await ctx.check("cloud-key", `node '${client}' key '${cloudDir}'`, '"publicKey"');
      const paired = await phone(ctx, state.phone.link, "pair-cloud", "devices.pair_cloud", "commit", { publicKey: JSON.parse(made.out).publicKey, name: "Enclavis team cloud" });
      if (paired.status !== 200 || paired.body?.schema !== "CloudPairingV1") fail("The phone could not pair the team cloud.", paired.path);
      writeFileSync(join(cloudDir, "material.json"), JSON.stringify(paired.body));
      const cloud = await clientCalls(ctx, "cloud-asks", cloudDir, { publicKey: Buffer.from(web.newKeyPair().publicKey).toString("base64url"), name: GUEST });
      if (cloud.status !== 403 || cloud.body?.error !== "connect_local_only") fail("The team cloud was not refused with connect_local_only.", cloud.path);
      const waiting = await waitingAsks(ctx, state, "asks-after-refusals");
      if (waiting.asks.length !== 0) fail("A refused caller made an ask.", waiting.path);
      return [held.path, own.path, made.path, paired.path, cloud.path, waiting.path];
    },
  },
  {
    user: `A second cloud computer starts. A laptop in it pairs with a code as ${CODED}. Its own key goes to devices.pair_computer from the phone, and the owner presses Decline.`,
    see: "The phone reads declined with no result, and no device has the second key.",
    run: async (ctx, state) => {
      state.second = await startGuest(ctx, state, 2);
      const offered = await ctx.check("code-pair", `enclavis-connect devices pair --name '${CODED}' --confirm`, "Type this code on the other device");
      const code = offered.out.match(/other device: ([0-9A-Z ]+)/)?.[1].trim();
      const coded = await inGuest(ctx, state, state.second, "code-paired", `mkdir -p -m 700 /workspace/.coded && enclavis-connect remote pair --relay wss://${relay}/relay --code '${code}' --name '${CODED}'`, "/workspace/.coded");
      if (coded.code !== 0 || !coded.out.includes("This device is paired")) fail("The laptop did not pair with a code.", offered.path, coded.path);
      const second = await guestKey(ctx, state, state.second, "second-key");
      state.secondKey = second.publicKey;
      const sent = await pairComputer(ctx, state, "pair-second-declined", state.secondKey);
      if (sent.status !== 200 || sent.body?.state !== "waiting") fail("The second key did not become an ask.", sent.path);
      const shown = await programAskShown(ctx, state, "pair-second-declined");
      const pressed = await windowAnswer(ctx, state, "decline", "decline", sent.body.askId);
      const read = await outcome(ctx, state, "declined-read", sent.body.askId);
      if (read.status !== 200 || read.body?.state !== "declined" || "result" in read.body) fail("A declined ask did not read declined with no result.", read.path);
      const { rows, path } = await devices(ctx, "devices-after-decline");
      if (rows.some((each) => each.publicKey === state.secondKey)) fail("A declined ask added a device.", path);
      return [offered.path, coded.path, second.path, sent.path, shown.path, pressed, read.path, path];
    },
  },
  {
    user: "The phone sends the second key again and the owner approves. The second guest adopts and runs. The first guest calls again.",
    see: `The second guest lists the Mac's tools. The first guest gets 403 device_removed. Connect lists the second guest at full, the first removed, and ${CODED} still paired.`,
    run: async (ctx, state) => {
      const sent = await pairComputer(ctx, state, "pair-second", state.secondKey);
      if (sent.status !== 200 || sent.body?.state !== "waiting") fail("The second key did not become an ask.", sent.path);
      await programAskShown(ctx, state, "pair-second");
      const pressed = await windowAnswer(ctx, state, "approve-second", "approve", sent.body.askId);
      const read = await outcome(ctx, state, "second-read", sent.body.askId);
      if (read.body?.state !== "approved" || !shaped(read.body.result) || read.body.result.deviceId === state.result.deviceId) fail("The second approval did not answer a new ComputerPairingV1.", read.path);
      const second = { ...state, container: state.second };
      const ran = await adoptAndRun(ctx, second, state.second, "second-guest", read.body.result);
      const listed = await guest(ctx, second, "second-tools-list", { method: "tools/list" });
      if (listed.said.status !== 200) fail("The second guest could not list the Mac's tools.", listed.path);
      let old;
      for (let tries = 0; tries < 20; tries += 1) { old = await guest(ctx, state, `first-after-replace-${tries}`, { method: "tools/list" }); if (old.said.status === 403) break; await pause(500); }
      if (old.said.status !== 403 || old.said.body?.error?.code !== "device_removed") fail("The first guest was not refused with device_removed.", old.path);
      const { rows, path } = await devices(ctx, "devices-after-replace");
      const by = (key) => rows.find((each) => each.publicKey === key);
      if (!by(state.key)?.removedAt) fail("The first cloud computer is still paired.", path);
      if (by(state.secondKey)?.reach !== "full" || by(state.secondKey).removedAt) fail("The second cloud computer is not live at full.", path);
      const coded = rows.find((each) => each.name === CODED);
      if (!coded || coded.removedAt) fail(`${CODED} is not paired any more.`, path);
      return [sent.path, pressed, read.path, ...ran, listed.path, old.path, path];
    },
  },
];
