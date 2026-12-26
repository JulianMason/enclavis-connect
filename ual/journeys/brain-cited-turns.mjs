// Brain cites its turns, and syncs everything with the Enclavis team cloud behind one switch. Brain learns
// with the owner's own model, through a delegation from the installed Connect. The cloud, paired over the
// real relay with enclavis-connect remote pair and remote run standing in for its side, sends the PA's turns
// in Alpha and with no project. Brain keeps each turn and cites it from the items it learns. The cloud pulls
// items and turns, Personal and private ones too, each with who made it and its mode. With Sync Brain with
// Enclavis off, the cloud gets nothing and may send nothing; on again, it resumes from its cursor. The cloud
// sends its own item and turn with brain.apply: Brain takes them as its own, once, and never sends them back.
// An item moved in with brain.import does not go back either. When Brain's reflector merges away an item
// the cloud sent, the forget names the cloud's own id. With no delegation set, a loopback stand in writes the
// notes instead, one per turn, citing its label, and merges only the notes that are word for word the same.
// memory.read gives each item the itemId brain.changes sends and its turn sources with locators, turns carry
// their project folder both ways, and a paused brain.changes says how many changes it holds back.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { delegatedModel, journeyModel, readDelegation } from "../lib/delegation.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { pause, relay } from "../lib/phone.mjs";
import { connectPrivateSource } from "../lib/private-source.mjs";
import { fail, freePort } from "../lib/scratch.mjs";
import { connectModelAndNotes } from "../lib/setup.mjs";

export const title = "Brain cites its turns and syncs everything with Enclavis";
export const needs = [];

const CLOUD = "Enclavis team cloud";
const SECRET = "tulip-ladder-42";
const CLOUD_SECRET = "maple-anchor-77";
const hex = /^connect:[0-9a-f]{16}$/;
const modes = ["on", "learn_only", "private"];
const DUPLICATE = "Visitors park in bay 9 behind the north office.";

const readDb = (ctx, sql, ...args) => {
  ctx.checkIsolation();
  const database = new DatabaseSync(join(ctx.data, "connect.sqlite"), { readOnly: true });
  try { return database.prepare(sql).all(...args); } finally { database.close(); }
};
const brain = async (ctx, name, input) => {
  const read = await ctx.check(name, `enclavis-connect control memory.read query${input ? ` '${JSON.stringify(input)}'` : ""}`, [], { code: "any" });
  let view; try { view = JSON.parse(read.out); } catch { view = undefined; }
  return { view, code: read.code, text: read.out + read.err, path: read.path };
};
const change = (ctx, name, value) => ctx.check(name, `enclavis-connect control memory.change commit '${JSON.stringify(value)}' --confirm`, value.op === "cloud_sync" ? "TrustChangedV1" : "MemoryChangedV1");
/** One request from the cloud's side, to its own local address. The pass stays out of the evidence. */
const cloud = async (ctx, state, name, actionId, operation, input) => {
  const answer = await fetch(`http://127.0.0.1:${state.cloud.port}/phone/control`, { method: "POST", headers: { authorization: `Bearer ${state.cloud.pass}`, "content-type": "application/json" }, body: JSON.stringify({ schema: "connect.control.v1", actionId, operation, input }) });
  const text = await answer.text();
  let body; try { body = JSON.parse(text); } catch { body = text; }
  return { status: answer.status, body, path: ctx.save(`${name}.json`, JSON.stringify({ sent: { actionId, operation, input }, status: answer.status, body }, null, 2)) };
};
const changes = async (ctx, state, name, after) => {
  const read = await cloud(ctx, state, name, "brain.changes", "query", { after, limit: 500 });
  if (read.status !== 200 || read.body?.schema !== "BrainChangesV1") fail("brain.changes did not answer BrainChangesV1.", read.path);
  return read;
};
const words = (content) => Array.isArray(content) ? content.map((part) => part.text ?? "").join(" ") : content ?? "";
/** The stand in's observer: one note per person's turn, its first sentence, citing the turn's label. Its reflector merges only the duplicate note. */
const standIn = (sent) => {
  const system = words(sent.messages?.[0]?.content), prompt = words(sent.messages?.at(-1)?.content);
  if (system.startsWith("Identify semantic repeats")) {
    const same = [...prompt.matchAll(/^#(\d+) (\w+) \(([^)]+)\) \{([^}]*)\} (.*)$/gm)].filter((line) => line[5] === DUPLICATE).sort((a, b) => a[1] - b[1]);
    if (same.length < 2) return "<observations></observations>";
    const [[, , priority, stamp, topic, said]] = same;
    return `<observations>\n* ${priority} (${stamp}) [${system.endsWith("[project].") ? "project" : "general"}] {${topic}} ${said} <- ${same.map(([, id]) => `#${id}`).join(" ")}\n</observations>`;
  }
  if (!prompt.endsWith("Write the new notes.")) return undefined;
  const scope = system.includes("Project session.") ? "project" : "general";
  const bullets = [...prompt.matchAll(/\(T(\d+)\)\n\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2})\] person to [^:\n]+: ([^\n]*)/g)]
    .map(([, label, stamp, text]) => `* high (${stamp}) [${scope}] {Team facts} ${text.replace(/^"/, "").split(". ")[0].replace(/\.$/, "")} (T${label})`);
  return `<observations>\n${bullets.join("\n")}\n</observations>`;
};
/** Every change says this Connect made it, under the origin the answer names. */
const ownOrigin = (body) => hex.test(body.origin) && body.changes.every((each) => each.origin === body.origin);

export const steps = [
  {
    setup: `Connect serves the owner's ${delegatedModel} through a delegation from the installed Connect (or, with no delegation set, a loopback stand in under a priced model name, so Brain's daily spend limit lets it run), and Brain writes and shortens notes with it. The work folder is the project Alpha.`,
    run: async (ctx, state) => {
      let added, model = delegatedModel;
      if (process.env.UAL_DELEGATION_FILE) {
        if (journeyModel.provider !== "connect-delegation" || !ctx.delegatedModels?.includes(`connect-delegation/${delegatedModel}`)) fail(`Requires the owner's Connect delegation with UAL_DELEGATION_MODEL=${delegatedModel}.`);
        added = [(await connectPrivateSource(ctx, "brain-model", {
          kind: "add_model", provider: "openai-compatible", endpoint: process.env.UAL_DELEGATION_URL, label: "Brain delegation", modelKey: delegatedModel,
          credential: { kind: "api_key", value: readDelegation(process.env.UAL_DELEGATION_FILE) },
        })).path];
      } else {
        state.fixtures = await startFixtures();
        ctx.onStop(() => state.fixtures.stop());
        state.fixtures.model.reply = standIn;
        state.fixtures.model.ids = ["gpt-4o-mini"];
        added = await connectModelAndNotes(ctx, state.fixtures);
        model = "gpt-4o-mini";
      }
      const picked = await change(ctx, "pick-model", { op: "model", observer: model, reflector: model });
      const alpha = await ctx.check("project-alpha", "enclavis-connect projects add Alpha .");
      const row = readDb(ctx, "SELECT project_id, folder FROM projects WHERE name = 'Alpha'")[0];
      if (!row) fail("Alpha is not registered.", alpha.path);
      state.alpha = { key: `registered:${row.project_id}:${row.folder}`, folder: row.folder };
      return [...added, picked.path, alpha.path];
    },
  },
  {
    user: "Opens Brain with enclavis-connect control memory.read and looks for Sync Brain with Enclavis.",
    see: "Sync Brain with Enclavis is on, with no change from the owner.",
    run: async (ctx) => {
      const read = await brain(ctx, "sync-default");
      if (read.view?.cloudSync !== true) fail("Sync Brain with Enclavis is not on by default.", read.path);
      return read.path;
    },
  },
  {
    user: `Points Connect at the relay, turns the remote on and pairs the Enclavis team cloud: enclavis-connect devices pair --name '${CLOUD}' --kind cloud --confirm. The cloud's side types the code into enclavis-connect remote pair and runs enclavis-connect remote run.`,
    see: "The cloud's side says it is paired and links to the Mac.",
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
      const exited = new Promise((resolve) => child.once("exit", resolve));
      ctx.onStop(() => { child.kill("SIGTERM"); return exited; });
      for (let tries = 0; tries < 60 && !readFileSync(log, "utf8").includes("Linked to your Mac."); tries += 1) await pause(500);
      if (!readFileSync(log, "utf8").includes("Linked to your Mac.")) fail("The cloud's side did not link to the Mac.", log);
      const token = await ctx.type("enclavis-connect remote token", { env });
      state.cloud = { port, pass: token.out.trim() };
      return [relayed.path, on.path, offered.path, paired.path, log];
    },
  },
  {
    user: `The cloud sends two of the Enclavis PA's exchanges from an hour ago with brain.observe: one in Alpha that names the staging vault password ${SECRET}, and one with no project. The owner waits for Brain.`,
    see: "Brain learns from both with the owner's model: at least one Alpha item and one Personal item. It keeps both turns, with the password as [secret].",
    run: async (ctx, state) => {
      const at = new Date(Date.now() - 3_600_000).toISOString();
      const turns = [
        { turnId: "pa-1", at, role: "user", text: `Please remember for this project: the Alpha release train leaves every second Tuesday. The staging vault password: ${SECRET} opens the test bench.`, project: state.alpha.key },
        { turnId: "pa-2", at, role: "assistant", text: "Noted. Alpha releases go out every second Tuesday.", project: state.alpha.key },
        { turnId: "pa-3", at, role: "user", text: "I always want answers written in British English, in every project. Keep that for everything I do." },
        { turnId: "pa-4", at, role: "assistant", text: "Noted. I will always answer in British English." },
      ];
      const sent = await cloud(ctx, state, "observe", "brain.observe", "commit", { source: "enclavis-pa", turns });
      if (sent.status !== 200 || sent.body.accepted?.join() !== "pa-1,pa-2,pa-3,pa-4") fail("brain.observe did not accept the four turns.", sent.path);
      const items = () => readDb(ctx, "SELECT id, project, text, sources_json FROM memory_items WHERE state = 'active'");
      const ready = () => items().some((each) => each.project === state.alpha.key) && items().some((each) => each.project === null) && readDb(ctx, "SELECT count(*) AS n FROM memory_turns")[0].n === 0;
      for (const end = Date.now() + 10 * 60_000; Date.now() < end && !ready(); await pause(10_000));
      const kept = readDb(ctx, "SELECT turn_id, session_hash, project, user_text FROM memory_kept_turns");
      const evidence = ctx.save("learned.json", JSON.stringify({ items: items(), kept }, null, 2));
      const read = await brain(ctx, "learned");
      if (!ready()) fail(`Brain did not learn both exchanges: ${read.view?.learning?.problem ?? "no problem shown"}.`, evidence, read.path);
      if (kept.length !== 2 || JSON.stringify(kept).includes(SECRET) || !kept.some((each) => each.user_text.includes("[secret]"))) fail("Brain did not keep both turns with the password hidden.", evidence);
      state.kept = kept;
      return [sent.path, evidence, read.path];
    },
  },
  {
    user: "The cloud pulls Brain from the start: brain.changes {after: null}.",
    see: "Each change says this Connect made it. Both turns come before the items that cite them; each item cites a kept turn. The Personal item and its turn have no project. Every item and turn has mode on. The password reads [secret] everywhere. The Alpha turn carries the Alpha folder and label; the Personal turn none. memory.read gives each item the itemId the cloud got and the turns it cites, each with its locator. The live answer holds 0.",
    run: async (ctx, state) => {
      const read = await changes(ctx, state, "pull-all", null);
      const all = read.body.changes, turns = all.filter((each) => each.op === "turn"), upserts = all.filter((each) => each.op === "upsert");
      const keptIds = state.kept.map((each) => each.turn_id).sort();
      if (read.body.paused !== false || !ownOrigin(read.body)) fail("A change does not say this Connect made it.", read.path);
      if (read.body.held !== 0) fail("The live brain.changes does not say it holds 0.", read.path);
      if (turns.map((each) => each.turnId).sort().join() !== keptIds.join() || !turns.every((each) => /^[0-9a-f]{64}$/.test(each.sessionId) && each.agentId === "enclavis-pa")) fail("The cloud did not get both kept turns.", read.path);
      if (![...turns, ...upserts].every((each) => each.mode === "on")) fail("A turn or item does not carry mode on.", read.path);
      for (const upsert of upserts) {
        const cited = upsert.item.sources ?? [];
        if (!cited.length || !cited.every((ref) => turns.some((each) => each.turnId === ref.turnId && each.sessionId === ref.sessionId && each.seq < upsert.seq))) fail("An item does not cite a turn sent before it.", read.path);
      }
      const personal = upserts.find((each) => each.item.project === null), personalTurn = turns.find((each) => each.project === null);
      if (personal === undefined || personal.item.projectFolder !== null || personalTurn === undefined || personalTurn.user.includes("British English") === false) fail("The Personal item and its turn did not come with no project.", read.path);
      if (JSON.stringify(read.body).includes(SECRET) || !turns.some((each) => each.user.includes("[secret]"))) fail("The password left the Mac.", read.path);
      const alphaTurn = turns.find((each) => each.project === state.alpha.key);
      if (alphaTurn?.projectFolder !== state.alpha.folder || alphaTurn.projectLabel !== "Alpha" || personalTurn.projectFolder !== null || personalTurn.projectLabel !== null) fail("A turn does not carry its project folder and label.", read.path);
      const listed = await brain(ctx, "read-sync-ids");
      for (const upsert of upserts) {
        const shown = listed.view?.items?.find((each) => each.syncItemId === upsert.item.itemId);
        const want = upsert.item.sources.map(({ turnId, sessionId }) => ({ turnId, sessionId, locator: `turn://${sessionId}/${turnId}` }));
        if (shown === undefined || shown.syncItemId !== `mac-${read.body.origin.slice(8)}:${shown.id}` || JSON.stringify(shown.sources) !== JSON.stringify(want)) fail("memory.read does not give an item the itemId brain.changes sent, or its sources with locators.", listed.path, read.path);
      }
      const first = alphaTurn;
      const one = await brain(ctx, "read-turn", { turnId: first.turnId });
      if (one.view?.schema !== "MemoryTurnV1" || one.view.turnId !== first.turnId || one.view.sessionId !== first.sessionId || one.view.locator !== `turn://${first.sessionId}/${first.turnId}` || one.view.user !== first.user || one.view.projectFolder !== state.alpha.folder) fail("memory.read by turnId does not give the turn, its locator and its folder.", one.path);
      state.cursor = read.body.cursor;
      state.origin = read.body.origin;
      state.personalTurn = personalTurn.turnId;
      state.personalItems = readDb(ctx, "SELECT id FROM memory_items WHERE state = 'active' AND project IS NULL").map((each) => each.id);
      return [read.path, listed.path, one.path];
    },
  },
  {
    user: "Control: the owner turns Sync Brain with Enclavis off: memory.change {op: cloud_sync, enabled: false}. The cloud asks for changes, then sends an item with brain.apply. While it is off, the owner forgets every Personal item, and the cloud asks for changes again.",
    see: "memory.read says sync is off. brain.changes answers paused, with no changes, the same cursor and held 0. brain.apply is refused with 409 brain_sync_paused, and Brain does not hold the item. After the forgets, brain.changes still sends nothing, and says it holds one change for each Personal item and one for the Personal turn.",
    run: async (ctx, state) => {
      const off = await change(ctx, "sync-off", { op: "cloud_sync", enabled: false });
      const shown = await brain(ctx, "sync-off-read");
      if (shown.view?.cloudSync !== false) fail("memory.read does not say sync is off.", shown.path);
      const paused = await changes(ctx, state, "paused-pull", state.cursor);
      if (paused.body.paused !== true || paused.body.changes.length !== 0 || paused.body.cursor !== state.cursor || paused.body.held !== 0) fail("brain.changes did not answer paused with nothing and held 0.", paused.path);
      const item = { itemId: "cloud:paused-1", text: "The paused cloud note must not land.", priority: "low", project: null, happenedAt: new Date().toISOString() };
      const refused = await cloud(ctx, state, "paused-apply", "brain.apply", "commit", { changes: [{ op: "upsert", origin: "cloud", item }] });
      if (refused.status !== 409 || refused.body?.error !== "brain_sync_paused") fail("brain.apply was not refused with brain_sync_paused.", refused.path);
      const forgot = [];
      for (const id of state.personalItems) forgot.push((await change(ctx, `forget-personal-${id}`, { op: "forget", itemId: id })).path);
      const after = await brain(ctx, "paused-brain");
      if (after.view.items.some((each) => each.text === item.text)) fail("Brain holds the item sent while paused.", after.path);
      const held = await changes(ctx, state, "paused-held", state.cursor);
      if (held.body.paused !== true || held.body.changes.length !== 0 || held.body.cursor !== state.cursor || held.body.held !== state.personalItems.length + 1) fail("brain.changes while paused does not say it holds the forgets and the turn_forget.", held.path);
      state.held = held.body.held;
      return [off.path, shown.path, paused.path, refused.path, ...forgot, after.path, held.path];
    },
  },
  {
    user: "The owner turns Sync Brain with Enclavis on again. The cloud resumes from its cursor. Then it asks memory.read for the Personal turn on the Mac.",
    see: "The cloud gets what changed while it was off: a forget for each Personal item and a turn_forget for the Personal turn, each made by this Connect, as many as the paused answer held. The Mac answers it keeps no such turn.",
    run: async (ctx, state) => {
      const on = await change(ctx, "sync-on", { op: "cloud_sync", enabled: true });
      const read = await changes(ctx, state, "resume-pull", state.cursor);
      const ops = read.body.changes;
      const forgets = ops.filter((each) => each.op === "forget"), dropped = ops.filter((each) => each.op === "turn_forget");
      if (read.body.paused !== false || read.body.origin !== state.origin || !ownOrigin(read.body)) fail("The resumed changes do not say this Connect made them.", read.path);
      if (forgets.length !== state.personalItems.length || dropped.map((each) => each.turnId).join() !== state.personalTurn) fail("The cloud did not get the forgets and the turn_forget made while it was off.", read.path);
      if (ops.length !== state.held || read.body.held !== 0) fail("The resumed changes are not the ones the paused answer held.", read.path);
      const gone = await brain(ctx, "personal-turn-gone", { turnId: state.personalTurn });
      if (gone.code === 0 || !gone.text.includes("Brain keeps no turn with this turnId")) fail("memory.read still gives the forgotten turn.", gone.path);
      state.cursor = read.body.cursor;
      return [on.path, read.path, gone.path];
    },
  },
  {
    user: `The cloud sends its own Alpha item and the turn it came from with brain.apply, origin cloud; the turn names the password ${CLOUD_SECRET}, and names Alpha by another computer's project key and the Alpha folder. It also sends one change marked with this Connect's own origin. Then it sends the same changes again.`,
    see: "Brain applies the item and the turn, ignores the change marked as its own, and refuses nothing. Brain keeps the turn in Alpha. memory.read lists the item with the cloud's itemId cloud:item-1 and its turn as a source; opening that source with memory.read by turnId gives the turn with the same locator, the Alpha folder and the password as [secret]. The second send makes no copy.",
    run: async (ctx, state) => {
      const at = new Date(Date.now() - 600_000).toISOString(), sessionId = "c".repeat(64);
      state.cloudTurn = "cloud-turn-1";
      state.cloudText = "Alpha demos run on the second floor screen.";
      const sent = [
        { op: "turn", origin: "cloud", mode: "on", turnId: state.cloudTurn, sessionId, agentId: "enclavis-pa", at, project: "registered:peer-alpha:/peer/Alpha", projectFolder: state.alpha.folder, user: `Alpha demos run on the second floor screen. The demo login password: ${CLOUD_SECRET}`, assistant: "Noted." },
        { op: "upsert", origin: "cloud", mode: "on", item: { itemId: "cloud:item-1", text: state.cloudText, topic: "Demos", priority: "high", project: state.alpha.key, projectFolder: state.alpha.folder, happenedAt: at, agents: ["opencode"], sources: [{ turnId: state.cloudTurn, sessionId }] } },
        { op: "upsert", origin: state.origin, mode: "on", item: { itemId: "cloud:echo-1", text: "A change marked as this Mac's own must be ignored.", priority: "low", project: null, happenedAt: at } },
      ];
      const first = await cloud(ctx, state, "apply-1", "brain.apply", "commit", { changes: sent });
      if (first.status !== 200 || first.body?.schema !== "BrainAppliedV1" || first.body.applied !== 2 || first.body.ignored !== 1 || first.body.refused.length) fail("brain.apply did not apply 2 and ignore 1.", first.path);
      const read = await brain(ctx, "applied-brain");
      const listed = read.view.items.filter((each) => each.text === state.cloudText);
      if (listed.length !== 1 || listed[0].project !== state.alpha.key || read.view.items.some((each) => each.text.includes("must be ignored"))) fail("memory.read does not list the cloud's item once, or lists the ignored one.", read.path);
      const source = listed[0].sources?.[0];
      if (listed[0].syncItemId !== "cloud:item-1" || listed[0].sources.length !== 1 || source.turnId !== state.cloudTurn || source.sessionId !== sessionId || source.locator !== `turn://${sessionId}/${state.cloudTurn}`) fail("memory.read does not give the cloud's item its own itemId and its turn as a source.", read.path);
      const one = await brain(ctx, "read-cloud-turn", { turnId: source.turnId });
      if (one.view?.schema !== "MemoryTurnV1" || one.view.locator !== source.locator || one.view.project !== state.alpha.key || one.view.projectFolder !== state.alpha.folder || one.view.user.includes(CLOUD_SECRET) || !one.view.user.includes("[secret]")) fail("Opening the source does not give the cloud's turn in Alpha with the password hidden.", one.path);
      const second = await cloud(ctx, state, "apply-2", "brain.apply", "commit", { changes: sent });
      const again = await brain(ctx, "applied-again");
      const rows = readDb(ctx, "SELECT count(*) AS n FROM memory_kept_turns WHERE turn_id = ?", state.cloudTurn)[0].n;
      if (second.status !== 200 || again.view.items.filter((each) => each.text === state.cloudText).length !== 1 || rows !== 1) fail("The second send made a copy.", second.path, again.path);
      return [first.path, read.path, one.path, second.path, again.path];
    },
  },
  {
    user: "The cloud resumes from its cursor. Then the owner forgets the cloud's item on the Mac, and the cloud resumes again.",
    see: "The first resume holds nothing: what the cloud sent does not come back. After the forget, the cloud gets a forget under its own itemId cloud:item-1 and a turn_forget for its turn, each made by this Connect.",
    run: async (ctx, state) => {
      const quiet = await changes(ctx, state, "no-echo", state.cursor);
      if (quiet.body.changes.length !== 0 || JSON.stringify(quiet.body.changes).includes("cloud")) fail("brain.changes sent the cloud's own changes back.", quiet.path);
      const id = readDb(ctx, "SELECT id FROM memory_items WHERE sync_item_id = 'cloud:item-1'")[0]?.id;
      const forgot = await change(ctx, "forget-cloud-item", { op: "forget", itemId: id });
      const after = await changes(ctx, state, "after-forget-cloud", quiet.body.cursor);
      const ops = after.body.changes.map((each) => `${each.op}:${each.itemId ?? each.turnId}`);
      if (!ownOrigin(after.body) || ops.join() !== `forget:cloud:item-1,turn_forget:${state.cloudTurn}`) fail("The cloud did not get the forget under its own id and the turn_forget.", after.path);
      state.cursor = after.body.cursor;
      return [quiet.path, forgot.path, after.path];
    },
  },
  {
    user: "The cloud moves in an item the member kept before linking this Mac, with brain.import under its own itemId cloud:import-1. It resumes from its cursor, then sends the same import again.",
    see: "Brain imports the item once and keeps the cloud's id and origin. The resume holds nothing: the imported item does not go back. memory.read lists it under syncItemId cloud:import-1 with no sources. The second import counts it as a duplicate.",
    run: async (ctx, state) => {
      const item = { itemId: "cloud:import-1", text: "The member keeps a paper diary for travel plans.", topic: "Travel", priority: "medium", projectFolder: null, happenedAt: new Date(Date.now() - 86_400_000).toISOString() };
      const moved = await cloud(ctx, state, "import", "brain.import", "commit", { items: [item] });
      if (moved.status !== 200 || moved.body?.imported !== 1) fail("brain.import did not move the item in.", moved.path);
      const row = readDb(ctx, "SELECT i.sync_item_id, i.sync_origin, c.origin FROM memory_items i JOIN memory_changes c ON c.item_id = i.id WHERE i.text = ?", item.text);
      const evidence = ctx.save("imported.json", JSON.stringify(row, null, 2));
      if (row.length !== 1 || row[0].sync_item_id !== "cloud:import-1" || row[0].sync_origin !== "cloud" || row[0].origin !== "cloud") fail("Brain did not keep the imported item with the cloud's id and origin.", evidence);
      const quiet = await changes(ctx, state, "import-no-echo", state.cursor);
      if (quiet.body.changes.length !== 0 || Number(quiet.body.cursor) <= Number(state.cursor)) fail("brain.changes sent the imported item back, or its change was never logged.", quiet.path);
      const shown = await brain(ctx, "imported-brain");
      const one = shown.view?.items?.find((each) => each.text === item.text);
      if (one?.syncItemId !== "cloud:import-1" || !Array.isArray(one.sources) || one.sources.length !== 0) fail("memory.read does not list the imported item under its cloud id with no sources.", shown.path);
      const again = await cloud(ctx, state, "import-again", "brain.import", "commit", { items: [item] });
      if (again.body?.imported !== 0 || again.body.duplicates !== 1) fail("The second import made a copy.", again.path);
      state.cursor = quiet.body.cursor;
      return [moved.path, evidence, quiet.path, shown.path, again.path];
    },
  },
  {
    user: `The cloud sends 45 Personal notes with brain.apply in two calls, as the remote takes at most 128 KiB a request: about 41,000 tokens in all, past the 40,000 tokens at which Brain shortens its notes. Two are the same note, "${DUPLICATE}", under the cloud's ids cloud:dup-a and cloud:dup-b. The owner waits for Brain to shorten its notes. Then the cloud resumes from its cursor.`,
    see: "Brain's reflector merges the two notes into the one its model names first. The cloud gets a forget under its own id for the other, made by this Connect, and no forget under a Mac id.",
    run: async (ctx, state) => {
      const at = new Date(Date.now() - 7_200_000).toISOString();
      const shelf = (n) => `Locker ${n} in the north office holds spare cables. Shelf list: ${Array.from({ length: 500 }, (_, tag) => `L${n}-${tag + 1}`).join(" ")}`.slice(0, 3700);
      const notes = Array.from({ length: 43 }, (_, n) => ({ itemId: `cloud:note-${n + 1}`, text: shelf(n + 1), topic: "Storage" }));
      const sent = [...notes, { itemId: "cloud:dup-a", text: DUPLICATE, topic: "Parking" }, { itemId: "cloud:dup-b", text: DUPLICATE, topic: "Parking" }]
        .map((item) => ({ op: "upsert", origin: "cloud", mode: "on", item: { ...item, priority: "medium", project: null, happenedAt: at, agents: ["opencode"] } }));
      const applied = [await cloud(ctx, state, "apply-notes-1", "brain.apply", "commit", { changes: sent.slice(0, 22) }), await cloud(ctx, state, "apply-notes-2", "brain.apply", "commit", { changes: sent.slice(22) })];
      if (applied.some((each) => each.status !== 200 || each.body.refused.length) || applied.reduce((sum, each) => sum + (each.body?.applied ?? 0), 0) !== sent.length) fail("brain.apply did not apply the 45 notes.", ...applied.map((each) => each.path));
      const left = () => readDb(ctx, "SELECT sync_item_id, origin FROM memory_items WHERE sync_item_id IN ('cloud:dup-a', 'cloud:dup-b')");
      for (const end = Date.now() + 10 * 60_000; Date.now() < end && left().length !== 1; await pause(10_000));
      const evidence = ctx.save("merged.json", JSON.stringify(left(), null, 2));
      if (left().length !== 1 || left()[0].origin !== "reflector") fail("Brain's reflector did not merge cloud:dup-a and cloud:dup-b into one note.", evidence);
      const gone = left()[0].sync_item_id === "cloud:dup-a" ? "cloud:dup-b" : "cloud:dup-a";
      const after = await changes(ctx, state, "after-merge", state.cursor);
      const forgets = after.body.changes.filter((each) => each.op === "forget").map((each) => each.itemId);
      if (!ownOrigin(after.body) || forgets.join() !== gone) fail(`The cloud did not get the forget under its own id ${gone}.`, after.path);
      state.cursor = after.body.cursor;
      return [...applied.map((each) => each.path), evidence, after.path];
    },
  },
  {
    user: "The owner sets the Enclavis PA to private. The cloud pulls Brain from the start again.",
    see: "The PA's Alpha items and turn are still sent, now with mode private.",
    run: async (ctx, state) => {
      const quiet = await change(ctx, "pa-private", { op: "mode", agentId: "enclavis-pa", mode: "private" });
      const read = await changes(ctx, state, "pull-private", null);
      const pa = read.body.changes.filter((each) => each.op === "turn" && each.agentId === "enclavis-pa" || each.op === "upsert" && each.item.agents.includes("enclavis-pa"));
      if (!pa.some((each) => each.op === "turn") || !pa.some((each) => each.op === "upsert") || !pa.every((each) => each.mode === "private") || !ownOrigin(read.body)) fail("The private PA's items and turns did not come with mode private.", read.path);
      if (!read.body.changes.filter((each) => each.mode !== undefined).every((each) => modes.includes(each.mode))) fail("A change carries an unknown mode.", read.path);
      state.cursor = read.body.cursor;
      return [quiet.path, read.path];
    },
  },
  {
    user: "The owner forgets everything: memory.change {op: forget_all}. The cloud resumes, and asks the Mac for the Alpha turn.",
    see: "The cloud gets exactly one forget_all, made by this Connect. Brain keeps no turn.",
    run: async (ctx, state) => {
      const all = await change(ctx, "forget-all", { op: "forget_all" });
      const read = await changes(ctx, state, "after-forget-all", state.cursor);
      if (JSON.stringify(read.body.changes.map(({ op }) => op)) !== '["forget_all"]' || !ownOrigin(read.body)) fail("The cloud did not get exactly one forget_all.", read.path);
      const alpha = state.kept.find((each) => each.project !== null).turn_id;
      const gone = await brain(ctx, "alpha-turn-gone", { turnId: alpha });
      const left = readDb(ctx, "SELECT count(*) AS n FROM memory_kept_turns")[0].n;
      if (gone.code === 0 || left !== 0) fail("Brain still keeps a turn after forget_all.", gone.path);
      return [all.path, read.path, gone.path];
    },
  },
];
