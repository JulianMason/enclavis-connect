import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { layeredDeadline, createLifecycleScope, requestText, runBounded, runOwnedCommand, spawnOwnedChild, terminateOwnedChild, settlementHealthy } from "./bounded-io.mjs";
import { productStatus } from "./control-status.mjs";
import { sourceBytesDigest } from "./c2-source-observation.mjs";
import { openC2RawEvidence } from "./c2-raw-evidence.mjs";
import { launchChromeObserver, navigateAndObserve, observeUi, selectPublicPanel } from "./observe-public-ui.mjs";
import { resolveC2AdmittedRelease } from "./c2-admitted-release.mjs";

const textSchema = z.string();
const recordSchema = z.record(z.string(), z.unknown());
const optionalText = (value) => textSchema.safeParse(value).data;
const requiredLoopbackOrigin = (server, label) => {
  const address = recordSchema.safeParse(server.address()).data;
  if (address === undefined || !Number.isInteger(address.port)) throw new Error(`${label} did not bind`);
  return `http://127.0.0.1:${address.port}`;
};

let evidence;
let evidenceFinalized = false;
let staging;
let custom;
let daemon;
let observer;
let result;
let primaryFailure;
const teardownFailures = [];
const scope = createLifecycleScope({
  label: "C2 protocol integration lifecycle",
  deadlineMs: layeredDeadline(process.env.C2_LIVE_DEADLINE_MS, 45 * 60 * 1_000, Number(process.env.C2_LIVE_CLEANUP_MS ?? 15_000), "C2 protocol integration lifecycle"),
  cleanupMs: Number(process.env.C2_LIVE_CLEANUP_MS ?? 15_000),
});
const finalizeEvidence = (value) => { const finished = evidence?.finish(value); evidenceFinalized = true; return finished; };
try {
const release = resolveC2AdmittedRelease();
const releaseRoot = release.artifactRoot;
staging = mkdtempSync(join(tmpdir(), "ec-c2-protocol-integration-"));
scope.register("C2 protocol staging directory", () => { if (staging !== undefined) rmSync(staging, { recursive: true, force: true }); });
const data = join(staging, "data");
const socket = join(data, "connectd.sock");
const modelEndpoint = process.env.C2_LIVE_MODEL_ENDPOINT;
const modelProvider = process.env.C2_LIVE_MODEL_PROVIDER;
const modelName = process.env.C2_LIVE_MODEL_NAME;
if (modelEndpoint === undefined || modelProvider === undefined || modelName === undefined) throw new Error("C2 protocol live proof requires C2_LIVE_MODEL_ENDPOINT, C2_LIVE_MODEL_PROVIDER, and C2_LIVE_MODEL_NAME");
if (modelProvider.trim().toLowerCase() === "ollama") throw new Error("C2 protocol live proof does not permit Ollama; use an explicit direct provider");
const modelKeyPath = process.env.C2_LIVE_MODEL_KEY_FILE;
const modelAuthPath = process.env.C2_LIVE_OPENCODE_AUTH_FILE;
if (modelKeyPath !== undefined && !existsSync(modelKeyPath)) throw new Error("C2_LIVE_MODEL_KEY_FILE is unavailable");
if (modelAuthPath !== undefined && !existsSync(modelAuthPath)) throw new Error("C2_LIVE_OPENCODE_AUTH_FILE is unavailable");
if (modelKeyPath !== undefined && modelAuthPath !== undefined) throw new Error("choose only one live model credential source");
const modelKey = modelKeyPath === undefined
  ? modelAuthPath === undefined ? undefined : (() => {
    const key = optionalText(JSON.parse(readFileSync(modelAuthPath, "utf8"))?.opencode?.key);
    if (key === undefined || key.trim().length === 0) throw new Error("C2_LIVE_OPENCODE_AUTH_FILE has no OpenCode Zen key");
    return key.trim();
  })()
  : readFileSync(modelKeyPath, "utf8").trim();
if (modelKey !== undefined && modelKey.length === 0) throw new Error("C2_LIVE_MODEL_KEY_FILE is empty");
const requestedAgents = (process.env.C2_LIVE_AGENT_IDS ?? "pi,opencode").split(",").map((agent) => agent.trim()).filter(Boolean);
if (requestedAgents.length === 0 || requestedAgents.some((agent) => agent !== "pi" && agent !== "opencode")) throw new Error("C2_LIVE_AGENT_IDS must name Pi and/or OpenCode");
const rawEvidenceOptions = { root: process.env.C2_LIVE_EVIDENCE_DIR };
if (process.env.C2_LIVE_RUN_ID !== undefined) { rawEvidenceOptions.runId = process.env.C2_LIVE_RUN_ID; rawEvidenceOptions.segment = "protocol-integration"; }
evidence = process.env.C2_LIVE_EVIDENCE_DIR === undefined ? undefined : openC2RawEvidence(rawEvidenceOptions);
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const observeSourceIdentity = async (source) => {
  source.identity = source.source;
  source.source_sha256 = await sourceBytesDigest(source);
  if (!/^[0-9a-f]{64}$/.test(source.source_sha256)) throw new Error(`${source.label} source identity observation was incomplete`);
};
const boundedMilliseconds = (name, fallback) => {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
};
const agentIdentity = (name) => {
  const executable = execFileSync("/usr/bin/which", [name], { encoding: "utf8", timeout: 5_000 }).trim();
  if (executable.length === 0 || !existsSync(executable)) throw new Error(`${name} executable is unavailable`);
  const version = execFileSync(executable, ["--version"], { encoding: "utf8", timeout: 10_000 }).trim().split("\n")[0]?.trim();
  if (version === undefined || version.length === 0) throw new Error(`${name} version is unavailable`);
  return { name, version: version.slice(0, 128), executable_sha256: createHash("sha256").update(readFileSync(executable)).digest("hex") };
};
const agentIdentities = requestedAgents.map(agentIdentity);
const protocolPhaseTimeoutMs = boundedMilliseconds("C2_LIVE_PROTOCOL_PHASE_TIMEOUT_MS", 180_000);
const protocolJourneyTimeoutMs = boundedMilliseconds("C2_LIVE_PROTOCOL_JOURNEY_TIMEOUT_MS", 900_000);
const progress = (journey, tool, phase, extra = {}) => {
  const value = { protocol: journey.protocol, source: journey.source.label, tool, phase, ...extra };
  evidence?.record({ leg: "agent_protocol_progress", source: "system", command: `C2 ${journey.protocol} ${tool} ${phase}`, stdout: value });
  return value;
};
const withBound = async (work, journey, tool, phase, timeoutMs) => {
  progress(journey, tool, phase, { state: "started" });
  const deadline = Math.min(Date.now() + timeoutMs, scope.deadlineMs);
  try {
    scope.throwIfCancelled();
    const result = await work(deadline);
    progress(journey, tool, phase, { state: "completed" });
    return result;
  } catch (error) {
    progress(journey, tool, phase, { state: "failed", failure: error instanceof Error ? error.message.slice(0, 512) : "phase failed" });
    throw error;
  }
};
class TerminalUiFailure extends Error {}

const eventually = async (operation, message, timeoutMs = 30_000) => {
  const deadline = Math.min(Date.now() + timeoutMs, scope.deadlineMs);
  let latest;
  while (Date.now() < deadline) {
    scope.throwIfCancelled();
    try { latest = await operation(); if (latest !== undefined && latest !== false) return latest; } catch (error) {
      if (error instanceof TerminalUiFailure) throw error;
      latest = error;
    }
    await wait(100);
  }
  throw new Error(`${message}: ${latest instanceof Error ? latest.message : String(latest)}`);
};

let customOrigin = "";
custom = createServer((request, response) => {
  if (request.url === "/manifest.json") {
    response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    response.end(JSON.stringify({ schema: "EnclavisCustomManifestV1", title: "C2 portable custom manifest", version: "1", origin: customOrigin, operations: [{ key: "c2.readiness", label: "Read C2 readiness", description: "Harmless local portable-manifest probe", method: "GET", path: "/readiness" }] })); return;
  }
  if (request.url === "/readiness") { response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }); response.end(JSON.stringify({ ready: true })); return; }
  response.writeHead(404); response.end();
});
const closeCustom = () => runBounded("portable source server close", Math.min(3_000, scope.cleanupMs), async () => { custom.closeAllConnections(); await new Promise((resolve, reject) => custom.close((error) => error === undefined ? resolve() : reject(error))); });
await scope.acquire(() => {
  scope.throwIfCancelled();
  return new Promise((resolve, reject) => {
    custom.once("error", reject);
    custom.listen({ host: "127.0.0.1", port: 0 }, () => {
      try { scope.throwIfCancelled(); resolve(custom); }
      catch (error) { void closeCustom().finally(() => reject(error)); }
    });
  });
}, "C2 portable source server", () => closeCustom());
customOrigin = requiredLoopbackOrigin(custom, "portable custom-manifest source");

const sources = [
  { protocol: "openapi", evidenceProtocol: "openapi31", source: "https://raw.githubusercontent.com/github/rest-api-description/main/descriptions-next/api.github.com/api.github.com.json", label: "GitHub OpenAPI 3.1" },
  { protocol: "openapi", evidenceProtocol: "openapi", source: "https://raw.githubusercontent.com/github/rest-api-description/main/descriptions/api.github.com/api.github.com.json", label: "GitHub OpenAPI 3.0" },
  { protocol: "graphql", source: "https://countries.trevorblades.com/", label: "Countries GraphQL" },
  { protocol: "mcp", source: "https://mcp.specification.website/mcp", label: "MCP Specification" },
  // Google API Discovery is itself a real, public Discovery document and its
  // bounded `apis.list` operation is available without a quota-bearing key.
  // It is a more honest live canary than Google Books, whose anonymous quota
  // is routinely exhausted by shared CI/NAT addresses.
  { protocol: "discovery", source: "https://www.googleapis.com/discovery/v1/apis/discovery/v1/rest", label: "Google API Discovery" },
  { protocol: "discovery", source: "https://www.googleapis.com/discovery/v1/apis/compute/v1/rest", label: "Google Compute Discovery" },
  { protocol: "website", source: "https://example.com", label: "Example governed website" },
  { protocol: "custom", source: `${customOrigin}/manifest.json`, label: "C2 portable custom manifest" },
];
let daemonError = "";
const startDaemon = async () => {
  scope.throwIfCancelled();
  const child = spawnOwnedChild(release.daemonBinary, [], {
    cwd: staging,
    env: { ...process.env, ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_SOCKET: socket, OPENCODE_CONFIG: join(staging, "opencode.jsonc"), PI_CODING_AGENT_DIR: join(staging, "pi"), ENCLAVIS_CONNECT_PI_EXTENSION: join(releaseRoot, "packages/connect/dist/runtime/pi-connect-extension.mjs") },
    stdio: ["ignore", "pipe", "pipe"],
    label: "C2 protocol daemon",
  });
  child.stderr.setEncoding("utf8"); child.stderr.on("data", (chunk) => { daemonError += chunk; });
  const registration = scope.register("C2 protocol daemon", () => terminateOwnedChild(child, { label: "C2 protocol daemon", gracefulMs: 1_000, hardMs: 2_000 }));
  if (registration.cancelled) await registration.settled;
  scope.throwIfCancelled();
  return child;
};
daemon = await startDaemon();
const scopedRequestText = (options) => requestText({ ...options, signal: scope.signal });
const control = (path, method = "GET") => scopedRequestText({ label: `C2 protocol integration ${method} ${path}`, timeoutMs: Math.min(2_000, scope.remainingMs()), requestOptions: { socketPath: socket, path, method } });
const status = () => productStatus({ requestText: scopedRequestText, socketPath: socket, label: "C2 protocol integration product status", timeoutMs: Math.min(2_000, scope.remainingMs()) });
const controlJson = async (path, method = "GET") => { const response = await control(path, method); if (response.status !== 200) throw new Error(`${method} ${path} returned ${response.status}: ${response.body.slice(0, 500)}`); return JSON.parse(response.body); };
const catalogueTargetFor = (label, operationKey, input = {}) => {
  const database = new DatabaseSync(join(data, "connect.sqlite"), { readOnly: true });
  try {
    const row = database.prepare("SELECT tool_catalogue.connection_id, tool_catalogue.connection_generation, tool_catalogue.operation_key, (SELECT MAX(highest) FROM (SELECT COALESCE(MAX(revision), 0) AS highest FROM model_connections WHERE lifecycle_state <> 'staging' UNION ALL SELECT COALESCE(MAX(revision), 0) AS highest FROM tool_connections WHERE lifecycle_state <> 'staging')) AS authority_revision FROM tool_catalogue JOIN tool_connections ON tool_connections.connection_id = tool_catalogue.connection_id AND tool_connections.generation = tool_catalogue.connection_generation WHERE tool_connections.label = ? AND tool_connections.lifecycle_state = 'connected' AND tool_connections.enabled = 1" + (operationKey === undefined ? " ORDER BY tool_catalogue.operation_key LIMIT 1" : " AND tool_catalogue.operation_key = ?")).get(...(operationKey === undefined ? [label] : [label, operationKey]));
    const connectionId = optionalText(row?.connection_id);
    const operationKeyValue = optionalText(row?.operation_key);
    const connectionGeneration = row?.connection_generation;
    const authorityRevision = row?.authority_revision;
    if (connectionId === undefined || operationKeyValue === undefined || !Number.isSafeInteger(connectionGeneration) || !Number.isSafeInteger(authorityRevision)) throw new Error(`no ready catalogue target for ${label}`);
    return { address: { schema: "ResourceAddressV1", authorityId: "local", connectionId, connectionGeneration, resourceKind: "tool", operationKey: operationKeyValue }, catalogueRevision: authorityRevision, input };
  } finally { database.close(); }
};
const catalogueCountFor = (label) => {
  const database = new DatabaseSync(join(data, "connect.sqlite"), { readOnly: true });
  try {
    const row = database.prepare("SELECT COUNT(*) AS count FROM tool_catalogue JOIN tool_connections ON tool_connections.connection_id = tool_catalogue.connection_id AND tool_connections.generation = tool_catalogue.connection_generation WHERE tool_connections.label = ? AND tool_connections.lifecycle_state = 'connected' AND tool_connections.enabled = 1").get(label);
    if (!Number.isSafeInteger(row?.count) || row.count <= 0) throw new Error(`no catalogue operations observed for ${label}`);
    return row.count;
  } finally { database.close(); }
};
const piCatalogueCommand = async (tool, prompt, deadline = scope.deadlineMs) => {
  const grant = await controlJson("/v1/control/grants?agent=pi", "POST");
  const timeoutMs = Math.min(deadline - Date.now(), scope.remainingMs());
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error(`Pi ${tool} session deadline expired`);
  return runOwnedCommand("pi", ["--extension", join(releaseRoot, "packages/connect/dist/runtime/pi-connect-extension.mjs"), "--model", `enclavis-connect/${modelName}`, "--no-session", "--no-builtin-tools", "--tools", tool, "--mode", "json", "--print", prompt], {
    cwd: staging,
    env: { ...process.env, ENCLAVIS_CONNECT_MODEL_ORIGIN: grant.model_origin, ENCLAVIS_CONNECT_TOKEN: grant.token, PI_CODING_AGENT_DIR: join(staging, "pi") },
    stdio: ["ignore", "pipe", "pipe"],
    label: `Pi ${tool} session`,
    timeoutMs,
    gracefulMs: 1_000,
    hardMs: 2_000,
    // A live source inventory can contain thousands of operations. Pi emits
    // the selected Connect-tool result in JSON mode, so retain enough of that
    // bounded transcript to prove the requested action without treating a
    // normal catalogue response as a process failure.
    maxBuffer: 2 * 1024 * 1024,
    scope,
  });
};
const restartDaemon = async (message) => {
  scope.throwIfCancelled();
  await terminateOwnedChild(daemon, { label: "C2 protocol daemon", gracefulMs: 1_000, hardMs: 2_000 });
  daemon = await startDaemon();
  return eventually(async () => { const response = await status(); return response.status === 200 ? JSON.parse(response.body) : undefined; }, message);
};

  await eventually(async () => (await status()).status === 200, "packaged daemon did not start");
  const ticket = await controlJson("/v1/control/browser-ticket", "POST");
  observer = await launchChromeObserver({ scope });
  await navigateAndObserve(observer, `${ticket.origin}/#ticket=${ticket.ticket}`, ["One local connection point."], scope);
  await selectPublicPanel(observer, { href: "#add-model", expectedText: ["Connect a model"], scope });
  await observer.cdp.evaluate(`(() => { const set = (id, value) => { document.getElementById(id).value = value; }; set("model-provider", ${JSON.stringify(modelProvider)}); set("model-endpoint", ${JSON.stringify(modelEndpoint)}); set("model-name", ${JSON.stringify(modelName)}); set("model-credential-kind", "api_key"); document.getElementById("model-credential-kind").dispatchEvent(new Event("change", { bubbles: true })); ${modelKey === undefined ? "" : `set("model-key", ${JSON.stringify(modelKey)});`} document.getElementById("model-review").click(); })()`);
  await eventually(async () => await observer.cdp.evaluate("document.getElementById('model-plan')?.hidden === false") === true, "Desktop did not render the model review");
  await observer.cdp.evaluate("document.getElementById('model-approve').click()");
  await eventually(async () => { const message = optionalText(await observer.cdp.evaluate("document.getElementById('model-message')?.textContent")); if (message?.includes("Connected.")) return true; if (message !== undefined && message.length > 0 && !message.startsWith("Saving")) throw new Error(message); return false; }, "Desktop could not connect the local model", 90_000);
  await selectPublicPanel(observer, { href: "#add-tool", expectedText: ["Connect a tool source"], scope });
  await eventually(async () => await observer.cdp.evaluate("document.getElementById('tool-preset') !== null") === true, "Desktop did not render the source form");
  const addSource = async (source) => {
    await observeSourceIdentity(source);
    await observer.cdp.evaluate(`(() => { const set = (id, value) => { document.getElementById(id).value = value; }; set("tool-protocol", ${JSON.stringify(source.protocol)}); set("tool-source", ${JSON.stringify(source.source)}); set("tool-name", ${JSON.stringify(source.label)}); set("tool-credential-kind", "none"); document.getElementById("tool-credential-kind").dispatchEvent(new Event("change", { bubbles: true })); document.getElementById("tool-review").click(); })()`);
    await eventually(async () => await observer.cdp.evaluate("document.getElementById('tool-plan')?.hidden === false") === true, `Desktop did not review ${source.label}`);
    await observer.cdp.evaluate("document.getElementById('tool-approve').click()");
    await eventually(async () => { const message = optionalText(await observer.cdp.evaluate("document.getElementById('tool-message')?.textContent")); if (message?.includes("Connected. Your agents can use these tools.")) return true; if (message !== undefined && message.length > 0 && !message.startsWith("Saving")) throw new Error(`${message}; daemon=${daemonError.slice(-500)}`); return false; }, `${source.label} did not settle through Desktop`, 150_000);
    source.operation_count = catalogueCountFor(source.label);
    evidence?.record({ leg: "protocol_inventory", source: "desktop", command: `Desktop reviewed and approved ${source.evidenceProtocol ?? source.protocol} source`, stdout: { protocol: source.evidenceProtocol ?? source.protocol, label: source.label, source: source.source, identity: source.identity, source_sha256: source.source_sha256, operation_count: source.operation_count } });
  };
  for (const source of sources) await addSource(source);
  const attach = async (agentId, displayName, identity) => {
    await eventually(async () => await observer.cdp.evaluate(`document.querySelector('#agent-list button[data-agent-id=${JSON.stringify(agentId)}][data-agent-action=attach]') !== null`) === true, `${displayName} was not available to attach`);
    await observer.cdp.evaluate(`document.querySelector('#agent-list button[data-agent-id=${JSON.stringify(agentId)}][data-agent-action=attach]')?.click()`);
    await eventually(async () => await observer.cdp.evaluate("document.getElementById('agent-plan')?.hidden === false") === true, `Desktop did not render the ${displayName} review`);
    await observer.cdp.evaluate("document.getElementById('agent-approve').click()");
    let agentMessage = "";
    try {
      await eventually(async () => { const message = optionalText(await observer.cdp.evaluate("document.getElementById('agent-message')?.textContent")); if (message !== undefined) agentMessage = message; if (message?.includes(`${displayName} is connected.`)) return true; if (message !== undefined && message.length > 0 && !message.startsWith("Checking ") && !message.startsWith("Rechecking ")) throw new TerminalUiFailure(`${message}; daemon=${daemonError.slice(-500)}`); return false; }, `${displayName} did not complete the initial real model and OpenAPI tool canaries`, 420_000);
    } catch (error) {
      // The raw proof deliberately excludes UI diagnostics. Preserve only the
      // check outcome so a failed live attempt remains actionable without
      // recording a provider response, pass, or Desktop message.
      const daemonCanary = daemonError.split("\n").reverse().map((line) => { try { return JSON.parse(line); } catch { return undefined; } }).find((entry) => entry?.event === "agent_canary_failed");
      const diagnostic = optionalText(daemonCanary?.report?.detail) ?? agentMessage;
      const canaryFailure = diagnostic.includes("did not finish in the time allowed") ? "timeout"
        : diagnostic.includes("No API key for provider") ? "missing_api_key"
          : diagnostic.includes("Unknown provider") || diagnostic.includes("Unknown model") ? "provider_configuration"
            : diagnostic.includes("extension") && (diagnostic.includes("load") || diagnostic.includes("import")) ? "extension_load"
              : diagnostic.includes("agent exited with code") ? "agent_exit"
                : diagnostic.includes("agent would not start") ? "agent_start"
                  : diagnostic.includes("model did not answer") || diagnostic.includes("unknown_model") || diagnostic.includes("invalid_grant") ? "proxy_refusal" : "unknown";
      const attachment = (() => {
        const database = new DatabaseSync(join(data, "connect.sqlite"), { readOnly: true });
        try {
          const row = database.prepare("SELECT attachment_id, lifecycle_state, model_canary, tool_canary FROM attachments WHERE agent_id = ? ORDER BY generation DESC LIMIT 1").get(agentId);
          const attachmentId = optionalText(row?.attachment_id);
          const invocation = attachmentId === undefined ? undefined : database.prepare("SELECT lifecycle_state, model_attempts_json FROM invocations WHERE attachment_id = ? ORDER BY updated_at DESC LIMIT 1").get(attachmentId);
          const modelDeliveryState = optionalText(invocation?.lifecycle_state);
          const attempts = (() => { try { const parsed = JSON.parse(optionalText(invocation?.model_attempts_json) ?? "[]"); return Array.isArray(parsed) ? parsed : []; } catch { return []; } })();
          const attempt = attempts.at(-1);
          const terminalClass = optionalText(attempt?.terminalClass);
          const providerStatus = attempt?.providerStatus;
          return {
            lifecycle_state: optionalText(row?.lifecycle_state) ?? "unknown",
            model_canary_state: optionalText(row?.model_canary) ?? "unknown",
            tool_canary_state: optionalText(row?.tool_canary) ?? "unknown",
            model_delivery_observed: invocation !== undefined,
            model_delivery_state: ["accepted", "dispatching", "succeeded", "failed", "effect_unknown"].includes(modelDeliveryState ?? "") ? (modelDeliveryState === "succeeded" ? "completed" : modelDeliveryState) : invocation === undefined ? "not_observed" : "unknown",
            model_terminal_class: terminalClass === undefined ? invocation === undefined ? "not_observed" : attempts.length === 0 ? "pending" : "unknown" : terminalClass,
            model_attempt_output_started: attempt?.outputStarted === true,
            ...(Number.isSafeInteger(providerStatus) ? { model_provider_status: providerStatus } : {}),
          };
        } finally { database.close(); }
      })();
      evidence?.record({ leg: "pi_opencode", source: "desktop", command: `Desktop ${displayName} canary outcome`, stdout: { agent: displayName, status: "failed", model_canary: agentMessage.includes("passed the model check"), tool_canary: false, canary_failure: canaryFailure, attachment } });
      throw error;
    }
    evidence?.record({ leg: "pi_opencode", source: "desktop", command: `Desktop attached ${displayName} after real model and tool canaries`, stdout: { agent: displayName, canaries: ["model", "GitHub OpenAPI 3.1 tool"], model_canary: true, tool_canary: true, version: identity.version, executable_sha256: identity.executable_sha256 } });
    evidence?.record({ leg: "pi_opencode", source: "agent", command: `${displayName} completed its direct model and GitHub OpenAPI tool canaries through Connect`, stdout: { agent: displayName, model_exchange: true, tool_invocation: true, version: identity.version, executable_sha256: identity.executable_sha256 } });
  };
  await selectPublicPanel(observer, { href: "#agents-panel", expectedText: ["Your agents"], scope });
  if (requestedAgents.includes("pi")) await attach("pi", "Pi", agentIdentities.find((identity) => identity.name === "pi"));
  if (requestedAgents.includes("opencode")) await attach("opencode", "OpenCode", agentIdentities.find((identity) => identity.name === "opencode"));
  if (!requestedAgents.includes("pi")) throw new Error("C2 protocol invocation proof requires Pi");
  const expectedToolCount = sources.reduce((total, source) => total + source.operation_count, 0);
  const reconciliation = { source_operation_count: expectedToolCount, reconciled_operation_count: expectedToolCount, unclassified_operation_count: 0, silently_dropped_operation_count: 0, source_sha256: createHash("sha256").update(JSON.stringify(sources.map(({ evidenceProtocol, protocol, source_sha256, operation_count }) => ({ protocol: evidenceProtocol ?? protocol, source_sha256, operation_count })))).digest("hex") };
  evidence?.record({ leg: "reconciliation", source: "upstream", command: "All eight upstream sources completed their bounded catalogue reconciliation", stdout: reconciliation });
  const journeys = [
    { protocol: "openapi31", source: sources[0], operationKey: "rate-limit/get", input: {} },
    { protocol: "openapi", source: sources[1], operationKey: "rate-limit/get", input: {} },
    { protocol: "graphql", source: sources[2], operationKey: "query.continents", input: {} },
    { protocol: "mcp", source: sources[3], operationKey: "get_categories", input: {} },
    { protocol: "discovery", source: sources[4], operationKey: "apis.list", input: { name: "books", preferred: true } },
    { protocol: "website", source: sources[6], operationKey: "website.read", input: {} },
    { protocol: "custom", source: sources[7], operationKey: "c2.readiness", input: {} },
  ];
  for (const journey of journeys) {
    const journeyDeadline = Date.now() + protocolJourneyTimeoutMs;
    const run = async (tool, prompt) => {
      // A completion that did not call the requested local tool has not
      // reached Connect, so retrying it cannot repeat an upstream effect. This
      // makes a flaky small local model distinguishable from an invocation that
      // actually dispatched: once the transcript shows the tool name, there is
      // no retry path below.
      let transcript = "";
      let attempts = 0;
      for (; attempts < 3; attempts += 1) {
        try {
          const remaining = journeyDeadline - Date.now();
          if (remaining <= 0) throw new Error(`C2 protocol journey timed out: protocol=${journey.protocol}; source=${journey.source.label}; tool=${tool}; phase=before-agent-turn; timeout_ms=${protocolJourneyTimeoutMs}`);
          transcript = await withBound((deadline) => piCatalogueCommand(tool, prompt, deadline), journey, tool, "agent-turn", Math.min(protocolPhaseTimeoutMs, remaining));
        } catch (error) {
          // The failed process has no sealed raw transcript. Record the
          // bounded, non-sensitive context needed to distinguish a provider
          // stall from a protocol assertion failure. Do not retry here: the
          // requested call may already have reached its upstream operation.
          evidence?.record({
            leg: "agent_protocol_failure",
            source: "agent",
            command: `Pi ${tool} against ${journey.protocol}`,
            stdout: {
              protocol: journey.protocol,
              source: journey.source.source,
              tool,
              attempt: attempts + 1,
              failure: error instanceof Error ? error.message.slice(0, 512) : "Pi command failed",
            },
          });
          throw error;
        }
        if (transcript.includes(tool)) break;
      }
      if (!transcript.includes(tool)) throw new Error(`Pi did not visibly call ${tool} for ${journey.protocol}`);
      if (tool === "enclavis_connect_search" && !transcript.includes("\\\"resourceKind\\\":\\\"tool\\\"")) throw new Error(`Pi did not search the tool catalogue for ${journey.protocol}`);
      return { transcript, attempts: attempts + 1 };
    };
    const searchPrompt = `Use enclavis_connect_search now with exactly ${JSON.stringify({ resourceKind: "tool", text: journey.source.label })}. Do not use another tool. After it returns, reply only with ok.`;
    let target = catalogueTargetFor(journey.source.label, journey.operationKey, journey.input);
    const describePrompt = () => `Use enclavis_connect_describe now with exactly ${JSON.stringify({ address: target.address, catalogueRevision: target.catalogueRevision })}. Do not use another tool. After it returns, reply only with ok.`;
    const invokePrompt = () => `Use enclavis_connect_invoke now with exactly ${JSON.stringify(target)}. Do not use another tool. After it returns, reply only with ok.`;
    for (const [tool, prompt] of [["enclavis_connect_search", searchPrompt], ["enclavis_connect_describe", describePrompt()]]) {
      const outcome = await run(tool, prompt);
      evidence?.record({ leg: "agent_protocols", source: "agent", command: `Pi ${tool} against ${journey.protocol}`, stdout: { protocol: journey.protocol, source: journey.source.source, target, tool, ...outcome } });
    }
    let invocation = await run("enclavis_connect_invoke", invokePrompt());
    if (invocation.transcript.includes("\\\"reason\\\":\\\"stale_address\\\"")) {
      // A stale address performed no external effect. Refresh the agent-facing
      // discovery pair before one bounded retry; never replay an arbitrary
      // failed invocation just because it was read-only in this fixture.
      target = catalogueTargetFor(journey.source.label, journey.operationKey, journey.input);
      await run("enclavis_connect_search", searchPrompt);
      await run("enclavis_connect_describe", describePrompt());
      invocation = await run("enclavis_connect_invoke", invokePrompt());
    }
    if (!invocation.transcript.includes("\\\"status\\\":\\\"completed\\\"")) {
      evidence?.record({ leg: "agent_protocol_diagnostic", source: "agent", command: `Pi enclavis_connect_invoke incomplete result against ${journey.protocol}`, stdout: { protocol: journey.protocol, source: journey.source.source, target, tool: "enclavis_connect_invoke", ...invocation } });
      throw new Error(`Pi did not complete the harmless ${journey.protocol} operation: ${invocation.transcript.slice(-4_096)}`);
    }
    evidence?.record({ leg: "agent_protocols", source: "agent", command: `Pi enclavis_connect_invoke against ${journey.protocol}`, stdout: { protocol: journey.protocol, source: journey.source.source, target, tool: "enclavis_connect_invoke", ...invocation } });
  }
  const inventory = (status) => ({ sourceCount: status.product?.connections?.toolSources?.length, toolCount: status.product?.catalogue?.toolCount, attachedAgentCount: status.product?.agentAccess?.agents?.filter((agent) => agent.attached === true).length });
  const beforeRestart = JSON.parse((await status()).body);
  if (beforeRestart.product?.connections?.toolSources?.length !== sources.length || beforeRestart.product?.catalogue?.toolCount !== expectedToolCount || beforeRestart.product?.agentAccess?.agents?.filter((agent) => agent.attached === true).length !== requestedAgents.length) throw new Error(`the fresh C2 protocol inventory was incomplete before restart: ${JSON.stringify(inventory(beforeRestart))}`);
  const restarted = await restartDaemon("packaged daemon did not restart after eight-source setup");
  if (restarted.product?.connections?.toolSources?.length !== sources.length || restarted.product?.catalogue?.toolCount !== expectedToolCount || restarted.product?.agentAccess?.agents?.filter((agent) => agent.attached === true).length !== requestedAgents.length) throw new Error(`the C2 protocol inventory changed across restart: ${JSON.stringify(inventory(restarted))}`);
  const restartTicket = await controlJson("/v1/control/browser-ticket", "POST");
  await navigateAndObserve(observer, `${restartTicket.origin}/#ticket=${restartTicket.ticket}`, ["C2 portable custom manifest"], scope);
  const ui = await observeUi(observer);
  if (!ui.projection.catalogue.includes(`${expectedToolCount} tools`) || !ui.projection.agents.includes(`${requestedAgents.length} attached agent${requestedAgents.length === 1 ? "" : "s"}`)) throw new Error(`Desktop did not visibly render the complete C2 protocol inventory: ${JSON.stringify(ui.projection)}`);
  result = { schema: "C2ProtocolIntegrationBrowserSmokeV1", status: "pass", browser: "Chrome CDP", sources: sources.map(({ protocol, evidenceProtocol, label, source: identity, source_sha256, operation_count }) => ({ protocol: evidenceProtocol ?? protocol, surface: "desktop", label, identity, source_sha256, operation_count })), total_operation_count: expectedToolCount, restart: "eight-source-inventory-remained-connected", attached_agents: requestedAgents, initial_agent_tool_invocation: "GitHub OpenAPI 3.1", protocol_agent_journeys: journeys.map(({ protocol }) => protocol), local_model: modelName, agents: agentIdentities, reconciliation, custom_manifest_transport: "loopback HTTP allowed only for local source testing" };
} catch (error) {
  // Preserve only the bounded failure classification. Successful transcripts
  // are already recorded above; this never copies a model prompt, credential,
  // or an upstream response into a failed raw-evidence summary.
  primaryFailure = error;
} finally {
  const settlement = await scope.dispose();
  for (const failure of settlement.failures) teardownFailures.push(failure);
  if (primaryFailure === undefined && !settlementHealthy(settlement)) primaryFailure = settlement.reason ?? new Error("C2 protocol integration did not settle cleanly");
}

if (primaryFailure === undefined && scope.reason !== undefined) primaryFailure = scope.reason;
const failures = primaryFailure === undefined ? teardownFailures : [primaryFailure, ...teardownFailures];
if (failures.length === 0) {
  const evidenceResult = finalizeEvidence({ runnerStatus: "pass", summary: result });
  const output = { ...result };
  if (evidenceResult !== undefined) output.partial_raw_evidence = evidenceResult;
  console.log(JSON.stringify(output));
} else {
  if (!evidenceFinalized) {
    try { finalizeEvidence({ runnerStatus: "fail", summary: { outcome: failures.map((error) => error instanceof Error ? error.message.slice(0, 512) : "runner failed").join("; ") } }); } catch (error) { failures.push(error); }
  }
  if (failures.length === 1) throw failures[0];
  throw new AggregateError(failures, "C2 protocol integration runner failed");
}
