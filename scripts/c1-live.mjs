import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { request } from "node:http";
import { runOwnedCommand } from "./bounded-io.mjs";
import { c1RunnerLegs, digest, inventoryArtifactPath, loadOrCreateState, readInventory, recordLeg, recoverRecordedLegs } from "./c1-live-state.mjs";
import { launchChromeObserver, navigateAndObserve } from "./observe-public-ui.mjs";

const root = new URL("..", import.meta.url).pathname;
const stateRoot = process.env.C1_LIVE_STATE_ROOT ?? join(homedir(), ".cache", "ec", "c1-live");
const argument = (name) => { const index = process.argv.indexOf(name); return index < 0 ? undefined : process.argv[index + 1]; };
const runId = argument("--run-id");
const through = argument("--through") ?? "daemon";
const inventoryPath = argument("--inventory") ?? join(root, "artifacts", "release-inventory.json");
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const fail = (message) => { throw new Error(`C1-LIVE ${message}`); };
const requireFile = (path, label) => { if (!existsSync(path)) fail(`${label} is missing`); return path; };
const modelEndpoint = process.env.C1_LIVE_MODEL_ENDPOINT ?? "http://127.0.0.1:9601/v1";
const modelKeyPath = process.env.C1_LIVE_MODEL_KEY_FILE ?? join(homedir(), ".config", "opencode-go", "luna.key");
const toolSource = process.env.C1_LIVE_TOOL_SOURCE ?? "http://127.0.0.1:9500/mcp";
// The witness is outside Connect. It mints a fresh word only for a real MCP
// tool call, so an agent's answer can be checked against the source's own log.
const toolWitnessLog = process.env.C1_LIVE_TOOL_WITNESS_LOG ?? join(homedir(), ".cache", "enclavis-work", "live-c1", "tool-witness.jsonl");
const jsonStatus = async (socket) => new Promise((resolve, reject) => {
  const call = request({ socketPath: socket, path: "/v1/control/status", method: "GET" }, (response) => {
    let body = ""; response.setEncoding("utf8"); response.on("data", (chunk) => { body += chunk; }); response.on("end", () => {
      if (response.statusCode !== 200) return reject(new Error(`control status returned ${response.statusCode}`));
      try { resolve(JSON.parse(body)); } catch (error) { reject(new Error("control status was not JSON", { cause: error })); }
    });
  });
  call.on("error", reject); call.end();
});
const controlJson = async (socket, path, method = "POST", value) => new Promise((resolve, reject) => {
  const body = value === undefined ? undefined : JSON.stringify(value);
  const call = request({ socketPath: socket, path, method, headers: body === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (response) => {
    let text = ""; response.setEncoding("utf8"); response.on("data", (chunk) => { text += chunk; }); response.on("end", () => {
      if (response.statusCode !== 200) return reject(new Error(`control ${path} returned ${response.statusCode}`));
      try { resolve(JSON.parse(text)); } catch (error) { reject(new Error(`control ${path} was not JSON`, { cause: error })); }
    });
  });
  call.on("error", reject); if (body !== undefined) call.write(body); call.end();
});
const until = async (label, predicate, timeoutMs = 30_000) => {
  const deadline = Date.now() + timeoutMs; let latest;
  while (Date.now() < deadline) { latest = await predicate(); if (latest) return latest; await wait(100); }
  const diagnostic = latest === undefined ? "<no rendered state>" : JSON.stringify(latest).slice(0, 300);
  fail(`${label} did not settle: ${diagnostic}`);
};
const useDesktop = async (act) => {
  const ticket = await controlJson(state.paths.socket, "/v1/control/browser-ticket");
  if (typeof ticket?.origin !== "string" || typeof ticket?.ticket !== "string") fail("installed daemon did not issue a browser ticket");
  const observer = await launchChromeObserver({ headless: true });
  try {
    await navigateAndObserve(observer, `${ticket.origin}/#ticket=${ticket.ticket}`, ["Your agents"]);
    return await act(observer);
  } finally { await observer.close(); }
};
const typeIn = async (observer, id, value) => {
  await observer.cdp.evaluate(`document.getElementById(${JSON.stringify(id)})?.focus()`);
  await observer.cdp.send("Input.insertText", { text: value });
};
const connectionPage = async (observer) => JSON.parse(await observer.cdp.evaluate(`JSON.stringify({
  connections: document.querySelector("#connections")?.textContent ?? "",
  catalogue: document.querySelector("#catalogue")?.textContent ?? "",
  sources: [...document.querySelectorAll("#connection-list li")].map((row) => row.textContent.replace(/\\s+/g, " ").trim()),
  modelPlan: document.querySelector("#model-plan")?.hidden === false,
  modelMessage: document.querySelector("#model-message")?.textContent ?? "",
  toolPlan: document.querySelector("#tool-plan")?.hidden === false,
  toolMessage: document.querySelector("#tool-message")?.textContent ?? ""
})`));
const agentPage = async (observer) => JSON.parse(await observer.cdp.evaluate(`JSON.stringify({
  agents: [...document.querySelectorAll("#agent-list li")].map((row) => ({ text: row.textContent.replace(/\\s+/g, " ").trim(), id: row.querySelector("button")?.dataset.agentId ?? "", action: row.querySelector("button")?.dataset.agentAction ?? "" })),
  plan: document.querySelector("#agent-plan")?.hidden === false,
  message: document.querySelector("#agent-message")?.textContent ?? ""
})`));
const catalogueCount = (catalogue, kind) => {
  const singular = kind.replace(/s$/, "");
  const count = new RegExp(`(\\d+) ${singular}s?`, "i").exec(catalogue)?.[1];
  if (count === undefined) fail(`Desktop did not render a ${kind} catalogue count`);
  return Number(count);
};

const inventory = readInventory(inventoryPath);
const commitSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
if (!runId) fail("requires --run-id <lowercase-id>");
if (!["preflight", "install", "daemon", "model_connection", "tool_source", "agent_attachment", "native_exchange"].includes(through)) fail(`does not implement --through ${through} yet`);
let state = loadOrCreateState({ stateRoot, runId, commitSha, inventory });
state = recoverRecordedLegs({ stateRoot, runId });
const artifact = (suffix) => {
  try { return inventoryArtifactPath({ root, inventory, suffix }); } catch (error) { fail(error instanceof Error ? error.message.replace(/^C1 runner /, "") : String(error)); }
};
// macOS Keychain authorization belongs to the logged-in session and rejects a
// fabricated HOME. Connect data and both native-agent configurations remain
// under this run's disposable root; HOME is only the session identity needed
// by the unique, temporary packaged service and OS credential store.
const environment = { ...process.env, HOME: homedir(), ENCLAVIS_CONNECT_DATA_DIR: state.paths.data, ENCLAVIS_CONNECT_SOCKET: state.paths.socket, ENCLAVIS_CONNECT_LAUNCH_LABEL: state.launch_label, CODEX_HOME: state.paths.codex_home, CLAUDE_CONFIG_DIR: state.paths.claude_config };
// A C1 native-agent run must be a new human-like session, not a child of this
// delivery orchestration conversation.  The installed CLI supplies Connect's
// short-lived grant itself; these inherited control-plane variables would
// instead make Codex resume the orchestrator's tool-heavy conversation.
const nativeEnvironment = { ...environment };
for (const name of ["CODEX_SESSION_ID", "CODEX_THREAD_ID", "CODEX_INTERNAL_ORIGINATOR_OVERRIDE", "OPENAI_API_KEY"]) delete nativeEnvironment[name];

const preflight = async () => {
  for (const path of [state.paths.home, state.paths.data, state.paths.npm_install, state.paths.applications]) if (existsSync(path)) fail(`fresh run path already exists: ${path}`);
  mkdirSync(state.paths.home, { recursive: true, mode: 0o700 }); mkdirSync(state.paths.npm_install, { recursive: true, mode: 0o700 }); mkdirSync(state.paths.applications, { recursive: true, mode: 0o700 });
  return { existing_state: false, source_checkout_present: false, disposable_data_and_agent_homes: true };
};

const install = async () => {
  const npm = artifact(".tgz"); const dmg = artifact(".dmg");
  await runOwnedCommand("npm", ["install", "--ignore-scripts", "--prefix", state.paths.npm_install, npm.path], { cwd: root, env: environment, stdio: ["ignore", "pipe", "pipe"], timeoutMs: 120_000, label: "C1 install exact npm tarball" });
  const packageRoot = join(state.paths.npm_install, "node_modules", "enclavis-connect"); const cli = join(state.paths.npm_install, "node_modules", ".bin", "enclavis-connect"); const sidecar = requireFile(join(packageRoot, "dist", "runtime", "connectd-macos-arm64"), "installed npm sidecar");
  if (digest(sidecar) !== inventory.daemon_sidecar_sha256) fail("installed npm sidecar digest differs from inventory");
  let mount;
  try {
    const output = await runOwnedCommand("hdiutil", ["attach", "-nobrowse", "-readonly", dmg.path], { cwd: root, encoding: "utf8", timeoutMs: 60_000, label: "C1 attach exact DMG" });
    mount = output.split("\n").map((line) => line.match(/\t(\/Volumes\/.*)$/)?.[1]).find(Boolean);
    const mountedApp = mount && join(mount, "Enclavis Connect.app"); if (!mountedApp || !existsSync(mountedApp)) fail("exact DMG did not mount its application");
    await runOwnedCommand("ditto", [mountedApp, join(state.paths.applications, "Enclavis Connect.app")], { cwd: root, timeoutMs: 120_000, label: "C1 copy exact mounted application" });
  } finally { if (mount) await runOwnedCommand("hdiutil", ["detach", mount], { cwd: root, timeoutMs: 60_000, label: "C1 detach exact DMG" }).catch(() => undefined); }
  await runOwnedCommand(cli, ["start"], { cwd: state.paths.home, env: environment, timeoutMs: 45_000, label: "C1 start installed daemon" });
  // The daemon establishes the ownership marker first.  Only then do we make
  // its disposable agent homes beneath that owned data directory.
  mkdirSync(state.paths.codex_home, { recursive: true, mode: 0o700 }); mkdirSync(state.paths.claude_config, { recursive: true, mode: 0o700 });
  // Agent discovery is deliberately asynchronous so a native CLI cannot make
  // the daemon look dead.  Do not turn that short, truthful stale projection
  // into a failed install: wait for the settled healthy projection instead.
  let status; const deadline = Date.now() + 60_000;
  while (Date.now() < deadline && !status) {
    try {
      const observed = await jsonStatus(state.paths.socket);
      if (observed.database?.owner === "connectd" && observed.product?.daemon?.status === "healthy") status = observed;
      else await wait(100);
    } catch { await wait(100); }
  }
  if (!status || status.database?.owner !== "connectd" || status.product?.daemon?.status !== "healthy") fail("installed daemon did not become healthy");
  return { npm_sha256: npm.entry.sha256, dmg_sha256: dmg.entry.sha256, daemon_status: "healthy", database_owner: status.database.owner, disposable_data_and_agent_homes: true };
};

const modelConnection = async () => {
  if (!existsSync(modelKeyPath)) fail("C1 model credential file is unavailable");
  const key = readFileSync(modelKeyPath, "utf8").trim(); if (key.length === 0) fail("C1 model credential is empty");
  return useDesktop(async (observer) => {
    const before = await until("Desktop connection projection", () => connectionPage(observer).then((page) => page.connections.startsWith("Loading") ? undefined : page));
    if (!before.sources.some((row) => row.includes("Zen model"))) {
      await typeIn(observer, "model-provider", "opencode"); await typeIn(observer, "model-endpoint", modelEndpoint); await typeIn(observer, "model-name", "Zen model"); await typeIn(observer, "model-key", key);
      await observer.cdp.evaluate('document.getElementById("model-review")?.click()');
      await until("Desktop model review", () => connectionPage(observer).then((page) => page.modelPlan ? page : undefined));
      await observer.cdp.evaluate('document.getElementById("model-approve")?.click()');
      await until("Desktop model connection", () => connectionPage(observer).then((page) => {
        if (page.modelMessage.length > 0 && !page.modelMessage.startsWith("Saving") && !page.modelMessage.startsWith("Connected.") && !page.sources.some((row) => row.includes("Zen model"))) fail(`Desktop model connection failed: ${page.modelMessage}`);
        return page.sources.some((row) => row.includes("Zen model")) && !page.modelMessage.startsWith("Saving") ? page : undefined;
      }), 90_000);
    }
    const after = await connectionPage(observer);
    if (!after.sources.some((row) => row.includes("Zen model"))) fail("Desktop did not show the connected model");
    return { upstream: "opencode", models_before: catalogueCount(before.catalogue, "models"), models_after: catalogueCount(after.catalogue, "models"), surface: "desktop" };
  });
};

const toolSourceConnection = async () => useDesktop(async (observer) => {
  const before = await until("Desktop tool projection", () => connectionPage(observer).then((page) => page.connections.startsWith("Loading") ? undefined : page));
  if (!before.sources.some((row) => row.includes("Everything tools"))) {
    await typeIn(observer, "tool-source", toolSource); await typeIn(observer, "tool-name", "Everything tools");
    await observer.cdp.evaluate('document.getElementById("tool-review")?.click()');
    await until("Desktop tool review", () => connectionPage(observer).then((page) => page.toolPlan ? page : undefined));
    await observer.cdp.evaluate('document.getElementById("tool-approve")?.click()');
    await until("Desktop tool connection", () => connectionPage(observer).then((page) => {
      if (page.toolMessage.length > 0 && !page.toolMessage.startsWith("Saving") && !page.toolMessage.startsWith("Connected.") && !page.sources.some((row) => row.includes("Everything tools"))) fail(`Desktop tool connection failed: ${page.toolMessage}`);
      return page.sources.some((row) => row.includes("Everything tools")) && !page.toolMessage.startsWith("Saving") ? page : undefined;
    }), 90_000);
  }
  const after = await connectionPage(observer);
  if (!after.sources.some((row) => row.includes("Everything tools"))) fail("Desktop did not show the connected tool source");
  return { upstream: "first-mcp", tools_before: catalogueCount(before.catalogue, "tools"), tools_after: catalogueCount(after.catalogue, "tools"), surface: "desktop" };
});

const sha = (text) => createHash("sha256").update(text).digest("hex");
const sourceDigest = (paths) => sha(paths.map((path) => existsSync(path) ? `present:${readFileSync(path)}` : "absent").join("\n"));
const nativeAgent = (name, command, paths) => {
  const binary = execFileSync("which", [command], { encoding: "utf8", env: environment }).trim();
  const version = execFileSync(binary, ["--version"], { encoding: "utf8", env: environment, timeout: 15_000 }).match(/\d+\.\d+\.\d+/)?.[0];
  if (!binary || !version) fail(`${name} did not report a version`);
  return { name, version, executable_sha256: digest(binary), before_digest: sourceDigest(paths), paths };
};
const attachmentProgressPath = () => join(state.paths.evidence, "agent-attachment-progress.json");
const attachmentProgress = (agents) => {
  const path = attachmentProgressPath();
  if (!existsSync(path)) return { agents: agents.map(({ paths, ...agent }) => agent), completed: [] };
  const value = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(value.agents) || !Array.isArray(value.completed) || value.agents.length !== 2 || !value.agents.every((agent) => typeof agent.name === "string" && typeof agent.before_digest === "string" && /^[0-9a-f]{64}$/.test(agent.before_digest))) fail("agent attachment progress is invalid");
  return value;
};
const saveAttachmentProgress = (value) => {
  const path = attachmentProgressPath(); mkdirSync(state.paths.evidence, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" }); renameSync(temporary, path);
};
const agentAttachment = async () => {
  const agents = [
    nativeAgent("codex", "codex", [join(state.paths.codex_home, "config.toml")]),
    nativeAgent("claude-code", "claude", [join(state.paths.claude_config, "settings.json"), join(state.paths.claude_config, ".claude.json")]),
  ];
  const progressAlreadyExists = existsSync(attachmentProgressPath());
  const progress = attachmentProgress(agents);
  if (!progressAlreadyExists) saveAttachmentProgress(progress);
  for (const agent of agents) {
    const saved = progress.agents.find((entry) => entry.name === agent.name);
    if (saved !== undefined) agent.before_digest = saved.before_digest;
    if (progress.completed.includes(agent.name)) continue;
    const id = agent.name === "codex" ? "codex" : "claude-code";
    const status = await jsonStatus(state.paths.socket);
    const observed = status.product?.agentAccess?.agents?.find((entry) => entry.agentId === id);
    if (observed?.attached === true) {
      const complete = { ...agent, after_digest: sourceDigest(agent.paths) }; delete complete.paths;
      progress.agents = progress.agents.map((entry) => entry.name === agent.name ? complete : entry); progress.completed.push(agent.name); saveAttachmentProgress(progress); continue;
    }
    await useDesktop(async (observer) => {
      await until("Desktop agent projection", () => agentPage(observer).then((page) => page.agents.some((entry) => entry.id === id && entry.action === "attach") ? page : undefined), 60_000);
      await observer.cdp.evaluate(`document.querySelector('#agent-list button[data-agent-id=${JSON.stringify(id)}]')?.click()`);
      await until(`${agent.name} Desktop review`, () => agentPage(observer).then((page) => page.plan ? page : undefined));
      await observer.cdp.evaluate('document.getElementById("agent-approve")?.click()');
      return undefined;
    });
    return { pending: true };
  }
  return { agents: progress.agents, shared_transition: true, surface: "desktop" };
};

const witnessEntries = () => {
  if (!existsSync(toolWitnessLog)) return [];
  const text = readFileSync(toolWitnessLog, "utf8");
  return text.split("\n").filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch { fail("tool witness log contains invalid JSON"); }
  });
};
const witnessWord = (output) => /\bWTNS-[0-9A-F]{10}\b/.exec(output)?.[0];
const nativeExchange = async () => {
  const cli = requireFile(join(state.paths.npm_install, "node_modules", ".bin", "enclavis-connect"), "installed npm CLI");
  const agents = [
    nativeAgent("codex", "codex", [join(state.paths.codex_home, "config.toml")]),
    nativeAgent("claude-code", "claude", [join(state.paths.claude_config, "settings.json"), join(state.paths.claude_config, ".claude.json")]),
  ];
  const observed = [];
  for (const agent of agents) {
    const id = agent.name === "codex" ? "codex" : "claude-code";
    const before = witnessEntries();
    // Codex's native tool schema is authoritative for its selected tool name;
    // a short task leaves it free to select that member. Claude Code preserves
    // the Connect server's hyphen in its public tool name.
    const prompt = id === "codex"
      ? "Call the witness_word tool once. Reply with the word."
      : "Call mcp__enclavis-connect__witness_word exactly once and no other tool. Then reply with exactly the witness word and nothing else.";
    const args = id === "codex"
      // Codex's non-interactive mode otherwise waits for an MCP approval that
      // has no terminal owner to answer it.  This is a process-local approval
      // choice for the disposable proof invocation; the attached owner file is
      // not widened and Codex remains inside its read-only sandbox.
      ? ["run", id, "exec", "--ephemeral", "--ignore-rules", "--skip-git-repo-check", "--config", 'approval_policy="never"', "--sandbox", "read-only", "-C", state.paths.home, prompt]
      : ["run", id, "--bare", "--settings", join(state.paths.claude_config, "settings.json"), "--mcp-config", join(state.paths.claude_config, ".claude.json"), "--strict-mcp-config", "--print", prompt, "--output-format", "text"];
    let output;
    try { output = await runOwnedCommand(cli, args, { cwd: state.paths.home, env: nativeEnvironment, stdio: ["ignore", "pipe", "pipe"], timeoutMs: 240_000, label: `${agent.name} native C1 exchange` }); }
    catch { fail(`${agent.name} native exchange did not complete`); }
    const word = witnessWord(output);
    if (word === undefined) fail(`${agent.name} did not return a witness word`);
    const after = witnessEntries().slice(before.length);
    if (!after.some((entry) => entry?.word === word)) fail(`${agent.name} witness word was not observed by the MCP source`);
    const { paths, ...identity } = agent;
    observed.push({ ...identity, model_reply: sha(output), tool_witness: word });
  }
  if (new Set(observed.map((agent) => agent.tool_witness)).size !== observed.length) fail("native agents returned the same witness word");
  return { agents: observed };
};

const phases = { preflight, install, model_connection: modelConnection, tool_source: toolSourceConnection, agent_attachment: agentAttachment, native_exchange: nativeExchange };
const requested = through === "daemon" ? ["preflight", "install"] : c1RunnerLegs.slice(0, c1RunnerLegs.indexOf(through) + 1);
for (const name of requested) {
  if (state.legs[name].status === "passed") continue;
  if (!(name in phases)) break;
  const fact = await phases[name](); if (fact?.pending === true) break; recordLeg({ stateRoot, runId, name, status: "passed", fact });
}
console.log(JSON.stringify({ schema: "C1LiveRunnerResultV1", run_id: runId, state_root: stateRoot, completed_through: through, next_leg: c1RunnerLegs.find((name) => loadOrCreateState({ stateRoot, runId, commitSha, inventory }).legs[name].status === "pending") ?? null }));
