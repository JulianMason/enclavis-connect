// Everything on the cloud computer: the owner's Mac has Claude Code, Codex and OpenCode on in Connect, each
// signed in with a stand-in sign-in file that holds its own marker, a Toolkit rule that asks first for one
// service, two data connections whose keys are markers, and two memory items with markers. A cloud computer,
// a Debian bookworm container here with HOME=/workspace, Connect for Linux running as its own service, stand-ins
// for claude and opencode and no codex yet, pairs on one Approve and runs remote run. It takes the sign-ins,
// the Toolkits, the connections with their keys in its own store and the memory. Once the real Codex for Linux
// lands in /workspace/.local/bin, Codex turns on with no restart and its agent reads the Mac's memory. The
// guest follows each change on the Mac, drops a connection the Mac removed, and keeps a sign-in it renewed.
// A phone that asks is refused. Once the owner removes the computer it deletes all it was handed, except what
// it renewed itself, turns Codex off, and its pull is refused. No sign-in or key marker is in the Mac's data
// folder or logs, and no marker is in the guest's logs. The Mac runs no real harness and reads no keychain.
// Needs Docker and UAL_LINUX_TARBALL: the Linux x64 tarball of this commit.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { startFixtures } from "../lib/fixtures.mjs";
import { pause, relay } from "../lib/phone.mjs";
import { fail } from "../lib/scratch.mjs";
import { programAskShown, takeSeat } from "../lib/window-seat.mjs";
import { adoptAndRun, guestKey, inGuest, outcome, pairComputer, pairPhone, shaped, startGuest, windowAnswer } from "./cloud-computer-pair.mjs";
import { docker, dockerEnv, run } from "./mac-reach-guest.mjs";

export const title = "Everything on the cloud computer";
export const needs = [];

// The real Codex for Linux x64 (rust-v0.172.0, codex-x86_64-unknown-linux-musl), so the guest's own Codex reads the sign-in.
const GUEST_CODEX = join(homedir(), ".cache/enclavis-work/handover/guest-clis/codex");
const FILES = { "claude-code": ".claude/.credentials.json", codex: ".codex/auth.json", opencode: ".local/share/opencode/auth.json" };
const LOG = "/workspace/remote-run.log";
/* The guest's own Connect, apart from remote run's folder, and the environment the cloud computer gives every process. */
const OWN = "/workspace/.enclavis-connect";
const GUEST_ENV = { HOME: "/workspace", PATH: "/workspace/.local/bin:/workspace/.opencode/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", ENCLAVIS_CONNECT_SOCKET: `${OWN}/connectd.sock` };
const sha = (text) => createHash("sha256").update(text).digest("hex");
const marker = (name) => `UALMARK-${name}-${randomBytes(6).toString("hex")}`;
const memoryText = (mark) => `The team's release word is ${mark}.`;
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
const secretMarks = (state) => Object.entries(state.marks).filter(([name]) => !name.startsWith("memory")).map(([, mark]) => mark);
const memoryMarks = (state) => [state.marks["memory-a"], state.marks["memory-b"]];

/* Helpers the guest runs with Connect's own Node: a loopback forward to the Mac's stand-in services, and a store check that prints no secret. */
const FORWARD = `import { connect, createServer } from "node:net";
const port = Number(process.argv[2]);
createServer((socket) => { const up = connect(port, "host.docker.internal"); socket.pipe(up).pipe(socket); up.on("error", () => socket.destroy()); socket.on("error", () => up.destroy()); }).listen(port, "127.0.0.1");
`;
const STORE = `import { createDecipheriv, createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
const [folder, ...wanted] = process.argv.slice(2);
const sealed = join(folder, "credentials.sealed");
const entries = existsSync(sealed) ? JSON.parse(readFileSync(sealed, "utf8")) : {};
const key = existsSync(join(folder, "credential-key")) ? readFileSync(join(folder, "credential-key")) : undefined;
const open = (account, value) => { try { const bytes = Buffer.from(value, "base64"); const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12)).setAAD(Buffer.from(account)); decipher.setAuthTag(bytes.subarray(12, 28)); return createHash("sha256").update(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8")).digest("hex"); } catch { return ""; } };
const held = new Set(Object.entries(entries).map(([account, value]) => open(account, value)));
console.log(JSON.stringify({ entries: Object.keys(entries).length, holds: wanted.map((digest) => held.has(digest)) }));
`;

/* Toolkits and which harnesses are on, read from a Connect's own store: no command line query lists them. */
const VIEW = `import { DatabaseSync } from "node:sqlite";
const database = new DatabaseSync(process.argv[2], { readOnly: true });
const kits = database.prepare("SELECT toolkit_id, generation, slug, label, default_action, capabilities_json, rules_json FROM toolkit_generations WHERE lifecycle_state = 'active' AND (toolkit_id, generation) IN (SELECT toolkit_id, MAX(generation) FROM toolkit_generations GROUP BY toolkit_id) ORDER BY slug").all()
  .map((row) => ({ toolkitId: row.toolkit_id, generation: row.generation, slug: row.slug, label: row.label, defaultAction: row.default_action, capabilities: JSON.parse(row.capabilities_json), rules: JSON.parse(row.rules_json) }));
const attached = database.prepare("SELECT DISTINCT agent_id FROM attachments WHERE lifecycle_state = 'attached' ORDER BY agent_id").all().map((row) => row.agent_id);
console.log(JSON.stringify({ kits, attached }));
`;

let box;
const remoteLog = async () => (await run(docker, ["exec", box, "cat", LOG], dockerEnv)).out;
/** Waits until remote run's own log says it, with no restart. */
const until = async (ctx, name, want, seconds = 60) => {
  let said = "";
  for (const deadline = Date.now() + seconds * 1000; Date.now() < deadline; await pause(1000)) { said = await remoteLog(); if (want(said)) break; }
  const path = ctx.save(`${name}-remote-run.txt`, said);
  if (!want(said)) fail(`remote run never said it within ${seconds} seconds.`, path);
  return path;
};
const parsed = (said, what) => { try { return JSON.parse(said.out); } catch { return fail(`${what} did not answer.`, said.path); } };
const macQuery = async (ctx, name, action, input = {}) => { const said = await ctx.check(name, `enclavis-connect control ${action} query '${JSON.stringify(input)}'`); return { body: parsed(said, `The Mac's ${action}`), path: said.path }; };
const guestQuery = async (ctx, state, name, action, input = {}) => { const said = await inGuest(ctx, state, box, name, `enclavis-connect control ${action} query '${JSON.stringify(input)}'`, OWN); return { body: parsed(said, `The guest's ${action}`), path: said.path }; };
const kitsOf = (store) => store.kits.map(({ slug, label, defaultAction, capabilities, rules }) => ({ slug, label, defaultAction, capabilities, rules })).sort((a, b) => a.slug.localeCompare(b.slug));
const connectionsOf = (snapshot) => [...snapshot.models, ...snapshot.toolSources].map((each) => `${each.connectionId} ${each.label}`).sort();
/** The Mac's Toolkits and harnesses on, as its store holds them. */
const macStore = (ctx, name) => {
  const out = execFileSync(process.execPath, [join(ctx.dir, "guest", "view.mjs"), join(ctx.data, "connect.sqlite")], { encoding: "utf8" });
  return { body: JSON.parse(out), path: ctx.save(`${name}.json`, out) };
};
const guestStore = async (ctx, state, name) => {
  const said = await inGuest(ctx, state, box, name, `${state.install}/connectd node-package /guest/view.mjs ${OWN}/connect.sqlite`);
  return { body: parsed(said, "The guest's store read"), path: said.path };
};
const memoryOf = (read) => read.items.map((item) => item.text).sort();
/** Which of the marks the guest's own credential store holds, by digest, and how many entries it has. */
const store = async (ctx, state, name, marks) => {
  const said = await inGuest(ctx, state, box, name, `${state.install}/connectd node-package /guest/store.mjs ${OWN} ${marks.map(sha).join(" ")}`);
  return { ...parsed(said, "The guest's store check"), path: said.path };
};
/** The guest's own view: its Toolkits, connections, memory and harnesses, read through its own Connect. */
const guestView = async (ctx, state, name) => {
  const kits = await guestStore(ctx, state, `${name}-toolkits`);
  const connections = await guestQuery(ctx, state, `${name}-connections`, "connections.snapshot");
  const memory = await guestQuery(ctx, state, `${name}-memory`, "memory.read");
  return { kits: kitsOf(kits.body), connections: connectionsOf(connections.body), memory: memoryOf(memory.body), paths: [kits.path, connections.path, memory.path] };
};
const macView = async (ctx, name) => {
  const kits = macStore(ctx, `${name}-toolkits`);
  const connections = await macQuery(ctx, `${name}-connections`, "connections.snapshot");
  const memory = await macQuery(ctx, `${name}-memory`, "memory.read");
  return { kits: kitsOf(kits.body), connections: connectionsOf(connections.body), memory: memoryOf(memory.body), items: memory.body.items, raw: kits.body, paths: [kits.path, connections.path, memory.path] };
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** Reads the guest again until it matches the Mac, with no restart. */
const follows = async (ctx, state, name, mac, seconds = 120) => {
  let view;
  for (const deadline = Date.now() + seconds * 1000; Date.now() < deadline; await pause(3000)) {
    view = await guestView(ctx, state, name);
    if (same(view.kits, mac.kits) && same(view.connections, mac.connections) && same(view.memory, mac.memory)) break;
  }
  const path = ctx.save(`${name}-compare.json`, JSON.stringify({ mac: { kits: mac.kits, connections: mac.connections, memory: mac.memory }, guest: view }, null, 2));
  if (!same(view.kits, mac.kits) || !same(view.connections, mac.connections) || !same(view.memory, mac.memory)) fail(`The guest did not match the Mac within ${seconds} seconds.`, path);
  return [...view.paths, path];
};
/** Each handed-over file in the guest: its mode, its folder's mode, and which marker it holds. */
const guestFiles = async (ctx, state, name) => {
  const line = Object.values(FILES).map((file) => `f="$HOME/${file}"; if [ -f "$f" ]; then echo "${file} $(stat -c %a "$f") $(stat -c %a "$(dirname "$f")") $(grep -o 'UALMARK-[a-z0-9-]*' "$f" | head -1)"; else echo "${file} missing"; fi`).join("\n");
  const said = await inGuest(ctx, state, box, name, line);
  const files = Object.fromEntries(said.out.trim().split("\n").map((row) => row.split(" ")).map(([file, mode, folder, mark]) => [file, mode === "missing" ? undefined : { mode, folder, mark }]));
  return { files, path: said.path };
};
const handovers = (ctx) => {
  const database = new DatabaseSync(join(ctx.data, "connect.sqlite"), { readOnly: true });
  try { return database.prepare("SELECT note FROM trust_changes WHERE key = 'sign_in_handover' ORDER BY seq").all().map((row) => row.note); } finally { database.close(); }
};
/** The secret markers in every file of the Mac's data folder and Connect's logs, and the memory markers in the logs. */
const macMarkers = (ctx, state, name) => {
  const files = [];
  const walk = (folder) => { for (const entry of readdirSync(folder, { withFileTypes: true })) { const path = join(folder, entry.name); if (entry.isDirectory()) walk(path); else if (entry.isFile()) files.push(path); } };
  walk(ctx.data);
  const logs = readdirSync(ctx.dir).filter((each) => each.endsWith(".log")).map((each) => join(ctx.dir, each));
  const found = (path, marks) => { const bytes = readFileSync(path); return marks.filter((mark) => bytes.includes(mark)); };
  const hits = [...files, ...logs].flatMap((path) => found(path, secretMarks(state)).map((mark) => `${mark} in ${path.slice(ctx.dir.length + 1)}`))
    .concat(logs.flatMap((path) => found(path, memoryMarks(state)).map((mark) => `${mark} in ${path.slice(ctx.dir.length + 1)}`)));
  // The positive control: the same search finds the marker in the Mac's own OpenCode sign-in file.
  const control = found(join(ctx.home, FILES.opencode), secretMarks(state));
  const path = ctx.save(`${name}.txt`, `Searched ${files.length} files under data/ (${files.reduce((sum, each) => sum + statSync(each).size, 0)} bytes) for ${secretMarks(state).length} sign-in and key markers, and ${logs.length} logs for those and ${memoryMarks(state).length} memory markers.\n${hits.length === 0 ? "No marker found." : hits.join("\n")}\nControl: home/${FILES.opencode} holds ${control.join(", ") || "no marker"}.\n`);
  if (control.length === 0) fail("The marker search did not find the marker in the Mac's own sign-in file.", path);
  if (hits.length > 0) fail("A marker is in the Mac's data folder or logs.", path);
  return path;
};
/** Every marker in the guest's logs: remote run's, its own Connect's and the forward's, with a sign-in file of its own as the control. */
const guestMarkers = async (ctx, state, name, control = FILES.opencode) => {
  const marks = [...secretMarks(state), ...memoryMarks(state)];
  const logs = `${LOG} /workspace/forward.log $(find ${OWN} /workspace/.enclavis-connect-mac -maxdepth 1 -name '*.log')`;
  const said = await inGuest(ctx, state, box, name, `echo "logs: $(ls ${logs} | tr '\\n' ' ')"; for m in ${marks.join(" ")}; do grep -l -F "$m" ${logs} 2>/dev/null | sed "s|^|$m in |"; done; echo "control: $(grep -o -F -e ${marks.join(" -e ")} "$HOME/${control}" | head -1)"`);
  const hits = said.out.split("\n").filter((row) => row.includes(" in /"));
  if (!/control: UALMARK-/.test(said.out)) fail(`The guest's marker search did not find the marker in its own ${control}.`, said.path);
  if (hits.length > 0) fail("A marker is in the guest's logs.", said.path);
  return said.path;
};

export const beforeStart = (ctx) => {
  // No real harness runs on the Mac: the scratch PATH keeps only the stand-ins this journey writes.
  for (const name of ["claude", "codex", "opencode", "pi"]) rmSync(join(ctx.bin, name), { force: true });
};

export const steps = [
  {
    setup: "The Mac's Connect has the loopback model, Team notes and Team tracker, each tool service with a key that is a marker. Its default Toolkit asks first for Team tracker. Connect stops, and its memory gains two items with markers. Claude Code, Codex and OpenCode are on (stand-in programs, as no real harness runs on this Mac), each with a stand-in sign-in file that holds its own marker. Connect restarts with its window beside it, points at the relay and turns the phone remote on.",
    run: async (ctx, state) => {
      state.marks = {};
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      const paths = [];
      const add = async (name, input) => {
        const added = await ctx.change(name, "connections.add", input);
        if (added.result.status !== "applied") fail(`${input.label} was not added.`, added.paths);
        paths.push(...added.paths);
      };
      const origin = state.fixtures.origin;
      state.marks.notes = marker("notes-key");
      state.marks.tracker = marker("tracker-key");
      await add("add-model", { kind: "add_model", provider: "openai-compatible", endpoint: `${origin}/v1`, label: "UAL model", credential: { kind: "none" } });
      await add("add-notes", { kind: "add_tool_source", protocol: "openapi", source: `${origin}/openapi.json`, label: "Team notes", credential: { kind: "api_key", value: state.marks.notes } });
      await add("add-tracker", { kind: "add_tool_source", protocol: "openapi", source: `${origin}/tracker.json`, label: "Team tracker", credential: { kind: "api_key", value: state.marks.tracker } });
      const connections = await macQuery(ctx, "mac-connections-added", "connections.snapshot");
      state.tracker = connections.body.toolSources.find((each) => each.label === "Team tracker")?.connectionId;
      mkdirSync(join(ctx.dir, "guest"), { recursive: true, mode: 0o700 });
      writeFileSync(join(ctx.dir, "guest", "view.mjs"), VIEW);
      const kits = macStore(ctx, "mac-toolkits-before");
      const kit = kits.body.kits.find((each) => each.slug === "default");
      if (state.tracker === undefined || kit === undefined) fail("The Mac has no Team tracker or no default Toolkit.", connections.path, kits.path);
      const rule = { ruleId: "ual-tracker", position: kit.rules.length, selector: { schema: "ToolkitSelectorV1", connectionId: state.tracker }, action: "require_approval" };
      const ruled = await ctx.change("toolkit-ask-tracker", "toolkits.configure", { kind: "update", toolkitId: kit.toolkitId, generation: kit.generation, slug: kit.slug, label: kit.label, defaultAction: kit.defaultAction, capabilities: kit.capabilities, rules: [...kit.rules, rule] });
      if (ruled.result.status !== "applied") fail("The Toolkit rule was not applied.", ruled.paths);
      await ctx.stopConnect({ graceful: true });
      const versions = { claude: "2.1.0 (Claude Code)", codex: "codex-cli 0.172.0", opencode: "1.0.0" };
      for (const [cli, version] of Object.entries(versions)) writeFileSync(join(ctx.bin, cli), `#!/bin/sh\n[ "$1" = --version ] && echo "${version}"\nexit 0\n`, { mode: 0o755 });
      const now = new Date().toISOString();
      const zero = "0".repeat(64);
      state.marks["memory-a"] = marker("memory-a");
      state.marks["memory-b"] = marker("memory-b");
      const db = new DatabaseSync(join(ctx.data, "connect.sqlite"));
      try {
        for (const [agentId, cli, config] of [["claude-code", "claude", ".claude/settings.json"], ["codex", "codex", ".codex/config.toml"], ["opencode", "opencode", ".config/opencode/opencode.json"]]) {
          mkdirSync(dirname(join(ctx.home, config)), { recursive: true, mode: 0o700 });
          writeFileSync(join(ctx.home, config), "", { flag: "a" });
          const row = { attachment_id: `ual-${agentId}-handover`, agent_id: agentId, generation: 1, lifecycle_state: "attached", binary_path: join(ctx.bin, cli), binary_version: versions[cli].match(/\d+\.\d+\.\d+/)[0],config_path: join(ctx.home, config), source_digest: zero, managed_digest: zero, restore_digest: zero, model_canary: "pass", tool_canary: "pass", plan_id: `ual-${agentId}-handover`, plan_digest: zero, created_at: now, updated_at: now, toolkit_id: kit.toolkitId };
          db.prepare(`INSERT INTO attachments (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));
        }
        for (const name of ["memory-a", "memory-b"]) {
          const text = memoryText(state.marks[name]);
          db.prepare("INSERT INTO memory_items (text, priority, project, happened_at, learned_at, agent_ids_json, sources_json, origin, state, text_hash, topic) VALUES (?, 'high', NULL, ?, ?, '[\"codex\"]', '[]', 'observer', 'active', ?, 'Release')").run(text, now, now, sha(text));
        }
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
      return [...paths, connections.path, kits.path, ...ruled.paths, started, relayed.path, on.path, ...state.phone.paths];
    },
  },
  {
    setup: "The cloud computer starts: Debian bookworm x86_64, HOME=/workspace, with /workspace/.local/bin and /workspace/.opencode/bin on its PATH. It has Connect for Linux running as its own service in /workspace/.enclavis-connect, stand-ins for claude and opencode, and no codex. A loopback forward reaches the Mac's stand-in model and services. It makes its key, the phone asks to pair it and the owner approves in the window.",
    run: async (ctx, state) => {
      box = await startGuest(ctx, state, 1, GUEST_ENV);
      state.container = box;
      writeFileSync(join(ctx.dir, "guest", "forward.mjs"), FORWARD);
      writeFileSync(join(ctx.dir, "guest", "store.mjs"), STORE);
      const tools = await inGuest(ctx, state, box, "guest-clis", "printf '#!/bin/sh\\nexit 0\\n' > /usr/local/bin/claude && cp /usr/local/bin/claude /usr/local/bin/opencode && chmod 755 /usr/local/bin/claude /usr/local/bin/opencode && echo HOME=$HOME && echo codex=$(command -v codex || echo none)");
      if (tools.code !== 0 || !tools.out.includes("HOME=/workspace") || !tools.out.includes("codex=none")) fail("The guest is not as set up.", tools.path);
      await run(docker, ["exec", "-d", box, "sh", "-c", `exec ${state.install}/connectd node-package /guest/forward.mjs ${new URL(state.fixtures.origin).port} > /workspace/forward.log 2>&1`], dockerEnv);
      const own = await inGuest(ctx, state, box, "guest-connect-start", `mkdir -p -m 700 ${OWN} && ENCLAVIS_CONNECT_HEADLESS=on enclavis-connect service start`, OWN);
      if (own.code !== 0) fail("The guest's own Connect did not start.", own.path);
      state.guestBefore = await guestView(ctx, state, "guest-before");
      const key = await guestKey(ctx, state, box, "guest-key");
      const sent = await pairComputer(ctx, state, "pair-computer", key.publicKey);
      if (sent.status !== 200 || sent.body?.state !== "waiting") fail("devices.pair_computer did not answer waiting.", sent.path);
      const shown = await programAskShown(ctx, state, "pair-computer");
      const pressed = await windowAnswer(ctx, state, "approve", "approve", sent.body.askId);
      const read = await outcome(ctx, state, "approved-read", sent.body.askId);
      if (read.body?.state !== "approved" || !shaped(read.body.result)) fail("The phone did not read a ComputerPairingV1.", read.path);
      state.result = read.body.result;
      return [tools.path, own.path, ...state.guestBefore.paths, key.path, sent.path, shown.path, pressed, read.path];
    },
  },
  {
    user: "In the guest: enclavis-connect remote adopt '<the ComputerPairingV1>', then remote run --port 8751. The owner presses nothing more.",
    see: "remote run writes the Claude Code and OpenCode sign-ins, says Codex is not installed on this computer yet, and that its Connect took 3 connections, the Toolkits and 2 memory items. No Codex file is written.",
    run: async (ctx, state) => {
      const ran = await adoptAndRun(ctx, state, box, "guest", state.result);
      const said = await until(ctx, "first-take", (text) => text.includes("Took from your Mac:"), 300);
      const text = await remoteLog();
      for (const want of ["Wrote your sign-ins for Claude Code and OpenCode from your Mac.", "Codex is not installed on this computer yet, so it is not on. It turns on once it is.", "Took from your Mac: 3 connections,", "2 memory items."]) if (!text.includes(want)) fail(`remote run did not say: ${want}`, said);
      const { files, path } = await guestFiles(ctx, state, "guest-files-first");
      if (files[FILES.codex] !== undefined || files[FILES["claude-code"]]?.mark !== state.marks["claude-1"] || files[FILES.opencode]?.mark !== state.marks["opencode-1"] || files[FILES.opencode].mode !== "600" || files[FILES.opencode].folder !== "700") fail("The sign-ins did not land as handed, with none for the missing Codex.", path, said);
      return [...ran, said, path];
    },
  },
  {
    user: "In the guest, the cloud computer's background install puts the real Codex for Linux in /workspace/.local/bin. Nothing restarts. Then: codex login status, and enclavis-connect agents on the guest's own Connect.",
    see: "remote run writes the Codex sign-in and turns Codex on, as on the Mac. The guest's Codex says it is logged in, its Connect has Codex attached, and the guest's harness list is the Mac's.",
    run: async (ctx, state) => {
      const made = await inGuest(ctx, state, box, "guest-local-bin", "mkdir -p /workspace/.local/bin");
      const copied = await run(docker, ["cp", GUEST_CODEX, `${box}:/workspace/.local/bin/codex`], dockerEnv);
      if (made.code !== 0 || copied.code !== 0) fail("Codex did not land in the guest.", made.path, ctx.save("guest-codex-copy.txt", copied.out + copied.err));
      const said = await until(ctx, "codex-on", (text) => text.includes("Turned on Codex, as on your Mac.") || text.includes("Codex did not turn on"), 420);
      const text = await remoteLog();
      if (!text.includes("Turned on Codex, as on your Mac.") || !text.includes("Wrote your sign-ins for Codex from your Mac.")) fail("Codex did not turn on with its sign-in.", said);
      const { files, path } = await guestFiles(ctx, state, "guest-files-codex");
      if (files[FILES.codex]?.mark !== state.marks["codex-1"]) fail("The guest has no Codex sign-in from the Mac.", path);
      const status = await inGuest(ctx, state, box, "guest-codex-login-status", "command -v codex && codex login status 2>&1");
      if (status.code !== 0 || !/Logged in/i.test(status.out) || !status.out.includes("/workspace/.local/bin/codex")) fail("The guest's Codex does not see a sign-in.", status.path);
      const agents = await guestStore(ctx, state, "guest-agents");
      if (!agents.body.attached.includes("codex")) fail("The guest's Connect does not have Codex attached.", agents.path);
      const held = await inGuest(ctx, state, box, "guest-handover-json", "cat /workspace/.enclavis-connect-mac/handover.json");
      // A paired device is an attachment too. Only harnesses are handed over.
      const macOn = macStore(ctx, "mac-agents").body.attached.filter((agentId) => agentId in FILES);
      const lists = ctx.save("harness-lists.json", JSON.stringify({ mac: macOn, guestOn: JSON.parse(held.out).on, guestAttached: agents.body.attached }, null, 2));
      if (!same(macOn, [...JSON.parse(held.out).on].sort())) fail("The guest's harness list is not the Mac's.", lists, held.path);
      return [said, path, status.path, agents.path, held.path, lists];
    },
  },
  {
    user: "On the guest's own Connect: its Toolkits, connections.snapshot and memory.read, and a store check for each key's digest. Then in the guest: codex exec 'Say hello.'",
    see: "The Toolkits, the connections and the memory are the Mac's. Both keys are in the guest's own sealed store. The model call from the guest's Codex carries the Mac's memory.",
    run: async (ctx, state) => {
      const mac = await macView(ctx, "mac-view");
      const paths = await follows(ctx, state, "guest-view", mac, 30);
      if (!mac.raw.kits.find((kit) => kit.slug === "default").rules.some((rule) => rule.action === "require_approval" && rule.selector.connectionId === state.tracker)) fail("The Mac's Toolkit lost its ask-first rule.", mac.paths[0]);
      const held = await store(ctx, state, "guest-store", [state.marks.notes, state.marks.tracker]);
      if (!held.holds.every(Boolean)) fail("A key is not in the guest's own store.", held.path);
      const before = state.fixtures.model.calls.length;
      const asked = await inGuest(ctx, state, box, "guest-codex-exec", "cd /workspace && codex exec --skip-git-repo-check 'Say hello.' 2>&1");
      const calls = state.fixtures.model.calls.slice(before).map((call) => JSON.stringify(call));
      const seen = ctx.save("guest-codex-model-calls.txt", `${calls.length} model calls from the guest's Codex.\nmemory-a in a call: ${calls.some((call) => call.includes(state.marks["memory-a"]))}\nmemory-b in a call: ${calls.some((call) => call.includes(state.marks["memory-b"]))}\n`);
      if (asked.code !== 0 || calls.length === 0) fail("The guest's Codex did not make its model call.", asked.path, seen);
      if (!calls.some((call) => call.includes(state.marks["memory-b"]))) fail("The guest's Codex did not get the Mac's memory.", asked.path, seen);
      return [...mac.paths, ...paths, held.path, asked.path, seen];
    },
  },
  {
    user: "On the Mac: enclavis-connect log. Then the Mac's data folder and logs, and the guest's logs, are searched for every marker.",
    see: "Activity shows one plain row that names the services, with no marker. No marker is in the Mac's data folder or logs, or in the guest's logs; each search finds the marker in its own OpenCode sign-in file.",
    run: async (ctx, state) => {
      const log = await ctx.check("activity", "enclavis-connect log --limit 20", ["Sent your sign-ins for Claude Code, Codex and OpenCode, the connections", "Team tracker", "to Cloud computer"]);
      if (log.out.includes("UALMARK")) fail("Activity shows a marker.", log.path);
      return [log.path, macMarkers(ctx, state, "marker-grep-mac"), await guestMarkers(ctx, state, "marker-grep-guest")];
    },
  },
  {
    user: "On the Mac: the Team tracker rule changes from ask first to block, Team tracker is renamed Tracker two, the first memory item is forgotten, and Codex renews its sign-in. The guest is left running.",
    see: "With no restart, the guest's Toolkits, connections and memory match the Mac's again, and its Codex file holds the new marker.",
    run: async (ctx, state) => {
      const kit = macStore(ctx, "mac-toolkits-change").body.kits.find((each) => each.slug === "default");
      const ruled = await ctx.change("toolkit-block-tracker", "toolkits.configure", { kind: "update", toolkitId: kit.toolkitId, generation: kit.generation, slug: kit.slug, label: kit.label, defaultAction: kit.defaultAction, capabilities: kit.capabilities, rules: kit.rules.map((rule) => rule.ruleId === "ual-tracker" ? { ...rule, action: "block" } : rule) });
      if (ruled.result.status !== "applied") fail("The Toolkit rule did not change.", ruled.paths);
      const renamed = await ctx.check("rename-tracker", `enclavis-connect control connections.rename commit '${JSON.stringify({ connectionId: state.tracker, label: "Tracker two", description: "The tracker for the team." })}' --confirm`, "ConnectionRenamedV1");
      const items = await macQuery(ctx, "mac-memory-change", "memory.read");
      const first = items.body.items.find((item) => item.text === memoryText(state.marks["memory-a"]));
      const forgot = await ctx.check("forget-memory", `enclavis-connect control memory.change commit '${JSON.stringify({ op: "forget", itemId: first?.id })}' --confirm`);
      putMac(ctx, state, "codex", "codex-2");
      const mac = await macView(ctx, "mac-view-changed");
      if (mac.memory.some((text) => text.includes(state.marks["memory-a"])) || !mac.connections.some((row) => row.endsWith(" Tracker two"))) fail("The Mac did not change.", ...mac.paths);
      const paths = await follows(ctx, state, "guest-view-changed", mac);
      const said = await until(ctx, "codex-renewed", (text) => text.includes("Wrote your sign-ins for Codex from your Mac.") && text.split("Wrote your sign-ins for Codex").length > 2);
      const { files, path } = await guestFiles(ctx, state, "guest-files-codex-2");
      if (files[FILES.codex]?.mark !== state.marks["codex-2"]) fail("The guest did not get the new Codex sign-in.", path, said);
      return [...ruled.paths, renamed.path, items.path, forgot.path, ...mac.paths, ...paths, said, path];
    },
  },
  {
    user: "On the Mac: disconnects Tracker two (connections.disconnect).",
    see: "remote run says Tracker two is removed, as the Mac no longer has it. The guest's Connect no longer lists it and its store no longer holds its key; Team notes and its key stay.",
    run: async (ctx, state) => {
      const removed = await ctx.change("disconnect-tracker", "connections.disconnect", { kind: "disconnect", connectionId: state.tracker });
      if (removed.result.status !== "applied") fail("Tracker two did not disconnect.", removed.paths);
      const said = await until(ctx, "tracker-removed", (text) => text.includes("Removed Tracker two, as your Mac no longer has it."), 120);
      const view = await guestView(ctx, state, "guest-view-tracker-removed");
      const held = await store(ctx, state, "guest-store-tracker-removed", [state.marks.tracker, state.marks.notes]);
      if (view.connections.some((row) => row.startsWith(`${state.tracker} `)) || held.holds[0] !== false || held.holds[1] !== true) fail("The removed connection or its key is still on the guest, or Team notes went too.", ...view.paths, held.path);
      return [...removed.paths, said, ...view.paths, held.path];
    },
  },
  {
    user: "In the guest, Claude Code renews its own sign-in: its .credentials.json changes in place. Then on the Mac, Claude Code's sign-in changes too.",
    see: "remote run says it kept the Claude Code sign-in on this computer, as it changed here. The guest's file still holds the guest's own marker, not the Mac's.",
    run: async (ctx, state) => {
      state.marks["claude-guest"] = marker("claude-guest");
      const renewed = await inGuest(ctx, state, box, "guest-claude-renews", `f="$HOME/${FILES["claude-code"]}"; sed -i 's/UALMARK-[a-z0-9-]*/${state.marks["claude-guest"]}/' "$f" && grep -c ${state.marks["claude-guest"]} "$f"`);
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
    user: "On the Mac: enclavis-connect devices remove <the cloud computer>. Then the Mac's OpenCode sign-in changes, and in the guest: enclavis-connect remote handover.",
    see: "remote run says the Mac removed this computer, so the 2 sign-ins it handed over are deleted and 1 renewed here is kept. The Codex and OpenCode files are gone and the renewed Claude Code file stays. The guest's Connect has its own Toolkits back, no handed connection, key or memory, and Codex off. remote handover is refused and Activity gains no handover row.",
    run: async (ctx, state) => {
      const rows = handovers(ctx).length;
      const removed = await ctx.check("remove-computer", `enclavis-connect devices remove ${state.result.deviceId}`);
      const said = await until(ctx, "removed", (text) => text.includes("Your Mac removed this computer, so the 2 sign-ins it handed over are deleted, and 1 renewed here are kept."), 300);
      const { files, path } = await guestFiles(ctx, state, "guest-files-after-remove");
      if (files[FILES.codex] !== undefined || files[FILES.opencode] !== undefined || files[FILES["claude-code"]]?.mark !== state.marks["claude-guest"]) fail("The handed files were not deleted, or the renewed one was not kept.", path, said);
      const view = await guestView(ctx, state, "guest-view-after-remove");
      const held = await store(ctx, state, "guest-store-after-remove", [state.marks.notes, state.marks.tracker]);
      const agents = await guestStore(ctx, state, "guest-agents-after-remove");
      const compare = ctx.save("guest-after-remove-compare.json", JSON.stringify({ before: { kits: state.guestBefore.kits, connections: state.guestBefore.connections, memory: state.guestBefore.memory }, after: view, store: held }, null, 2));
      if (!same(view.kits, state.guestBefore.kits) || !same(view.connections, state.guestBefore.connections) || !same(view.memory, state.guestBefore.memory) || held.holds.some(Boolean)) fail("What the Mac handed over is still on the guest.", compare, said);
      if (agents.body.attached.includes("codex")) fail("Codex is still on in the guest's Connect.", agents.path);
      putMac(ctx, state, "opencode", "opencode-2");
      const pulled = await inGuest(ctx, state, box, "guest-pull-after-remove", "enclavis-connect remote handover");
      if (pulled.code === 0 || !pulled.out.includes("Your Mac did not hand over sign-ins.")) fail("The removed computer's pull was not refused.", pulled.path);
      if (handovers(ctx).length !== rows) fail("A removed computer's pull added a handover row.", ctx.save("handover-rows.json", JSON.stringify(handovers(ctx), null, 2)));
      return [removed.path, said, path, ...view.paths, held.path, agents.path, compare, pulled.path, ctx.save("handover-rows.json", JSON.stringify(handovers(ctx), null, 2)), macMarkers(ctx, state, "marker-grep-mac-after"), await guestMarkers(ctx, state, "marker-grep-guest-after", FILES["claude-code"])];
    },
  },
];
