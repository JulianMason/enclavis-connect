import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { requestText } from "./bounded-io.mjs";
import { openC2RawEvidence } from "./c2-raw-evidence.mjs";
import { launchChromeObserver, navigateAndObserve, observeUi } from "./observe-public-ui.mjs";

const root = new URL("..", import.meta.url).pathname;
const staging = mkdtempSync(join(tmpdir(), "ec-c2-protocol-integration-"));
const data = join(staging, "data");
const socket = join(data, "connectd.sock");
const modelEndpoint = process.env.C2_LIVE_MODEL_ENDPOINT ?? "http://127.0.0.1:11434/v1";
const modelProvider = process.env.C2_LIVE_MODEL_PROVIDER ?? "ollama";
const modelName = process.env.C2_LIVE_MODEL_NAME ?? "qwen2.5:7b-instruct";
const evidence = process.env.C2_LIVE_EVIDENCE_DIR === undefined ? undefined : openC2RawEvidence({ root: process.env.C2_LIVE_EVIDENCE_DIR });
let evidenceFinalized = false;
const finalizeEvidence = (value) => { evidenceFinalized = true; return evidence?.finish(value); };
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const eventually = async (operation, message, timeoutMs = 30_000) => {
  const deadline = Date.now() + timeoutMs;
  let latest;
  while (Date.now() < deadline) {
    try { latest = await operation(); if (latest !== undefined && latest !== false) return latest; } catch (error) { latest = error; }
    await wait(100);
  }
  throw new Error(`${message}: ${latest instanceof Error ? latest.message : String(latest)}`);
};

let customOrigin = "";
const custom = createServer((request, response) => {
  if (request.url === "/manifest.json") {
    response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    response.end(JSON.stringify({ schema: "EnclavisCustomManifestV1", title: "C2 portable custom manifest", version: "1", origin: customOrigin, operations: [{ key: "c2.readiness", label: "Read C2 readiness", description: "Harmless local portable-manifest probe", method: "GET", path: "/readiness" }] })); return;
  }
  if (request.url === "/readiness") { response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }); response.end(JSON.stringify({ ready: true })); return; }
  response.writeHead(404); response.end();
});
await new Promise((resolve, reject) => { custom.once("error", reject); custom.listen({ host: "127.0.0.1", port: 0 }, resolve); });
const customAddress = custom.address();
if (customAddress === null || typeof customAddress === "string") throw new Error("portable custom-manifest source did not bind");
customOrigin = `http://127.0.0.1:${customAddress.port}`;

const sources = [
  { protocol: "openapi", evidenceProtocol: "openapi31", source: "https://raw.githubusercontent.com/github/rest-api-description/main/descriptions-next/api.github.com/api.github.com.json", label: "GitHub OpenAPI 3.1", count: 1221 },
  { protocol: "openapi", evidenceProtocol: "openapi", source: "https://raw.githubusercontent.com/github/rest-api-description/main/descriptions/api.github.com/api.github.com.json", label: "GitHub OpenAPI 3.0", count: 1221 },
  { protocol: "graphql", source: "https://countries.trevorblades.com/", label: "Countries GraphQL", count: 6 },
  { protocol: "mcp", source: "https://mcp.specification.website/mcp", label: "MCP Specification", count: 6 },
  { protocol: "discovery", source: "https://www.googleapis.com/discovery/v1/apis/books/v1/rest", label: "Google Books Discovery", count: 51 },
  { protocol: "discovery", source: "https://www.googleapis.com/discovery/v1/apis/compute/v1/rest", label: "Google Compute Discovery", count: 1007 },
  { protocol: "website", source: "https://example.com", label: "Example governed website", count: 1 },
  { protocol: "custom", source: `${customOrigin}/manifest.json`, label: "C2 portable custom manifest", count: 1 },
];
const expectedToolCount = sources.reduce((total, source) => total + source.count, 0);
let daemonError = "";
const startDaemon = () => {
  const child = spawn(join(root, "artifacts/connectd-macos-arm64"), [], {
    cwd: staging,
    env: { ...process.env, ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_SOCKET: socket, OPENCODE_CONFIG: join(staging, "opencode.jsonc"), PI_CODING_AGENT_DIR: join(staging, "pi"), ENCLAVIS_CONNECT_PI_EXTENSION: join(root, "packages/connect/dist/runtime/pi-connect-extension.mjs") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.setEncoding("utf8"); child.stderr.on("data", (chunk) => { daemonError += chunk; });
  return child;
};
let daemon = startDaemon();
const control = (path, method = "GET") => requestText({ label: `C2 protocol integration ${method} ${path}`, timeoutMs: 2_000, requestOptions: { socketPath: socket, path, method } });
const controlJson = async (path, method = "GET") => { const response = await control(path, method); if (response.status !== 200) throw new Error(`${method} ${path} returned ${response.status}: ${response.body.slice(0, 500)}`); return JSON.parse(response.body); };
const catalogueTargetFor = (label) => {
  const database = new DatabaseSync(join(data, "connect.sqlite"), { readOnly: true });
  try {
    const row = database.prepare("SELECT tool_catalogue.connection_id, tool_catalogue.connection_generation, tool_catalogue.operation_key, tool_connections.revision FROM tool_catalogue JOIN tool_connections ON tool_connections.connection_id = tool_catalogue.connection_id AND tool_connections.generation = tool_catalogue.connection_generation WHERE tool_connections.label = ? AND tool_connections.lifecycle_state = 'connected' AND tool_connections.enabled = 1 ORDER BY tool_catalogue.operation_key LIMIT 1").get(label);
    if (row === undefined || typeof row.connection_id !== "string" || typeof row.connection_generation !== "number" || typeof row.operation_key !== "string" || typeof row.revision !== "number") throw new Error(`no ready catalogue target for ${label}`);
    return { address: { schema: "ResourceAddressV1", authorityId: "local", connectionId: row.connection_id, connectionGeneration: row.connection_generation, resourceKind: "tool", operationKey: row.operation_key }, catalogueRevision: row.revision };
  } finally { database.close(); }
};
const piCatalogueCommand = async (tool, prompt) => {
  const grant = await controlJson("/v1/control/grants?agent=pi", "POST");
  return await new Promise((resolve, reject) => {
    let output = ""; let errors = ""; let settled = false;
    const child = spawn("pi", ["--extension", join(root, "packages/connect/dist/runtime/pi-connect-extension.mjs"), "--model", `enclavis-connect/${modelName}`, "--no-session", "--no-builtin-tools", "--tools", tool, "--mode", "json", "--print", prompt], {
      cwd: staging,
      env: { ...process.env, ENCLAVIS_CONNECT_MODEL_ORIGIN: grant.model_origin, ENCLAVIS_CONNECT_TOKEN: grant.token, PI_CODING_AGENT_DIR: join(staging, "pi") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const finish = (action, value) => { if (!settled) { settled = true; clearTimeout(timer); action(value); } };
    const timer = setTimeout(() => { child.kill("SIGKILL"); finish(reject, new Error(`Pi did not finish its ${tool} custom-manifest session within three minutes`)); }, 180_000);
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { if (output.length < 64 * 1024) output += chunk.slice(0, 64 * 1024 - output.length); });
    child.stderr.on("data", (chunk) => { if (errors.length < 8 * 1024) errors += chunk.slice(0, 8 * 1024 - errors.length); });
    child.once("error", () => finish(reject, new Error(`Pi would not start its ${tool} custom-manifest session`)));
    child.once("close", (code) => code === 0 ? finish(resolve, output) : finish(reject, new Error(`Pi ${tool} custom-manifest session exited with code ${String(code)}: ${errors.slice(-500)}`)));
  });
};
const restartDaemon = async (message) => {
  daemon.kill("SIGTERM");
  if (daemon.exitCode === null) await Promise.race([new Promise((resolve) => daemon.once("exit", resolve)), wait(1_000)]);
  if (daemon.exitCode === null) daemon.kill("SIGKILL");
  daemon = startDaemon();
  return eventually(async () => { const response = await control("/v1/control/status"); return response.status === 200 ? JSON.parse(response.body) : undefined; }, message);
};

let observer;
try {
  await eventually(async () => (await control("/v1/control/status")).status === 200, "packaged daemon did not start");
  const ticket = await controlJson("/v1/control/browser-ticket", "POST");
  observer = await launchChromeObserver();
  await navigateAndObserve(observer, `${ticket.origin}/#ticket=${ticket.ticket}`, ["Connect a tool source"]);
  await eventually(async () => Number(await observer.cdp.evaluate("document.getElementById('tool-preset')?.options.length")) === 87, "Desktop did not finish loading source presets");
  await observer.cdp.evaluate(`(() => { const set = (id, value) => { document.getElementById(id).value = value; }; set("model-provider", ${JSON.stringify(modelProvider)}); set("model-endpoint", ${JSON.stringify(modelEndpoint)}); set("model-name", ${JSON.stringify(modelName)}); document.getElementById("model-review").click(); })()`);
  await eventually(async () => await observer.cdp.evaluate("document.getElementById('model-plan')?.hidden === false") === true, "Desktop did not render the model review");
  await observer.cdp.evaluate("document.getElementById('model-approve').click()");
  await eventually(async () => { const message = await observer.cdp.evaluate("document.getElementById('model-message')?.textContent"); if (typeof message === "string" && message.includes("Connected.")) return true; if (typeof message === "string" && message.length > 0 && !message.startsWith("Saving")) throw new Error(message); return false; }, "Desktop could not connect the local model", 90_000);
  const addSource = async (source) => {
    await observer.cdp.evaluate(`(() => { const set = (id, value) => { document.getElementById(id).value = value; }; set("tool-protocol", ${JSON.stringify(source.protocol)}); set("tool-source", ${JSON.stringify(source.source)}); set("tool-name", ${JSON.stringify(source.label)}); set("tool-credential-kind", "none"); document.getElementById("tool-credential-kind").dispatchEvent(new Event("change", { bubbles: true })); document.getElementById("tool-review").click(); })()`);
    await eventually(async () => await observer.cdp.evaluate("document.getElementById('tool-plan')?.hidden === false") === true, `Desktop did not review ${source.label}`);
    await observer.cdp.evaluate("document.getElementById('tool-approve').click()");
    await eventually(async () => { const message = await observer.cdp.evaluate("document.getElementById('tool-message')?.textContent"); if (typeof message === "string" && message.includes("Connected. Your agents can use these tools.")) return true; if (typeof message === "string" && message.length > 0 && !message.startsWith("Saving")) throw new Error(`${message}; daemon=${daemonError.slice(-500)}`); return false; }, `${source.label} did not settle through Desktop`, 150_000);
    evidence?.record({ leg: "protocol_inventory", source: "desktop", command: `Desktop reviewed and approved ${source.evidenceProtocol ?? source.protocol} source`, stdout: { protocol: source.evidenceProtocol ?? source.protocol, label: source.label, source: source.source, expected_operation_count: source.count } });
  };
  await addSource(sources[0]);
  const attach = async (agentId, displayName) => {
    await eventually(async () => await observer.cdp.evaluate(`document.querySelector('#agent-list button[data-agent-id=${JSON.stringify(agentId)}][data-agent-action=attach]') !== null`) === true, `${displayName} was not available to attach`);
    await observer.cdp.evaluate(`document.querySelector('#agent-list button[data-agent-id=${JSON.stringify(agentId)}][data-agent-action=attach]')?.click()`);
    await eventually(async () => await observer.cdp.evaluate("document.getElementById('agent-plan')?.hidden === false") === true, `Desktop did not render the ${displayName} review`);
    await observer.cdp.evaluate("document.getElementById('agent-approve').click()");
    await eventually(async () => { const message = await observer.cdp.evaluate("document.getElementById('agent-message')?.textContent"); if (typeof message === "string" && message.includes(`${displayName} is connected.`)) return true; if (typeof message === "string" && message.length > 0 && !message.startsWith("Checking ") && !message.startsWith("Rechecking ")) throw new Error(`${message}; daemon=${daemonError.slice(-500)}`); return false; }, `${displayName} did not complete the initial real model and OpenAPI tool canaries`, 420_000);
    evidence?.record({ leg: "pi_opencode", source: "desktop", command: `Desktop attached ${displayName} after real model and tool canaries`, stdout: { agent: displayName, canaries: ["model", "GitHub OpenAPI 3.1 tool"] } });
  };
  await attach("pi", "Pi");
  await attach("opencode", "OpenCode");
  for (const source of sources.slice(1)) await addSource(source);
  const customSource = sources.find((source) => source.evidenceProtocol === "custom" || source.protocol === "custom");
  if (customSource === undefined) throw new Error("C2 protocol integration has no custom-manifest source");
  const customTarget = catalogueTargetFor(customSource.label);
  const customSessions = [
    ["enclavis_connect_search", `Use enclavis_connect_search now to search connected tools for ${JSON.stringify(customSource.label)}. Do not use another tool. After it returns, reply only with ok.`],
    ["enclavis_connect_describe", `Use enclavis_connect_describe now with exactly ${JSON.stringify(customTarget)}. Do not use another tool. After it returns, reply only with ok.`],
    ["enclavis_connect_invoke", `Use enclavis_connect_invoke now with exactly ${JSON.stringify({ ...customTarget, input: {} })}. Do not use another tool. After it returns, reply only with ok.`],
  ];
  for (const [tool, prompt] of customSessions) {
    const transcript = await piCatalogueCommand(tool, prompt);
    if (!transcript.includes(tool)) throw new Error(`Pi did not visibly call ${tool} for the custom-manifest source`);
    evidence?.record({ leg: "agent_protocols", source: "agent", command: `Pi ${tool} against local portable custom manifest`, stdout: { protocol: "custom", source: customSource.source, tool, transcript } });
  }
  const inventory = (status) => ({ sourceCount: status.product?.connections?.toolSources?.length, toolCount: status.product?.catalogue?.toolCount, attachedAgentCount: status.product?.agentAccess?.agents?.filter((agent) => agent.attached === true).length });
  const beforeRestart = await controlJson("/v1/control/status");
  if (beforeRestart.product?.connections?.toolSources?.length !== sources.length || beforeRestart.product?.catalogue?.toolCount !== expectedToolCount || beforeRestart.product?.agentAccess?.agents?.filter((agent) => agent.attached === true).length !== 2) throw new Error(`the fresh C2 protocol inventory was incomplete before restart: ${JSON.stringify(inventory(beforeRestart))}`);
  const restarted = await restartDaemon("packaged daemon did not restart after eight-source setup");
  if (restarted.product?.connections?.toolSources?.length !== sources.length || restarted.product?.catalogue?.toolCount !== expectedToolCount || restarted.product?.agentAccess?.agents?.filter((agent) => agent.attached === true).length !== 2) throw new Error(`the C2 protocol inventory changed across restart: ${JSON.stringify(inventory(restarted))}`);
  const restartTicket = await controlJson("/v1/control/browser-ticket", "POST");
  await navigateAndObserve(observer, `${restartTicket.origin}/#ticket=${restartTicket.ticket}`, ["C2 portable custom manifest"]);
  const ui = await observeUi(observer);
  if (!ui.projection.catalogue.includes(`${expectedToolCount} tools`) || !ui.projection.agents.includes("2 attached agents")) throw new Error(`Desktop did not visibly render the complete C2 protocol inventory: ${JSON.stringify(ui.projection)}`);
  const result = { schema: "C2ProtocolIntegrationBrowserSmokeV1", status: "pass", browser: "Chrome CDP", sources: sources.map(({ protocol, evidenceProtocol, label, count }) => ({ protocol: evidenceProtocol ?? protocol, label, operation_count: count })), total_operation_count: expectedToolCount, restart: "eight-source-inventory-remained-connected", attached_agents: ["Pi", "OpenCode"], initial_agent_tool_invocation: "GitHub OpenAPI 3.1", custom_manifest_agent_journey: "Pi searched, described, and invoked the local portable-manifest readiness operation", local_model: modelName, custom_manifest_transport: "loopback HTTP allowed only for local source testing" };
  const evidenceResult = finalizeEvidence({ runnerStatus: "pass", summary: result });
  console.log(JSON.stringify({ ...result, ...(evidenceResult === undefined ? {} : { partial_raw_evidence: evidenceResult }) }));
} catch (error) {
  if (!evidenceFinalized) finalizeEvidence({ runnerStatus: "fail", summary: { outcome: "runner failed; terminal output is deliberately not copied to partial evidence" } });
  throw error;
} finally {
  await observer?.close().catch(() => undefined);
  daemon.kill("SIGTERM");
  if (daemon.exitCode === null) await Promise.race([new Promise((resolve) => daemon.once("exit", resolve)), wait(1_000)]);
  if (daemon.exitCode === null) daemon.kill("SIGKILL");
  custom.closeAllConnections();
  await Promise.race([new Promise((resolve) => custom.close(resolve)), wait(1_000)]);
  rmSync(staging, { recursive: true, force: true });
}
