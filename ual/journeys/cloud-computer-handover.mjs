// Sign-ins on the cloud computer: the owner's Mac has Claude Code, Codex and OpenCode on in Connect, each
// signed in with a stand-in sign-in file that holds its own marker. A cloud computer, a Debian bookworm
// container here with Connect for Linux, the real Codex for Linux and stand-ins for claude and opencode,
// pairs on one Approve and runs remote run. It writes each sign-in under its own HOME, follows the Mac's
// changes with no restart, removes a sign-in the owner turns off and keeps one its own harness renewed.
// A phone that asks is refused, and once the owner removes the computer its pull is refused and no file
// changes. No marker shows in the Mac's data folder or its log. No real sign-in or keychain is read.
// Needs Docker and UAL_LINUX_TARBALL: the Linux x64 tarball of this commit.
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { claudeStub } from "../lib/claude-stub.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { pause, relay } from "../lib/phone.mjs";
import { fail } from "../lib/scratch.mjs";
import { attach, connectModelAndNotes } from "../lib/setup.mjs";
import { programAskShown, takeSeat } from "../lib/window-seat.mjs";
import { adoptAndRun, guestKey, inGuest, outcome, pairComputer, pairPhone, shaped, startGuest, windowAnswer } from "./cloud-computer-pair.mjs";
import { docker, dockerEnv, GUEST, run } from "./mac-reach-guest.mjs";

export const title = "Sign-ins on the cloud computer";
export const needs = [];

// The real Codex for Linux x64 (rust-v0.172.0, codex-x86_64-unknown-linux-musl), so the guest's own Codex reads the sign-in.
const GUEST_CODEX = join(homedir(), ".cache/enclavis-work/handover/guest-clis/codex");
const FILES = { "claude-code": ".claude/.credentials.json", codex: ".codex/auth.json", opencode: ".local/share/opencode/auth.json" };
const LOG = "/workspace/remote-run.log";
const marker = (name) => `UALMARK-${name}-${randomBytes(6).toString("hex")}`;
const jwt = (claims) => ["{\"alg\":\"none\"}", JSON.stringify(claims)].map((part) => Buffer.from(part).toString("base64url")).concat("sig").join(".");
const far = Math.floor(Date.now() / 1000) + 30 * 86_400;
/* Stand-in sign-ins in each harness's own shape. None of them signs anything in. */
const signIn = {
  codex: (mark) => JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: { id_token: jwt({ email: "member@example.com", exp: far, "https://api.openai.com/auth": { chatgpt_plan_type: "pro", chatgpt_account_id: "acct-ual" } }), access_token: jwt({ exp: far }), refresh_token: mark, account_id: "acct-ual" }, last_refresh: new Date().toISOString() }, null, 2),
  "claude-code": (mark) => JSON.stringify({ claudeAiOauth: { accessToken: `sk-ant-oat01-${mark}`, refreshToken: "sk-ant-ort01-ual", expiresAt: far * 1000, scopes: ["user:inference"], subscriptionType: "max" } }),
  opencode: (mark) => JSON.stringify({ anthropic: { type: "oauth", refresh: mark, access: "ual-access", expires: far * 1000 } }, null, 2),
};
const putMac = (ctx, state, agentId, name) => {
  state.marks[name] = marker(name);
  const path = join(ctx.home, FILES[agentId]);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, signIn[agentId](state.marks[name]), { mode: 0o600 });
};

/** Each handed-over file in the guest: its mode, its folder's mode, and which marker it holds. */
const guestFiles = async (ctx, state, name) => {
  const line = Object.values(FILES).map((file) => `f="$HOME/${file}"; if [ -f "$f" ]; then echo "${file} $(stat -c %a "$f") $(stat -c %a "$(dirname "$f")") $(grep -o 'UALMARK-[a-z0-9-]*' "$f" | head -1)"; else echo "${file} missing"; fi`).join("\n");
  const said = await inGuest(ctx, state, state.container, name, line);
  const files = Object.fromEntries(said.out.trim().split("\n").map((row) => row.split(" ")).map(([file, mode, folder, mark]) => [file, mode === "missing" ? undefined : { mode, folder, mark }]));
  return { files, path: said.path };
};
const remoteLog = async () => (await run(docker, ["exec", state0.container, "cat", LOG], dockerEnv)).out;
let state0;
/** Waits until remote run's own log says it, with no restart. */
const until = async (ctx, name, want, seconds = 45) => {
  let said = "";
  for (const deadline = Date.now() + seconds * 1000; Date.now() < deadline; await pause(1000)) { said = await remoteLog(); if (want(said)) break; }
  const path = ctx.save(`${name}-remote-run.txt`, said);
  if (!want(said)) fail(`remote run never said it within ${seconds} seconds.`, path);
  return path;
};
const handovers = (ctx) => {
  const database = new DatabaseSync(join(ctx.data, "connect.sqlite"), { readOnly: true });
  try { return database.prepare("SELECT note FROM trust_changes WHERE key = 'sign_in_handover' ORDER BY seq").all().map((row) => row.note); } finally { database.close(); }
};
/** Every file in the Mac's data folder and Connect's log, searched for each marker as bytes. */
const markerHits = (ctx, marks) => {
  const files = [];
  const walk = (folder) => { for (const entry of readdirSync(folder, { withFileTypes: true })) { const path = join(folder, entry.name); if (entry.isDirectory()) walk(path); else if (entry.isFile()) files.push(path); } };
  walk(ctx.data);
  for (const name of readdirSync(ctx.dir)) if (name.endsWith(".log")) files.push(join(ctx.dir, name));
  const found = (path) => { const bytes = readFileSync(path); return marks.filter((mark) => bytes.includes(mark)); };
  const hits = files.flatMap((path) => found(path).map((mark) => `${mark} in ${path.slice(ctx.dir.length + 1)}`));
  // The positive control: the same search finds the marker in the Mac's own OpenCode sign-in file.
  const control = found(join(ctx.home, FILES.opencode));
  const path = ctx.save("marker-grep.txt", `Searched ${files.length} files (${files.reduce((sum, each) => sum + statSync(each).size, 0)} bytes) under data/ and *.log for ${marks.length} markers.\n${hits.length === 0 ? "No marker found." : hits.join("\n")}\nControl: home/${FILES.opencode} holds ${control.join(", ") || "no marker"}.\n`);
  if (control.length === 0) fail("The marker search did not find the marker in the Mac's own sign-in file.", path);
  return { hits, path };
};

export const steps = [
  {
    setup: "The Mac's Connect has the loopback model and Team notes, with Codex and OpenCode attached. Claude Code was attached the same way (a stand-in claude, as Claude Code itself does not run here). Each harness holds a stand-in sign-in file with its own marker. Connect restarts with its window beside it, points at the relay and turns the phone remote on.",
    run: async (ctx, state) => {
      state0 = state;
      state.marks = {};
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      const paths = [...await connectModelAndNotes(ctx, state.fixtures), ...await attach(ctx, "codex"), ...await attach(ctx, "opencode")];
      await ctx.stopConnect({ graceful: true });
      claudeStub(ctx.bin);
      const settings = join(ctx.home, ".claude/settings.json");
      mkdirSync(dirname(settings), { recursive: true });
      writeFileSync(settings, "{}\n");
      const db = new DatabaseSync(join(ctx.data, "connect.sqlite"));
      try {
        const codex = db.prepare("SELECT * FROM attachments WHERE agent_id = 'codex' AND lifecycle_state = 'attached'").get();
        const row = { ...codex, attachment_id: "ual-claude-handover", agent_id: "claude-code", binary_path: join(ctx.bin, "claude"), binary_version: "2.1.0", config_path: settings, plan_id: "ual-claude-handover" };
        db.prepare(`INSERT INTO attachments (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));
      } finally { db.close(); }
      putMac(ctx, state, "codex", "codex-1");
      putMac(ctx, state, "claude-code", "claude-1");
      putMac(ctx, state, "opencode", "opencode-1");
      const standIn = join(ctx.dir, "window-stand-in");
      writeFileSync(standIn, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      ctx.env.ENCLAVIS_CONNECT_WINDOW_PATH = standIn;
      const started = await ctx.start();
      state.seat = await takeSeat(ctx);
      ctx.onStop(() => state.seat.release?.());
      if (state.seat.status !== 200) fail("The window did not get its seat.", ctx.save("seat.txt", `${state.seat.status}\n${state.seat.text ?? ""}`));
      const relayed = await ctx.check("relay", `enclavis-connect devices relay wss://${relay}/relay`);
      for (let tries = 0; tries < 60 && JSON.parse((await ctx.type("enclavis-connect devices list")).out || "{}").listening !== true; tries += 1) await pause(500);
      const on = await ctx.check("phone-on", "enclavis-connect devices phone on --confirm");
      state.phone = await pairPhone(ctx, "phone", "Member phone");
      return [...paths, started, relayed.path, on.path, ...state.phone.paths];
    },
  },
  {
    setup: "The cloud computer starts: Debian bookworm x86_64 with Connect for Linux, the real Codex for Linux, and stand-ins for claude and opencode on its PATH. It makes its key, the phone asks to pair it and the owner approves in the window.",
    run: async (ctx, state) => {
      state.container = await startGuest(ctx, state, 1);
      const copied = await run(docker, ["cp", GUEST_CODEX, `${state.container}:/usr/local/bin/codex`], dockerEnv);
      const tools = await inGuest(ctx, state, state.container, "guest-clis", "printf '#!/bin/sh\\nexit 0\\n' > /usr/local/bin/claude && cp /usr/local/bin/claude /usr/local/bin/opencode && chmod 755 /usr/local/bin/claude /usr/local/bin/opencode /usr/local/bin/codex && codex --version && echo HOME=$HOME");
      if (copied.code !== 0 || tools.code !== 0 || !tools.out.includes("codex-cli")) fail("The guest's harness programs did not install.", ctx.save("guest-codex-copy.txt", copied.out + copied.err), tools.path);
      const key = await guestKey(ctx, state, state.container, "guest-key");
      const sent = await pairComputer(ctx, state, "pair-computer", key.publicKey);
      if (sent.status !== 200 || sent.body?.state !== "waiting") fail("devices.pair_computer did not answer waiting.", sent.path);
      const shown = await programAskShown(ctx, state, "pair-computer");
      const pressed = await windowAnswer(ctx, state, "approve", "approve", sent.body.askId);
      const read = await outcome(ctx, state, "approved-read", sent.body.askId);
      if (read.body?.state !== "approved" || !shaped(read.body.result)) fail("The phone did not read a ComputerPairingV1.", read.path);
      state.result = read.body.result;
      return [tools.path, key.path, sent.path, shown.path, pressed, read.path];
    },
  },
  {
    user: "In the guest: enclavis-connect remote adopt '<the ComputerPairingV1>', then remote run --port 8751. The owner presses nothing more.",
    see: "remote run says it wrote your sign-ins for Claude Code, Codex and OpenCode from your Mac, and that those harnesses are on. Each file is under the guest's HOME with the Mac's marker, at mode 600 in a folder at mode 700.",
    run: async (ctx, state) => {
      const ran = await adoptAndRun(ctx, state, state.container, "guest", state.result);
      const said = await until(ctx, "first-pull", (text) => text.includes("Wrote your sign-ins for Claude Code, Codex and OpenCode from your Mac."));
      const { files, path } = await guestFiles(ctx, state, "guest-files-first");
      for (const [agentId, file] of Object.entries(FILES)) {
        const name = `${agentId === "claude-code" ? "claude" : agentId}-1`;
        if (files[file]?.mark !== state.marks[name] || files[file].mode !== "600" || files[file].folder !== "700") fail(`${file} did not land with the Mac's marker at 600 in a 700 folder.`, path, said);
      }
      return [...ran, said, path];
    },
  },
  {
    user: "In the guest: reads remote run's log and handover.json, and runs codex login status.",
    see: "The guest has Claude Code, Codex and OpenCode on. handover.json lists them and holds no sign-in. The guest's own Codex says it is logged in.",
    run: async (ctx, state) => {
      const said = await until(ctx, "harnesses-on", (text) => text.includes("Harnesses on from your Mac: Claude Code, Codex and OpenCode."));
      const held = await inGuest(ctx, state, state.container, "guest-handover-json", "cat /workspace/.enclavis-connect-mac/handover.json; stat -c '%a' /workspace/.enclavis-connect-mac/handover.json");
      const on = JSON.parse(held.out.split("\n")[0]).on;
      if (on.join() !== "claude-code,codex,opencode" || held.out.includes("UALMARK") || !held.out.includes("\n600")) fail("handover.json does not list the three harnesses on, at mode 600, with no sign-in.", held.path);
      const status = await inGuest(ctx, state, state.container, "guest-codex-login-status", "codex login status 2>&1");
      if (status.code !== 0 || !/Logged in/i.test(status.out)) fail("The guest's Codex does not see a sign-in.", status.path);
      return [said, held.path, status.path];
    },
  },
  {
    user: "On the Mac: enclavis-connect log. Then the Mac's whole data folder and Connect's log are searched for each marker.",
    see: "Activity shows: Sent your sign-ins for Claude Code, Codex and OpenCode to Cloud computer, with no marker. No marker is in any file of the data folder or the log.",
    run: async (ctx, state) => {
      const log = await ctx.check("activity", "enclavis-connect log --limit 20", "Sent your sign-ins for Claude Code, Codex and OpenCode to Cloud computer");
      if (log.out.includes("UALMARK")) fail("Activity shows a marker.", log.path);
      const grep = markerHits(ctx, Object.values(state.marks));
      if (grep.hits.length > 0) fail("A marker is in the Mac's data folder or log.", grep.path);
      return [log.path, grep.path];
    },
  },
  {
    user: "On the Mac, Codex renews its sign-in: its auth.json gets a new marker. The guest is left running.",
    see: "With no restart, remote run writes the new Codex sign-in, and the guest's auth.json holds the new marker.",
    run: async (ctx, state) => {
      putMac(ctx, state, "codex", "codex-2");
      const said = await until(ctx, "codex-renewed", (text) => text.split("Wrote your sign-ins for Codex from your Mac.").length > 1);
      const { files, path } = await guestFiles(ctx, state, "guest-files-codex-2");
      if (files[FILES.codex]?.mark !== state.marks["codex-2"]) fail("The guest did not get the new Codex sign-in.", path, said);
      return [said, path];
    },
  },
  {
    user: "On the Mac: turns Codex off (agents.attach detach codex).",
    see: "remote run removes the Codex sign-in on its next pull. The guest's auth.json is gone, and the other two stay.",
    run: async (ctx, state) => {
      const off = await ctx.change("detach-codex", "agents.attach", { kind: "detach", agentId: "codex" }, { timeoutMs: 120_000 });
      if (off.result.status !== "detached") fail("Codex did not turn off.", off.paths);
      const said = await until(ctx, "codex-off", (text) => text.includes("Removed the Codex sign-in, as your Mac no longer hands it over."));
      const { files, path } = await guestFiles(ctx, state, "guest-files-codex-off");
      if (files[FILES.codex] !== undefined || files[FILES["claude-code"]]?.mark !== state.marks["claude-1"] || files[FILES.opencode]?.mark !== state.marks["opencode-1"]) fail("The Codex file is not the only one removed.", path, said);
      return [...off.paths, said, path];
    },
  },
  {
    user: "In the guest, Claude Code renews its own sign-in: its .credentials.json changes in place. Then on the Mac, Claude Code's sign-in changes too.",
    see: "remote run says it kept the Claude Code sign-in on this computer, as it changed here. The guest's file still holds the guest's own marker, not the Mac's.",
    run: async (ctx, state) => {
      state.marks["claude-guest"] = marker("claude-guest");
      const renewed = await inGuest(ctx, state, state.container, "guest-claude-renews", `f="$HOME/${FILES["claude-code"]}"; sed -i 's/UALMARK-[a-z0-9-]*/${state.marks["claude-guest"]}/' "$f" && grep -c ${state.marks["claude-guest"]} "$f"`);
      if (renewed.code !== 0) fail("The guest's Claude Code file did not change.", renewed.path);
      putMac(ctx, state, "claude-code", "claude-2");
      const said = await until(ctx, "claude-kept", (text) => text.includes("Kept the Claude Code sign-in on this computer, as it changed here after your Mac handed it over."));
      const { files, path } = await guestFiles(ctx, state, "guest-files-claude-kept");
      if (files[FILES["claude-code"]]?.mark !== state.marks["claude-guest"]) fail("The Mac's Claude Code sign-in replaced the one the guest renewed.", path, said);
      return [renewed.path, said, path];
    },
  },
  {
    user: "Control: the paired phone sends POST /device/handover over its own sealed link.",
    see: "Connect refuses it with 403 handover_refused, and Activity gains no handover row.",
    run: async (ctx, state) => {
      const before = handovers(ctx).length;
      const answer = await state.phone.link.request("POST", "/device/handover");
      const body = new TextDecoder().decode(answer.body);
      const path = ctx.save("phone-handover.json", JSON.stringify({ status: answer.status, body: JSON.parse(body) }, null, 2));
      if (answer.status !== 403 || !body.includes("handover_refused") || body.includes("UALMARK")) fail("The phone was not refused.", path);
      if (handovers(ctx).length !== before) fail("The phone's ask added a handover row.", path);
      return [path];
    },
  },
  {
    user: "Control: on the Mac, enclavis-connect devices remove <the cloud computer>. Then the Mac's OpenCode sign-in changes, and in the guest: enclavis-connect remote handover.",
    see: "remote run says the device was removed. remote handover is refused, every guest file stays as it was, and Activity gains no handover row.",
    run: async (ctx, state) => {
      const before = await guestFiles(ctx, state, "guest-files-before-remove");
      const rows = handovers(ctx).length;
      const removed = await ctx.check("remove-computer", `enclavis-connect devices remove ${state.result.deviceId}`);
      const said = await until(ctx, "removed", (text) => text.includes("This device was removed from Connect on your Mac."));
      putMac(ctx, state, "opencode", "opencode-2");
      const pulled = await inGuest(ctx, state, state.container, "guest-pull-after-remove", "enclavis-connect remote handover");
      if (pulled.code === 0 || !pulled.out.includes("Your Mac did not hand over sign-ins.")) fail("The removed computer's pull was not refused.", pulled.path);
      await pause(12_000);
      const after = await guestFiles(ctx, state, "guest-files-after-remove");
      if (JSON.stringify(after.files) !== JSON.stringify(before.files)) fail("A guest file changed after the computer was removed.", before.path, after.path);
      if (handovers(ctx).length !== rows) fail("A removed computer's pull added a handover row.", ctx.save("handover-rows.json", JSON.stringify(handovers(ctx), null, 2)));
      const grep = markerHits(ctx, Object.values(state.marks));
      if (grep.hits.length > 0) fail("A marker is in the Mac's data folder or log.", grep.path);
      return [removed.path, said, pulled.path, before.path, after.path, ctx.save("handover-rows.json", JSON.stringify(handovers(ctx), null, 2)), grep.path];
    },
  },
];
