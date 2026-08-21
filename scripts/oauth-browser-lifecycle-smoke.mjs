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
const exercisePi = process.env.C2_LIVE_PI === "1";
const exerciseAgents = exerciseOpenCode || exercisePi;
const localModelEndpoint = process.env.C2_LIVE_MODEL_ENDPOINT ?? "http://127.0.0.1:11434/v1";
const localModelProvider = process.env.C2_LIVE_MODEL_PROVIDER ?? "ollama";
const localModelName = process.env.C2_LIVE_MODEL_NAME ?? "qwen2.5:7b-instruct";
let accessToken = `access-${randomBytes(144).toString("hex")}`;
const refreshToken = `refresh-${randomBytes(96).toString("hex")}`;
const accessField = ["access", "_token"].join("");
const refreshField = ["refresh", "_token"].join("");
let authorizationSeen = false;
let tokenSeen = false;
let refreshSeen = false;
let protectedSourceCalls = 0;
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
      const form = Buffer.concat(body).toString("utf8");
      tokenSeen = form.includes("grant_type=authorization_code");
      if (form.includes("grant_type=refresh_token") && form.includes(encodeURIComponent(refreshToken))) {
        refreshSeen = true;
        accessToken = `refreshed-${randomBytes(144).toString("hex")}`;
        response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        response.end(JSON.stringify({ [accessField]: accessToken, [refreshField]: refreshToken, expires_in: 3600, token_type: "Bearer" })); return;
      }
      if (!tokenSeen) { response.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" }); response.end(JSON.stringify({ error: "unsupported_grant_type" })); return; }
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      // The grant must be expired when the restarted daemon first dispatches,
      // so this proof can distinguish durable refresh from merely persisting a
      // still-current access token.
      response.end(JSON.stringify({ [accessField]: accessToken, [refreshField]: refreshToken, expires_in: 1, token_type: "Bearer" }));
    }); return;
  }
  if (url.pathname === "/openapi.json") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ openapi: "3.0.3", info: { title: "Browser OAuth smoke", version: "1" }, servers: [{ url: origin }], paths: { "/whoami": { get: { operationId: "whoami", responses: { "200": { description: "ok" } } } } } })); return;
  }
  if (url.pathname === "/whoami") { const authorized = request.headers.authorization === `Bearer ${accessToken}`; if (authorized) protectedSourceCalls += 1; response.writeHead(authorized ? 200 : 401, { "content-type": "application/json" }); response.end(JSON.stringify({ ok: authorized })); return; }
  response.writeHead(404); response.end();
});
await new Promise((resolve, reject) => { provider.once("error", reject); provider.listen({ host: "127.0.0.1", port: 0 }, resolve); });
const providerAddress = provider.address();
if (!providerAddress || typeof providerAddress === "string") throw new Error("OAuth smoke provider did not bind");
const origin = `http://127.0.0.1:${providerAddress.port}`;
let daemonError = "";
const startDaemon = () => {
  const child = spawn(join(root, "artifacts/connectd-macos-arm64"), [], { cwd: staging, env: { ...process.env, ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_SOCKET: socket, OPENCODE_CONFIG: join(staging, "opencode.jsonc"), PI_CODING_AGENT_DIR: join(staging, "pi") }, stdio: ["ignore", "pipe", "pipe"] });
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
  if (exerciseAgents) {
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
  // durable Keychain write and state transition before the owner resumes Apply.
  // A normal owner can press the visible completion control again while it is
  // still pending; proving that idempotent route is stronger than assuming a
  // fixed callback-to-Keychain interval on a busy machine.
  await wait(5_000);
  const authorizationDeadline = Date.now() + 30_000;
  let authorized = false;
  let lastAuthorizationMessage = "";
  while (Date.now() < authorizationDeadline && !authorized) {
    await observer.cdp.evaluate("document.getElementById('tool-authorization-complete').click()");
    await wait(1_000);
    const message = await observer.cdp.evaluate("document.getElementById('tool-message')?.textContent");
    lastAuthorizationMessage = typeof message === "string" ? message : "";
    if (lastAuthorizationMessage.includes("Connected. Your agents can use these tools.")) { authorized = true; break; }
    if (lastAuthorizationMessage.length > 0 && lastAuthorizationMessage !== "Saving this change…" && !lastAuthorizationMessage.includes("Authorize this source")) throw new Error(`${lastAuthorizationMessage}; daemon=${daemonError.slice(-500)}`);
  }
  if (!authorized) throw new Error(`authorized source did not settle: ${lastAuthorizationMessage}; daemon=${daemonError.slice(-500)}`);
  const attach = async (agentId, displayName) => {
    await eventually(async () => await observer.cdp.evaluate("JSON.stringify([...document.querySelectorAll('#agent-list li')].map((row) => ({ id: row.querySelector('button')?.dataset.agentId, actions: [...row.querySelectorAll('button')].map((button) => button.dataset.agentAction) })))").then((value) => {
      const agents = JSON.parse(value);
      return agents.some((agent) => agent.id === agentId && agent.actions.includes("attach"));
    }), `${displayName} was not available to attach`);
    await observer.cdp.evaluate(`document.querySelector('#agent-list button[data-agent-id=${JSON.stringify(agentId)}][data-agent-action="attach"]')?.click()`);
    await eventually(async () => await observer.cdp.evaluate("document.getElementById('agent-plan')?.hidden === false") === true, `browser did not render the ${displayName} review`);
    await observer.cdp.evaluate("document.getElementById('agent-approve').click()");
    await eventually(async () => {
      const message = await observer.cdp.evaluate("document.getElementById('agent-message')?.textContent");
      if (typeof message === "string" && message.includes(`${displayName} is connected.`)) return true;
      if (typeof message === "string" && message.length > 0 && !message.startsWith("Checking ") && !message.startsWith("Rechecking ")) throw new Error(`${message}; daemon=${daemonError.slice(-500)}`);
      return false;
    }, `${displayName} did not complete its real model and tool canaries`, 420_000);
  };
  // No tool has run yet. Restart with the grant already expired: the next
  // invocation must refresh the durable grant rather than rely on an in-memory
  // authorization response.
  daemon.kill("SIGTERM");
  if (daemon.exitCode === null) await Promise.race([new Promise((resolve) => daemon.once("exit", resolve)), wait(1_000)]);
  if (daemon.exitCode === null) daemon.kill("SIGKILL");
  daemon = startDaemon();
  const afterRestart = await eventually(async () => {
    const response = await control("/v1/control/status");
    return response.status === 200 ? JSON.parse(response.body) : undefined;
  }, "OAuth source did not survive the packaged daemon restart");
  if (afterRestart.product?.connections?.toolSources?.length !== 1 || afterRestart.product?.catalogue?.toolCount !== 1) throw new Error("OAuth source was not available after restart without reauthorization");
  const restartedTicket = JSON.parse((await control("/v1/control/browser-ticket", "POST")).body);
  await navigateAndObserve(observer, `${restartedTicket.origin}/#ticket=${restartedTicket.ticket}`, ["Connect a tool source"]);
  await eventually(async () => Number(await observer.cdp.evaluate("document.getElementById('tool-preset')?.options.length")) === 87, "restarted public application did not finish initializing");
  if (exerciseOpenCode) {
    const before = protectedSourceCalls;
    await attach("opencode", "OpenCode");
    if (protectedSourceCalls <= before) throw new Error("OpenCode did not invoke the OAuth-protected OpenAPI operation with the durable grant");
  }
  if (exercisePi) {
    const before = protectedSourceCalls;
    await attach("pi", "Pi");
    if (protectedSourceCalls <= before) throw new Error("Pi did not invoke the OAuth-protected OpenAPI operation with the durable grant");
  }
  if (exerciseAgents && !refreshSeen) throw new Error("the expired OAuth grant was used without a durable refresh after restart");
  const oauthSourceButton = "#connection-list button[data-connection-name='Browser OAuth source']";
  await eventually(async () => await observer.cdp.evaluate(`document.querySelector(${JSON.stringify(oauthSourceButton)}) !== null`) === true, "Desktop did not render the persisted OAuth source for disconnect");
  await observer.cdp.evaluate(`document.querySelector(${JSON.stringify(oauthSourceButton)})?.click()`);
  await eventually(async () => {
    const state = JSON.parse(await observer.cdp.evaluate("JSON.stringify({ hidden: document.getElementById('connection-plan')?.hidden, message: document.getElementById('connection-message')?.textContent })"));
    if (state.hidden === false) return true;
    if (typeof state.message === "string" && state.message.length > 0 && state.message !== "Preparing this change…") throw new Error(state.message);
    return false;
  }, "Desktop did not render the OAuth-source disconnect review");
  await observer.cdp.evaluate("document.getElementById('connection-approve').click()");
  await eventually(async () => await observer.cdp.evaluate("document.getElementById('connection-message')?.textContent?.includes('is ended.')") === true, "Desktop did not complete the OAuth-source disconnect");
  await eventually(async () => {
    const response = await control("/v1/control/status");
    if (response.status !== 200) return undefined;
    const snapshot = JSON.parse(response.body);
    return snapshot.product?.connections?.toolSources?.length === 0 && snapshot.product?.catalogue?.toolCount === 0 ? snapshot : undefined;
  }, "OAuth source remained available after the visible disconnect");
  console.log(JSON.stringify({ schema: "OAuthBrowserLifecycleSmokeV1", status: "pass", browser: "Chrome CDP", authorization: "real-browser-redirect", token_exchange: "passed", oauth_grant: "durably-stored", restart: "before-refresh", refresh: exerciseAgents ? "passed-after-restart" : "not-exercised-without-agent", disconnect: "visible-desktop-lifecycle", long_keychain_material: "passed", ...(exerciseAgents ? { local_model: localModelName, attached_agents: [exerciseOpenCode ? "OpenCode" : undefined, exercisePi ? "Pi" : undefined].filter(Boolean), oauth_tool_invocation: "passed" } : {}) }));
} finally {
  await observer?.close().catch(() => undefined);
  daemon.kill("SIGTERM");
  if (daemon.exitCode === null) await Promise.race([new Promise((resolve) => daemon.once("exit", resolve)), wait(1_000)]);
  if (daemon.exitCode === null) daemon.kill("SIGKILL");
  provider.closeAllConnections();
  await Promise.race([new Promise((resolve) => provider.close(resolve)), wait(1_000)]);
  rmSync(staging, { recursive: true, force: true });
}
