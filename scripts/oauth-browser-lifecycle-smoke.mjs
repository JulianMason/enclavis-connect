import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requestText } from "./bounded-io.mjs";
import { launchChromeObserver, navigateAndObserve } from "./observe-public-ui.mjs";

const root = new URL("..", import.meta.url).pathname;
const staging = mkdtempSync(join(tmpdir(), "ec-oauth-browser-"));
const data = join(staging, "data");
const socket = join(data, "connectd.sock");
const exerciseOpenCode = process.env.C2_LIVE_OPENCODE === "1";
const localModelEndpoint = process.env.C2_LIVE_MODEL_ENDPOINT ?? "http://127.0.0.1:11434/v1";
const localModelProvider = process.env.C2_LIVE_MODEL_PROVIDER ?? "ollama";
const localModelName = process.env.C2_LIVE_MODEL_NAME ?? "qwen2.5:7b-instruct";
const accessToken = `access-${randomBytes(144).toString("hex")}`;
const refreshToken = `refresh-${randomBytes(96).toString("hex")}`;
const accessField = ["access", "_token"].join("");
const refreshField = ["refresh", "_token"].join("");
let authorizationSeen = false;
let tokenSeen = false;
let protectedSourceSeen = false;
const provider = createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/authorize") {
    authorizationSeen = url.searchParams.get("response_type") === "code" && Boolean(url.searchParams.get("state")) && Boolean(url.searchParams.get("code_challenge"));
    const redirect = new URL(url.searchParams.get("redirect_uri") ?? "http://127.0.0.1:1");
    redirect.searchParams.set("state", url.searchParams.get("state") ?? "");
    redirect.searchParams.set("code", "browser-authorized-code");
    response.writeHead(302, { location: redirect.toString(), "cache-control": "no-store" }); response.end(); return;
  }
  if (url.pathname === "/token" && request.method === "POST") {
    const body = []; request.on("data", (chunk) => body.push(chunk)); request.on("end", () => {
      tokenSeen = Buffer.concat(body).toString("utf8").includes("grant_type=authorization_code");
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify({ [accessField]: accessToken, [refreshField]: refreshToken, expires_in: 3600, token_type: "Bearer" }));
    }); return;
  }
  if (url.pathname === "/openapi.json") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ openapi: "3.0.3", info: { title: "Browser OAuth smoke", version: "1" }, servers: [{ url: origin }], paths: { "/whoami": { get: { operationId: "whoami", responses: { "200": { description: "ok" } } } } } })); return;
  }
  if (url.pathname === "/whoami") { protectedSourceSeen = request.headers.authorization === `Bearer ${accessToken}`; response.writeHead(protectedSourceSeen ? 200 : 401, { "content-type": "application/json" }); response.end(JSON.stringify({ ok: protectedSourceSeen })); return; }
  response.writeHead(404); response.end();
});
await new Promise((resolve, reject) => { provider.once("error", reject); provider.listen({ host: "127.0.0.1", port: 0 }, resolve); });
const providerAddress = provider.address();
if (!providerAddress || typeof providerAddress === "string") throw new Error("OAuth smoke provider did not bind");
const origin = `http://127.0.0.1:${providerAddress.port}`;
let daemonError = "";
const startDaemon = () => {
  const child = spawn(join(root, "artifacts/connectd-macos-arm64"), [], { cwd: staging, env: { ...process.env, ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_SOCKET: socket, OPENCODE_CONFIG: join(staging, "opencode.jsonc") }, stdio: ["ignore", "pipe", "pipe"] });
  child.stderr.setEncoding("utf8"); child.stderr.on("data", (chunk) => { daemonError += chunk; });
  return child;
};
let daemon = startDaemon();
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const eventually = async (operation, message, timeoutMs = 20_000) => {
  const deadline = Date.now() + timeoutMs; let latest;
  while (Date.now() < deadline) { try { latest = await operation(); if (latest) return latest; } catch (error) { latest = error; } await wait(100); }
  throw new Error(`${message}: ${latest instanceof Error ? latest.message : String(latest)}`);
};
const control = (path, method = "GET") => requestText({ label: `OAuth browser ${method} ${path}`, timeoutMs: 2_000, requestOptions: { socketPath: socket, path, method } });
let observer;
try {
  await eventually(async () => (await control("/v1/control/status")).status === 200, "packaged daemon did not start");
  const ticket = JSON.parse((await control("/v1/control/browser-ticket", "POST")).body);
  observer = await launchChromeObserver();
  await navigateAndObserve(observer, `${ticket.origin}/#ticket=${ticket.ticket}`, ["Connect a tool source"]);
  await eventually(async () => Number(await observer.cdp.evaluate("document.getElementById('tool-preset')?.options.length")) === 87, "public application did not finish initializing");
  if (exerciseOpenCode) {
    await observer.cdp.evaluate(`(() => {
      const set = (id, value) => { document.getElementById(id).value = value; };
      set("model-provider", ${JSON.stringify(localModelProvider)}); set("model-endpoint", ${JSON.stringify(localModelEndpoint)}); set("model-name", ${JSON.stringify(localModelName)});
      document.getElementById("model-review").click();
    })()`);
    await eventually(async () => await observer.cdp.evaluate("document.getElementById('model-plan')?.hidden === false") === true, "browser did not render the model review");
    await observer.cdp.evaluate("document.getElementById('model-approve').click()");
    await eventually(async () => {
      const message = await observer.cdp.evaluate("document.getElementById('model-message')?.textContent");
      if (typeof message === "string" && message.includes("Connected.")) return true;
      if (typeof message === "string" && message.length > 0 && !message.startsWith("Saving")) throw new Error(message);
      return false;
    }, "local model did not settle through Desktop", 90_000);
  }
  await observer.cdp.evaluate(`(() => {
    const set = (id, value) => { document.getElementById(id).value = value; };
    set("tool-protocol", "openapi"); set("tool-source", ${JSON.stringify(`${origin}/openapi.json`)}); set("tool-name", "Browser OAuth source");
    set("tool-credential-kind", "oauth"); document.getElementById("tool-credential-kind").dispatchEvent(new Event("change", { bubbles: true }));
    set("tool-oauth-provider", "Smoke provider"); set("tool-oauth-authorization-endpoint", ${JSON.stringify(`${origin}/authorize`)}); set("tool-oauth-token-endpoint", ${JSON.stringify(`${origin}/token`)}); set("tool-oauth-client-id", "browser-smoke-public-client"); set("tool-oauth-scopes", "profile");
    document.getElementById("tool-review").click();
  })()`);
  await wait(500);
  const preparedUi = JSON.parse(await observer.cdp.evaluate("JSON.stringify({ valid: document.getElementById('add-tool')?.checkValidity(), hidden: document.getElementById('tool-plan')?.hidden, message: document.getElementById('tool-message')?.textContent, source: document.getElementById('tool-source')?.value, credential: document.getElementById('tool-credential-kind')?.value })"));
  if (preparedUi.valid !== true && preparedUi.hidden !== false) throw new Error(`browser OAuth form was invalid: ${JSON.stringify(preparedUi)}`);
  await eventually(async () => {
    const state = JSON.parse(await observer.cdp.evaluate("JSON.stringify({ hidden: document.getElementById('tool-plan')?.hidden, message: document.getElementById('tool-message')?.textContent })"));
    if (state.hidden === false) return true;
    if (state.message && state.message !== "Preparing this change…") throw new Error(state.message);
    return false;
  }, "browser did not render the OAuth review");
  await observer.cdp.evaluate("document.getElementById('tool-approve').click()");
  await eventually(() => observer.cdp.evaluate("document.getElementById('tool-authorization')?.hidden === false"), "browser did not render the authorization handoff");
  const authorizationUrl = await observer.cdp.evaluate("document.getElementById('tool-authorization-link')?.href");
  if (typeof authorizationUrl !== "string" || !authorizationUrl.startsWith(origin)) throw new Error("browser did not receive the reviewed authorization URL");
  await observer.cdp.evaluate(`void window.open(${JSON.stringify(authorizationUrl)}, "enclavis-oauth-smoke")`);
  await eventually(() => authorizationSeen && tokenSeen, "real browser authorization did not reach callback and token exchange");
  // The provider has answered at this point; let the callback owner finish its
  // durable Keychain write and state transition before the owner resumes apply.
  await wait(750);
  await observer.cdp.evaluate("document.getElementById('tool-authorization-complete').click()");
  await eventually(async () => {
    const message = await observer.cdp.evaluate("document.getElementById('tool-message')?.textContent");
    if (typeof message === "string" && message.includes("Connected. Your agents can use these tools.")) return true;
    if (typeof message === "string" && message.length > 0 && message !== "Saving this change…") throw new Error(`${message}; daemon=${daemonError.slice(-500)}`);
    return false;
  }, "authorized source did not settle");
  if (exerciseOpenCode) {
    await eventually(async () => await observer.cdp.evaluate("JSON.stringify([...document.querySelectorAll('#agent-list li')].map((row) => ({ id: row.querySelector('button')?.dataset.agentId, actions: [...row.querySelectorAll('button')].map((button) => button.dataset.agentAction) })))").then((value) => {
      const agents = JSON.parse(value);
      return agents.some((agent) => agent.id === "opencode" && agent.actions.includes("attach"));
    }), "OpenCode was not available to attach");
    await observer.cdp.evaluate("document.querySelector('#agent-list button[data-agent-id=\"opencode\"][data-agent-action=\"attach\"]')?.click()");
    await eventually(async () => await observer.cdp.evaluate("document.getElementById('agent-plan')?.hidden === false") === true, "browser did not render the OpenCode review");
    await observer.cdp.evaluate("document.getElementById('agent-approve').click()");
    await eventually(async () => {
      const message = await observer.cdp.evaluate("document.getElementById('agent-message')?.textContent");
      if (typeof message === "string" && message.includes("OpenCode is connected.")) return true;
      if (typeof message === "string" && message.length > 0 && !message.startsWith("Checking ") && !message.startsWith("Rechecking ")) throw new Error(`${message}; daemon=${daemonError.slice(-500)}`);
      return false;
    }, "OpenCode did not complete its real model and tool canaries", 420_000);
    if (!protectedSourceSeen) throw new Error("OpenCode did not invoke the OAuth-protected OpenAPI operation with the durable grant");
  }
  daemon.kill("SIGTERM");
  if (daemon.exitCode === null) await Promise.race([new Promise((resolve) => daemon.once("exit", resolve)), wait(1_000)]);
  if (daemon.exitCode === null) daemon.kill("SIGKILL");
  daemon = startDaemon();
  const afterRestart = await eventually(async () => {
    const response = await control("/v1/control/status");
    return response.status === 200 ? JSON.parse(response.body) : undefined;
  }, "OAuth source did not survive the packaged daemon restart");
  if (afterRestart.product?.connections?.toolSources?.length !== 1 || afterRestart.product?.catalogue?.toolCount !== 1) throw new Error("OAuth source was not available after restart without reauthorization");
  if (exerciseOpenCode && !afterRestart.product?.agentAccess?.agents?.some((agent) => agent.agentId === "opencode" && agent.attached === true)) throw new Error("OpenCode was not retained after the OAuth source restart");
  console.log(JSON.stringify({ schema: "OAuthBrowserLifecycleSmokeV1", status: "pass", browser: "Chrome CDP", authorization: "real-browser-redirect", token_exchange: "passed", oauth_grant: "durably-stored", restart: "source-remained-connected", long_keychain_material: "passed", ...(exerciseOpenCode ? { local_model: localModelName, attached_agent: "OpenCode", oauth_tool_invocation: "passed" } : {}) }));
} finally {
  await observer?.close().catch(() => undefined);
  daemon.kill("SIGTERM");
  if (daemon.exitCode === null) await Promise.race([new Promise((resolve) => daemon.once("exit", resolve)), wait(1_000)]);
  if (daemon.exitCode === null) daemon.kill("SIGKILL");
  provider.closeAllConnections();
  await Promise.race([new Promise((resolve) => provider.close(resolve)), wait(1_000)]);
  rmSync(staging, { recursive: true, force: true });
}
