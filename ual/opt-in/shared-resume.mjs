// Explicit packaged runner entry only: UAL_SHARED_RESUME=1, shared-resume --dir <empty private root>.
// Run preflight before scratch(), passing the same state to beforeStart and the steps.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, createReadStream, lstatSync, mkdirSync, rmdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual as equal } from "node:util";
import { connectModel } from "../journeys/brain-live.mjs";
import { verifiedCodex } from "../lib/delegation.mjs";
import { projection } from "../lib/opencode-projection.mjs";
import { scratchControl } from "../lib/private-source.mjs";
import { fail, repo } from "../lib/scratch.mjs";

export const title = "Resume the exact managed Codex thread with a decision from OpenCode";
export const needs = ["opencode", "codex"];
const name = "shared-resume";
const model = "gpt-6-luna";
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const sha = value => createHash("sha256").update(value).digest("hex");
const consent = ctx => join(ctx.home, ".enclavis-resume.json");
const stat = path => lstatSync(path, { throwIfNoEntry: false });
const label = () => `Fern${randomBytes(10).toString("hex")}`;
// The runner sets umask 077 externally. Probe it with a 0777 mkdir instead of process.umask(), which briefly changes it.
function checkUmask(dir) {
  const probe = join(dir, `.umask-${randomBytes(8).toString("hex")}`);
  mkdirSync(probe, { mode: 0o777 });
  try {
    const info = lstatSync(probe);
    if (!info.isDirectory() || (info.mode & 0o7777) !== 0o700) fail("Expected umask 077.");
  } finally { rmdirSync(probe); }
}
// Attachment may atomically replace the config, which changes its inode, so only path, owner, type, links and mode are pinned.
function scratchConfig(state, what) {
  const { path, parents } = state.codexConfig ?? {}, info = path && lstatSync(path, { throwIfNoEntry: false });
  if (!info?.isFile() || realpathSync(path) !== path || info.nlink !== 1 || info.uid !== process.getuid() || (info.mode & 0o7777) !== 0o644)
    fail(`${what}: scratch Codex config is not the same canonical owner 0644 single-link regular file.`);
  for (const dir of parents) {
    const parent = lstatSync(dir, { throwIfNoEntry: false });
    if (!parent?.isDirectory() || realpathSync(dir) !== dir || parent.uid !== process.getuid() || (parent.mode & 0o7777) !== 0o700)
      fail(`${what}: expected private 0700 scratch Codex parents.`);
  }
}

async function checkDaemon(path, expected) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  if (hash.digest("hex") !== expected) fail("Packaged Connect does not match UAL_SIDECAR_SHA256.");
}

export async function preflight(state) {
  const [selected, flag, root] = process.argv.slice(2), env = process.env;
  if (process.argv[1] !== join(repo, "ual/run.mjs") || process.argv.length !== 5 || selected !== name || flag !== "--dir" ||
      process.platform !== "darwin" || env.UAL_SHARED_RESUME !== "1" || !root?.startsWith("/"))
    fail("Run shared-resume alone on macOS with UAL_SHARED_RESUME=1 and --dir.");
  const dir = stat(root);
  if (!dir?.isDirectory() || dir.uid !== process.getuid() || dir.mode & 0o077 || realpathSync(root) !== root || readdirSync(root).length)
    fail("Expected an empty, canonical, owner-private run directory.");
  if (env.UAL_ZEN_MODEL || env.UAL_DELEGATION_MODEL !== model || !env.UAL_DELEGATION_FILE?.startsWith("/") ||
      !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/v1$/.test(env.UAL_DELEGATION_URL ?? "") || !URL.canParse(env.UAL_DELEGATION_URL))
    fail(`Requires the approved Connect subscription delegation for ${model} on loopback.`);
  if (!/^phoneual\.[a-f0-9]{32}$/.test(env.ENCLAVIS_CONNECT_KEYCHAIN_SERVICE ?? "") || !/^[a-f0-9]{64}$/.test(env.UAL_SIDECAR_SHA256 ?? "") ||
      !env.UAL_OPENCODE?.startsWith("/") || !env.UAL_CODEX?.startsWith("/"))
    fail("Missing isolated keychain namespace, approved daemon digest or explicit OpenCode and Codex binaries.");
  for (const file of ["connectd-macos-arm64", "conductor-runtime.cjs", "conductor-runtime-manifest.json"])
    if (!stat(join(repo, "artifacts", file))?.isFile()) fail(`Missing packaged artifact: ${file}.`);
  await checkDaemon(join(repo, "artifacts/connectd-macos-arm64"), env.UAL_SIDECAR_SHA256);
  state.approved = { dir: join(root, name), daemon: env.UAL_SIDECAR_SHA256, endpoint: env.UAL_DELEGATION_URL,
    codex: realpathSync(env.UAL_CODEX), opencode: realpathSync(env.UAL_OPENCODE) };
}

export async function beforeStart(ctx, state) {
  ctx.checkIsolation();
  const { approved } = state, bin = join(ctx.bin, "codex"), home = join(ctx.home, ".codex");
  if (approved?.dir !== ctx.dir || ctx.daemonPid || ctx.home === userInfo().homedir || ctx.home !== join(ctx.dir, "home") ||
      ctx.data !== join(ctx.dir, "data") || ctx.work !== join(ctx.home, "work") || ctx.env.HOME !== ctx.home || ctx.env.CODEX_HOME ||
      ctx.env.XDG_DATA_HOME !== join(ctx.home, ".local/share") || ctx.env.XDG_CONFIG_HOME !== join(ctx.home, ".config") ||
      ctx.env.ENCLAVIS_CONNECT_KEYCHAIN_SERVICE !== process.env.ENCLAVIS_CONNECT_KEYCHAIN_SERVICE || stat(consent(ctx)) ||
      !equal(readdirSync(ctx.work), [".git"]) || !lstatSync(join(ctx.work, ".git")).isDirectory() || stat(join(ctx.data, "connect.sqlite")))
    fail("Expected a fresh scratch daemon, HOME and disposable Git project.");
  if (!ctx.delegatedModels?.includes(`connect-delegation/${model}`) || approved.endpoint !== process.env.UAL_DELEGATION_URL ||
      new URL(approved.endpoint).port === ctx.env.ENCLAVIS_CONNECT_HARNESS_PORT || realpathSync(home) !== home || !verifiedCodex(ctx) ||
      realpathSync(process.env.UAL_CODEX) !== approved.codex || realpathSync(join(ctx.bin, "opencode")) !== approved.opencode)
    fail("Missing verified Luna delegation or unexpected scratch harnesses.");
  await checkDaemon(ctx.env.ENCLAVIS_CONNECT_SIDECAR, approved.daemon);

  // scratch() wires direct delegation by default. Remove those routes before even probing the binaries.
  unlinkSync(bin);
  symlinkSync(approved.codex, bin);
  unlinkSync(join(ctx.env.XDG_CONFIG_HOME, "opencode/opencode.json"));
  unlinkSync(join(ctx.home, ".pi/agent/models.json"));
  const config = join(home, "config.toml");
  unlinkSync(config);
  state.codexConfig = { path: config, parents: [ctx.home, home] };
  for (const dir of state.codexConfig.parents) {
    const info = lstatSync(dir);
    if (!info.isDirectory() || realpathSync(dir) !== dir || info.uid !== process.getuid() || (info.mode & 0o7777) !== 0o700)
      fail("Expected private 0700 scratch Codex parents.");
  }
  checkUmask(home);
  writeFileSync(config, `cli_auth_credentials_store = "file"\nmcp_oauth_credentials_store = "file"\nmodel = "${model}"\n`, { flag: "wx", mode: 0o600 });
  chmodSync(config, 0o644);
  scratchConfig(state, "Created");
  ctx.env.CODEX_HOME = home;
  if (process.env.ENCLAVIS_RESUME_DIAG === "1") ctx.env.ENCLAVIS_RESUME_DIAG = "1";
  ctx.env.OPENCODE_DISABLE_MODELS_FETCH = "1";
  if (!/^(?:opencode\s+)?v?2\.5\.1$/.test((await command(ctx, "OpenCode version", "opencode --version")).out.trim())) fail("Requires OpenCode 2.5.1.");
  if (!/^(?:codex-cli\s+)?0\.177\.3$/.test((await command(ctx, "Codex version", "codex --version")).out.trim())) fail("Requires Codex CLI 0.177.3.");
}

// Never save commands, raw transcripts, consent contents or JSON parser excerpts as evidence.
function parse(text, what) {
  try { return JSON.parse(text); } catch { fail(`${what}: invalid JSON.`); }
}

async function command(ctx, what, line) {
  ctx.checkIsolation();
  const result = await ctx.type(`exec ${line}`);
  if (result.code !== 0) {
    const transport = what.startsWith("Read linked native history (") && ctx.env.ENCLAVIS_RESUME_DIAG === "1" && result.err?.split("\n").includes("Resume diagnostic: transport");
    fail(`${what} failed (exit ${result.code}${transport ? ", transport" : ""}).`);
  }
  return result;
}

function database(ctx, path) {
  ctx.checkIsolation();
  const file = lstatSync(path);
  if (!path.startsWith(`${ctx.dir}/`) || realpathSync(path) !== path || !file.isFile() || file.nlink !== 1 || file.uid !== process.getuid())
    fail("Expected an isolated scratch database.");
  return new DatabaseSync(path, { readOnly: true, timeout: 5000 });
}

function rows(ctx, sql, ...args) {
  const db = database(ctx, join(ctx.data, "connect.sqlite"));
  try { return db.prepare(sql).all(...args); } finally { db.close(); }
}

async function restartFence(ctx, state) {
  const dbPath = join(ctx.data, "connect.sqlite");
  const prefix = state.prefix;
  if (!prefix || typeof prefix.identity !== "string" || typeof prefix.length !== "number" || typeof prefix.digest !== "string")
    fail("Missing Codex rollout prefix.");
  const fileIdentity = (path) => {
    const info = lstatSync(path, { bigint: true });
    if (!info.isFile() || realpathSync(path) !== path || info.nlink !== 1n) fail(`Unsafe file: ${path}`);
    return { identity: `${path}:${info.dev}:${info.ino}`, size: info.size };
  };
  const rolloutSnap = () => {
    const root = join(ctx.env.CODEX_HOME, "sessions");
    const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.name.startsWith("rollout-"));
    const file = files[0];
    if (files.length !== 1 || !file.isFile() || !file.name.endsWith(`-${state.codex}.jsonl`)) fail("Expected only the original Codex rollout.");
    const path = join(file.parentPath, file.name);
    const { identity, size } = fileIdentity(path);
    if (size > 32n * 1024n * 1024n) fail("Unsafe Codex rollout.");
    const bytes = readFileSync(path);
    return { identity, length: bytes.length, digest: sha(bytes) };
  };
  const snap = () => ({
    db: fileIdentity(dbPath).identity,
    invocations: rows(ctx, "SELECT invocation_id FROM invocations ORDER BY invocation_id"),
    attempts: rows(ctx, "SELECT invocation_id,position,status FROM invocation_attempts ORDER BY invocation_id,position"),
    rollout: rolloutSnap(),
  });
  const check = (label, current, expected) => {
    if (!equal(current.db, expected.db)) fail(`${label}: scratch database replaced.`);
    if (!equal(current.invocations, expected.invocations)) fail(`${label}: invocations changed.`);
    if (!equal(current.attempts, expected.attempts)) fail(`${label}: invocation attempts changed.`);
    if (!equal(current.rollout, expected.rollout)) fail(`${label}: Codex rollout changed.`);
  };
  const validPid = (pid) => Number.isSafeInteger(pid) && pid > 0;

  const before = snap();
  if (!equal(before.rollout, { identity: prefix.identity, length: prefix.length, digest: prefix.digest }))
    fail("Codex rollout differs from recorded prefix before restart.");
  const oldPid = ctx.daemonPid;
  if (!validPid(oldPid)) fail("Missing daemon PID before restart.");

  await ctx.stopConnect({ graceful: true });
  await checkDaemon(ctx.env.ENCLAVIS_CONNECT_SIDECAR, state.approved.daemon);
  check("stopped", snap(), before);

  await ctx.start();
  const newPid = ctx.daemonPid;
  if (!validPid(newPid)) fail("Missing daemon PID after restart.");
  if (newPid === oldPid) fail("Daemon PID unchanged after restart.");
  check("restarted", snap(), before);

  return [oldPid, newPid];
}

async function change(ctx, action, input, expected) {
  const plan = await scratchControl(ctx, action, "prepare", input);
  const { planId, planDigest } = plan;
  if (plan.status !== "ready" || !planId || !planDigest || plan.command?.kind !== input.kind ||
      plan.command.agentId !== input.agentId || plan.command.connectionId !== input.connectionId || plan.skillsToAdd?.length)
    fail(`No matching scratch ${input.kind} plan.`);
  const result = await scratchControl(ctx, action, "commit", { planId, planDigest, decision: "approve" }, true);
  if (result.status !== expected || result.planId !== planId || result.planDigest !== planDigest) fail(`Scratch ${input.kind} was not ${expected}.`);
  return result;
}

async function setup(ctx, state) {
  const projects = async () => (await scratchControl(ctx, "projects.read", "query", {})).projects;
  if ((await projects()).length || rows(ctx, `SELECT 1 FROM model_connections UNION ALL SELECT 1 FROM session_projects
    UNION ALL SELECT 1 FROM tool_connections UNION ALL SELECT 1 FROM attachments WHERE agent_id IN ('codex','opencode')`).length)
    fail("Scratch Connect already has a project, connection, harness attachment or session permission.");
  await command(ctx, "Register disposable project", "enclavis-connect projects add Ledger .");
  const registered = await projects(), project = registered[0];
  if (registered.length !== 1 || project.folder !== ctx.work || project.name !== "Ledger" || !uuid.test(project.projectId))
    fail("Ledger did not register at the exact scratch folder.");
  state.projectId = project.projectId;
  state.scope = `registered:${project.projectId}:${ctx.work}`;
  state.project = `sessions:2:${sha(join(ctx.work, ".git"))}:${state.scope}`;
  ctx.onStop(async () => {
    if (!equal(await projects(), registered)) fail("Disposable registration changed before cleanup.");
    await command(ctx, "Remove Ledger", "enclavis-connect projects remove Ledger");
  });

  // The existing private setup owns the delegation. It also connects Microsoft Learn for
  // the real attachment tool checks; a registered Codex launch supplies a Connect MCP seat.
  for (const table of ["tool_connections", "model_connections"]) ctx.onStop(async () => {
    for (const { connectionId } of rows(ctx, `SELECT connection_id AS connectionId FROM ${table} WHERE lifecycle_state = 'connected'`))
      await change(ctx, "connections.disconnect", { kind: "disconnect", connectionId }, "applied");
  });
  for (const agentId of needs) ctx.onStop(async () => {
    if (rows(ctx, "SELECT 1 FROM attachments WHERE agent_id = ? AND lifecycle_state = 'attached'", agentId).length)
      await change(ctx, "agents.attach", { kind: "detach", agentId }, "detached");
  });
  const paths = await connectModel(ctx, model);
  const models = rows(ctx, `SELECT connection_id AS id, generation, endpoint, provider, model_key AS model, credential_kind AS kind,
    enabled, lifecycle_state AS status FROM model_connections`);
  const route = models[0];
  if (models.length !== 1 || route.endpoint !== state.approved.endpoint || route.provider !== "openai-compatible" || route.kind !== "api_key" ||
      route.model !== model || !route.enabled || route.status !== "connected") fail("Missing sole scratch-managed Luna delegation.");
  state.route = route;
  checkUmask(ctx.home);
  scratchConfig(state, "Before attachment");
  const { verification } = await change(ctx, "agents.attach", { kind: "attach", agentId: "codex" }, "applied");
  if (verification?.modelCanary !== "pass" || verification.mcpToolCanary !== "pass" || verification.attachmentMode !== "model_and_tools")
    fail("Managed Codex did not verify both the model and Connect server.");
  scratchConfig(state, "After attachment");
  checkUmask(ctx.home);
  const attachedConfig = rows(ctx, "SELECT config_path FROM attachments WHERE agent_id = 'codex' AND lifecycle_state = 'attached'");
  if (attachedConfig.length !== 1 || attachedConfig[0].config_path !== state.codexConfig.path ||
      realpathSync(attachedConfig[0].config_path) !== state.codexConfig.path) fail("Codex attached a different config file.");
  state.attachments = {};
  for (const agent of needs) {
    const attached = rows(ctx, `SELECT attachment_id, binary_path, config_path FROM attachments WHERE agent_id = ?
      AND lifecycle_state = 'attached' AND model_canary = 'pass' AND tool_canary = 'pass'`, agent);
    if (attached.length !== 1 || realpathSync(attached[0].binary_path) !== state.approved[agent] ||
        !realpathSync(attached[0].config_path).startsWith(`${ctx.home}/`)) fail(`Unexpected ${agent} binary, settings or attachment.`);
    state.attachments[agent] = attached[0].attachment_id;
  }

  // Only held project grants may use the subscription. Suppress ordinary Brain recall without marking sessions private.
  const scoped = await scratchControl(ctx, "projects.change", "commit", { op: "scope", kind: "model_connection", item: route.id, projects: ["Ledger"] });
  if (!scoped.onlyInProjects.some(row => row.kind === "model_connection" && row.item === route.id && equal(row.onlyIn, ["Ledger"])))
    fail("Could not restrict the subscription to Ledger.");
  await scratchControl(ctx, "trust.change", "commit", { scope: "home", key: "memory_use", value: false }, true);
  const trust = await scratchControl(ctx, "trust.read", "query", {});
  if (trust.home?.memory_use !== false || trust.home.memory_learn !== true || trust.rows.some(row =>
    row.key === "memory_use" && row.value === true || row.key === "memory_learn" && row.value === false)) fail("Expected learn-only Brain settings.");
  writeFileSync(join(ctx.work, "opencode.json"), JSON.stringify({ enabled_providers: ["enclavis-connect"], share: "disabled", automations: false,
    permissions: [{ action: "*", resource: "*", effect: "deny" }] }), { flag: "wx", mode: 0o600 });
  await command(ctx, "Enable session reading", "enclavis-connect brain sessions on --project . --confirm");
  ctx.onStop(() => command(ctx, "Revoke session reading", "enclavis-connect brain sessions off --project . --confirm"));
  if (rows(ctx, "SELECT project FROM session_projects")[0]?.project !== state.project) fail("Session consent belongs to another registration.");
  state.turns = [];
  state.calls = [];
  state.taskIds = new Set();
  return paths;
}

// model-call.ts records projectId only for grant principals. Inspect every new harness invocation,
// including failed attempts. OpenCode may make a separate title call; Codex must answer in one.
async function turn(ctx, state, agent, line) {
  const [{ cursor }] = rows(ctx, "SELECT coalesce(max(rowid), 0) AS cursor FROM invocations");
  const run = await command(ctx, `Managed ${agent} turn`, `enclavis-connect run ${line}`);
  const calls = rows(ctx, `SELECT i.invocation_id, i.attachment_id, i.lifecycle_state, i.connection_check, json_extract(i.policy_context,'$.projectId') AS project,
    json_extract(i.resource_address,'$.modelId') AS model, a.position, a.final, a.connection_id, a.connection_generation,
    a.upstream_model_id, a.status, a.terminal_class, u.invocation_id AS unreadable FROM invocations i
    LEFT JOIN invocation_attempts a USING(invocation_id) LEFT JOIN invocation_attempts_unreadable u USING(invocation_id)
    WHERE i.rowid > ?`, cursor);
  if (!run.err.includes("works in the project Ledger.") || !calls.length || (agent === "codex" && calls.length !== 1) || calls.some(c =>
      c.attachment_id !== state.attachments[agent] || c.unreadable || c.project !== state.projectId || c.model !== model ||
      c.connection_check || c.lifecycle_state !== "succeeded" || c.position !== 0 || c.final !== 1 ||
      c.connection_id !== state.route.id || c.connection_generation !== state.route.generation || c.upstream_model_id !== model ||
      c.status !== "settled" || c.terminal_class !== "success")) fail(`${agent}: missing successful project-grant Luna receipt or unexpected tool, retry or route.`);
  state.calls.push({ agent, invocations: calls.map(c => c.invocation_id) });
  return run.out.trim().split("\n").map(line => parse(line, agent));
}

async function openCode(ctx, state, field, value) {
  const prompt = `Our ${field} label is ${value}. Acknowledge with only NOTED. No tools.`;
  const events = await turn(ctx, state, "opencode", `opencode run --standalone --format json -m enclavis-connect/${model}${state.open ? ` --session ${state.open}` : " --title Ledger"} '${prompt}'`);
  const replies = events.filter(row => row.type === "text");
  const ids = new Set(events.flatMap(row => [row.sessionID, row.sessionId, row.part?.sessionID]).filter(id => id != null));
  const [session] = ids;
  if (ids.size !== 1 || !/^ses_[\w-]+$/.test(session) || (state.open && session !== state.open) || replies.length !== 1 ||
      replies[0].part?.text?.trim() !== "NOTED" || events.some(row => /^(error|tool)/.test(row.type))) fail("Expected one tool-free OpenCode acknowledgement.");
  const { prompts, tools, progress } = projection(database(ctx, join(ctx.env.XDG_DATA_HOME, "opencode/opencode.db")), ctx.work, "Ledger", session, "enclavis-connect", model);
  if (!progress.settled || progress.other || tools.length || prompts.length !== state.turns.filter(([agent]) => agent === "opencode").length + 1 || progress.answers !== prompts.length ||
      prompts.at(-1).prompt !== prompt || prompts.at(-1).reply !== "NOTED") fail("OpenCode did not settle the exact native Luna turn.");
  state.open = session;
  state.turns.push(["opencode", prompt, "NOTED"]);
}

function rollout(ctx, state) {
  const root = join(ctx.env.CODEX_HOME, "sessions");
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.name.startsWith("rollout-"));
  const file = files[0];
  if (files.length !== 1 || !file.isFile() || !file.name.endsWith(`-${state.codex}.jsonl`)) fail("Expected only the original Codex rollout.");
  const path = join(file.parentPath, file.name), info = lstatSync(path, { bigint: true });
  if (realpathSync(path) !== path || info.nlink !== 1n || info.size > 32n * 1024n * 1024n) fail("Unsafe Codex rollout.");
  const bytes = readFileSync(path), prior = state.prefix, identity = `${path}:${info.dev}:${info.ino}`;
  if (bytes.at(-1) !== 10 || (prior && (prior.identity !== identity || bytes.length <= prior.length || sha(bytes.subarray(0, prior.length)) !== prior.digest)))
    fail("Codex did not append to the unchanged native thread.");
  // The previous bytes were already checked. Require exactly one new native task, including
  // the actual user input and final answer, independently of CLI stdout and the shared read.
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(prior?.length ?? 0));
  const records = text.slice(0, -1).split("\n").map(line => parse(line, "Codex rollout"));
  const tasks = records.filter(row => row.type === "event_msg" && ["task_started", "task_complete"].includes(row.payload.type));
  const [start, end] = tasks, id = start?.payload.turn_id;
  if (tasks.length !== 2 || start.payload.type !== "task_started" || end.payload.type !== "task_complete" || !id ||
      end.payload.turn_id !== id || state.taskIds.has(id) || end.payload.error != null || end.payload.incomplete_details != null ||
      (end.payload.status != null && end.payload.status !== "completed")) fail("Missing a distinct completed Codex task on this resume.");
  if ((!prior && records[0].type !== "session_meta") || records.some(({ type, payload: p }) =>
      type === "session_meta" && (p.id !== state.codex || p.cwd !== ctx.work || p.model_provider !== "enclavis-connect" || p.forked_from_id != null || p.parent_thread_id != null) ||
      type === "turn_context" && (p.model !== model || p.cwd !== ctx.work) ||
      type === "response_item" && !["message", "reasoning"].includes(p.type) ||
      type === "event_msg" && /^(exec_command|mcp_tool_call|patch_apply|web_search)_/.test(p.type)) ||
      text.includes("Linked conversation history.") || state.turns.some(([agent, prompt]) => agent === "opencode" && text.includes(prompt)))
    fail("Unexpected Codex provider, project, tool call or copied context.");
  const [, prompt, answer] = state.turns.at(-1);
  if (answer === "UNKNOWN" && text.includes(state.pendingLabel)) fail("An unapproved OpenCode label reached the Codex rollout.");
  const items = records.slice(records.indexOf(start) + 1, records.indexOf(end)).filter(row => row.type === "response_item").map(row => row.payload);
  const users = items.filter(p => p.role === "user" && p.content?.length === 1 && p.content[0].type === "input_text" && p.content[0].text === prompt);
  const replies = items.filter(p => p.role === "assistant");
  if (users.length !== 1 || replies.length !== 1 || items.indexOf(users[0]) >= items.indexOf(replies[0]) ||
      replies[0].content?.length !== 1 || replies[0].content[0].type !== "output_text" || replies[0].content[0].text?.trim() !== answer)
    fail("Native Codex input or final answer did not match the managed turn.");
  state.taskIds.add(id);
  state.prefix = { identity, length: bytes.length, digest: sha(bytes) };
}

async function codex(ctx, state, prompt, expected) {
  const resume = state.codex ? ` resume ${state.codex}` : "";
  const events = await turn(ctx, state, "codex", `codex exec --skip-git-repo-check --sandbox read-only --json${resume} '${prompt}'`);
  const starts = events.filter(row => row.type === "thread.started"), session = starts[0]?.thread_id;
  const replies = events.filter(row => row.type === "item.completed" && row.item?.type === "agent_message");
  if (starts.length !== 1 || !uuid.test(session) || (state.codex && session !== state.codex) || replies.length !== 1 ||
      events.filter(row => row.type === "turn.completed").length !== 1 || events.some(row => row.type === "error" || row.type === "turn.failed" ||
        (row.type.startsWith("item.") && !["agent_message", "reasoning"].includes(row.item?.type)))) fail("Expected one completed tool-free turn in the exact Codex thread.");
  if (replies[0].item.text?.trim() !== expected) fail(expected === "UNKNOWN" ? "Unexpected recall without forwarding consent." :
    resume ? "Managed resume did not recall the exact OpenCode label. Check native session header, pending rollout prompt and grant admission." : "Codex seed failed.");
  state.codex = session;
  state.turns.push(["codex", prompt, expected]);
  rollout(ctx, state);
}

const member = (state, agent) => `--agent ${agent} --session ${agent === "codex" ? state.codex : state.open}`;
async function history(ctx, state, phase) {
  const events = state.turns.flatMap(([agent, question, answer]) => [{ agent, role: "user", text: question }, { agent, role: "assistant", text: answer }])
    .map((event, index) => ({ ...event, sequence: index + 1, eventId: `${state.id}:${index + 1}` }));
  for (const agent of needs) {
    const read = await command(ctx, `Read linked native history (${phase}, ${agent})`, `enclavis-connect sessions read --project . --conversation ${state.id} ${member(state, agent)}`);
    if (!equal(parse(read.out, `Shared history (${phase}, ${agent})`), { schema: "SharedSessionV1", conversationId: state.id, revision: events.length, events }))
      fail(`Linked native history (${phase}, ${agent}): changed, duplicated a turn or included an extra prompt.`);
  }
}

// Only a resume-context read clears first_seen_at for the Codex member in src330.
function linkedRead(ctx, state, expected) {
  const [row] = rows(ctx, "SELECT project, first_seen_at IS NULL AS linked FROM memory_sessions WHERE agent_id = 'codex' AND session_hash = ?", sha(state.codex));
  if (row?.project !== state.scope || row.linked !== Number(expected)) fail("Missing or unexpected exact Codex resume read in the registered project.");
}

const question = field => `What is our ${field} label? Use only the conversation, without tools. Each field has its own label, so reply only with a label given explicitly as the ${field} label. Never guess, infer, or reuse a label given for any other field. Reply with that label alone, or UNKNOWN if no ${field} label was ever given.`;
async function unlink(ctx, state) {
  if (!state.id || state.unlinked) return;
  await command(ctx, "Unlink Ledger", `enclavis-connect sessions unlink --project . --conversation ${state.id} --confirm`);
  state.unlinked = true;
}

async function resumeMarker(ctx, state) {
  const native = await rows(ctx, "SELECT last_human_digest FROM memory_sessions WHERE agent_id = ? AND session_hash = ?", "codex", sha(state.codex));
  if (native.length !== 1) fail("Expected one native Codex memory session.");
  const key = sha("connect.resume-privacy.marker/v1:session_hash\u0000" + sha(JSON.stringify(["codex", state.codex.toLowerCase(), state.projectId, ctx.work])));
  const marks = await rows(ctx, "SELECT agent_id, mode, project, no_inject FROM memory_sessions WHERE session_hash = ?", key);
  if (marks.length > 1) fail("Duplicate resume privacy markers.");
  const [mark] = marks;
  if (mark && (typeof mark.agent_id !== "string" || !/^connect\.resume-privacy\.marker\/v1:luna:[a-f0-9]{64}$/.test(mark.agent_id) ||
      mark.mode !== "private" || mark.project !== null || mark.no_inject !== 1)) fail("Resume privacy marker is malformed.");
  return { digest: native[0].last_human_digest, owner: mark ? sha(mark.agent_id) : null };
}

export const steps = [
  { setup: "Register disposable Ledger, verify managed Luna in both harnesses and turn off Brain recall.", run: setup },
  {
    user: "Start a Codex thread, give OpenCode a release label and link the two native sessions.",
    see: "Session reading alone does not reveal the label to Codex.",
    run: async (ctx, state) => {
      await codex(ctx, state, "Reply only READY. No tools.", "READY");
      state.pendingLabel = label();
      await openCode(ctx, state, "release", state.pendingLabel);
      ctx.onStop(() => unlink(ctx, state));
      for (const agent of ["codex", "opencode"]) {
        const linked = await command(ctx, `Link ${agent}`, `enclavis-connect sessions link --project . ${member(state, agent)}${state.id ? ` --conversation ${state.id}` : ""} --confirm`);
        const { conversationId } = parse(linked.out, "Link");
        if (!/^[a-f0-9]{32}$/.test(conversationId) || (state.id && conversationId !== state.id)) fail("The two sessions did not join one conversation.");
        state.id = conversationId;
      }
      await history(ctx, state, "after-link");
      if (stat(consent(ctx))) fail("Unexpected pre-existing forwarding consent.");
      await codex(ctx, state, question("release"), "UNKNOWN");
      await history(ctx, state, "before-consent");
      linkedRead(ctx, state, false);
      return ctx.save("before-consent.json", JSON.stringify({ thread: sha(state.codex), source: sha(state.open), rollout: state.prefix.digest, answer: "UNKNOWN" }));
    },
  },
  {
    user: "Preview and approve forwarding existing OpenCode turns to this Codex resume, then ask the same question.",
    see: "The original thread answers with the exact label, without a tool call.",
    run: async (ctx, state) => {
      const preview = await command(ctx, "Preview resume", `enclavis-connect sessions preview-resume --project . --conversation ${state.id} ${member(state, "codex")} --after 0 --model ${model}`);
      const expected = JSON.stringify({ project: state.project, projectId: state.projectId, folder: ctx.work, agent: "codex", session: state.codex,
        conversationId: state.id, source: "opencode", after: 0, model, forwardToModel: true });
      const path = consent(ctx);
      if (preview.out !== `${expected}\n` || !preview.err.includes("Preview only.") || stat(path)) fail("Preview did not match the owner-approved destination.");
      linkedRead(ctx, state, false);
      writeFileSync(path, preview.out, { flag: "wx", mode: 0o600 });
      const pin = lstatSync(path);
      try {
        if (!pin.isFile() || pin.uid !== process.getuid() || pin.nlink !== 1 || (pin.mode & 0o7777) !== 0o600) fail("Consent is not owner-private.");
        const release = state.pendingLabel;
        if ((await resumeMarker(ctx, state)).owner !== null) fail("Resume privacy marker existed before release.");
        await codex(ctx, state, question("release"), release);
        linkedRead(ctx, state, true);
        const first = await resumeMarker(ctx, state);
        if (first.owner === null) fail("Resume privacy marker missing after release.");
        await codex(ctx, state, "Reply only SETTLED. No tools.", "SETTLED");
        if ((await resumeMarker(ctx, state)).owner !== null) fail("Resume privacy marker was not cleared.");
        const backup = label();
        if (equal(backup, release)) fail("Expected a new backup label.");
        state.pendingLabel = backup;
        await openCode(ctx, state, "backup", backup);
        await codex(ctx, state, question("backup"), backup);
        const fresh = await resumeMarker(ctx, state);
        state.beforeRevocation = fresh;
        if (fresh.owner === null || equal(fresh.owner, first.owner)) fail("Expected a fresh resume privacy marker owner.");
      } finally {
        const now = lstatSync(path);
        if (now.ino !== pin.ino || now.dev !== pin.dev) fail("Scratch consent was replaced.");
        const changed = now.ctimeMs !== pin.ctimeMs || readFileSync(path, "utf8") !== preview.out;
        unlinkSync(path);
        if (changed) fail("Scratch consent changed.");
      }
      await history(ctx, state, "after-consent");
      return ctx.save("exact-resume.json", JSON.stringify({ model, project: sha(state.project), conversation: sha(state.id), thread: sha(state.codex),
        consent: sha(preview.out), rollout: state.prefix.digest, answer: sha(state.pendingLabel), revision: state.turns.length * 2 }));
    },
  },
  {
    user: "With forwarding revoked, give the same OpenCode session a new archive label and resume Codex again.",
    see: "The link still works for the owner. Codex cannot recall the new label.",
    run: async (ctx, state) => {
      const kept = await resumeMarker(ctx, state);
      if (!equal(kept, state.beforeRevocation) || kept.owner === null) fail("Resume privacy marker missing before restart.");
      const restartPids = await restartFence(ctx, state);
      if (!equal(await resumeMarker(ctx, state), kept)) fail("Resume privacy state changed across restart.");
      const archive = label();
      if (state.turns.some(([, prompt]) => prompt.includes(archive)) || stat(consent(ctx))) fail("Expected a new label and revoked forwarding.");
      state.pendingLabel = archive;
      await openCode(ctx, state, "archive", archive);
      await history(ctx, state, "revoked-before-resume");
      await codex(ctx, state, question("archive"), "UNKNOWN");
      if (!equal(await resumeMarker(ctx, state), kept)) fail("Resume privacy state changed on revoked turn.");
      await history(ctx, state, "revoked-after-resume");
      await unlink(ctx, state);
      return ctx.save("revoked.json", JSON.stringify({ daemon: state.approved.daemon, thread: sha(state.codex), rollout: state.prefix.digest,
        answer: "UNKNOWN", restartPids, revision: state.turns.length * 2, calls: state.calls }));
    },
  },
];
