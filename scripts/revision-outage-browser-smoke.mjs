import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requestText } from "./bounded-io.mjs";
import { productStatus } from "./control-status.mjs";
import { openC2RawEvidence } from "./c2-raw-evidence.mjs";
import { launchChromeObserver, navigateAndObserve, observeUi, selectPublicPanel } from "./observe-public-ui.mjs";

const valueTag = (value) => Object.prototype.toString.call(value);
const optionalText = (value) => valueTag(value) === "[object String]" ? String(value) : undefined;
const requiredLoopbackOrigin = (server, label) => {
  const address = server.address();
  if (valueTag(address) !== "[object Object]" || !Number.isInteger(address.port)) throw new Error(`${label} did not bind`);
  return `http://127.0.0.1:${address.port}`;
};

const root = new URL("..", import.meta.url).pathname;
const staging = mkdtempSync(join(tmpdir(), "ec-revision-outage-"));
const data = join(staging, "data");
const socket = join(data, "connectd.sock");
const modelEndpoint = process.env.C2_LIVE_MODEL_ENDPOINT;
const modelProvider = process.env.C2_LIVE_MODEL_PROVIDER;
const modelName = process.env.C2_LIVE_MODEL_NAME;
if (modelEndpoint === undefined || modelProvider === undefined || modelName === undefined) throw new Error("C2 revision/outage live proof requires C2_LIVE_MODEL_ENDPOINT, C2_LIVE_MODEL_PROVIDER, and C2_LIVE_MODEL_NAME");
if (modelProvider.trim().toLowerCase() === "ollama") throw new Error("C2 revision/outage live proof does not permit Ollama; use an explicit direct provider");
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
const rawEvidenceOptions = { root: process.env.C2_LIVE_EVIDENCE_DIR };
if (process.env.C2_LIVE_RUN_ID !== undefined) { rawEvidenceOptions.runId = process.env.C2_LIVE_RUN_ID; rawEvidenceOptions.segment = "revision-outage"; }
const evidence = process.env.C2_LIVE_EVIDENCE_DIR === undefined ? undefined : openC2RawEvidence(rawEvidenceOptions);
let evidenceFinalized = false;
const finalizeEvidence = (value) => { evidenceFinalized = true; return evidence?.finish(value); };
let phase = "before";
let upstreamCalls = 0;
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

const openApi = (origin, operationCount, prefix) => ({
  openapi: "3.1.0",
  info: { title: "Revision and outage source", version: prefix },
  servers: [{ url: origin }],
  paths: Object.fromEntries(Array.from({ length: operationCount }, (_, index) => [
    `/${prefix}-${index}`,
    { get: { operationId: `${prefix}_${index}`, responses: { "200": { description: "ok" } } } },
  ])),
});

const upstream = createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/openapi.json") {
    if (phase === "unavailable") { response.writeHead(503, { "cache-control": "no-store" }); response.end("temporarily unavailable"); return; }
    const prefix = phase === "before" ? "before" : "after";
    response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    response.end(JSON.stringify(openApi(origin, phase === "before" ? 51 : 1, prefix))); return;
  }
  if (url.pathname.startsWith("/before-") || url.pathname === "/after-0") {
    upstreamCalls += 1;
    response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    response.end(JSON.stringify({ phase, path: url.pathname })); return;
  }
  response.writeHead(404); response.end();
});
await new Promise((resolve, reject) => { upstream.once("error", reject); upstream.listen({ host: "127.0.0.1", port: 0 }, resolve); });
const origin = requiredLoopbackOrigin(upstream, "revision smoke source");

let daemonError = "";
const startDaemon = () => {
  const child = spawn(join(root, "artifacts/connectd-macos-arm64"), [], {
    cwd: staging,
    env: {
      ...process.env,
      ENCLAVIS_CONNECT_DATA_DIR: data,
      ENCLAVIS_CONNECT_SOCKET: socket,
      PI_CODING_AGENT_DIR: join(staging, "pi"),
      ENCLAVIS_CONNECT_PI_EXTENSION: join(root, "packages/connect/dist/runtime/pi-connect-extension.mjs"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { daemonError += chunk; });
  return child;
};
let daemon = startDaemon();
const control = (path, method = "GET") => requestText({ label: `revision smoke ${method} ${path}`, timeoutMs: 2_000, requestOptions: { socketPath: socket, path, method } });
const status = () => productStatus({ requestText, socketPath: socket, label: "revision smoke product status", timeoutMs: 2_000 });
const controlJson = async (path, method = "GET") => {
  const response = await control(path, method);
  if (response.status !== 200) throw new Error(`${method} ${path} returned ${response.status}: ${response.body.slice(0, 500)}`);
  return JSON.parse(response.body);
};
const restartDaemon = async (message) => {
  daemon.kill("SIGTERM");
  if (daemon.exitCode === null) await Promise.race([new Promise((resolve) => daemon.once("exit", resolve)), wait(1_000)]);
  if (daemon.exitCode === null) daemon.kill("SIGKILL");
  daemon = startDaemon();
  return eventually(async () => {
    const response = await status();
    return response.status === 200 ? JSON.parse(response.body) : undefined;
  }, message);
};
const mcpTool = async (grant, id, name, arguments_) => {
  const response = await fetch(`${grant.model_origin}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${grant.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: arguments_ } }),
  });
  if (!response.ok) throw new Error(`agent-facing MCP ${name} returned ${response.status}: ${(await response.text()).slice(0, 500)}`);
  const body = await response.json();
  const structured = body?.result?.structuredContent;
  if (valueTag(structured) !== "[object Object]") throw new Error(`agent-facing MCP ${name} had no structured result: ${JSON.stringify(body).slice(0, 500)}`);
  return structured;
};
const grantForPi = async () => controlJson("/v1/control/grants?agent=pi", "POST");

let observer;
try {
  await eventually(async () => (await status()).status === 200, "packaged daemon did not start");
  const ticket = await controlJson("/v1/control/browser-ticket", "POST");
  observer = await launchChromeObserver();
  await navigateAndObserve(observer, `${ticket.origin}/#ticket=${ticket.ticket}`, ["One local connection point."]);
  await selectPublicPanel(observer, { href: "#add-model", expectedText: ["Connect a model"] });
  await observer.cdp.evaluate(`(() => {
    const set = (id, value) => { document.getElementById(id).value = value; };
    set("model-provider", ${JSON.stringify(modelProvider)}); set("model-endpoint", ${JSON.stringify(modelEndpoint)}); set("model-name", ${JSON.stringify(modelName)}); set("model-credential-kind", "api_key"); document.getElementById("model-credential-kind").dispatchEvent(new Event("change", { bubbles: true }));
    ${modelKey === undefined ? "" : `set("model-key", ${JSON.stringify(modelKey)});`}
    document.getElementById("model-review").click();
  })()`);
  await eventually(async () => await observer.cdp.evaluate("document.getElementById('model-plan')?.hidden === false") === true, "Desktop did not render the model review");
  await observer.cdp.evaluate("document.getElementById('model-approve').click()");
  await eventually(async () => {
    const message = optionalText(await observer.cdp.evaluate("document.getElementById('model-message')?.textContent"));
    if (message?.includes("Connected.")) return true;
    if (message !== undefined && message.length > 0 && !message.startsWith("Saving")) throw new Error(message);
    return false;
  }, "Desktop could not connect the local model", 90_000);
  await selectPublicPanel(observer, { href: "#add-tool", expectedText: ["Connect a tool source"] });
  await eventually(async () => Number(await observer.cdp.evaluate("document.getElementById('tool-preset')?.options.length")) === 87, "Desktop did not finish loading its source catalogue");
  await observer.cdp.evaluate(`(() => {
    const set = (id, value) => { document.getElementById(id).value = value; };
    set("tool-protocol", "openapi"); set("tool-source", ${JSON.stringify(`${origin}/openapi.json`)}); set("tool-name", "Revision and outage OpenAPI");
    set("tool-credential-kind", "none"); document.getElementById("tool-credential-kind").dispatchEvent(new Event("change", { bubbles: true }));
    document.getElementById("tool-review").click();
  })()`);
  await eventually(async () => await observer.cdp.evaluate("document.getElementById('tool-plan')?.hidden === false") === true, "Desktop did not render the source review");
  await observer.cdp.evaluate("document.getElementById('tool-approve').click()");
  await eventually(async () => {
    const message = optionalText(await observer.cdp.evaluate("document.getElementById('tool-message')?.textContent"));
    if (message?.includes("Connected. Your agents can use these tools.")) return true;
    if (message !== undefined && message.length > 0 && !message.startsWith("Saving")) throw new Error(`${message}; daemon=${daemonError.slice(-500)}`);
    return false;
  }, "Desktop could not connect the revision source", 90_000);
  await selectPublicPanel(observer, { href: "#agents-panel", expectedText: ["Your agents"] });
  await eventually(async () => await observer.cdp.evaluate("document.querySelector('#agent-list button[data-agent-id=pi][data-agent-action=attach]') !== null") === true, "Pi was not available to attach");
  await observer.cdp.evaluate("document.querySelector('#agent-list button[data-agent-id=pi][data-agent-action=attach]')?.click()");
  await eventually(async () => await observer.cdp.evaluate("document.getElementById('agent-plan')?.hidden === false") === true, "Desktop did not render the Pi review");
  await observer.cdp.evaluate("document.getElementById('agent-approve').click()");
  await eventually(async () => {
    const message = optionalText(await observer.cdp.evaluate("document.getElementById('agent-message')?.textContent"));
    if (message?.includes("Pi is connected.")) return true;
    if (message !== undefined && message.length > 0 && !message.startsWith("Checking ") && !message.startsWith("Rechecking ")) throw new Error(`${message}; daemon=${daemonError.slice(-500)}`);
    return false;
  }, "Pi did not complete its model and source-tool canaries", 420_000);

  const initialGrant = await grantForPi();
  const initialSearch = await mcpTool(initialGrant, 1, "search", { resourceKind: "tool" });
  if (initialSearch.status !== "ready" || optionalText(initialSearch.nextCursor) === undefined || !Array.isArray(initialSearch.items) || initialSearch.items.length !== 50) throw new Error(`initial search did not return a revision-bound cursor: ${JSON.stringify(initialSearch).slice(0, 500)}`);
  const staleCursor = initialSearch.nextCursor;
  const staleTarget = { address: initialSearch.items[0]?.address, catalogueRevision: initialSearch.authorityRevision, input: {}, clientRequestId: "revision-outage-stale" };
  if (staleTarget.address === undefined || !Number.isSafeInteger(staleTarget.catalogueRevision)) throw new Error("initial search did not carry an invocation target");
  const originalRevision = initialSearch.authorityRevision;

  phase = "after";
  await restartDaemon("packaged daemon did not restart for source revision");
  const changed = await eventually(async () => {
    const statusSnapshot = JSON.parse((await status()).body);
    return statusSnapshot.product?.catalogue?.authorityRevision > originalRevision && statusSnapshot.product?.catalogue?.toolCount === 1 ? statusSnapshot : undefined;
  }, "changed source was not atomically published after restart");
  const changedTicket = await controlJson("/v1/control/browser-ticket", "POST");
  await navigateAndObserve(observer, `${changedTicket.origin}/#ticket=${changedTicket.ticket}`, ["Revision and outage OpenAPI"]);
  const changedUi = await observeUi(observer);
  if (!changedUi.projection.catalogue.includes("1 tool")) throw new Error(`Desktop did not visibly render the changed complete catalogue: ${changedUi.projection.catalogue}`);
  const changedGrant = await grantForPi();
  const staleSearch = await mcpTool(changedGrant, 2, "search", { resourceKind: "tool", cursor: staleCursor });
  if (staleSearch.status !== "catalogue_changed") throw new Error(`a stale cursor was accepted after source revision: ${JSON.stringify(staleSearch).slice(0, 500)}`);
  const beforeStaleInvocation = upstreamCalls;
  const staleInvocation = await mcpTool(changedGrant, 3, "invoke", staleTarget);
  if (staleInvocation.status !== "failed" || staleInvocation.reason !== "stale_address" || upstreamCalls !== beforeStaleInvocation) throw new Error(`a stale invocation reached the changed source: ${JSON.stringify(staleInvocation).slice(0, 500)}`);
  evidence?.record({ leg: "revision_outage", source: "desktop", command: "Packaged Desktop observed an atomically changed OpenAPI catalogue", stdout: { initial_operation_count: 51, changed_operation_count: 1, original_revision: originalRevision, changed_revision: changed.product.catalogue.authorityRevision, real_source_revision_changed: changed.product.catalogue.authorityRevision > originalRevision, stale_cursor_rejected: true, stale_invocation_rejected: true } });

  phase = "unavailable";
  await restartDaemon("packaged daemon did not restart for source outage");
  await eventually(async () => {
    const statusSnapshot = JSON.parse((await status()).body);
    return statusSnapshot.product?.connections?.status === "degraded" && statusSnapshot.product?.catalogue?.status === "degraded" && statusSnapshot.product?.catalogue?.toolCount === 1 ? statusSnapshot : undefined;
  }, "outage did not retain the last complete source while marking it unavailable");
  const unavailableTicket = await controlJson("/v1/control/browser-ticket", "POST");
  await navigateAndObserve(observer, `${unavailableTicket.origin}/#ticket=${unavailableTicket.ticket}`, ["connectd is unavailable"]);
  const unavailableGrant = await grantForPi();
  const retained = await mcpTool(unavailableGrant, 4, "search", { resourceKind: "tool" });
  if (retained.status !== "degraded" || !Array.isArray(retained.items) || retained.items.length !== 1 || retained.items[0]?.address?.operationKey !== "after_0") throw new Error(`outage did not retain the last complete changed catalogue: ${JSON.stringify(retained).slice(0, 500)}`);
  evidence?.record({ leg: "revision_outage", source: "upstream", command: "Dynamic source became unavailable after a completed revision", stdout: { network_interrupted: true, source_unavailable: true, last_complete_revision_retained: true, retained_operation_key: "after_0" } });
  const result = { schema: "RevisionOutageBrowserSmokeV1", status: "pass", browser: "Chrome CDP", source: "dynamic OpenAPI 3.1 source", initial_operation_count: 51, changed_operation_count: 1, original_revision: originalRevision, changed_revision: changed.product.catalogue.authorityRevision, real_source_revision_changed: changed.product.catalogue.authorityRevision > originalRevision, stale_cursor_rejected: true, stale_invocation_rejected: true, network_interrupted: true, source_unavailable: true, last_complete_revision_retained: true, attached_agent: "Pi", local_model: modelName };
  const evidenceResult = finalizeEvidence({ runnerStatus: "pass", summary: result });
  const output = { ...result };
  if (evidenceResult !== undefined) output.partial_raw_evidence = evidenceResult;
  console.log(JSON.stringify(output));
} catch (error) {
  if (!evidenceFinalized) finalizeEvidence({ runnerStatus: "fail", summary: { outcome: "runner failed; terminal output is deliberately not copied to partial evidence" } });
  throw error;
} finally {
  await observer?.close().catch(() => undefined);
  daemon.kill("SIGTERM");
  if (daemon.exitCode === null) await Promise.race([new Promise((resolve) => daemon.once("exit", resolve)), wait(1_000)]);
  if (daemon.exitCode === null) daemon.kill("SIGKILL");
  upstream.closeAllConnections();
  await Promise.race([new Promise((resolve) => upstream.close(resolve)), wait(1_000)]);
  rmSync(staging, { recursive: true, force: true });
}
