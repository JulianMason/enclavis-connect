// Brain sync: the owner picks the models Brain writes and shortens notes with, in the window and
// in the terminal, and Connect refuses a model it cannot serve. Then the owner pairs the Enclavis
// team cloud as a device of kind cloud over the real relay, with enclavis-connect remote pair and
// remote run standing in for the cloud's side. The cloud pulls Brain's changes by cursor, sends the
// PA's turns, moves a member's items in once, and reaches nothing else. A phone kind device (the
// Enclavis web) reads Brain and forgets with no ask, and a looser mode takes the window's yes.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";
import { openWindow } from "../lib/browser.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { csp, pause, relay } from "../lib/phone.mjs";
import { fail, freePort, repo } from "../lib/scratch.mjs";
import { connectModelAndNotes } from "../lib/setup.mjs";
import { asWindow, programAskShown, takeSeat } from "../lib/window-seat.mjs";

export const title = "Brain sync";
export const needs = [];

// The trigger shows its value, so find it by its label, then press it with a real mouse.
const press = async (browser, label) => {
  const box = await browser.evaluate(`(() => { const node = document.querySelector('[aria-label="${label}"]'); if (!node) return null; node.scrollIntoView({ block: "center" }); const box = node.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`);
  if (!box) fail(`No control is labelled ${label}.`, await browser.shot("no-control"));
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await browser.send("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: "left", clickCount: 1 });
};

const brain = async (ctx, name) => {
  const read = await ctx.check(name, "enclavis-connect control memory.read query", "MemoryReadV1");
  return { view: JSON.parse(read.out), path: read.path };
};

const CLOUD = "Enclavis team cloud";
const page = `https://${relay}/brain-sync-check`;
const sha = (text) => createHash("sha256").update(text).digest("hex");
const noteHash = (text) => sha(text.toLowerCase().replace(/\s+/g, " ").trim());
const colours = ["red", "blue", "green", "amber", "violet", "silver", "copper", "ivory"];
const animals = ["otter", "heron", "badger", "falcon", "lynx", "beaver"];
const places = ["kitchen", "garage", "attic", "studio", "cellar"];
const alphaTexts = colours.flatMap((colour) => animals.flatMap((animal) => places.map((place) => `The ${colour} ${animal} card lives in the ${place} drawer.`)));
const SECRET = "tulip-ladder-42";

/** Connect's own records, read only. */
const readDb = (ctx, sql, ...args) => {
  ctx.checkIsolation();
  const database = new DatabaseSync(join(ctx.data, "connect.sqlite"), { readOnly: true });
  try { return database.prepare(sql).all(...args); } finally { database.close(); }
};

/** One request from the cloud's side, to its own local address. The pass stays out of the evidence. */
const cloud = async (ctx, state, name, actionId, operation, input, { method = "POST", path = "/phone/control" } = {}) => {
  const sent = method === "POST" ? JSON.stringify({ schema: "connect.control.v1", actionId, operation, input }) : undefined;
  const answer = await fetch(`http://127.0.0.1:${state.cloud.port}${path}`, { method, headers: { authorization: `Bearer ${state.cloud.pass}`, "content-type": "application/json" }, body: sent });
  const text = await answer.text();
  let body; try { body = JSON.parse(text); } catch { body = text; }
  return { status: answer.status, body, path: ctx.save(`${name}.json`, JSON.stringify({ sent: { method, path, actionId, operation, input }, status: answer.status, body }, null, 2)) };
};
const changes = async (ctx, state, name, after, limit) => {
  const read = await cloud(ctx, state, name, "brain.changes", "query", { after, ...limit === undefined ? {} : { limit } });
  if (read.status !== 200 || read.body?.schema !== "BrainChangesV1") fail("brain.changes did not answer BrainChangesV1.", read.path);
  return read;
};

// The Enclavis web's page: it pairs with the invite after #, with no passkey, links, and sends control actions.
const pageScript = `
import { controlAction, createLink, newKeyPair, pairDevice, readInvite, relayOf } from "@enclavis/sealed-link-web";
const invite = readInvite(location.hash);
const own = newKeyPair();
const relay = relayOf(location.host);
let link;
window.paired = pairDevice(relay, invite, own, "Enclavis web", (code) => { window.code = code; }).then(({ deviceId }) => { window.deviceId = deviceId; return "paired"; }, (error) => "not paired: " + error.message);
window.connect = () => { link = createLink({ relay, route: invite.route, macKey: invite.macKey, own }, () => undefined); return link.connect().then(() => "linked"); };
window.control = (actionId, operation, input) => controlAction(link, { actionId, operation, input }).catch((error) => ({ status: -1, body: error.message }));
`;
const web = async (ctx, state, name, actionId, operation, input) => {
  const answer = await state.browser.evaluate(`control(${JSON.stringify(actionId)}, ${JSON.stringify(operation)}, ${JSON.stringify(input)})`);
  return { ...answer, path: ctx.save(`${name}.json`, JSON.stringify({ sent: { actionId, operation, input }, answer }, null, 2)) };
};
const modeOf = async (ctx, name, agentId) => (await brain(ctx, name)).view.agents.find((each) => each.agentId === agentId)?.mode;

export const steps = [
  {
    setup: "Connect a loopback model, so Connect can serve a model named echo.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      return connectModelAndNotes(ctx, state.fixtures);
    },
  },
  {
    user: "Opens Brain settings in the Connect window and picks echo as the model that writes notes.",
    see: "Brain settings lists the models. After the pick, Brain says it uses echo, and Brain's learning status shows echo as chosen.",
    run: async (ctx, state) => {
      const link = await openWindow(ctx, state);
      const { browser } = state;
      await browser.click("Brain");
      await browser.click("Brain settings");
      await browser.see("Writes notes", { name: "no-models" });
      await press(browser, "Model that writes notes");
      await browser.click("echo");
      await browser.see("Brain uses echo.", { name: "no-pick-toast" });
      const shot = await browser.shot("model-picked");
      const { view, path } = await brain(ctx, "picked");
      if (!view.learning.models.includes("echo")) fail("Brain did not list echo as a model Connect can serve.", path);
      if (view.learning.chosen.observer !== "echo" || view.learning.observer !== "echo") fail("Brain's learning status does not show echo as the chosen note writer.", path);
      if (view.learning.chosen.reflector !== null) fail("The model that shortens notes changed with no pick.", path);
      return [link, shot, path];
    },
  },
  {
    user: "Types a model for both roles with enclavis-connect control memory.change, then a model Connect cannot serve.",
    see: "Brain's learning status shows echo for both. The unknown model is refused with a plain message, and the choice stays as it was.",
    run: async (ctx) => {
      const set = await ctx.check("pick-both", `enclavis-connect control memory.change commit '{"op":"model","observer":"echo","reflector":"echo"}' --confirm`, "MemoryChangedV1");
      const { view, path } = await brain(ctx, "both");
      if (view.learning.chosen.reflector !== "echo" || view.learning.reflector !== "echo") fail("Brain's learning status does not show echo as the chosen shortener.", path);
      const refused = await ctx.check("unknown-model", `enclavis-connect control memory.change commit '{"op":"model","observer":"no-such-model","reflector":null}' --confirm`, "Connect cannot serve the model no-such-model. Pick one of the models Brain lists.", { code: "any" });
      if (refused.code === 0) fail("Connect took a model it cannot serve.", refused.path);
      const after = await brain(ctx, "after-refusal");
      if (after.view.learning.chosen.observer !== "echo") fail("A refused model changed the choice.", after.path);
      const reset = await ctx.check("back-to-default", `enclavis-connect control memory.change commit '{"op":"model","observer":null,"reflector":null}' --confirm`, "MemoryChangedV1");
      const cleared = await brain(ctx, "default");
      if (cleared.view.learning.chosen.observer !== null || cleared.view.learning.chosen.reflector !== null) fail("Default did not clear the choice.", cleared.path);
      return [set.path, path, refused.path, after.path, reset.path, cleared.path];
    },
  },
  {
    setup: "Two projects, Alpha (the work folder) and Beta (a sibling folder). secret-bot is set to private. Connect stops, and Brain gets 243 notes as its own learning would leave them: 240 in Alpha from opencode, one in Beta that names a password, one in Alpha from secret-bot and one Personal note with no project. Connect restarts with its window beside it, and the window takes its seat.",
    run: async (ctx, state) => {
      mkdirSync(join(ctx.work, "..", "beta"), { recursive: true });
      const alpha = await ctx.check("project-alpha", "enclavis-connect projects add Alpha .");
      const beta = await ctx.check("project-beta", "enclavis-connect projects add Beta ../beta");
      const quiet = await ctx.check("secret-bot-private", `enclavis-connect control memory.change commit '{"op":"mode","agentId":"secret-bot","mode":"private"}' --confirm`, "MemoryChangedV1");
      const standIn = join(ctx.dir, "window-stand-in");
      writeFileSync(standIn, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      ctx.env.ENCLAVIS_CONNECT_WINDOW_PATH = standIn;
      await ctx.stopConnect({ graceful: true });
      ctx.checkIsolation();
      const database = new DatabaseSync(join(ctx.data, "connect.sqlite"));
      const projects = Object.fromEntries(database.prepare("SELECT name, project_id, folder FROM projects").all().map((row) => [row.name, row]));
      if (!projects.Alpha || !projects.Beta) { database.close(); fail("Alpha and Beta are not both registered.", alpha.path, beta.path); }
      state.alpha = { key: `registered:${projects.Alpha.project_id}:${projects.Alpha.folder}`, folder: projects.Alpha.folder };
      state.beta = { key: `registered:${projects.Beta.project_id}:${projects.Beta.folder}`, folder: projects.Beta.folder };
      const insert = database.prepare("INSERT INTO memory_items (text, priority, project, happened_at, learned_at, agent_ids_json, sources_json, origin, state, text_hash, topic) VALUES (?, 'medium', ?, ?, ?, ?, ?, 'observer', 'active', ?, ?)");
      const note = (text, project, agent, topic) => {
        const at = new Date().toISOString();
        return Number(insert.run(text, project, at, at, JSON.stringify([agent]), JSON.stringify([{ agent, at, hash: noteHash(text) }]), noteHash(text), topic).lastInsertRowid);
      };
      database.exec("BEGIN");
      state.alphaIds = alphaTexts.map((text) => note(text, state.alpha.key, "opencode", "Cards"));
      state.betaId = note(`The Beta staging vault password: ${SECRET} opens the test bench.`, state.beta.key, "opencode", "Vault");
      state.privateId = note("secret-bot keeps the quarterly salary sheet in the blue binder.", state.alpha.key, "secret-bot", "Payroll");
      state.personalId = note("The owner walks the dog at seven every morning.", null, "opencode", "Home");
      database.exec("COMMIT");
      const logged = database.prepare("SELECT count(*) AS n FROM memory_changes").get().n;
      database.close();
      const seeded = ctx.save("seeded.json", JSON.stringify({ alpha: state.alpha, beta: state.beta, alphaItems: state.alphaIds.length, betaId: state.betaId, privateId: state.privateId, personalId: state.personalId, changeRows: logged }, null, 2));
      if (logged !== 243) fail(`Brain logged ${logged} changes for 243 new notes.`, seeded);
      const started = await ctx.start();
      state.seat = await takeSeat(ctx);
      ctx.onStop(() => state.seat.release?.());
      if (state.seat.status !== 200) fail("The window did not get its seat.", ctx.save("seat.txt", `${state.seat.status}\n${state.seat.text ?? ""}`));
      const bundled = await build({ stdin: { contents: pageScript, resolveDir: join(repo, "apps/phone"), loader: "js" }, bundle: true, format: "esm", write: false, target: "es2022" });
      state.script = bundled.outputFiles[0].text;
      return [alpha.path, beta.path, quiet.path, seeded, started];
    },
  },
  {
    user: `Points Connect at the relay, turns the remote on and pairs the Enclavis team cloud: enclavis-connect devices pair --name '${CLOUD}' --kind cloud --confirm. The cloud's side types the code into enclavis-connect remote pair and runs enclavis-connect remote run.`,
    see: "Connect gives a code, the cloud's side says it is paired and links to the Mac, and Connect lists the device as kind cloud.",
    run: async (ctx, state) => {
      const relayed = await ctx.check("relay", `enclavis-connect devices relay wss://${relay}/relay`);
      const on = await ctx.check("phone-on", "enclavis-connect devices phone on --confirm");
      const offered = await ctx.check("cloud-pair", `enclavis-connect devices pair --name '${CLOUD}' --kind cloud --confirm`, "Type this code on the other device");
      const code = offered.out.match(/other device: ([0-9A-Z ]+)/)?.[1].trim();
      const other = join(ctx.dir, "cl");
      mkdirSync(other, { recursive: true, mode: 0o700 });
      const env = { ENCLAVIS_CONNECT_DATA_DIR: other };
      const paired = await ctx.check("cloud-remote-pair", `enclavis-connect remote pair --relay wss://${relay}/relay --code '${code}' --name '${CLOUD}'`, "This device is paired", { env });
      const port = await freePort();
      const log = join(ctx.dir, "cloud.log");
      writeFileSync(log, "");
      const child = spawn("/bin/sh", ["-c", `exec enclavis-connect remote run --port ${port} >> '${log}' 2>&1`], { cwd: ctx.work, env: { ...ctx.env, ...env }, stdio: "ignore" });
      ctx.onStop(() => { child.kill("SIGTERM"); });
      for (let tries = 0; tries < 60 && !readFileSync(log, "utf8").includes("Linked to your Mac."); tries += 1) await pause(500);
      if (!readFileSync(log, "utf8").includes("Linked to your Mac.")) fail("The cloud's side did not link to the Mac.", log);
      const token = await ctx.type("enclavis-connect remote token", { env });
      state.cloud = { port, pass: token.out.trim() };
      const listed = await ctx.check("cloud-listed", "enclavis-connect devices list");
      const device = JSON.parse(listed.out).devices.find((each) => each.name === CLOUD);
      if (device?.kind !== "cloud") fail("Connect does not list the Enclavis team cloud as kind cloud.", listed.path);
      state.cloudId = device.deviceId;
      return [relayed.path, on.path, offered.path, paired.path, listed.path, log];
    },
  },
  {
    user: "The cloud pulls Brain from the start, 200 changes a page: brain.changes {after: null, limit: 200}, then again from the cursor it got.",
    see: "The first page says more, the second does not. Between them: all 243 notes with text, each with a stable id, its project folder and label; secret-bot's note with mode private; the Personal note with no project. The Beta note's password reads [secret], as on Brain's own page. The modes say secret-bot is private.",
    run: async (ctx, state) => {
      const first = await changes(ctx, state, "page-1", null, 200);
      const second = await changes(ctx, state, "page-2", first.body.cursor, 200);
      if (first.body.more !== true || second.body.more !== false || first.body.reset || second.body.reset) fail("The pages do not say more, then no more.", first.path, second.path);
      const all = [...first.body.changes, ...second.body.changes];
      const upserts = all.filter((each) => each.op === "upsert");
      const prefix = upserts[0]?.item.itemId.split(":")[0];
      const idOf = (id) => `${prefix}:${id}`;
      state.idOf = idOf;
      const beta = upserts.find((each) => each.item.itemId === idOf(state.betaId))?.item;
      const shownBeta = (await brain(ctx, "beta-on-brain-page")).view.items.find((each) => each.id === state.betaId);
      const privateEntries = all.filter((each) => each.itemId === idOf(state.privateId) || each.item?.itemId === idOf(state.privateId));
      const personal = upserts.find((each) => each.item.itemId === idOf(state.personalId))?.item;
      const summary = ctx.save("pages.json", JSON.stringify({ firstCount: first.body.changes.length, secondCount: second.body.changes.length, upserts: upserts.length, privateEntries, personal, beta, shownBeta: shownBeta?.text, modes: first.body.modes, learning: first.body.learning }, null, 2));
      if (upserts.length !== 243 || !upserts.every((each) => /^mac-[0-9a-f]{16}:\d+$/.test(each.item.itemId))) fail("The cloud did not get 243 notes with stable ids.", summary);
      if (privateEntries.length !== 1 || privateEntries[0].op !== "upsert" || privateEntries[0].mode !== "private" || !privateEntries[0].item.text.includes("salary sheet")) fail("secret-bot's note did not come with mode private.", summary);
      if (personal?.project !== null || personal.projectFolder !== null || !personal.text.includes("walks the dog")) fail("The Personal note did not come with no project.", summary);
      if (beta === undefined || beta.text.includes(SECRET) || !beta.text.includes("[secret]") || beta.text !== shownBeta?.text) fail("The Beta note's password was not hidden as Brain's page hides it.", summary);
      if (beta.projectFolder !== state.beta.folder || beta.projectLabel !== "Beta" || beta.project !== state.beta.key || beta.agents.join() !== "opencode") fail("The Beta note does not carry its project.", summary);
      const alphaOne = upserts.find((each) => each.item.itemId === idOf(state.alphaIds[0]))?.item;
      if (alphaOne?.projectFolder !== state.alpha.folder || alphaOne.text !== alphaTexts[0]) fail("An Alpha note does not carry its text and folder.", summary);
      if (first.body.modes.find((each) => each.agentId === "secret-bot")?.mode !== "private") fail("The modes do not say secret-bot is private.", summary);
      state.cursor = second.body.cursor;
      return [first.path, second.path, summary];
    },
  },
  {
    user: "The owner forgets the Beta note: enclavis-connect control memory.change commit forget. The cloud resumes from its cursor, then again from the new one. Then it sends a cursor Connect never gave, and one that is not a number.",
    see: "From the cursor the cloud gets only the forget for the Beta note, with no text; from the next cursor, nothing. Each unknown cursor answers reset, from the start.",
    run: async (ctx, state) => {
      const forgot = await ctx.check("forget-beta", `enclavis-connect control memory.change commit '${JSON.stringify({ op: "forget", itemId: state.betaId })}' --confirm`, "MemoryChangedV1");
      const resumed = await changes(ctx, state, "resume", state.cursor);
      const listed = resumed.body.changes;
      if (listed.length !== 1 || listed[0].op !== "forget" || listed[0].itemId !== state.idOf(state.betaId) || "item" in listed[0] || resumed.body.more) fail("The resume did not give only the Beta forget.", resumed.path);
      const quiet = await changes(ctx, state, "resume-again", resumed.body.cursor);
      if (quiet.body.changes.length !== 0 || quiet.body.reset || quiet.body.cursor !== resumed.body.cursor) fail("A resume with nothing new gave changes.", quiet.path);
      const ahead = await changes(ctx, state, "cursor-ahead", "999999999", 5);
      const word = await changes(ctx, state, "cursor-word", "abc", 5);
      if (ahead.body.reset !== true || word.body.reset !== true || ahead.body.changes[0]?.seq !== word.body.changes[0]?.seq || ahead.body.more !== true) fail("An unknown cursor did not start again with reset.", ahead.path, word.path);
      state.cursor = quiet.body.cursor;
      return [forgot.path, resumed.path, quiet.path, ahead.path, word.path];
    },
  },
  {
    user: "The cloud sends the Enclavis PA's turns in Alpha with brain.observe: a person's turn and the PA's answer, then the same two again. The owner sets the PA to private and the cloud sends one more turn. The owner sets the PA back to on.",
    see: "Both sends accept both turns, and Brain's queue holds one PA turn. While private, the turn is refused with code private and nothing joins the queue.",
    run: async (ctx, state) => {
      const at = new Date(Date.now() - 60_000).toISOString();
      const turns = [
        { turnId: "t-1", at, role: "user", text: "Please remember that the Alpha release train leaves every second Tuesday.", project: state.alpha.key },
        { turnId: "t-2", at, role: "assistant", text: "Noted: Alpha releases go out every second Tuesday.", project: state.alpha.key },
      ];
      const once = await cloud(ctx, state, "observe-1", "brain.observe", "commit", { source: "enclavis-pa", turns });
      const twice = await cloud(ctx, state, "observe-2", "brain.observe", "commit", { source: "enclavis-pa", turns });
      const queued = () => readDb(ctx, "SELECT count(*) AS n FROM memory_turns WHERE agent_id = 'enclavis-pa'")[0].n;
      const held = queued();
      const queuePath = ctx.save("observe-queue.txt", `PA turns queued: ${held}\n`);
      for (const sent of [once, twice]) if (sent.status !== 200 || sent.body.schema !== "BrainObservedV1" || sent.body.accepted.join() !== "t-1,t-2" || sent.body.refused.length) fail("brain.observe did not accept both turns.", sent.path);
      if (held !== 1) fail(`Brain queued ${held} PA turns for one exchange sent twice.`, queuePath, once.path, twice.path);
      const quiet = await ctx.check("pa-private", `enclavis-connect control memory.change commit '{"op":"mode","agentId":"enclavis-pa","mode":"private"}' --confirm`, "MemoryChangedV1");
      const refused = await cloud(ctx, state, "observe-private", "brain.observe", "commit", { source: "enclavis-pa", turns: [{ turnId: "t-3", at: new Date().toISOString(), role: "user", text: "Remember the vault code.", project: state.alpha.key }] });
      if (refused.status !== 200 || refused.body.accepted.length !== 0 || refused.body.refused[0]?.code !== "private") fail("A private PA's turn was not refused with code private.", refused.path);
      if (queued() !== 0) fail("A PA turn stayed queued after the PA turned private.", refused.path);
      const back = await asWindow(ctx, state.seat, "memory.change", "commit", { op: "mode", agentId: "enclavis-pa", mode: "on" });
      const backPath = ctx.save("pa-on.txt", `${back.status}\n${back.text}`);
      if (back.status !== 200) fail("The window could not set the PA back to on.", backPath);
      return [once.path, twice.path, queuePath, quiet.path, refused.path, backPath];
    },
  },
  {
    user: "The member linked this Mac after the cloud kept their Brain, so the cloud moves their items in once with brain.import: one for Beta, one for Alpha, one Personal and one for a folder that is no project here. Then it sends the same set again.",
    see: "The first import takes 3 and refuses the unknown folder. Brain keeps the Beta, Alpha and Personal items as enclavis-pa's in their own projects, with origin cloud. From its cursor the cloud gets 3 logged changes and none of them back. The second import takes none, counts 3 duplicates, and leaves no new changes.",
    run: async (ctx, state) => {
      const at = new Date(Date.now() - 86_400_000).toISOString();
      const items = [
        { text: "Beta demos run on the second floor screen.", topic: "Demos", priority: "high", projectFolder: state.beta.folder, happenedAt: at },
        { text: "Alpha invoices go to the finance inbox on Fridays.", topic: "Invoices", priority: "medium", projectFolder: state.alpha.folder, happenedAt: at, learnedAt: at },
        { text: "The member prefers short morning stand ups.", priority: "low", projectFolder: null, happenedAt: at },
        { text: "This folder is not a project on the Mac.", priority: "low", projectFolder: ctx.dir, happenedAt: at },
      ];
      const first = await cloud(ctx, state, "import-1", "brain.import", "commit", { items });
      if (first.status !== 200 || first.body.schema !== "BrainImportedV1" || first.body.imported !== 3 || first.body.duplicates !== 0 || JSON.stringify(first.body.refused) !== JSON.stringify([{ index: 3, code: "unknown_project" }])) fail("The first import did not take 3 and refuse the unknown folder.", first.path);
      const kept = readDb(ctx, "SELECT text, project, agent_ids_json, sync_origin FROM memory_items WHERE state = 'active' AND text IN (?, ?, ?, ?) ORDER BY text", ...items.map((each) => each.text));
      const keptPath = ctx.save("import-kept.json", JSON.stringify(kept, null, 2));
      const projectOf = (index) => kept.find((each) => each.text === items[index].text)?.project;
      if (kept.length !== 3 || !kept.every((each) => each.agent_ids_json === JSON.stringify(["enclavis-pa"]) && each.sync_origin === "cloud")) fail("Brain did not keep the Beta, Alpha and Personal items as the PA's with origin cloud.", keptPath);
      if (projectOf(0) !== state.beta.key || projectOf(1) !== state.alpha.key || projectOf(2) !== null) fail("An import landed in another project.", keptPath);
      // brain.import keeps the cloud's origin (2a70e62f4), so the changes are logged but never sent back.
      const after = await changes(ctx, state, "import-changes", state.cursor);
      if (after.status !== 200 || after.body.changes.length !== 0 || Number(after.body.cursor) !== Number(state.cursor) + 3) fail("brain.changes sent the imported items back, or did not log their 3 changes.", after.path);
      const shown = (await brain(ctx, "import-brain")).view.items.filter((each) => items.some((item) => item.text === each.text));
      const shownPath = ctx.save("import-on-brain-page.json", JSON.stringify(shown, null, 2));
      if (shown.length !== 3) fail("Brain's page does not show the 3 imported items.", shownPath);
      const second = await cloud(ctx, state, "import-2", "brain.import", "commit", { items });
      if (second.status !== 200 || second.body.imported !== 0 || second.body.duplicates !== 3) fail("The second import of the same set added items.", second.path);
      const none = await changes(ctx, state, "import-again-changes", after.body.cursor);
      if (none.body.changes.length !== 0) fail("The second import left new changes.", none.path);
      const count = (await brain(ctx, "import-brain-again")).view.items.filter((each) => items.some((item) => item.text === each.text)).length;
      if (count !== 3) fail(`Brain holds ${count} copies of the 3 imported items.`, shownPath);
      state.cursor = none.body.cursor;
      return [first.path, keptPath, after.path, shownPath, second.path, none.path];
    },
  },
  {
    user: "The cloud tries what it may not: memory.read, trust.read, brain.changes as a commit, the runner's description, the model list and a phone session route. Then brain.changes once more.",
    see: "Each control action is refused with 403 connect_local_only, and each other route with 403. brain.changes still answers 200.",
    run: async (ctx, state) => {
      const refusals = [
        await cloud(ctx, state, "cloud-memory-read", "memory.read", "query", {}),
        await cloud(ctx, state, "cloud-trust-read", "trust.read", "query", {}),
        await cloud(ctx, state, "cloud-changes-commit", "brain.changes", "commit", { after: null }),
      ];
      for (const each of refusals) if (each.status !== 403 || each.body?.error !== "connect_local_only") fail("The cloud reached a control action off its list.", each.path);
      const routes = [
        await cloud(ctx, state, "cloud-runner", undefined, undefined, undefined, { method: "GET", path: "/.well-known/t3/environment" }),
        await cloud(ctx, state, "cloud-models", undefined, undefined, undefined, { method: "GET", path: "/v1/models" }),
        await cloud(ctx, state, "cloud-session", undefined, undefined, undefined, { method: "GET", path: "/api/session" }),
      ];
      for (const each of routes) if (each.status !== 403) fail("The cloud reached a route other than Brain sync.", each.path);
      const still = await changes(ctx, state, "cloud-still-syncs", state.cursor);
      return [...refusals.map((each) => each.path), ...routes.map((each) => each.path), still.path];
    },
  },
  {
    user: "The owner pairs the Enclavis web as a phone (enclavis-connect devices phone pair, then the six digits). The web reads Brain, forgets an Alpha note, sets opencode to learn only, then asks to set opencode back to on. The owner approves in the window. The web picks Connect's default models.",
    see: "The read answers 200 and names an Alpha note by its project's own name, Alpha. The forget and the tighter mode run at once with no ask. The looser mode waits: the window says Enclavis web asks to set Brain for OpenCode to On, and the mode stays learn only until the owner approves. The model pick answers 200.",
    run: async (ctx, state) => {
      const pair = await ctx.check("phone-pair", "enclavis-connect devices phone pair --confirm", `https://${relay}/pair#p=`);
      const link = pair.out.match(/https:\/\/\S+/)[0];
      const { browser } = state;
      browser.root.on("Fetch.requestPaused", ({ requestId, request }) => {
        const script = new URL(request.url).pathname.endsWith(".js");
        const body = script ? state.script : "<!doctype html><title>Brain sync check</title><script type=module src=/brain-sync-check.js></script>";
        browser.root.send("Fetch.fulfillRequest", { requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: script ? "text/javascript" : "text/html" }, { name: "content-security-policy", value: csp }], body: Buffer.from(body).toString("base64") }).catch(() => {});
      });
      await browser.root.send("Fetch.enable", { patterns: [{ urlPattern: `${page}*`, requestStage: "Request" }] });
      await browser.go(`${page}${new URL(link).hash}`);
      let code;
      for (let tries = 0; tries < 100 && !code; tries += 1) { await pause(300); code = await browser.evaluate("window.code"); }
      if (!/^\d{6}$/.test(code ?? "")) fail("The web did not show six digits.", ctx.save("pair-page.txt", String(code)));
      const confirmed = await ctx.check("phone-confirm", `enclavis-connect devices phone confirm ${code} --confirm`, "The phone is paired");
      if (await browser.evaluate("window.paired") !== "paired" || await browser.evaluate("window.connect()") !== "linked") fail("The web did not pair and link.", confirmed.path);
      const read = await web(ctx, state, "web-memory-read", "memory.read", "query", {});
      if (read.status !== 200 || read.body?.schema !== "MemoryReadV1") fail("The web could not read Brain.", read.path);
      const alphaItem = read.body.items.find((each) => each.project === state.alpha.key);
      if (alphaItem?.projectLabel !== "Alpha") fail("memory.read does not name the Alpha note by its project's own name.", read.path);
      const target = state.alphaIds[5];
      const forgot = await web(ctx, state, "web-forget", "memory.change", "commit", { op: "forget", itemId: target });
      if (forgot.status !== 200 || forgot.body?.schema !== "MemoryChangedV1" || forgot.body.forgotten !== 1) fail("The web's forget did not run at once.", forgot.path);
      const tighter = await web(ctx, state, "web-learn-only", "memory.change", "commit", { op: "mode", agentId: "opencode", mode: "learn_only" });
      if (tighter.status !== 200 || tighter.body?.schema !== "MemoryChangedV1" || await modeOf(ctx, "web-learn-only-mode", "opencode") !== "learn_only") fail("The web's tighter mode did not run at once.", tighter.path);
      const looser = await web(ctx, state, "web-on", "memory.change", "commit", { op: "mode", agentId: "opencode", mode: "on" });
      if (looser.status !== 200 || looser.body?.state !== "waiting" || typeof looser.body.askId !== "string") fail("The web's looser mode did not wait for the window.", looser.path);
      const shown = await programAskShown(ctx, state, "web-on");
      if (shown.ask.who !== "Enclavis web" || shown.ask.lines.join("|") !== "Set Brain for OpenCode to On") fail("The window does not show Enclavis web asking to set Brain for OpenCode to On.", shown.path, looser.path);
      if (await modeOf(ctx, "web-on-before", "opencode") !== "learn_only") fail("The looser mode ran before the owner's yes.", looser.path);
      const pressed = await asWindow(ctx, state.seat, "browser_access.change", "commit", { op: "approve", askId: looser.body.askId });
      const pressPath = ctx.save("web-on-press.txt", `${pressed.status}\n${pressed.text}`);
      if (pressed.status !== 200) fail("The window's Approve was refused.", pressPath);
      let outcome;
      for (const deadline = Date.now() + 30_000; Date.now() < deadline && outcome?.body?.state !== "approved"; await pause(300)) outcome = await web(ctx, state, "web-on-outcome", "remote_change.read", "query", { askId: looser.body.askId });
      if (outcome?.body?.state !== "approved" || await modeOf(ctx, "web-on-after", "opencode") !== "on") fail("The approved mode did not apply.", outcome?.path ?? pressPath);
      const model = await web(ctx, state, "web-model", "memory.change", "commit", { op: "model", observer: null, reflector: null });
      if (model.status !== 200 || model.body?.schema !== "MemoryChangedV1") fail("The web's model pick did not run.", model.path);
      const after = await changes(ctx, state, "web-changes", state.cursor);
      const forgetSent = after.body.changes.some((each) => each.op === "forget" && each.itemId === state.idOf(target));
      if (!forgetSent) fail("The cloud did not get the web's forget.", after.path);
      return [pair.path, confirmed.path, read.path, forgot.path, tighter.path, looser.path, shown.path, pressPath, outcome.path, model.path, after.path];
    },
  },
  {
    user: "Opens Brain in the Connect window.",
    see: "Brain says it is synced to the Enclavis team cloud, with the time of the last sync.",
    run: async (ctx, state) => {
      const link = await openWindow(ctx, state);
      await state.browser.click("Brain");
      await state.browser.see("Synced to Enclavis team cloud, last at", { name: "no-synced-line" });
      return [link, await state.browser.shot("brain-synced")];
    },
  },
  {
    user: "The owner forgets everything: enclavis-connect control memory.change commit forget_all. The cloud resumes.",
    see: "From its cursor the cloud gets one forget_all and nothing else, with no text.",
    run: async (ctx, state) => {
      const before = await changes(ctx, state, "before-forget-all", state.cursor);
      const all = await ctx.check("forget-all", `enclavis-connect control memory.change commit '{"op":"forget_all"}' --confirm`, "MemoryChangedV1");
      const after = await changes(ctx, state, "after-forget-all", before.body.cursor);
      if (JSON.stringify(after.body.changes.map(({ op }) => op)) !== '["forget_all"]' || after.body.more) fail("The cloud did not get exactly one forget_all.", after.path);
      return [before.path, all.path, after.path];
    },
  },
  {
    user: "Turns the phone remote off, and the cloud asks for changes. Turns it on again. Then removes the cloud: enclavis-connect devices remove <cloud>.",
    see: "With the remote off the cloud gets 409 phone_remote_off. After Remove the cloud's side says the device was removed (403 device_removed), and Brain no longer says it is synced.",
    run: async (ctx, state) => {
      const off = await ctx.check("phone-off", "enclavis-connect devices phone off --confirm");
      const refused = await cloud(ctx, state, "cloud-remote-off", "brain.changes", "query", { after: null, limit: 1 });
      if (refused.status !== 409 || refused.body?.error?.code !== "phone_remote_off") fail("With the remote off the cloud was not refused with phone_remote_off.", refused.path);
      const on = await ctx.check("phone-on-again", "enclavis-connect devices phone on --confirm");
      const synced = await changes(ctx, state, "cloud-on-again", null, 1);
      const before = await brain(ctx, "synced-before-remove");
      if (before.view.cloudSyncedAt === null) fail("Brain does not say when it last synced.", before.path);
      const removed = await ctx.check("cloud-remove", `enclavis-connect devices remove ${state.cloudId}`);
      let gone;
      for (let tries = 0; tries < 20 && gone?.status !== 403; tries += 1) { gone = await cloud(ctx, state, "cloud-removed", "brain.changes", "query", { after: null, limit: 1 }); if (gone.status !== 403) await pause(500); }
      if (gone.status !== 403 || gone.body?.error?.code !== "device_removed") fail("The removed cloud was not refused with device_removed.", gone.path);
      const after = await brain(ctx, "synced-after-remove");
      if (after.view.cloudSyncedAt !== null) fail("Brain still says it is synced after Remove.", after.path);
      return [off.path, refused.path, on.path, synced.path, before.path, removed.path, gone.path, after.path];
    },
  },
];
