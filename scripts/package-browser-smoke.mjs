import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, chmodSync, writeFileSync, readFileSync, existsSync, statSync, rmSync, watch } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { requestText, spawnOwnedChild, terminateOwnedChild } from "./bounded-io.mjs";
import { productStatus } from "./control-status.mjs";
import { launchChromeObserver, navigateAndObserve, wait } from "./observe-public-ui.mjs";

const root = new URL("..", import.meta.url).pathname;
const evidenceRoot = process.env.C2_LIVE_EVIDENCE_DIR;
const staging = mkdtempSync(join(tmpdir(), "enclavis-connect-c2-browser-"));
const home = join(staging, "home");
const data = join(staging, "data");
const socket = join(staging, "connectd.sock");
const skill = join(staging, "skill-enabled");
const descriptor = join(staging, "package.json");
const claudePlugin = join(staging, "claude-plugin");
mkdirSync(home, { recursive: true }); mkdirSync(data, { recursive: true }); mkdirSync(skill, { recursive: true });
mkdirSync(join(claudePlugin, ".claude-plugin"), { recursive: true });
mkdirSync(join(claudePlugin, "skills", "browser-skill"), { recursive: true });
mkdirSync(join(claudePlugin, "agents"), { recursive: true });
mkdirSync(join(claudePlugin, "hooks"), { recursive: true });
writeFileSync(join(claudePlugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "browser-plugin", description: "Browser Claude plugin proof", license: "MIT" }));
writeFileSync(join(claudePlugin, "skills", "browser-skill", "SKILL.md"), "---\nname: browser-skill\ndescription: Browser Claude package Skill proof\n---\n# Claude browser skill\n");
writeFileSync(join(claudePlugin, "agents", "reviewer.md"), "---\nname: reviewer\ndescription: Browser reviewer\n---\n# Reviewer\n");
writeFileSync(join(claudePlugin, "hooks", "ignored.sh"), "#!/bin/sh\necho SHOULD_NOT_RUN\n");
writeFileSync(join(skill, "SKILL.md"), "---\nname: skill-enabled\ndescription: Browser Package Skill proof\n---\n# Browser package proof\n");
writeFileSync(join(skill, "helper.sh"), "#!/bin/sh\necho SHOULD_NOT_RUN > \\\"$ENCLAVIS_TEST_HELPER_MARKER\\\"\n");
chmodSync(join(skill, "helper.sh"), 0o755);
const env = { ...process.env, HOME: home, ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_SOCKET: socket };
const runAgent = (binary, arguments_, options) => new Promise((resolve, reject) => {
  const child = spawn(binary, arguments_, options);
  let settled = false;
  const finish = (action, value) => { if (!settled) { settled = true; clearTimeout(timer); action(value); } };
  const timer = setTimeout(() => { child.kill("SIGKILL"); finish(reject, new Error(`${binary} did not finish the native Skill discovery process`)); }, 90_000);
  child.once("error", () => finish(reject, new Error(`${binary} would not start the native Skill discovery process`)));
  child.once("close", (code) => code === 0 ? finish(resolve) : finish(reject, new Error(`${binary} exited ${String(code)} during native Skill discovery`)));
});
const startDaemon = () => spawnOwnedChild(process.execPath, [join(root, "apps/daemon/dist/main.js")], { label: "C2 browser daemon", cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
let daemon = startDaemon();
const requestUnix = async (path, method, value) => {
  const body = value === undefined ? undefined : JSON.stringify(value);
  const response = await requestText({ label: `C2 browser ${method} ${path}`, timeoutMs: 30_000, requestOptions: { socketPath: socket, path, method, headers: body === undefined ? undefined : { "content-type": "application/json" } }, body });
  if (response.status < 200 || response.status >= 300) throw new Error(`${path} returned HTTP ${response.status}`);
  return JSON.parse(response.body);
};
const productStatusUnix = async () => {
  const response = await productStatus({ requestText, socketPath: socket, label: "C2 browser product status", timeoutMs: 30_000 });
  if (response.status < 200 || response.status >= 300) throw new Error(`product status returned HTTP ${response.status}`);
  return JSON.parse(response.body);
};
const waitForSocket = async () => { for (let attempt = 0; attempt < 100; attempt += 1) { try { await productStatusUnix(); return; } catch { await wait(100); } } throw new Error("connectd did not become ready"); };
const waitForUi = async (evaluate, predicate, label, attempts = 60) => { for (let attempt = 0; attempt < attempts; attempt += 1) { const value = JSON.parse(await evaluate(`JSON.stringify(${predicate})`)); if (value) return value; await wait(500); } const messages = await evaluate("JSON.stringify({ agent: document.getElementById('agent-message')?.innerText ?? '', package: document.getElementById('package-message')?.innerText ?? '', packagePlanHidden: document.getElementById('package-plan')?.hidden ?? true, recoveryChoicesHidden: document.getElementById('package-recovery-choice-field')?.hidden ?? true })"); throw new Error(`${label} timed out: ${messages}; model_requests=${JSON.stringify(modelRequestMetadata)}; upstream_mcp_calls=${JSON.stringify(mcpCalls)}`); };
const textValues = (value) => {
  const tag = Object.prototype.toString.call(value);
  if (tag === "[object String]") return [String(value)];
  if (tag === "[object Array]") return value.flatMap(textValues);
  if (tag === "[object Object]") return Object.values(value).flatMap(textValues);
  return [];
};
const toolArguments = (requestBody) => {
  const prompt = textValues(requestBody).find((text) => text.includes("Use the attached Enclavis Connect MCP tool") || text.includes("Use the Enclavis Connect tool enclavis_connect_invoke"));
  if (prompt === undefined) return undefined;
  let decoded = prompt;
  try {
    const candidate = JSON.parse(prompt);
    if (Object.prototype.toString.call(candidate) === "[object String]") decoded = String(candidate);
  } catch { /* OpenAI chat content may already be a plain string. */ }
  const start = decoded.indexOf("{", decoded.indexOf("JSON"));
  const end = decoded.indexOf("}. Do not", start);
  if (start < 0 || end < start) return undefined;
  try { return JSON.parse(decoded.slice(start, end + 1)); } catch { return undefined; }
};
const modelHasToolResult = (requestBody) => {
  const serialized = JSON.stringify(requestBody);
  return serialized.includes('"type":"function_call_output"') || serialized.includes('"role":"tool"');
};
const invokeToolName = (requestBody) => requestBody.tools?.map((tool) => tool?.function?.name ?? tool?.name).map((name) => Object.prototype.toString.call(name) === "[object String]" ? String(name) : "").find((name) => name.endsWith("_invoke") && name.includes("enclavis")) ?? "enclavis_connect_invoke";
const modelServer = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => { body += chunk; });
  request.on("end", () => {
    const requestBody = body.length === 0 ? {} : JSON.parse(body);
    const arguments_ = toolArguments(requestBody);
    const shouldCallTool = arguments_ !== undefined && !modelHasToolResult(requestBody);
    const toolName = invokeToolName(requestBody);
    if (request.url?.endsWith("/models")) {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ object: "list", data: [{ id: "browser-test-model", object: "model", owned_by: "test" }] }));
      return;
    }
    if (request.url?.endsWith("/responses")) {
      const output = shouldCallTool
        ? [{ type: "function_call", id: "browser-tool-call", call_id: "browser-tool-call", name: toolName, arguments: JSON.stringify(arguments_) }]
        : [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }];
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ id: "browser-proof-response", object: "response", status: "completed", model: "browser-test-model", output, output_text: shouldCallTool ? "" : "ok" }));
      return;
    }
    if (request.url?.includes("/chat/completions")) {
      const toolCalls = shouldCallTool ? [{ index: 0, id: "browser-tool-call", type: "function", function: { name: toolName, arguments: JSON.stringify(arguments_) } }] : undefined;
      if (requestBody.stream === true) {
        response.setHeader("content-type", "text/event-stream");
        const first = toolCalls === undefined ? { role: "assistant", content: "ok" } : { role: "assistant", tool_calls: toolCalls };
        const finishReason = toolCalls === undefined ? "stop" : "tool_calls";
        response.end(`data: ${JSON.stringify({ id: "browser-proof-chat", object: "chat.completion.chunk", choices: [{ index: 0, delta: first, finish_reason: null }], model: "browser-test-model" })}\n\ndata: ${JSON.stringify({ id: "browser-proof-chat", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: finishReason }], model: "browser-test-model" })}\n\ndata: [DONE]\n\n`);
      } else {
        const message = toolCalls === undefined ? { role: "assistant", content: "ok" } : { role: "assistant", content: null, tool_calls: toolCalls };
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ id: "browser-proof-chat", object: "chat.completion", choices: [{ index: 0, message, finish_reason: toolCalls === undefined ? "stop" : "tool_calls" }], model: "browser-test-model" }));
      }
      return;
    }
    if (request.url?.endsWith("/messages")) {
      const message = { id: "browser-proof-anthropic", type: "message", role: "assistant", model: "browser-test-model", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
      if (requestBody.stream === true) {
        response.setHeader("content-type", "text/event-stream");
        response.end(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message })}\n\nevent: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\nevent: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } })}\n\nevent: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\nevent: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } })}\n\nevent: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
      } else {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify(message));
      }
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: { message: "not found" } }));
  });
});
const mcpCalls = [];
const modelRequestMetadata = [];
const nativeSkillDiscovery = { codex: false, pi: false, opencode: false };
const modelSockets = new Set();
const mcpSockets = new Set();
modelServer.on("connection", (socket) => { modelSockets.add(socket); socket.once("close", () => modelSockets.delete(socket)); });
modelServer.on("request", (request) => {
  let body = "";
  request.on("data", (chunk) => { body += chunk; });
  request.on("end", () => {
    try {
      const value = JSON.parse(body);
      modelRequestMetadata.push({ path: request.url, top_level_keys: Object.keys(value).sort(), tool_names: Array.isArray(value.tools) ? value.tools.map((tool) => tool?.function?.name ?? tool?.name ?? "unknown") : [], content_blocks: Array.isArray(value.messages) ? value.messages.flatMap((message) => Array.isArray(message.content) ? message.content.map((block) => Object.prototype.toString.call(block) === "[object Object]" && Object.prototype.toString.call(block.type) === "[object String]" ? String(block.type) : "unknown") : []) : [] });
      const serialized = JSON.stringify(value);
      if (serialized.includes("ENCLAVIS_CODEX_NATIVE_SKILL") && serialized.includes("Browser Package Skill proof")) nativeSkillDiscovery.codex = true;
      if (serialized.includes("ENCLAVIS_PI_NATIVE_SKILL") && serialized.includes("Browser Package Skill proof")) nativeSkillDiscovery.pi = true;
      if (serialized.includes("ENCLAVIS_OPENCODE_NATIVE_SKILL") && serialized.includes("Browser Package Skill proof")) nativeSkillDiscovery.opencode = true;
    } catch { modelRequestMetadata.push({ path: request.url, top_level_keys: [], content_blocks: ["invalid_json"] }); }
  });
});
const mcpServer = createServer((request, response) => { let body = ""; request.on("data", (chunk) => { body += chunk; }); request.on("end", () => { const value = body.length === 0 ? {} : JSON.parse(body); if (value.method) mcpCalls.push(value.method); response.setHeader("content-type", "application/json"); response.setHeader("mcp-session-id", "browser-proof-session"); if (value.id === undefined) { response.statusCode = 202; response.end(); return; } const result = value.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "Browser MCP", version: "1" } } : value.method === "tools/list" ? { tools: [{ name: "ping", title: "Ping", description: "Browser proof", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } }] } : { content: [{ type: "text", text: "pong" }], isError: false }; response.end(JSON.stringify({ jsonrpc: "2.0", id: value.id, result })); }); });
 mcpServer.on("connection", (socket) => { mcpSockets.add(socket); socket.once("close", () => mcpSockets.delete(socket)); });
const postModel = async (port) => { const plan = await requestUnix("/v1/control/action", "POST", { schema: "connect.control.v1", actionId: "connections.add", operation: "prepare", input: { kind: "add_model", provider: "opencode", endpoint: `http://127.0.0.1:${port}/v1`, credential: { kind: "none" }, label: "Browser proof model" } }); return requestUnix("/v1/control/action", "POST", { schema: "connect.control.v1", actionId: "connections.add", operation: "commit", input: { planId: plan.planId, planDigest: plan.planDigest, decision: "approve" } }); };
const proof = { schema: "C2BrowserPackageImplementationProofV1", status: "pass", c2_live_claim: false, journey: {} };
const closeOwnedServer = async (server, sockets) => {
  for (const socket of sockets) socket.destroy();
  server.closeAllConnections?.();
  server.closeIdleConnections?.();
  if (server.listening) { server.unref(); await Promise.race([new Promise((resolve) => server.close(() => resolve())), wait(2_000)]); }
};
let observer;
try {
  await waitForSocket();
  const ticket = await requestUnix("/v1/control/browser-ticket", "POST");
  observer = await launchChromeObserver();
  const evaluate = (expression) => observer.cdp.evaluate(expression);
  await navigateAndObserve(observer, `${ticket.origin}/#ticket=${ticket.ticket}`, ["Enable Skills or install a Package"]);
  await new Promise((resolve, reject) => mcpServer.listen(0, "127.0.0.1", (error) => error ? reject(error) : resolve()));
  const mcpPort = mcpServer.address().port;
  writeFileSync(descriptor, JSON.stringify({ schema: "ExternalPackageDescriptorV1", packageId: "browser.external", skillPath: "skill-enabled/", connectionRecipes: [{ contributionId: "browser-mcp", label: "Browser MCP", protocol: "mcp", source: `http://127.0.0.1:${mcpPort}/mcp` }] }));
  await new Promise((resolve, reject) => modelServer.listen(0, "127.0.0.1", (error) => error ? reject(error) : resolve()));
  const port = modelServer.address().port;
  await postModel(port);
  const attachAgent = async (agentId) => {
    const requestStart = modelRequestMetadata.length;
    await waitForUi(evaluate, `document.querySelector('button[data-agent-id=${agentId}][data-agent-action=attach_model]') !== null`, `${agentId} agent list`);
    await evaluate(`document.querySelector('button[data-agent-id=${agentId}][data-agent-action=attach_model]').click()`);
    await waitForUi(evaluate, "document.getElementById('agent-plan').hidden === false", `${agentId} agent plan`);
    await evaluate("document.getElementById('agent-approve').click()");
    await waitForUi(evaluate, "document.getElementById('agent-plan').hidden && document.getElementById('agent-message').innerText.includes('connected to your model')", `${agentId} agent approval`, agentId === "claude-code" ? 120 : 60);
    return { ...JSON.parse(await evaluate("JSON.stringify({text: document.getElementById('agent-message').innerText, hidden: document.getElementById('agent-plan').hidden})")), modelRequests: modelRequestMetadata.slice(requestStart) };
  };
  const codexAgentResult = await attachAgent("codex");
  if (!codexAgentResult.text.includes("connected to your model")) throw new Error(`Codex attachment failed: ${codexAgentResult.text}`);
  const claudeAgentResult = await attachAgent("claude-code");
  if (!claudeAgentResult.text.includes("connected to your model")) throw new Error(`Claude attachment failed: ${claudeAgentResult.text}`);
  const ownerConfigPaths = [join(home, ".codex", "config.toml"), join(home, ".claude", "settings.json")];
  const ownerConfigSnapshot = ownerConfigPaths.map((path) => ({ path, exists: existsSync(path), bytes: existsSync(path) ? readFileSync(path) : undefined }));
  const piAgentResult = await attachAgent("pi");
  if (!piAgentResult.text.includes("connected to your model")) throw new Error(`Pi attachment failed: ${piAgentResult.text}`);
  const openCodeAgentResult = await attachAgent("opencode");
  if (!openCodeAgentResult.text.includes("connected to your model")) throw new Error(`OpenCode attachment failed: ${openCodeAgentResult.text}`);
  for (const before of ownerConfigSnapshot) {
    const afterExists = existsSync(before.path);
    const afterBytes = afterExists ? readFileSync(before.path) : undefined;
    if (before.exists !== afterExists || (before.bytes !== undefined && !before.bytes.equals(afterBytes))) throw new Error(`Codex/Claude config changed while attaching Pi/OpenCode: ${before.path}`);
  }
  const setClaudePackage = `(() => { const set = (id, value) => { const element = document.getElementById(id); element.value = value; element.dispatchEvent(new Event('input', { bubbles: true })); }; document.getElementById('package-source-kind').value = 'claude_plugin_directory'; document.getElementById('package-source-kind').dispatchEvent(new Event('change', { bubbles: true })); set('package-root', ${JSON.stringify(claudePlugin)}); set('package-label', 'Browser Claude Plugin'); set('package-license', 'MIT'); set('package-state', 'enabled'); document.getElementById('package-review').click(); })()`;
  await evaluate(setClaudePackage);
  await waitForUi(evaluate, "document.getElementById('package-plan').hidden === false", "Claude Package review");
  const claudeReviewText = await evaluate("document.getElementById('package-plan-changes').innerText");
  if (!claudeReviewText.includes("hooks") || !claudeReviewText.toLowerCase().includes("unsupported")) throw new Error(`Claude Package review did not visibly refuse hooks: ${claudeReviewText}`);
  await evaluate("document.getElementById('package-approve').click()");
  await waitForUi(evaluate, "document.getElementById('package-plan').hidden && document.getElementById('package-message').innerText.includes('Package installed')", "Claude Package approval");
  const setPackage = `(() => { const set = (id, value) => { const element = document.getElementById(id); element.value = value; element.dispatchEvent(new Event('input', { bubbles: true })); }; document.getElementById('package-source-kind').value = 'external_descriptor'; document.getElementById('package-source-kind').dispatchEvent(new Event('change', { bubbles: true })); set('package-root', ${JSON.stringify(descriptor)}); set('package-label', 'Browser External Package'); set('package-license', 'MIT'); set('package-state', 'enabled'); document.getElementById('package-review').click(); })()`;
  await evaluate(setPackage);
  await waitForUi(evaluate, "document.getElementById('package-plan').hidden === false", "Package review");
  const reviewText = await evaluate("document.getElementById('package-plan-changes').innerText");
  if (!reviewText.includes("Immutable Package digest") || !reviewText.includes("Browser MCP") || !reviewText.includes("inert")) throw new Error("Package review omitted digest, inert recipe, or recipe label");
  await evaluate("document.getElementById('package-approve').click()");
  await waitForUi(evaluate, "document.getElementById('package-plan').hidden && document.getElementById('package-message').innerText.includes('Package installed')", "Package approval");
  const packageResult = JSON.parse(await evaluate("JSON.stringify({text: document.getElementById('package-message').innerText, hidden: document.getElementById('package-plan').hidden})"));
  if (!packageResult.text.includes("Package installed")) throw new Error(`Package approval failed: ${packageResult.text}`);
  const projected = join(home, ".codex", "skills", "skill-skill-enabled");
  const helper = join(projected, "helper.sh");
  if (!existsSync(helper) || (statSync(helper).mode & 0o777) !== 0o700) throw new Error("native executable helper projection was not 0700");
  const nativeSkillRoots = {
    codex: join(home, ".codex", "skills", "skill-skill-enabled"),
    claude: join(home, ".claude", "skills", "skill-skill-enabled"),
    pi: join(home, ".agents", "skills", "skill-skill-enabled"),
    opencode: join(home, ".agents", "skills", "skill-skill-enabled"),
  };
  if (nativeSkillRoots.pi !== nativeSkillRoots.opencode) throw new Error("Pi and OpenCode did not coalesce onto one compatible native Skill target");
  for (const [agentId, rootPath] of Object.entries(nativeSkillRoots)) {
    if (!existsSync(join(rootPath, "SKILL.md")) || !existsSync(join(rootPath, ".enclavis-connect-ownership.json"))) throw new Error(`${agentId} did not receive the one immutable native Skill projection`);
  }
  const codexGrant = await requestUnix("/v1/control/grants?agent=codex", "POST");
  await runAgent("codex", ["exec", "--skip-git-repo-check", "--sandbox", "read-only", "-C", staging, "ENCLAVIS_CODEX_NATIVE_SKILL: use the skill-skill-enabled Skill, then reply only OK."], { cwd: staging, env: { ...env, CODEX_HOME: join(home, ".codex"), ENCLAVIS_CONNECT_TOKEN: codexGrant.token }, stdio: ["ignore", "ignore", "ignore"] });
  const piGrant = await requestUnix("/v1/control/grants?agent=pi", "POST");
  await runAgent("pi", ["--extension", join(root, "packages/connect/dist/runtime/pi-connect-extension.mjs"), "--model", "enclavis-connect/browser-test-model", "--no-session", "--no-builtin-tools", "--tools", "read", "--mode", "json", "--print", "ENCLAVIS_PI_NATIVE_SKILL: use the skill-skill-enabled Skill, then reply only OK."], { cwd: staging, env: { ...env, ENCLAVIS_CONNECT_MODEL_ORIGIN: piGrant.model_origin, ENCLAVIS_CONNECT_TOKEN: piGrant.token, PI_CODING_AGENT_DIR: join(home, ".pi", "agent") }, stdio: ["ignore", "ignore", "ignore"] });
  const openCodeProject = join(staging, "opencode-native-skill-project");
  execFileSync("git", ["init", "--quiet", openCodeProject]);
  const openCodeGrant = await requestUnix("/v1/control/grants?agent=opencode", "POST");
  await runAgent("opencode", ["run", "--pure", "--format", "json", "--model", "enclavis-connect/browser-test-model", "ENCLAVIS_OPENCODE_NATIVE_SKILL: use the skill-skill-enabled Skill, then reply only OK."], { cwd: openCodeProject, env: { ...env, XDG_CONFIG_HOME: join(home, ".config"), OPENCODE_CONFIG: join(home, ".config", "opencode", "opencode.jsonc"), ENCLAVIS_CONNECT_TOKEN: openCodeGrant.token }, stdio: ["ignore", "ignore", "ignore"] });
  if (!Object.values(nativeSkillDiscovery).every(Boolean)) throw new Error(`native Skill discovery did not reach every agent model request: ${JSON.stringify(nativeSkillDiscovery)}`);
  await terminateOwnedChild(daemon, { label: "C2 browser daemon", gracefulMs: 1_000, hardMs: 1_000 });
  daemon = startDaemon();
  await waitForSocket();
  const restartTicket = await requestUnix("/v1/control/browser-ticket", "POST");
  await navigateAndObserve(observer, `${restartTicket.origin}/#ticket=${restartTicket.ticket}`, ["Enable Skills or install a Package"]);
  const restartedStatus = await productStatusUnix();
  if (restartedStatus.product.packages.packages.some((entry) => entry.packageId === "browser.external" && entry.lifecycleState === "recovery_required")) {
    throw new Error("Package activation became recovery_required after daemon restart");
  }
  const claudePluginRoot = join(home, ".claude", "skills", "extension-agent-reviewer");
  const claudePluginManifest = join(claudePluginRoot, ".claude-plugin", "plugin.json");
  const claudeAgentFile = join(claudePluginRoot, "agents", "reviewer.md");
  if (!existsSync(claudePluginManifest) || !existsSync(claudeAgentFile) || existsSync(join(claudePluginRoot, "hooks"))) throw new Error("Claude native extension projection was not exact or included unsupported hooks");
  const claudeList = execFileSync("claude", ["plugin", "list"], { env: { ...env, CLAUDE_CONFIG_DIR: join(home, ".claude") }, encoding: "utf8" });
  if (!claudeList.includes("browser-plugin") && !claudeList.includes("extension-agent-agent-reviewer")) throw new Error(`Claude did not discover projected plugin: ${claudeList}`);
  const beforeConnection = await productStatusUnix();
  if (beforeConnection.product.catalogue.tools.length !== 0 || mcpCalls.length !== 0) throw new Error("inert Package recipe reached the MCP source before Connections approval");
  await waitForUi(evaluate, "document.querySelectorAll('#package-recipe option').length > 1", "installed recipe");
  await evaluate(`(() => { const select = document.getElementById('package-recipe'); select.value = ${JSON.stringify(JSON.stringify({ packageId: "browser.external", revision: 1, contributionId: "browser-mcp" }))}; document.getElementById('package-recipe-review').click(); })()`);
  await waitForUi(evaluate, "document.getElementById('package-recipe-plan').hidden === false", "recipe connection review");
  await evaluate("document.getElementById('package-recipe-approve').click()");
  await waitForUi(evaluate, "document.getElementById('package-recipe-plan').hidden && document.getElementById('package-recipe-message').innerText.includes('connected')", "recipe connection approval");
  const status = await productStatusUnix();
  if (status.product.catalogue.tools.length !== 1) throw new Error("approved MCP recipe did not publish exactly one catalogue tool");
  const upgradeAgentTools = async (agentId) => {
    const callStart = mcpCalls.length;
    await waitForUi(evaluate, `document.querySelector('button[data-agent-id=${agentId}][data-agent-upgrade=true]') !== null`, `${agentId} add tools`);
    await evaluate(`document.querySelector('button[data-agent-id=${agentId}][data-agent-upgrade=true]').click()`);
    await waitForUi(evaluate, "document.getElementById('agent-plan').hidden === false", `${agentId} tools plan`);
    await evaluate("document.getElementById('agent-approve').click()");
    await waitForUi(evaluate, "document.getElementById('agent-plan').hidden && document.getElementById('agent-message').innerText.includes('connected.')", `${agentId} tools approval`, 180);
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (mcpCalls.slice(callStart).includes("tools/call")) return mcpCalls.slice(callStart);
      await wait(500);
    }
    throw new Error(`${agentId} tools approval did not reach the connected MCP operation: ${JSON.stringify(mcpCalls.slice(callStart))}`);
  };
  const piToolCanary = await upgradeAgentTools("pi");
  const openCodeToolCanary = await upgradeAgentTools("opencode");
  writeFileSync(join(skill, "SKILL.md"), "---\nname: skill-enabled\ndescription: Browser Package Skill proof, revision two\n---\n# Browser package proof, revision two\n");
  const packageUpdate = await requestUnix("/v1/control/action", "POST", { schema: "connect.control.v1", actionId: "packages.install", operation: "prepare", input: { kind: "update", packageId: "browser.external", revision: 1, source: { kind: "external_descriptor", descriptorPath: descriptor }, label: "Browser External Package v2", license: "MIT" } });
  if (packageUpdate.status !== "ready") throw new Error("Package update did not produce a reviewed generation");
  const nativeParents = [...new Set(Object.values(nativeSkillRoots).map((path) => join(path, "..")))];
  const updatedProjection = () => Object.values(nativeSkillRoots).find((path) => existsSync(join(path, "SKILL.md")) && readFileSync(join(path, "SKILL.md"), "utf8").includes("revision two"));
  let crashedAfterProjection = false;
  const crashDaemonAfterProjection = () => {
    if (crashedAfterProjection || updatedProjection() === undefined) return;
    crashedAfterProjection = true;
    if (daemon.pid !== undefined) process.kill(daemon.pid, "SIGKILL");
  };
  const crashWatchers = nativeParents.map((parent) => watch(parent, crashDaemonAfterProjection));
  const crashPoll = setInterval(crashDaemonAfterProjection, 25);
  const daemonExit = new Promise((resolve) => daemon.once("exit", resolve));
  let packageUpdateResult;
  try { packageUpdateResult = await requestUnix("/v1/control/action", "POST", { schema: "connect.control.v1", actionId: "packages.install", operation: "commit", input: { planId: packageUpdate.planId, planDigest: packageUpdate.planDigest, decision: "approve" } }); } catch { /* the owned daemon is intentionally killed after its atomic write */ }
  await Promise.race([daemonExit, wait(5_000)]);
  clearInterval(crashPoll);
  for (const watcher of crashWatchers) watcher.close();
  const updatedTarget = updatedProjection();
  if (packageUpdateResult?.status !== undefined && packageUpdateResult.status !== "applied") throw new Error(`Package update was rejected before native projection: ${JSON.stringify(packageUpdateResult)}`);
  if (!crashedAfterProjection || daemon.exitCode === null && daemon.signalCode === null) throw new Error(`Package recovery fixture did not kill connectd after the native projection: ${JSON.stringify({ crashedAfterProjection, daemonExitCode: daemon.exitCode, daemonSignalCode: daemon.signalCode, updatedProjection: updatedTarget !== undefined })}`);
  if (updatedTarget === undefined) throw new Error("Package update did not atomically project its revised native Skill before the crash");
  const ownershipMarker = join(updatedTarget, ".enclavis-connect-ownership.json");
  const repairedMarker = readFileSync(ownershipMarker);
  writeFileSync(ownershipMarker, "{\"foreign\":true}\n");
  daemon = startDaemon();
  await waitForSocket();
  const recoveryTicket = await requestUnix("/v1/control/browser-ticket", "POST");
  await navigateAndObserve(observer, `${recoveryTicket.origin}/#ticket=${recoveryTicket.ticket}`, ["Enable Skills or install a Package"]);
  const recoveryState = await productStatusUnix();
  const recoveringPackage = recoveryState.product.packages.packages.find((entry) => entry.packageId === "browser.external");
  if (recoveringPackage?.lifecycleState !== "recovery_required" || recoveringPackage.revision !== 2) throw new Error(`Package crash was not reported as the exact recovery-required generation: ${JSON.stringify(recoveringPackage)}`);
  writeFileSync(ownershipMarker, repairedMarker);
  await waitForUi(evaluate, "document.querySelectorAll('#package-recovery-target option').length > 1", "public Package recovery target");
  await evaluate(`(() => { const select = document.getElementById('package-recovery-target'); select.value = ${JSON.stringify(JSON.stringify({ packageId: "browser.external", revision: 2 }))}; document.getElementById('package-recovery-review').click(); })()`);
  await waitForUi(evaluate, "document.getElementById('package-plan').hidden === false && document.getElementById('package-recovery-choice-field').hidden === false", "public Package recovery review");
  await evaluate("document.getElementById('package-recovery-choice').value = 'complete_original_generation'; document.getElementById('package-approve').click()");
  await waitForUi(evaluate, "document.getElementById('package-plan').hidden && document.getElementById('package-message').innerText.includes('recovery completed')", "public Package recovery approval");
  const recoveredStatus = await productStatusUnix();
  const recoveredPackage = recoveredStatus.product.packages.packages.find((entry) => entry.packageId === "browser.external");
  if (recoveredPackage?.lifecycleState !== "enabled" || recoveredPackage.revision !== 2) throw new Error(`public Package recovery did not settle the original generation: ${JSON.stringify(recoveredPackage)}`);
  proof.journey = { browser_ticket_redeemed: true, agents: { codex: { text: codexAgentResult.text, model_requests: codexAgentResult.modelRequests }, claude: { text: claudeAgentResult.text, model_requests: claudeAgentResult.modelRequests }, pi: { text: piAgentResult.text, model_requests: piAgentResult.modelRequests }, opencode: { text: openCodeAgentResult.text, model_requests: openCodeAgentResult.modelRequests } }, model_request_metadata: modelRequestMetadata, review: reviewText, claude_plugin: { unsupported_hooks_visible: claudeReviewText.includes("hooks"), native_root: "<isolated-home>/.claude/skills/extension-agent-reviewer", plugin_list: claudeList }, recipe: { inert_before_connection: true, separate_review_and_approval: true, mcp_calls: mcpCalls, agent_tool_canaries: { pi: piToolCanary, opencode: openCodeToolCanary } }, native_projection: { roots: Object.fromEntries(Object.entries(nativeSkillRoots).map(([agentId, rootPath]) => [agentId, rootPath.replace(home, "<isolated-home>")])), helper_mode: "0700", helper_sha256: createHash("sha256").update(readFileSync(helper)).digest("hex"), helper_not_executed: existsSync(join(home, "SHOULD_NOT_RUN")) === false, fresh_process_discovery: nativeSkillDiscovery }, recovery: { daemon_killed_after_atomic_projection: true, foreign_marker_reported: true, repaired_before_public_recover: true, original_generation: 2, settled_state: recoveredPackage.lifecycleState }, package_snapshot: recoveredStatus.product.packages, catalogue_tools: recoveredStatus.product.catalogue.tools.length };
  if (evidenceRoot) { mkdirSync(evidenceRoot, { recursive: true }); writeFileSync(join(evidenceRoot, "browser-package-implementation.json"), `${JSON.stringify(proof, null, 2)}\n`); }
  process.stdout.write(`${JSON.stringify(proof)}\n`);
} finally {
  if (observer) await observer.close().catch(() => undefined);
  await closeOwnedServer(modelServer, modelSockets);
  await closeOwnedServer(mcpServer, mcpSockets);
  await terminateOwnedChild(daemon, { label: "C2 browser daemon", gracefulMs: 1_000, hardMs: 1_000 }).catch(() => undefined);
  rmSync(staging, { recursive: true, force: true });
}
