import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { request } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { runOwnedCommand } from "./bounded-io.mjs";
import { ensureC1LiveWitnessSources, stopC1LiveWitnessSources } from "./c1-live-witness-sources.mjs";
import { c1RunnerLegs, digest, inventoryArtifactPath, loadOrCreateState, readInventory, recordLeg, recoverRecordedLegs } from "./c1-live-state.mjs";
import { launchChromeObserver, navigateAndObserve, selectPublicPanel } from "./observe-public-ui.mjs";

const root = new URL("..", import.meta.url).pathname;
const stateRoot = process.env.C1_LIVE_STATE_ROOT ?? join(homedir(), ".cache", "ec", "c1-live");
const argument = (name) => { const index = process.argv.indexOf(name); return index < 0 ? undefined : process.argv[index + 1]; };
const runId = argument("--run-id");
const through = argument("--through") ?? "daemon";
const inventoryPath = argument("--inventory") ?? join(root, "artifacts", "release-inventory.json");
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const fail = (message) => { throw new Error(`C1-LIVE ${message}`); };
const requireFile = (path, label) => { if (!existsSync(path)) fail(`${label} is missing`); return path; };
const modelEndpoint = process.env.C1_LIVE_MODEL_ENDPOINT;
const modelKeyPath = process.env.C1_LIVE_MODEL_KEY_FILE;
const modelProvider = process.env.C1_LIVE_MODEL_PROVIDER;
const configuredModelName = process.env.C1_LIVE_MODEL_NAME;
const modelAuth = process.env.C1_LIVE_MODEL_AUTH ?? "api_key";
const modelOAuthProfile = process.env.C1_LIVE_MODEL_OAUTH_PROFILE ?? "codex_subscription";
let modelProviderForAssertion = modelProvider;
const configuredToolSource = process.env.C1_LIVE_TOOL_SOURCE;
const configuredSecondToolSource = process.env.C1_LIVE_SECOND_TOOL_SOURCE;
const toolSource = configuredToolSource ?? "http://127.0.0.1:9500/mcp";
const secondToolSource = configuredSecondToolSource ?? "http://127.0.0.1:9501/mcp";
const secondToolName = process.env.C1_LIVE_SECOND_TOOL_NAME ?? "second_witness_word";
const configuredToolWitnessLog = process.env.C1_LIVE_TOOL_WITNESS_LOG;
const jsonStatus = async (socket) => controlJson(socket, "/v1/control/action", "POST", { schema: "connect.control.v1", actionId: "product.status", operation: "query", input: {} });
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
const until = async (label, predicate, timeoutMs = 30_000, pollMs = 100) => {
  const deadline = Date.now() + timeoutMs; let latest;
  while (Date.now() < deadline) { latest = await predicate(); if (latest) return latest; await wait(pollMs); }
  const diagnostic = latest === undefined ? "<no rendered state>" : JSON.stringify(latest).slice(0, 300);
  fail(`${label} did not settle: ${diagnostic}`);
};
// This runner's CDP browser is an observer only. It cannot satisfy Desktop
// acceptance; real Desktop proof belongs to Browser QA/Computer Use.
const useBrowserObserver = async (act, { route, marker } = {}) => {
  const ticket = await controlJson(state.paths.socket, "/v1/control/browser-ticket");
  if (typeof ticket?.origin !== "string" || typeof ticket?.ticket !== "string") fail("installed daemon did not issue a browser ticket");
  const observer = await launchChromeObserver({ headless: true });
  try {
    await navigateAndObserve(observer, `${ticket.origin}/#ticket=${ticket.ticket}`);
    await until("Desktop browser session", () => observer.cdp.evaluate(`Boolean(sessionStorage.getItem("enclavis-connect-session")) && document.querySelector("#startup-error")?.hidden !== false`).then((ready) => ready === true ? ready : undefined));
    if (route !== undefined) await selectPublicPanel(observer, { href: `#${route}`, expectedText: [marker ?? route] });
    return await act(observer);
  } finally { await observer.close(); }
};
const openProviderAuthorization = (value) => {
  let url;
  try { url = new URL(value); } catch { fail("Desktop returned an invalid subscription authorization URL"); }
  if (url.protocol !== "https:") fail("Desktop gave the subscription journey a non-HTTPS authorization URL");
  try { execFileSync("open", ["-a", process.env.C1_LIVE_BROWSER ?? "Safari", url.toString()], { stdio: "ignore", timeout: 15_000 }); }
  catch { fail("could not open the provider authorization in the selected browser"); }
};
const typeIn = async (observer, id, value) => {
  await observer.cdp.evaluate(`(() => { const field = document.getElementById(${JSON.stringify(id)}); field?.focus(); field?.select?.(); })()`);
  await observer.cdp.send("Input.insertText", { text: value });
};
const modelFormReady = (observer) => observer.cdp.evaluate(`(() => {
  const card = document.querySelector("#model-provider-options button");
  const provider = document.querySelector("#model-provider");
  const endpoint = document.querySelector("#model-endpoint");
  const credential = document.querySelector("#model-credential-kind");
  return Boolean(card && provider?.value && endpoint?.value && credential?.value);
})()`);
const connectionPage = async (observer) => JSON.parse(await observer.cdp.evaluate(`JSON.stringify({
  connections: document.querySelector("#connections")?.textContent ?? "",
  catalogue: document.querySelector("#catalogue")?.textContent ?? "",
  sources: [...document.querySelectorAll("#connection-list li")].map((row) => row.textContent.replace(/\\s+/g, " ").trim()),
  modelPlan: document.querySelector("#model-plan")?.hidden === false,
  modelAuthorization: document.querySelector("#model-authorization")?.hidden === false,
  modelMessage: document.querySelector("#model-message")?.textContent ?? "",
  toolPlan: document.querySelector("#tool-plan")?.hidden === false,
  toolMessage: document.querySelector("#tool-message")?.textContent ?? ""
})`));
const modelSourcePresent = (page) => modelProviderForAssertion !== undefined && page.sources.some((row) => row.includes(`Model · ${modelProviderForAssertion}`));
const modelCatalogueCount = (status) => Number(status?.product?.catalogue?.modelCount ?? 0);
const connectedModelPresent = (status) => {
  const expectedProvider = modelProviderForAssertion ?? (modelOAuthProfile === "claude_subscription" ? "Claude" : "OpenAI Codex");
  return status?.product?.connections?.models?.some((model) => model?.provider === expectedProvider && model?.enabled === true) === true;
};
const selectDiscoveredModel = async (observer) => {
  const selection = await until("Desktop discovered model picker", async () => {
    const encoded = await observer.cdp.evaluate(`JSON.stringify([...document.querySelectorAll("#connection-list li")].map((row) => {
      const picker = row.querySelector("select[data-model-connection-id]");
      const button = row.querySelector("button[data-model-select]");
      const choices = picker ? [...picker.options].map((option) => option.value).filter(Boolean) : [];
      return { text: row.textContent.replace(/\\s+/g, " ").trim(), connectionId: button?.dataset.connectionId, selectedModel: picker?.value, choices };
    }).find((row) => row.text.includes(${JSON.stringify(`Model · ${modelProviderForAssertion}`)}) && typeof row.connectionId === "string" && row.choices.length > 0)) ?? "null"`);
    const row = typeof encoded === "string" ? JSON.parse(encoded) : undefined;
    return row?.connectionId && Array.isArray(row.choices) && row.choices.length > 0 ? row : undefined;
  }, 90_000);
  const modelKey = selection.selectedModel || selection.choices[0];
  if (typeof modelKey !== "string" || modelKey.length === 0) fail("Desktop did not offer a discovered model to select");
  if (selection.selectedModel !== modelKey) {
    const selected = await observer.cdp.evaluate(`(() => {
      const button = [...document.querySelectorAll("button[data-model-select]")].find((candidate) => candidate.dataset.connectionId === ${JSON.stringify(selection.connectionId)});
      const picker = button?.parentElement?.querySelector("select[data-model-connection-id]");
      if (!picker || ![...picker.options].some((option) => option.value === ${JSON.stringify(modelKey)})) return false;
      picker.value = ${JSON.stringify(modelKey)};
      picker.dispatchEvent(new Event("change", { bubbles: true }));
      button.click();
      return true;
    })()`);
    if (selected !== true) fail("Desktop could not select the discovered model");
  }
  await until("Canonical selected model", async () => {
    const status = await jsonStatus(state.paths.socket);
    return status.product?.connections?.models?.some((connection) => connection.connectionId === selection.connectionId && connection.modelKey === modelKey) ? status : undefined;
  }, 90_000);
  return modelKey;
};
const agentPage = async (observer) => JSON.parse(await observer.cdp.evaluate(`JSON.stringify({
  agents: [...document.querySelectorAll("#agent-list li")].map((row) => ({ text: row.textContent.replace(/\\s+/g, " ").trim(), id: row.querySelector("button")?.dataset.agentId ?? "", actions: [...row.querySelectorAll("button")].map((button) => button.dataset.agentAction ?? "") })),
  plan: document.querySelector("#agent-plan")?.hidden === false,
  plan_generation: document.querySelector("#agent-plan-generation")?.textContent ?? "",
  message: document.querySelector("#agent-message")?.textContent ?? ""
})`));
const launchService = () => `gui/${process.getuid?.() ?? ""}/${state.launch_label}`;
const launchedDaemonPid = () => {
  let output;
  try { output = execFileSync("/bin/launchctl", ["print", launchService()], { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] }); }
  catch { return undefined; }
  const pid = Number(/\bpid = (\d+)\b/.exec(output)?.[1] ?? 0);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
};
const killOwnedDaemon = async (expectedPid) => {
  if (launchedDaemonPid() !== expectedPid) fail("refusing to kill a LaunchAgent whose PID changed");
  await runOwnedCommand("/bin/launchctl", ["kill", "SIGKILL", launchService()], { cwd: state.paths.home, env: environment, timeoutMs: 10_000, label: "C1 kill the owned daemon during attachment" });
};
const catalogueCount = (catalogue, kind) => {
  const singular = kind.replace(/s$/, "");
  const count = new RegExp(`(\\d+) ${singular}s?`, "i").exec(catalogue)?.[1];
  if (count === undefined) fail(`Desktop did not render a ${kind} catalogue count`);
  return Number(count);
};

const inventory = readInventory(inventoryPath);
const commitSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
if (!runId) fail("requires --run-id <lowercase-id>");
if (!["preflight", "install", "daemon", "model_connection", "tool_source", "agent_attachment", "native_exchange", "second_source", "restart", "mid_attach_recovery", "detach"].includes(through)) fail(`does not implement --through ${through} yet`);
let state = loadOrCreateState({ stateRoot, runId, commitSha, inventory });
state = recoverRecordedLegs({ stateRoot, runId });
const recordedModelProvider = state.legs.model_connection.fact?.upstream;
if (modelProviderForAssertion === undefined && typeof recordedModelProvider === "string" && recordedModelProvider.trim().length > 0) modelProviderForAssertion = recordedModelProvider;
const artifact = (suffix) => {
  try { return inventoryArtifactPath({ root, inventory, suffix }); } catch (error) { fail(error instanceof Error ? error.message.replace(/^C1 runner /, "") : String(error)); }
};
// macOS Keychain authorization belongs to the logged-in session and rejects a
// fabricated HOME. Connect data and both native-agent configurations remain
// under this run's disposable root; HOME is only the session identity needed
// by the unique, temporary packaged service and OS credential store.
const environment = { ...process.env, HOME: homedir(), ENCLAVIS_CONNECT_DATA_DIR: state.paths.data, ENCLAVIS_CONNECT_SOCKET: state.paths.socket, ENCLAVIS_CONNECT_LAUNCH_LABEL: state.launch_label, ENCLAVIS_CONNECT_TEST_AGENT_ALLOWLIST: "pi,opencode", PI_CODING_AGENT_DIR: state.paths.pi_agent_dir, OPENCODE_CONFIG: state.paths.opencode_config };
// The witness stays outside Connect. It mints a fresh word only for a real MCP
// call. The default fixture is owned by this disposable run, never the user’s home.
const toolWitnessLog = configuredToolWitnessLog ?? join(state.paths.evidence, "tool-witness.jsonl");
const witnessDirectory = join(state.paths.evidence, "witness-sources");
const defaultWitnessSources = [
  ...(configuredToolSource === undefined ? [{ port: 9500, source: toolSource, toolName: "witness_word" }] : []),
  ...(configuredSecondToolSource === undefined ? [{ port: 9501, source: secondToolSource, toolName: secondToolName }] : []),
];
const ensureDefaultWitnessSources = async () => {
  if (defaultWitnessSources.length === 0) return undefined;
  return await ensureC1LiveWitnessSources({ directory: witnessDirectory, log: toolWitnessLog, sources: defaultWitnessSources });
};
// A C1 native-agent run must be a new human-like session, not a child of this
// delivery orchestration conversation. The installed CLI supplies Connect's
// short-lived grant itself, and all agent configuration remains inside the run.
const nativeEnvironment = Object.fromEntries(Object.entries(environment).filter(([name]) => !name.startsWith("CODEX_") && name !== "OPENAI_API_KEY"));
// Browser OAuth belongs to the daemon's logged-in Keychain session. Native
// Pi/OpenCode turns use no browser credential and stay within this run's home.
nativeEnvironment.HOME = state.paths.home;
nativeEnvironment.XDG_CONFIG_HOME = join(state.paths.home, ".config");
nativeEnvironment.XDG_DATA_HOME = join(state.paths.home, ".local", "share");
nativeEnvironment.XDG_CACHE_HOME = join(state.paths.home, ".cache");
const opencodeProject = () => join(state.paths.run_root, "opencode-project");

// Codex changes its MCP behaviour when it is made a detached process-group
// leader: its ordinary `exec` turn still completes, but it declines the MCP
// action. C1 is proving an actual native CLI session, so retain its normal
// session here. The command remains bounded and kills only the child it owns;
// no process-group signal can reach the delivery orchestrator.
const runNativeAgent = (file, args, { cwd, env, timeoutMs, label }) => new Promise((resolve, reject) => {
  const child = spawn(file, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: false });
  let output = ""; let errors = ""; let settled = false;
  const finish = (outcome, value) => { if (!settled) { settled = true; clearTimeout(timer); outcome(value); } };
  const append = (value, chunk) => {
    const next = value + chunk.toString();
    if (output.length + errors.length + next.length > 32 * 1024 * 1024) {
      child.kill("SIGKILL"); finish(reject, new Error(`${label} exceeded its output bound`));
      return value;
    }
    return next;
  };
  const timer = setTimeout(() => { child.kill("SIGKILL"); finish(reject, new Error(`${label} timed out`)); }, timeoutMs);
  timer.unref?.();
  child.stdout.on("data", (chunk) => { output = append(output, chunk); });
  child.stderr.on("data", (chunk) => { errors = append(errors, chunk); });
  child.once("error", () => finish(reject, new Error(`${label} could not start`)));
  child.once("close", (code) => code === 0 ? finish(resolve, output) : finish(reject, new Error(`${label} did not complete`)));
});

const preflight = async () => {
  for (const path of [state.paths.home, state.paths.data, state.paths.npm_install, state.paths.applications, opencodeProject()]) if (existsSync(path)) fail(`fresh run path already exists: ${path}`);
  mkdirSync(state.paths.home, { recursive: true, mode: 0o700 }); mkdirSync(state.paths.npm_install, { recursive: true, mode: 0o700 }); mkdirSync(state.paths.applications, { recursive: true, mode: 0o700 });
  // OpenCode discovers remote MCP servers only from a project. Keep that
  // project separate from, but inside, C1's disposable run root.
  await runOwnedCommand("git", ["init", "--quiet", opencodeProject()], { cwd: state.paths.home, env: nativeEnvironment, timeoutMs: 15_000, label: "C1 initialize isolated OpenCode project" });
  return { existing_state: false, source_checkout_present: false, disposable_data_and_agent_homes: true, opencode_project: true };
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
  mkdirSync(state.paths.pi_agent_dir, { recursive: true, mode: 0o700 });
  mkdirSync(join(state.paths.opencode_config, ".."), { recursive: true, mode: 0o700 });
  // An absent OpenCode file is a different ownership state from an empty
  // configuration. C1 needs the latter: it gives the attached fragment a
  // durable, restorable owner preimage and prevents the Desktop prepare path
  // from treating the disposable home as an unowned installation.
  writeFileSync(state.paths.opencode_config, "{}\n", { mode: 0o600, flag: "wx" });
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
  if (modelAuth !== "api_key" && modelAuth !== "oauth") fail("C1_LIVE_MODEL_AUTH must be api_key or oauth");
  if (modelAuth === "api_key" && (!modelEndpoint || !modelProvider || !configuredModelName)) fail("API-key mode requires C1_LIVE_MODEL_ENDPOINT, C1_LIVE_MODEL_PROVIDER and C1_LIVE_MODEL_NAME");
  if (modelAuth === "oauth" && configuredModelName !== undefined) fail("subscription mode must leave C1_LIVE_MODEL_NAME unset so Connect discovers models after authorization");
  if (modelKeyPath !== undefined && !existsSync(modelKeyPath)) fail("C1 model credential file is unavailable");
  if (modelAuth === "oauth" && modelKeyPath !== undefined) fail("C1 subscription mode cannot use an API-key credential file");
  const key = modelKeyPath === undefined ? undefined : readFileSync(modelKeyPath, "utf8").trim();
  if (key !== undefined && key.length === 0) fail("C1 model credential is empty");
  return useBrowserObserver(async (observer) => {
    const statusBefore = await jsonStatus(state.paths.socket);
    const modelsBefore = modelCatalogueCount(statusBefore);
    const recoveredAuthorization = connectedModelPresent(statusBefore);
    await until("Desktop model provider form", () => modelFormReady(observer));
    await until("Desktop connection projection", () => connectionPage(observer).then((page) => page.connections.startsWith("Loading") ? undefined : page));
    if (!recoveredAuthorization) {
      if (modelAuth === "oauth") {
        await observer.cdp.evaluate(`(() => { const profile = ${JSON.stringify(modelOAuthProfile)}; const label = profile === "claude_subscription" ? "Claude" : "ChatGPT / Codex"; [...document.querySelectorAll("#model-provider-options button")].find((button) => button.textContent?.includes(label))?.click(); })()`);
        modelProviderForAssertion = await observer.cdp.evaluate('document.getElementById("model-provider")?.value?.trim() || undefined');
      } else {
        await typeIn(observer, "model-provider", modelProvider); await typeIn(observer, "model-endpoint", modelEndpoint); await typeIn(observer, "model-name", configuredModelName);
      }
      if (modelAuth === "api_key" && key !== undefined) await typeIn(observer, "model-key", key);
      if (modelAuth === "oauth") {
        const kind = await observer.cdp.evaluate('document.getElementById("model-credential-kind")?.value');
        if (kind !== "oauth") fail("selected subscription provider did not select OAuth authorization");
        await observer.cdp.evaluate('window.__enclavisC1AuthorizationUrl = undefined; window.open = (url) => { window.__enclavisC1AuthorizationUrl = typeof url === "string" ? url : undefined; return { closed: false }; }');
      }
      await observer.cdp.evaluate('document.getElementById("model-review")?.click()');
      await until("Desktop model review", () => connectionPage(observer).then((page) => page.modelPlan ? page : undefined));
      await observer.cdp.evaluate('document.getElementById("model-approve")?.click()');
      if (modelAuth === "oauth") {
        await until("Desktop model authorization surface", () => connectionPage(observer).then((page) => page.modelAuthorization ? page : undefined), 90_000);
        const authorizationUrl = await observer.cdp.evaluate("window.__enclavisC1AuthorizationUrl");
        if (typeof authorizationUrl !== "string") fail("Desktop did not provide a subscription authorization URL");
        openProviderAuthorization(authorizationUrl);
        const pendingAuthorization = await until("Canonical pending model authorization", async () => {
          const status = await jsonStatus(state.paths.socket);
          return status.product?.connections?.pendingAuthorizations?.find((entry) => entry.state === "authorization_pending");
        });
        await until("Desktop subscription authorization", async () => {
          const status = await jsonStatus(state.paths.socket);
          const authorized = status.product?.connections?.pendingAuthorizations?.some((entry) => entry.planId === pendingAuthorization.planId && entry.planDigest === pendingAuthorization.planDigest && entry.state === "authorized");
          return authorized ? status : undefined;
        }, 10 * 60_000, 500);
        await observer.cdp.evaluate('document.getElementById("model-authorization-complete")?.click()');
        await until("Desktop model connection after authorization", async () => {
          const page = await connectionPage(observer);
          if (page.modelMessage.length > 0 && !page.modelMessage.startsWith("Saving") && !page.modelMessage.startsWith("Connected.") && !modelSourcePresent(page)) fail(`Desktop model connection failed: ${page.modelMessage}`);
          const status = await jsonStatus(state.paths.socket);
          return connectedModelPresent(status) && modelCatalogueCount(status) > modelsBefore && !page.modelMessage.startsWith("Saving") ? { page, status } : undefined;
        }, 90_000);
      } else await until("Desktop model connection", () => connectionPage(observer).then((page) => {
          if (page.modelMessage.length > 0 && !page.modelMessage.startsWith("Saving") && !page.modelMessage.startsWith("Connected.") && !modelSourcePresent(page)) fail(`Desktop model connection failed: ${page.modelMessage}`);
          return modelSourcePresent(page) && !page.modelMessage.startsWith("Saving") ? page : undefined;
      }), 90_000);
    }
    const statusAfter = await jsonStatus(state.paths.socket);
    const modelsAfter = modelCatalogueCount(statusAfter);
    if (!connectedModelPresent(statusAfter)) fail("Desktop did not show the connected model source");
    if (modelAuth === "oauth" && (recoveredAuthorization ? modelsAfter === 0 : modelsAfter <= modelsBefore)) fail("subscription authorization did not discover any models");
    const modelPin = modelAuth === "oauth" ? await selectDiscoveredModel(observer) : configuredModelName;
    return { upstream: modelProviderForAssertion ?? (modelOAuthProfile === "claude_subscription" ? "Claude" : "OpenAI Codex"), models_before: modelsBefore, models_after: modelsAfter, model_pin: modelPin, ...(recoveredAuthorization ? { recovered_authorization: true } : {}), surface: "browser-observer-nonaccepting" };
  }, { route: "add-model", marker: "Connect a model" });
};

const toolSourceConnection = async () => useBrowserObserver(async (observer) => {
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
  return { upstream: "first-mcp", tools_before: catalogueCount(before.catalogue, "tools"), tools_after: catalogueCount(after.catalogue, "tools"), surface: "browser-observer-nonaccepting" };
}, { route: "add-tool", marker: "Connect a tool source" });

const sha = (text) => createHash("sha256").update(text).digest("hex");
const sourceDigest = (paths) => sha(paths.map((path) => existsSync(path) ? `present:${readFileSync(path)}` : "absent").join("\n"));
const nativeAgent = (id, command, paths) => {
  const binary = execFileSync("which", [command], { encoding: "utf8", env: environment }).trim();
  const version = execFileSync(binary, ["--version"], { encoding: "utf8", env: environment, timeout: 15_000 }).match(/\d+\.\d+\.\d+/)?.[0];
  if (!binary || !version) fail(`${id} did not report a version`);
  return { id, name: id, version, executable_sha256: digest(binary), before_digest: sourceDigest(paths), paths };
};
const c1Agents = () => [
  nativeAgent("pi", "pi", [join(state.paths.pi_agent_dir, "models.json")]),
  nativeAgent("opencode", "opencode", [state.paths.opencode_config, join(state.paths.opencode_config, "..", "plugins", "enclavis-connect.js")]),
];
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
const midAttachmentProgressPath = () => join(state.paths.evidence, "mid-attachment-progress.json");
const readMidAttachmentProgress = () => {
  const path = midAttachmentProgressPath(); if (!existsSync(path)) return undefined;
  let value; try { value = JSON.parse(readFileSync(path, "utf8")); } catch { fail("mid-attachment recovery progress is invalid"); }
  if (value?.schema !== "C1MidAttachmentProgressV1" || typeof value.generation !== "string" || !/^\d+$/.test(value.generation) || typeof value.restore_digest !== "string" || !/^[0-9a-f]{64}$/.test(value.restore_digest) || typeof value.other_digest !== "string" || !/^[0-9a-f]{64}$/.test(value.other_digest)) fail("mid-attachment recovery progress is invalid");
  return value;
};
const saveMidAttachmentProgress = (value) => {
  const path = midAttachmentProgressPath(); mkdirSync(state.paths.evidence, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" }); renameSync(temporary, path);
};
const agentAttachment = async () => {
  const agents = c1Agents();
  const progressAlreadyExists = existsSync(attachmentProgressPath());
  // A resume receipt is the only trustworthy source of the pre-attachment
  // bytes.  Without one, an already attached agent has already replaced its
  // settings, so treating those managed bytes as the baseline would make a
  // later restore look like a regression and could falsely certify C1.
  if (!progressAlreadyExists) {
    const status = await jsonStatus(state.paths.socket);
    const attached = agents.find((agent) => status.product?.agentAccess?.agents?.some((entry) => entry.agentId === agent.id && entry.attached === true));
    if (attached !== undefined) fail(`${attached.name} was already attached before C1 captured its pre-attachment settings`);
  }
  const progress = attachmentProgress(agents);
  if (!progressAlreadyExists) saveAttachmentProgress(progress);
  for (const agent of agents) {
    const saved = progress.agents.find((entry) => entry.name === agent.name);
    if (saved !== undefined) agent.before_digest = saved.before_digest;
    if (progress.completed.includes(agent.name)) continue;
    const status = await jsonStatus(state.paths.socket);
    const observed = status.product?.agentAccess?.agents?.find((entry) => entry.agentId === agent.id);
    if (observed?.attached === true) {
      const complete = { ...agent, after_digest: sourceDigest(agent.paths) }; delete complete.paths;
      progress.agents = progress.agents.map((entry) => entry.name === agent.name ? complete : entry); progress.completed.push(agent.name); saveAttachmentProgress(progress); continue;
    }
    await useBrowserObserver(async (observer) => {
      await until("Desktop agent projection", () => agentPage(observer).then((page) => page.agents.some((entry) => entry.id === agent.id && entry.actions.includes("attach")) ? page : undefined), 60_000);
      // The projection is rendered before its delegated handler is rebound.
      // Give that same browser frame a bounded turn to finish binding before
      // using the public control; otherwise a first-load click can land on a
      // visible, replacement row that is not interactive yet.
      await wait(300);
      await observer.cdp.evaluate(`document.querySelector('#agent-list button[data-agent-id=${JSON.stringify(agent.id)}][data-agent-action="attach"]')?.click()`);
      await until(`${agent.name} Desktop review`, () => agentPage(observer).then((page) => {
        if (page.plan) return page;
        const message = page.message.trim();
        if (message.length > 0 && message !== "Preparing this change…") fail(`${agent.name} Desktop review was refused: ${message}`);
        return undefined;
      }));
      await observer.cdp.evaluate('document.getElementById("agent-approve")?.click()');
      await until(`${agent.name} Desktop attachment result`, () => agentPage(observer).then((page) => {
        if (page.message.startsWith("Checking ") || page.message.startsWith("Rechecking ") || page.message.length === 0) return undefined;
        if (page.message.includes("is connected.")) return page;
        fail(`${agent.name} Desktop attachment was not accepted: ${page.message}`);
      }), 420_000, 250);
    }, { route: "agents-panel", marker: "Your agents" });
    const attached = await jsonStatus(state.paths.socket);
    if (!attached.product?.agentAccess?.agents?.some((entry) => entry.agentId === agent.id && entry.attached === true)) fail(`${agent.name} was not attached after its Desktop approval`);
    const complete = { ...agent, after_digest: sourceDigest(agent.paths) }; delete complete.paths;
    progress.agents = progress.agents.map((entry) => entry.name === agent.name ? complete : entry); progress.completed.push(agent.name); saveAttachmentProgress(progress);
  }
  return { agents: progress.agents, shared_transition: true, surface: "browser-observer-nonaccepting" };
};

const approveBrowserObserverAgentAction = async ({ id, action, label, afterApprove }) => useBrowserObserver(async (observer) => {
  await until(`Desktop ${label} projection`, () => agentPage(observer).then((page) => page.agents.some((entry) => entry.id === id && entry.actions.includes(action)) ? page : undefined), 60_000);
  // See the matching attachment path above: a just-rendered row becomes
  // visible before the delegated control listener is rebound.
  await wait(300);
  await observer.cdp.evaluate(`document.querySelector('#agent-list button[data-agent-id=${JSON.stringify(id)}][data-agent-action=${JSON.stringify(action)}]')?.click()`);
  const reviewed = await until(`Desktop ${label} review`, () => agentPage(observer).then((page) => page.plan ? page : undefined));
  await observer.cdp.evaluate('document.getElementById("agent-approve")?.click()');
  return afterApprove === undefined ? reviewed : afterApprove(reviewed);
}, { route: "agents-panel", marker: "Your agents" });

const witnessEntries = () => {
  if (!existsSync(toolWitnessLog)) return [];
  const text = readFileSync(toolWitnessLog, "utf8");
  return text.split("\n").filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch { fail("tool witness log contains invalid JSON"); }
  });
};
const toolInvocation = (operationKey) => {
  const database = new DatabaseSync(join(state.paths.data, "connect.sqlite"), { readOnly: true });
  try {
    const row = database.prepare("SELECT tool_catalogue.connection_id, tool_catalogue.connection_generation, tool_catalogue.operation_key, (SELECT MAX(highest) FROM (SELECT COALESCE(MAX(revision), 0) AS highest FROM model_connections WHERE lifecycle_state <> 'staging' UNION ALL SELECT COALESCE(MAX(revision), 0) AS highest FROM tool_connections WHERE lifecycle_state <> 'staging')) AS authority_revision FROM tool_catalogue JOIN tool_connections ON tool_connections.connection_id = tool_catalogue.connection_id AND tool_connections.generation = tool_catalogue.connection_generation WHERE tool_connections.lifecycle_state = 'connected' AND tool_connections.enabled = 1 AND tool_catalogue.operation_key = ? ORDER BY tool_catalogue.connection_id LIMIT 1").get(operationKey);
    if (row === undefined) fail(`no ready catalogue target for ${operationKey}`);
    return { address: { schema: "ResourceAddressV1", authorityId: "local", connectionId: row.connection_id, connectionGeneration: row.connection_generation, resourceKind: "tool", operationKey: row.operation_key }, catalogueRevision: row.authority_revision, input: {} };
  } finally { database.close(); }
};
const nativeExchange = async ({ toolName = "witness_word" } = {}) => {
  const cli = requireFile(join(state.paths.npm_install, "node_modules", ".bin", "enclavis-connect"), "installed npm CLI");
  const agents = c1Agents();
  const invocation = toolInvocation(toolName);
  const observed = [];
  for (const agent of agents) {
    let output; let word;
    // This is an agent decision, not a direct tool dispatch. Give a real agent
    // a few bounded turns to follow the explicit instruction, as a person
    // would after an unhelpful first reply; every accepted word is still one
    // that the independent MCP source itself observed.
    for (let attempt = 0; attempt < 3 && word === undefined; attempt += 1) {
      // Connect exposes one stable catalogue operation, `invoke`, rather than
      // publishing every upstream name as a new MCP tool. A new proof turn is
      // a new intended effect, so it receives its own replay identity.
      const request = { ...invocation, clientRequestId: `c1-${agent.id}-${toolName}-${attempt + 1}` };
      const tool = agent.id === "pi" ? "enclavis_connect_invoke" : "enclavis-connect_invoke";
      const prompt = `Use the attached Enclavis Connect MCP tool named ${tool} now with these exact JSON arguments: ${JSON.stringify(request)}. Do not merely describe it. After it returns, reply with the single word ok.`;
      const args = agent.id === "pi"
        ? ["run", agent.id, "--no-session", "--no-builtin-tools", "--tools", tool, "--mode", "json", "--print", prompt]
        : ["run", agent.id, "run", "--print-logs", "--format", "json", "--dir", opencodeProject(), prompt];
      const before = witnessEntries();
      const agentEnvironment = agent.id === "opencode" ? { ...nativeEnvironment, OPENCODE_CONFIG_DIR: dirname(state.paths.opencode_config) } : nativeEnvironment;
      try { output = await runNativeAgent(cli, args, { cwd: state.paths.home, env: agentEnvironment, timeoutMs: 240_000, label: `${agent.name} native C1 exchange attempt ${attempt + 1}` }); }
      catch { fail(`${agent.name} native exchange did not complete`); }
      const after = witnessEntries().slice(before.length);
      const words = [...new Set(after.map((entry) => entry?.word).filter((value) => typeof value === "string" && /^WTNS-[0-9A-F]{10}$/.test(value)))];
      if (words.length > 0) word = words.at(-1);
    }
    if (word === undefined) fail(`${agent.name} MCP call did not yield a fresh witness word after three native turns`);
    // An agent may retry a tool call while resolving its turn. Any fresh word
    // came from this agent's bounded invocation; keep the final one as the
    // evidence identity, while the per-agent uniqueness check below prevents
    // one observed call from satisfying two agents.
    if (typeof output !== "string" || output.trim().length === 0) fail(`${agent.name} did not produce a model reply after its MCP call`);
    const { paths, ...identity } = agent;
    observed.push({ ...identity, model_reply: sha(output), tool_witness: word });
  }
  if (new Set(observed.map((agent) => agent.tool_witness)).size !== observed.length) fail("native agents returned the same witness word");
  return { agents: observed };
};

const secondSource = async () => {
  const agents = c1Agents();
  const beforeDigests = new Map(agents.map((agent) => [agent.name, agent.before_digest]));
  const observed = await useBrowserObserver(async (observer) => {
    const before = await until("Desktop second tool projection", () => connectionPage(observer).then((page) => page.connections.startsWith("Loading") ? undefined : page));
    if (!before.sources.some((row) => row.includes("Second tools"))) {
      await typeIn(observer, "tool-source", secondToolSource); await typeIn(observer, "tool-name", "Second tools");
      await observer.cdp.evaluate('document.getElementById("tool-review")?.click()');
      await until("Desktop second tool review", () => connectionPage(observer).then((page) => page.toolPlan ? page : undefined));
      await observer.cdp.evaluate('document.getElementById("tool-approve")?.click()');
      await until("Desktop second tool connection", () => connectionPage(observer).then((page) => {
        if (page.toolMessage.length > 0 && !page.toolMessage.startsWith("Saving") && !page.toolMessage.startsWith("Connected.") && !page.sources.some((row) => row.includes("Second tools"))) fail(`Desktop second tool connection failed: ${page.toolMessage}`);
        return page.sources.some((row) => row.includes("Second tools")) && !page.toolMessage.startsWith("Saving") ? page : undefined;
      }), 90_000);
    }
    const after = await connectionPage(observer);
    if (!after.sources.some((row) => row.includes("Second tools"))) fail("Desktop did not show the second connected tool source");
    return { tools_before: catalogueCount(before.catalogue, "tools"), tools_after: catalogueCount(after.catalogue, "tools") };
  }, { route: "add-tool", marker: "Connect a tool source" });
  if (observed.tools_after <= observed.tools_before) fail("Desktop did not add a tool from the second source");
  const exchange = await nativeExchange({ toolName: secondToolName });
  const verified = exchange.agents.map((agent) => {
    const current = agents.find((candidate) => candidate.name === agent.name);
    if (current === undefined) fail("second source exchange named an unknown agent");
    const digestAfter = sourceDigest(current.paths);
    if (digestAfter !== beforeDigests.get(agent.name)) fail(`${agent.name} configuration changed while adding the second tool source`);
    return { ...agent, saw_new_tool: true, digest_before: beforeDigests.get(agent.name), digest_after: digestAfter };
  });
  return { upstream: "second-mcp", ...observed, agents: verified, surface: "browser-observer-nonaccepting" };
};

const healthyStatus = async () => {
  const status = await jsonStatus(state.paths.socket);
  if (status.database?.owner !== "connectd" || status.product?.daemon?.status !== "healthy") fail("installed daemon was not healthy after restart");
  return status;
};
const restart = async () => {
  const cli = requireFile(join(state.paths.npm_install, "node_modules", ".bin", "enclavis-connect"), "installed npm CLI");
  // Stop removes this exact GUI LaunchAgent registration; start has to
  // bootstrap the same installed plist again.  That exercises the durable
  // launchd boundary a login would use without tearing down the owner's whole
  // GUI session (and risking unrelated unsaved work).
  const priorPid = launchedDaemonPid();
  if (priorPid === undefined) fail("installed LaunchAgent had no daemon PID before reset");
  const secondSource = state.legs.second_source.fact;
  if (!Array.isArray(secondSource?.agents)) fail("second-source evidence is unavailable for restart comparison");
  const configurations = c1Agents();
  const expectedDigests = new Map();
  for (const agent of configurations) {
    const prior = secondSource.agents.find((entry) => entry?.name === agent.name);
    if (typeof prior?.digest_after !== "string") fail(`${agent.name} second-source evidence has no stable configuration digest`);
    const current = sourceDigest(agent.paths);
    if (current !== prior.digest_after) fail(`${agent.name} configuration changed after second-source evidence before the LaunchAgent reset`);
    expectedDigests.set(agent.name, current);
  }
  await useBrowserObserver(async (observer) => until("Desktop before LaunchAgent reset", () => connectionPage(observer).then((page) => page.connections.startsWith("Loading") ? undefined : page)));
  await runOwnedCommand(cli, ["stop"], { cwd: state.paths.home, env: environment, timeoutMs: 45_000, label: "C1 boot out installed LaunchAgent" });
  await until("installed LaunchAgent bootout", async () => {
    try { await jsonStatus(state.paths.socket); return undefined; } catch { return launchedDaemonPid() === undefined ? true : undefined; }
  }, 45_000);
  await runOwnedCommand(cli, ["start"], { cwd: state.paths.home, env: environment, timeoutMs: 45_000, label: "C1 bootstrap installed LaunchAgent" });
  const restarted = await until("installed LaunchAgent bootstrap", async () => {
    const pid = launchedDaemonPid();
    if (pid === undefined || pid === priorPid) return undefined;
    try { return { pid, status: await healthyStatus() }; } catch { return undefined; }
  }, 60_000);
  let cliStatus;
  try { cliStatus = JSON.parse(await runOwnedCommand(cli, ["status"], { cwd: state.paths.home, env: environment, stdio: ["ignore", "pipe", "pipe"], timeoutMs: 30_000, label: "C1 installed CLI status after LaunchAgent reset" })); }
  catch { fail("installed CLI did not report a status after LaunchAgent reset"); }
  const agentIds = cliStatus?.product?.agentAccess?.agents?.filter((agent) => agent?.attached === true).map((agent) => agent.agentId) ?? [];
  if (!c1Agents().every((agent) => new Set(agentIds).has(agent.id))) fail("installed CLI did not retain both attached agents after LaunchAgent reset");
  for (const agent of configurations) {
    if (sourceDigest(agent.paths) !== expectedDigests.get(agent.name)) fail(`${agent.name} configuration did not survive the LaunchAgent reset unchanged`);
  }
  const desktop = await useBrowserObserver(async (observer) => until("Desktop after LaunchAgent reset", () => connectionPage(observer).then((page) => page.connections.startsWith("Loading") ? undefined : page)));
  if (!modelSourcePresent(desktop) || !desktop.sources.some((row) => row.includes("Everything tools"))) fail("Desktop did not retain the C1 connections after LaunchAgent reset");
  return { desktop_reopened: true, daemon_restarted: true, installed_service_rebooted: true, surfaces_agree: true, launch_service: state.launch_label, prior_daemon_pid: priorPid, restarted_daemon_pid: restarted.pid };
};

const midAttachRecovery = async () => {
  const [target, other] = c1Agents();
  const attachment = state.legs.agent_attachment.fact;
  if (!Array.isArray(attachment?.agents)) fail("agent attachment evidence is unavailable for crash recovery comparison");
  const targetAttached = attachment.agents.find((agent) => agent?.name === target.name);
  if (typeof targetAttached?.before_digest !== "string" || typeof targetAttached?.after_digest !== "string") fail("agent attachment evidence is invalid for crash recovery comparison");
  const secondSource = state.legs.second_source.fact;
  const otherStable = Array.isArray(secondSource?.agents) ? secondSource.agents.find((agent) => agent?.name === other.name)?.digest_after : undefined;
  if (typeof otherStable !== "string") fail("second-source evidence is invalid for crash recovery comparison");
  let progress = readMidAttachmentProgress();
  if (progress === undefined) {
    const before = await healthyStatus();
    if (!before.product?.agentAccess?.agents?.some((agent) => agent?.agentId === target.id && agent.attached === true)) fail("crash-recovery target was not attached before the approved transition");
    const otherDigest = sourceDigest(other.paths);
    if (otherDigest !== otherStable) fail("the unrelated agent changed before crash recovery");
    await approveBrowserObserverAgentAction({ id: target.id, action: "detach", label: "crash-recovery disconnect" });
    await until("crash-recovery target disconnect", async () => {
      const status = await healthyStatus();
      return !status.product?.agentAccess?.agents?.some((agent) => agent?.agentId === target.id && agent.attached === true) ? status : undefined;
    }, 90_000);
    const restored = sourceDigest(target.paths);
    if (restored !== targetAttached.before_digest) fail("crash-recovery target settings were not restored before the fresh attachment");
    const priorPid = launchedDaemonPid(); if (priorPid === undefined) fail("owned daemon PID was unavailable before crash recovery");
    const reviewed = await approveBrowserObserverAgentAction({ id: target.id, action: "attach", label: "crash-recovery attachment", afterApprove: async (page) => {
      await until("approved managed fragment", () => sourceDigest(target.paths) !== restored ? true : undefined, 30_000, 5);
      return page;
    } });
    const generation = /attachment generation (\d+)/.exec(reviewed.plan_generation)?.[1];
    if (generation === undefined || Number(generation) < 1) fail("Desktop did not disclose the approved attachment generation");
    await killOwnedDaemon(priorPid);
    const recovered = await until("daemon recovery after approved attachment", async () => {
      const pid = launchedDaemonPid();
      if (pid === undefined || pid === priorPid) return undefined;
      try { return await healthyStatus(); } catch { return undefined; }
    }, 60_000);
    const targetAfter = recovered.product?.agentAccess?.agents?.find((agent) => agent?.agentId === target.id);
    if (targetAfter?.attached === true || targetAfter?.lastGeneration !== Number(generation)) fail("daemon recovery did not preserve exactly the staged attachment generation");
    if (sourceDigest(target.paths) !== restored || sourceDigest(other.paths) !== otherDigest) fail("daemon recovery did not restore only the interrupted attachment");
    progress = { schema: "C1MidAttachmentProgressV1", phase: "recovery_proved", generation, restore_digest: restored, other_digest: otherDigest, killed_after_fragment: true, killed_before_canaries: true, outcome: "rolled_back" };
    saveMidAttachmentProgress(progress);
  }
  const status = await healthyStatus();
  const current = status.product?.agentAccess?.agents?.find((agent) => agent?.agentId === target.id);
  if (current?.attached === true) {
    if (current.lastGeneration !== Number(progress.generation) + 1 || sourceDigest(target.paths) !== targetAttached.after_digest || sourceDigest(other.paths) !== progress.other_digest) fail("post-recovery attachment did not settle independently and exactly");
    return { killed_after_fragment: true, killed_before_canaries: true, outcome: "rolled_back", generation_before: progress.generation, generation_after: progress.generation, other_agent_digest_before: progress.other_digest, other_agent_digest_after: sourceDigest(other.paths), post_recovery_reattach_generation: String(current.lastGeneration) };
  }
  if (progress.phase === "reattach_started") fail("post-recovery attachment was already approved but did not activate");
  saveMidAttachmentProgress({ ...progress, phase: "reattach_started" });
  await approveBrowserObserverAgentAction({ id: target.id, action: "attach", label: "post-recovery attachment", afterApprove: async () => {
    await until("post-recovery attachment", async () => {
      const observed = await healthyStatus();
      return observed.product?.agentAccess?.agents?.some((agent) => agent?.agentId === target.id && agent.attached === true) ? observed : undefined;
    }, 420_000, 250);
    return undefined;
  } });
  return midAttachRecovery();
};

const detach = async () => {
  const cli = requireFile(join(state.paths.npm_install, "node_modules", ".bin", "enclavis-connect"), "installed npm CLI");
  const [detached, other] = c1Agents();
  const attachment = state.legs.agent_attachment.fact;
  if (!Array.isArray(attachment?.agents)) fail("agent attachment evidence is unavailable for detach comparison");
  const detachedAttached = attachment.agents.find((agent) => agent?.name === detached.name);
  if (typeof detachedAttached?.before_digest !== "string") fail("agent attachment evidence is invalid for detach comparison");
  const secondSource = state.legs.second_source.fact;
  const otherStable = Array.isArray(secondSource?.agents) ? secondSource.agents.find((agent) => agent?.name === other.name)?.digest_after : undefined;
  if (typeof otherStable !== "string") fail("second-source evidence is invalid for detach comparison");
  const otherBefore = sourceDigest(other.paths);
  if (otherBefore !== otherStable) fail("the other agent configuration changed before detach");
  await useBrowserObserver(async (observer) => {
    await until("Desktop detach projection", () => agentPage(observer).then((page) => page.agents.some((entry) => entry.id === detached.id && entry.actions.includes("detach")) ? page : undefined), 60_000);
    await observer.cdp.evaluate(`document.querySelector('#agent-list button[data-agent-id=${JSON.stringify(detached.id)}][data-agent-action="detach"]')?.click()`);
    await until("Desktop detach review", () => agentPage(observer).then((page) => page.plan ? page : undefined));
    await observer.cdp.evaluate('document.getElementById("agent-approve")?.click()');
    await until("Desktop detached projection", () => agentPage(observer).then((page) => page.agents.some((entry) => entry.id === detached.id && entry.actions.includes("attach")) ? page : undefined), 90_000);
  });
  const status = await healthyStatus();
  const agents = status.product?.agentAccess?.agents ?? [];
  if (agents.some((agent) => agent?.agentId === detached.id && agent.attached === true) || !agents.some((agent) => agent?.agentId === other.id && agent.attached === true)) fail("daemon agent projection did not settle after detach");
  const restored = sourceDigest(detached.paths);
  if (restored !== detachedAttached.before_digest) fail("detached agent configuration was not restored exactly");
  const otherAfter = sourceDigest(other.paths);
  if (otherAfter !== otherBefore) fail("detach changed the other agent configuration");
  let grantRevoked = false;
  try { await runOwnedCommand(cli, ["token", detached.id], { cwd: state.paths.home, env: environment, stdio: ["ignore", "pipe", "pipe"], timeoutMs: 30_000, label: "C1 detached-agent grant check" }); }
  catch { grantRevoked = true; }
  if (!grantRevoked) fail("detached agent could still receive a Connect grant");
  return { surface: "browser-observer-nonaccepting", detached_agent: detached.name, other_agent: other.name, settings_restored: true, restored_config_digest: restored, grant_revoked: true, other_agent_digest_before: otherBefore, other_agent_digest_after: otherAfter };
};

const phases = { preflight, install, model_connection: modelConnection, tool_source: toolSourceConnection, agent_attachment: agentAttachment, native_exchange: nativeExchange, second_source: secondSource, restart, mid_attach_recovery: midAttachRecovery, detach };
const requested = through === "daemon" ? ["preflight", "install"] : c1RunnerLegs.slice(0, c1RunnerLegs.indexOf(through) + 1);
const needsWitnessSources = requested.some((name) => ["tool_source", "agent_attachment", "native_exchange", "second_source", "restart", "mid_attach_recovery", "detach"].includes(name));
if (needsWitnessSources) await ensureDefaultWitnessSources();
let pending;
for (const name of requested) {
  if (state.legs[name].status === "passed") continue;
  if (!(name in phases)) break;
  const fact = await phases[name](); if (fact?.pending === true) { pending = fact; break; } state = recordLeg({ stateRoot, runId, name, status: "passed", fact });
}
const nextLeg = c1RunnerLegs.find((name) => loadOrCreateState({ stateRoot, runId, commitSha, inventory }).legs[name].status === "pending") ?? null;
if (nextLeg === null) await stopC1LiveWitnessSources({ directory: witnessDirectory });
console.log(JSON.stringify({ schema: "C1LiveRunnerResultV1", run_id: runId, state_root: stateRoot, completed_through: through, next_leg: nextLeg, ...(pending?.awaiting_owner_session_reboot === true ? { awaiting_owner_session_reboot: true } : {}) }));
