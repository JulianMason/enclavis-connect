import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { requestText } from "./bounded-io.mjs";
import { productStatus } from "./control-status.mjs";
import { openC2RawEvidence } from "./c2-raw-evidence.mjs";
import { resolveC2AdmittedRelease } from "./c2-admitted-release.mjs";
import { launchChromeObserver, navigateAndObserve } from "./observe-public-ui.mjs";

const main = async () => {
let observer;
let daemon;
let provider;
let providerRunning = false;
let evidence;
let evidenceFinalized = false;
let releaseBinding = { error: "daemon release binding unavailable" };
let liveStage = "initialization";
let staging;
let latestPrepareEvidence;
try {
const root = new URL("..", import.meta.url).pathname;
const orchestrated = process.env.C2_LIVE_C2_ARTIFACT_ROOT !== undefined || process.env.C2_LIVE_C2_INVENTORY_PATH !== undefined;
const release = resolveC2AdmittedRelease(process.env, {
  artifactRoot: root,
  daemonBinary: process.env.C3_LIVE_DAEMON_PATH,
  inventoryPath: process.env.C3_LIVE_RELEASE_INVENTORY,
});
const releaseRoot = release.artifactRoot;
const daemonBinary = orchestrated ? release.daemonBinary : process.env.C3_LIVE_DAEMON_PATH ?? release.daemonBinary;
const releaseInventoryPath = orchestrated ? release.inventoryPath : process.env.C3_LIVE_RELEASE_INVENTORY ?? release.inventoryPath;
const attachBudgetMs = 420_000;
const textValue = (value) => Object.prototype.toString.call(value) === "[object String]" ? String(value) : undefined;
const objectValue = (value) => Object.prototype.toString.call(value) === "[object Object]" ? value : undefined;
const numberValue = (value) => Object.prototype.toString.call(value) === "[object Number]" ? Number(value) : undefined;
const requireJsonObject = (raw, label) => {
  const parsed = objectValue(JSON.parse(raw));
  if (parsed === undefined) throw new Error(`${label} must be a JSON object`);
  return parsed;
};
const opencodeTextParts = (transcript) => transcript.split("\n").flatMap((line) => {
  try {
    const event = objectValue(JSON.parse(line));
    const part = objectValue(event?.part);
    const type = textValue(event?.type);
    const content = textValue(part?.text);
    return type === "text" && content !== undefined ? [content] : [];
  } catch {
    return [];
  }
});
staging = mkdtempSync(join(tmpdir(), "ec-oauth-browser-"));
const data = join(staging, "data");
const socket = join(data, "connectd.sock");
const exerciseOpenCode = process.env.C2_LIVE_OPENCODE === "1";
const exerciseOpenCodeHuman = process.env.C2_LIVE_OPENCODE_HUMAN === "1";
const exercisePi = process.env.C2_LIVE_PI === "1";
// C3 expands the C1 pair into the same disposable, packaged real-binary
// journey as the later four agents.  These flags are deliberately opt-in so
// existing C2 evidence remains the exact scope it originally recorded.
const exerciseCodex = process.env.C3_LIVE_CODEX === "1";
const exerciseClaude = process.env.C3_LIVE_CLAUDE === "1";
const exercisePiArtifacts = process.env.C2_LIVE_PI_ARTIFACTS === "1";
const exercisePiCatalogue = process.env.C2_LIVE_PI_CATALOGUE === "1";
// C3 foundation probe: a real Pi session must enter bounded code mode through
// its shipped extension, then compose three ordinary catalogue reads.
const exercisePiConductor = process.env.C3_LIVE_PI_CONDUCTOR === "1";
// C3 foundation probe: Pi starts a real write, then the visible Desktop
// approval resumes that exact durable invocation once.
const exercisePiApproval = process.env.C3_LIVE_PI_APPROVAL === "1";
// C3 foundation probe: a real agent creates an immutable MCP App bundle, then
// the packaged Desktop renders its declared-data interaction in the sandbox.
const exerciseMcpApp = process.env.C3_LIVE_MCP_APP === "1";
// A packaged proof isolates every agent configuration it knows about.  Its
// daemon otherwise keeps the logged-in macOS session: changing `HOME` would
// also change the Keychain context used for Connect's credential custody.
const exerciseOpenApi30 = process.env.C2_LIVE_OPENAPI30 === "1";
const exerciseOpenApi31 = process.env.C2_LIVE_OPENAPI31 === "1";
const exerciseGraphql = process.env.C2_LIVE_GRAPHQL === "1";
const exerciseMcp = process.env.C2_LIVE_MCP === "1";
const exerciseWebsite = process.env.C2_LIVE_WEBSITE === "1";
const exerciseGoogleDiscovery = process.env.C2_LIVE_GOOGLE_DISCOVERY === "1";
const exerciseCustomManifest = process.env.C2_LIVE_CUSTOM_MANIFEST === "1";
// C3 foundation probe only. It deliberately reuses the same packaged Desktop
// lifecycle as C2, but does not turn its output into a C3-LIVE claim.
const exerciseHermes = process.env.C3_LIVE_HERMES === "1";
const exerciseOpenClaw = process.env.C3_LIVE_OPENCLAW === "1";
const externalOAuth = process.env.C2_LIVE_EXTERNAL_OAUTH === "1";
const externalOAuthProvider = process.env.C2_LIVE_OAUTH_PROVIDER;
const externalOAuthClientId = process.env.C2_LIVE_OAUTH_CLIENT_ID;
const externalOAuthScopes = process.env.C2_LIVE_OAUTH_SCOPES;
const externalOAuthSource = process.env.C2_LIVE_OAUTH_SOURCE;
const externalOAuthAuthorizationEndpoint = process.env.C2_LIVE_OAUTH_AUTHORIZATION_ENDPOINT;
const externalOAuthTokenEndpoint = process.env.C2_LIVE_OAUTH_TOKEN_ENDPOINT;
const externalOAuthProfile = externalOAuthProvider === "google-oauth-v2"
  ? { provider: "Google", protocol: "discovery", source: "https://www.googleapis.com/discovery/v1/apis/oauth2/v2/rest", authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth?access_type=offline&prompt=consent", tokenEndpoint: "https://oauth2.googleapis.com/token", scopes: "openid email profile", deliveryAudience: "https://www.googleapis.com", profile: "google-oauth-v2" }
  : externalOAuthProvider === "microsoft-graph-v1"
    ? { provider: "Microsoft Graph", protocol: "openapi", source: "https://raw.githubusercontent.com/microsoftgraph/msgraph-metadata/f54f11b60956ea7b185ca0447b2b80805836ec7b/openapi/v1.0/openapi.yaml", authorizationEndpoint: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize", tokenEndpoint: "https://login.microsoftonline.com/common/oauth2/v2.0/token", scopes: "offline_access User.Read", deliveryAudience: "https://graph.microsoft.com", profile: "microsoft-graph-v1" }
    : undefined;
const configuredExternalAuthorizationEndpoint = externalOAuthAuthorizationEndpoint ?? externalOAuthProfile?.authorizationEndpoint;
const configuredExternalTokenEndpoint = externalOAuthTokenEndpoint ?? externalOAuthProfile?.tokenEndpoint;
const configuredExternalSource = externalOAuthSource ?? externalOAuthProfile?.source;
if (externalOAuth && externalOAuthProfile === undefined) throw new Error("C2_LIVE_EXTERNAL_OAUTH requires C2_LIVE_OAUTH_PROVIDER=google-oauth-v2 or microsoft-graph-v1");
if (externalOAuth && (externalOAuthClientId === undefined || externalOAuthClientId.trim().length === 0)) throw new Error("C2_LIVE_EXTERNAL_OAUTH requires the public OAuth client ID in C2_LIVE_OAUTH_CLIENT_ID");
if (externalOAuth && externalOAuthScopes !== undefined && externalOAuthScopes.trim().length === 0) throw new Error("C2_LIVE_OAUTH_SCOPES must not be empty when supplied");
if (externalOAuth && configuredExternalSource !== externalOAuthProfile.source) throw new Error("external OAuth live path requires the pinned provider source");
if (externalOAuth && (new URL(configuredExternalAuthorizationEndpoint).origin !== new URL(externalOAuthProfile.authorizationEndpoint).origin || new URL(configuredExternalTokenEndpoint).origin !== new URL(externalOAuthProfile.tokenEndpoint).origin)) throw new Error("external OAuth endpoint origins must match the declared provider profile");
// These adapters are deliberately exercised through the same visible Desktop
// attachment transaction. Their adapters own the actual child model and MCP
// canaries, so a successful attachment is a real agent exchange, not merely a
// rewritten configuration file.
const exerciseGrok = process.env.C3_LIVE_GROK === "1";
const exerciseKimi = process.env.C3_LIVE_KIMI === "1";
const exerciseKilo = process.env.C3_LIVE_KILO === "1";
const exerciseDroid = process.env.C3_LIVE_DROID === "1";
// Cursor CLI is an MCP-only starter agent. Its live proof must not require a
// model connection; AgentAccess records the model canary as not_configured.
const exerciseCursor = process.env.C3_LIVE_CURSOR === "1";
// This is deliberately separate from the successful C3 journeys. It proves
// the destructive branch with a real Pi binary: the model remains the owner's
// direct endpoint, while the disposable tool source is unavailable only after
// the owner reviewed Pi's repair. The result must restore the exact drifted
// file, then a second owner-approved repair and detach must work normally.
const exerciseC3RepairRollback = process.env.C3_LIVE_REPAIR_ROLLBACK === "1";
const exerciseC3FailureIsolation = process.env.C3_LIVE_FAILURE_ISOLATION === "1";
const directToolInput = process.env.C2_LIVE_DIRECT_TOOL_INPUT === undefined
  ? {}
  : requireJsonObject(process.env.C2_LIVE_DIRECT_TOOL_INPUT, "C2_LIVE_DIRECT_TOOL_INPUT");
const customManifestSource = process.env.C2_LIVE_CUSTOM_MANIFEST_SOURCE;
const directScenarioCount = [exerciseOpenApi30, exerciseOpenApi31, exerciseGraphql, exerciseMcp, exerciseWebsite, exerciseGoogleDiscovery, exerciseCustomManifest, exercisePiApproval].filter(Boolean).length;
const exerciseDirectSource = directScenarioCount === 1;
const exerciseAgents = exerciseCodex || exerciseClaude || exerciseOpenCode || exercisePi || exerciseHermes || exerciseOpenClaw || exerciseGrok || exerciseKimi || exerciseKilo || exerciseDroid || exerciseCursor;
const exerciseModelAgents = exerciseAgents && !exerciseCursor
  ? true
  : exerciseCodex || exerciseClaude || exerciseOpenCode || exercisePi || exerciseHermes || exerciseOpenClaw || exerciseGrok || exerciseKimi || exerciseKilo || exerciseDroid;
if (exerciseOpenCodeHuman && !exerciseOpenCode) throw new Error("C2_LIVE_OPENCODE_HUMAN=1 requires C2_LIVE_OPENCODE=1");
if (exercisePiArtifacts && !exercisePi) throw new Error("C2_LIVE_PI_ARTIFACTS=1 requires C2_LIVE_PI=1");
if (exercisePiCatalogue && !exercisePi) throw new Error("C2_LIVE_PI_CATALOGUE=1 requires C2_LIVE_PI=1");
if (exercisePiConductor && !exercisePi) throw new Error("C3_LIVE_PI_CONDUCTOR=1 requires C2_LIVE_PI=1");
if (exercisePiApproval && !exercisePi) throw new Error("C3_LIVE_PI_APPROVAL=1 requires C2_LIVE_PI=1");
if (exerciseMcpApp && !exercisePi) throw new Error("C3_LIVE_MCP_APP=1 requires C2_LIVE_PI=1");
if (exerciseCustomManifest && !customManifestSource?.startsWith("https://")) throw new Error("C2_LIVE_CUSTOM_MANIFEST=1 requires an HTTPS C2_LIVE_CUSTOM_MANIFEST_SOURCE");
if (directScenarioCount > 1) throw new Error("choose only one direct source smoke at a time");
const directSource = exerciseOpenApi30
  ? { protocol: "openapi", evidenceProtocol: "openapi", source: "https://raw.githubusercontent.com/github/rest-api-description/main/descriptions/api.github.com/api.github.com.json", label: "GitHub OpenAPI 3.0", expectedToolCount: 1221, schema: "OpenApi30BrowserSmokeV1" }
  : exerciseOpenApi31
  ? { protocol: "openapi", evidenceProtocol: "openapi31", source: "https://raw.githubusercontent.com/github/rest-api-description/main/descriptions-next/api.github.com/api.github.com.json", label: "GitHub OpenAPI 3.1", expectedToolCount: 1221, schema: "OpenApi31BrowserSmokeV1" }
  : exerciseGraphql
    ? { protocol: "graphql", source: "https://countries.trevorblades.com/", label: "Countries GraphQL", expectedToolCount: 6, schema: "GraphqlBrowserSmokeV1" }
    : exerciseMcp
      ? { protocol: "mcp", source: "https://mcp.specification.website/mcp", label: "MCP Specification", expectedToolCount: 6, schema: "McpBrowserSmokeV1" }
      : exerciseWebsite
        ? { protocol: "website", source: "https://example.com", label: "Example governed website", expectedToolCount: 1, schema: "WebsiteBrowserSmokeV1" }
        : exerciseGoogleDiscovery
          // Google's own Discovery Directory exposes `apis.list` as a public,
          // read-only operation.  Unlike Books, this is not subject to a
          // shared anonymous content-search quota, so a human-style agent
          // journey can prove the Discovery adapter without an API key.
          ? { protocol: "discovery", source: "https://www.googleapis.com/discovery/v1/apis/discovery/v1/rest", label: "Google Discovery Directory", expectedToolCount: 2, schema: "GoogleDiscoveryBrowserSmokeV1", agentOperationKey: "apis.list" }
          : exerciseCustomManifest
            ? { protocol: "custom", source: customManifestSource, label: "Enclavis Connect public custom manifest", expectedToolCount: 1, schema: "CustomManifestBrowserSmokeV1" }
            : exercisePiApproval
              // The local server binds after this selection; its placeholder
              // source is replaced before the Desktop sees the form.
              ? { protocol: "openapi", evidenceProtocol: "openapi", source: "http://127.0.0.1:1/openapi.json", label: "Desktop approval fixture", expectedToolCount: 2, schema: "PiApprovalBrowserSmokeV1", agentOperationKey: "write" }
          : undefined;
if (directSource?.requiresAgent !== false && exerciseDirectSource && !exerciseAgents) throw new Error("this direct source smoke requires at least one attached live agent");
if (exerciseC3RepairRollback && (!exercisePi || directSource !== undefined)) throw new Error("C3_LIVE_REPAIR_ROLLBACK=1 requires C2_LIVE_PI=1 and the disposable OAuth source journey");
if (exerciseC3FailureIsolation && !(exerciseCodex && exerciseClaude && exerciseOpenCode && exercisePi && exerciseHermes && exerciseOpenClaw)) throw new Error("C3_LIVE_FAILURE_ISOLATION=1 requires all six agents");
const localModelEndpoint = process.env.C2_LIVE_MODEL_ENDPOINT;
const localModelProvider = process.env.C2_LIVE_MODEL_PROVIDER;
const localModelName = process.env.C2_LIVE_MODEL_NAME;
if (exerciseModelAgents && (localModelEndpoint === undefined || localModelProvider === undefined || localModelName === undefined)) throw new Error("model-attached live proof requires C2_LIVE_MODEL_ENDPOINT, C2_LIVE_MODEL_PROVIDER, and C2_LIVE_MODEL_NAME");
if (exerciseModelAgents && localModelProvider === "ollama") throw new Error("attached-agent live proof does not permit Ollama; use an explicit direct provider");
// The live journey takes an optional path rather than a secret environment
// value.  This keeps the credential out of process listings, evidence and
// command transcripts; Desktop carries it once into Connect's credential
// store, then clears its password field.
const localModelKeyPath = process.env.C2_LIVE_MODEL_KEY_FILE;
const localModelAuthPath = process.env.C2_LIVE_OPENCODE_AUTH_FILE;
if (localModelKeyPath !== undefined && !existsSync(localModelKeyPath)) throw new Error("C2_LIVE_MODEL_KEY_FILE is unavailable");
if (localModelAuthPath !== undefined && !existsSync(localModelAuthPath)) throw new Error("C2_LIVE_OPENCODE_AUTH_FILE is unavailable");
if (localModelKeyPath !== undefined && localModelAuthPath !== undefined) throw new Error("choose only one live model credential source");
const localModelKey = localModelKeyPath === undefined
  ? localModelAuthPath === undefined
    ? undefined
    : (() => {
      const auth = requireJsonObject(readFileSync(localModelAuthPath, "utf8"), "C2_LIVE_OPENCODE_AUTH_FILE");
      const key = textValue(objectValue(auth.opencode)?.key);
      if (key === undefined || key.trim().length === 0) throw new Error("C2_LIVE_OPENCODE_AUTH_FILE has no OpenCode Zen key");
      return key.trim();
    })()
  : readFileSync(localModelKeyPath, "utf8").trim();
if (localModelKey !== undefined && localModelKey.length === 0) throw new Error("C2_LIVE_MODEL_KEY_FILE is empty");
const rawEvidenceOptions = { root: process.env.C2_LIVE_EVIDENCE_DIR };
if (process.env.C2_LIVE_RUN_ID !== undefined) { rawEvidenceOptions.runId = process.env.C2_LIVE_RUN_ID; rawEvidenceOptions.segment = "oauth-browser"; }
evidence = process.env.C2_LIVE_EVIDENCE_DIR === undefined ? undefined : openC2RawEvidence(rawEvidenceOptions);
const finalizeEvidence = (value) => { const result = evidence?.finish(value); evidenceFinalized = true; return result; };
const digestFile = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const inventoryDigest = (value) => createHash("sha256").update(JSON.stringify({ schema: value.schema, platform: value.platform, source_commit: value.source_commit, release_status: value.release_status, signing: value.signing, notarization: value.notarization, resource_profile_sha256: value.resource_profile_sha256, artifacts: value.artifacts, app_executable_sha256: value.app_executable_sha256, daemon_sidecar_sha256: value.daemon_sidecar_sha256, conductor_runtime_sha256: value.conductor_runtime_sha256, conductor_manifest_sha256: value.conductor_manifest_sha256, ui_build_sha256: value.ui_build_sha256, sizes: value.sizes })).digest("hex");
const redactedDaemonPath = daemonBinary.startsWith(root) ? relative(root, daemonBinary) : `[external]/${daemonBinary.split("/").at(-1)}`;
let observedBinding;
releaseBinding = (() => {
  try {
    const inventory = requireJsonObject(readFileSync(releaseInventoryPath, "utf8"), "release inventory");
    const daemonDigest = digestFile(daemonBinary);
    const sourceCommit = textValue(inventory.source_commit);
    const artifactSet = textValue(inventory.artifact_set_sha256);
    const expectedDigest = textValue(inventory.daemon_sidecar_sha256);
    const currentCommit = textValue(execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }))?.trim();
    const binding = { daemon_path: redactedDaemonPath, daemon_sha256: daemonDigest, source_commit: sourceCommit, artifact_set_sha256: artifactSet, inventory_path: releaseInventoryPath.startsWith(root) ? relative(root, releaseInventoryPath) : "[external]" };
    observedBinding = binding;
    evidence?.record({ leg: "runtime_binding", source: "system", command: "verify daemon release binding", stdout: binding });
    if (sourceCommit === undefined || artifactSet === undefined || expectedDigest === undefined) throw new Error("release inventory is missing daemon identity");
    if (artifactSet !== inventoryDigest(inventory)) throw new Error("release inventory identity digest is invalid");
    if (sourceCommit !== currentCommit) throw new Error("daemon release source identity is not current");
    if (daemonDigest !== expectedDigest) throw new Error("daemon executable digest differs from current release inventory");
    return binding;
  } catch (error) {
    return { ...(observedBinding ?? { daemon_path: redactedDaemonPath }), error: "daemon release binding failed" };
  }
})();
liveStage = "runtime_binding";
const stableDiagnostic = () => "DETAILS_REDACTED";
const boundedCollector = (limit) => {
  let value = "";
  let truncated = false;
  return {
    append(chunk) {
      const text = String(chunk);
      value += text;
      if (value.length > limit) { value = value.slice(-limit); truncated = true; }
    },
    text: () => value,
    wasTruncated: () => truncated,
  };
};
const daemonDiagnostic = () => stableDiagnostic();
const openExternalAuthorization = (authorizationUrl) => new Promise((resolve, reject) => {
  const child = spawn("/usr/bin/open", [authorizationUrl], { stdio: ["ignore", "ignore", "pipe"] });
  const stderr = boundedCollector(1_000);
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr.append(chunk); });
  child.once("error", () => reject(new Error("external authorization browser failed to launch")));
  child.once("close", (code) => code === 0 ? resolve() : reject(new Error("external authorization browser exited unsuccessfully")));
});
let accessToken = `access-${randomBytes(144).toString("hex")}`;
const refreshToken = `refresh-${randomBytes(96).toString("hex")}`;
const accessField = ["access", "_token"].join("");
const refreshField = ["refresh", "_token"].join("");
let authorizationSeen = false;
let tokenSeen = false;
let refreshSeen = false;
let protectedSourceCalls = 0;
let approvedWriteCalls = 0;
provider = createServer((request, response) => {
  try {
    let url;
    try { url = new URL(request.url ?? "/", "http://127.0.0.1"); } catch { response.writeHead(400); response.end(); return; }
  if (url.pathname === "/authorize") {
    authorizationSeen = url.searchParams.get("response_type") === "code" && Boolean(url.searchParams.get("state")) && Boolean(url.searchParams.get("code_challenge"));
    const redirect = new URL(url.searchParams.get("redirect_uri") ?? "http://127.0.0.1:1");
    redirect.searchParams.set("state", url.searchParams.get("state") ?? "");
    redirect.searchParams.set("code", "browser-authorized-code");
    response.writeHead(302, { location: redirect.toString(), "cache-control": "no-store" }); response.end(); return;
  }
  if (url.pathname === "/token" && request.method === "POST") {
    const body = boundedCollector(64 * 1024);
    request.on("data", (chunk) => { try { body.append(chunk); } catch { request.destroy(); } });
    request.on("end", () => { try {
      const form = body.text();
      tokenSeen = form.includes("grant_type=authorization_code");
      if (form.includes("grant_type=refresh_token") && form.includes(encodeURIComponent(refreshToken))) {
        refreshSeen = true;
        accessToken = `refreshed-${randomBytes(144).toString("hex")}`;
        response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        response.end(JSON.stringify({ [accessField]: accessToken, [refreshField]: refreshToken, expires_in: 3600, token_type: "Bearer" })); return;
      }
      if (!tokenSeen) { response.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" }); response.end(JSON.stringify({ error: "unsupported_grant_type" })); return; }
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify({ [accessField]: accessToken, [refreshField]: refreshToken, expires_in: 1, token_type: "Bearer" }));
    } catch { if (!response.writableEnded) { response.writeHead(500); response.end(); } } }); return;
  }
  if (url.pathname === "/openapi.json") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ openapi: "3.0.3", info: { title: "Browser OAuth smoke", version: "1" }, servers: [{ url: origin }], paths: { "/whoami": { get: { operationId: "whoami", responses: { "200": { description: "ok" } } } }, "/write": { post: { operationId: "write", requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["message"], properties: { message: { type: "string" } } } } } }, responses: { "200": { description: "accepted" } } } } } })); return;
  }
  if (url.pathname === "/whoami") { const authorized = exercisePiApproval || request.headers.authorization === `Bearer ${accessToken}`; if (authorized) protectedSourceCalls += 1; response.writeHead(authorized ? 200 : 401, { "content-type": "application/json" }); response.end(JSON.stringify({ ok: authorized })); return; }
  if (url.pathname === "/write" && request.method === "POST") {
    const authorized = request.headers.authorization === `Bearer ${accessToken}`;
    const chunks = boundedCollector(64 * 1024);
    request.on("data", (chunk) => { try { chunks.append(chunk); } catch { request.destroy(); } });
    request.on("end", () => { try {
      const input = chunks.text();
      const valid = input.includes("approval-visible-write");
      const permitted = exercisePiApproval || authorized;
      if (permitted && valid) approvedWriteCalls += 1;
      response.writeHead(permitted && valid ? 200 : 400, { "content-type": "application/json" });
      response.end(JSON.stringify({ accepted: permitted && valid, deliveryCount: approvedWriteCalls }));
    } catch { if (!response.writableEnded) { response.writeHead(500); response.end(); } } }); return;
  }
    response.writeHead(404); response.end();
  } catch { if (!response.writableEnded) { response.writeHead(500); response.end(); } }
});
await new Promise((resolve, reject) => { provider.once("error", reject); provider.listen({ host: "127.0.0.1", port: 0 }, resolve); });
const providerAddress = provider.address();
const providerPort = numberValue(providerAddress?.port);
if (providerPort === undefined || !Number.isSafeInteger(providerPort)) throw new Error("OAuth smoke provider did not bind");
const origin = `http://127.0.0.1:${providerPort}`;
providerRunning = true;
const stopProvider = async () => {
  if (!providerRunning) return;
  await new Promise((resolve, reject) => provider.close((error) => {
    if (error === undefined) resolve();
    else reject(new Error("OAuth smoke provider did not close"));
  }));
  providerRunning = false;
};
const resumeProvider = async () => {
  if (providerRunning) return;
  await new Promise((resolve, reject) => { provider.once("error", reject); provider.listen({ host: "127.0.0.1", port: providerPort }, resolve); });
  providerRunning = true;
};
if (exercisePiApproval && directSource !== undefined) directSource.source = `${origin}/openapi.json`;
const daemonError = boundedCollector(16 * 1024);
const startDaemon = () => {
  const child = spawn(daemonBinary, [], { cwd: staging, env: { ...process.env, ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_SOCKET: socket, CODEX_HOME: join(staging, "codex"), CLAUDE_CONFIG_DIR: join(staging, "claude"), OPENCODE_CONFIG: join(staging, "opencode.jsonc"), PI_CODING_AGENT_DIR: join(staging, "pi"), HERMES_HOME: join(staging, "hermes"), OPENCLAW_STATE_DIR: join(staging, "openclaw"), OPENCLAW_CONFIG_PATH: join(staging, "openclaw", "openclaw.json"), GROK_HOME: join(staging, "grok"), KIMI_CODE_HOME: join(staging, "kimi-code"), KILO_HOME: join(staging, "kilo"), FACTORY_HOME: join(staging, "factory"), CURSOR_HOME: join(staging, ".cursor"), ENCLAVIS_CONNECT_PI_EXTENSION: join(releaseRoot, "packages/connect/dist/runtime/pi-connect-extension.mjs") }, stdio: ["ignore", "pipe", "pipe"] });
  child.stderr.setEncoding("utf8"); child.stderr.on("data", (chunk) => { daemonError.append(chunk); });
  return child;
};
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
class TerminalOutcomeError extends Error {}
const eventually = async (operation, message, timeoutMs = 20_000) => {
  const deadline = Date.now() + timeoutMs; let latest;
  while (Date.now() < deadline) {
    try { latest = await operation(); if (latest) return latest; }
    catch (error) { if (error instanceof TerminalOutcomeError) throw error; latest = error; }
    await wait(100);
  }
  throw new Error(`${message}: ${stableDiagnostic(latest)}`);
};
const agentStage = (agentId, phase) => `${agentId.replace(/[^a-z0-9_]/g, "_")}_${phase}`;
const control = (path, method = "GET") => requestText({ label: `OAuth browser ${method} ${path}`, timeoutMs: 2_000, requestOptions: { socketPath: socket, path, method } });
const status = () => productStatus({ requestText, socketPath: socket, label: "OAuth browser product status", timeoutMs: 2_000 });
const rowsForLabel = (label) => {
  const database = new DatabaseSync(join(data, "connect.sqlite"), { readOnly: true });
  try {
    return database.prepare("SELECT artifact_id, lineage_id, version, prior_artifact_id, lifecycle_state, sha256, media_type, size FROM artifacts WHERE label = ? ORDER BY version ASC").all(label);
  } finally { database.close(); }
};
const catalogueTargetFor = (label, operationKey) => {
  const database = new DatabaseSync(join(data, "connect.sqlite"), { readOnly: true });
  try {
    const row = database.prepare("SELECT tool_catalogue.connection_id, tool_catalogue.connection_generation, tool_catalogue.operation_key, tool_connections.revision FROM tool_catalogue JOIN tool_connections ON tool_connections.connection_id = tool_catalogue.connection_id AND tool_connections.generation = tool_catalogue.connection_generation WHERE tool_connections.label = ? AND tool_connections.lifecycle_state = 'connected' AND tool_connections.enabled = 1" + (operationKey === undefined ? " ORDER BY tool_catalogue.operation_key LIMIT 1" : " AND tool_catalogue.operation_key = ?")).get(...(operationKey === undefined ? [label] : [label, operationKey]));
    const connectionId = textValue(row?.connection_id);
    const connectionGeneration = numberValue(row?.connection_generation);
    const operation = textValue(row?.operation_key);
    const revision = numberValue(row?.revision);
    if (connectionId === undefined || connectionGeneration === undefined || operation === undefined || revision === undefined) throw new Error(`no ready catalogue target for ${label}`);
    return { address: { schema: "ResourceAddressV1", authorityId: "local", connectionId, connectionGeneration, resourceKind: "tool", operationKey: operation }, catalogueRevision: revision };
  } finally { database.close(); }
};
const initializeOpenCodeProject = async () => await new Promise((resolve, reject) => {
  const child = spawn("git", ["init", "--quiet", staging], { stdio: "ignore" });
  const timeout = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("OpenCode proof project was not initialized within ten seconds")); }, 10_000);
  child.once("error", () => { clearTimeout(timeout); reject(new Error("git would not start for the OpenCode proof project")); });
  child.once("close", (code) => {
    clearTimeout(timeout);
    if (code === 0) resolve();
    else reject(new Error(`git could not initialize the OpenCode proof project: ${String(code)}`));
  });
});
const piArtifactCommand = async (tool, prompt) => {
  const grant = JSON.parse((await control("/v1/control/grants?agent=pi", "POST")).body);
  return new Promise((resolve, reject) => {
    let output = "";
    let errors = "";
    let settled = false;
    const child = spawn("pi", ["--extension", join(releaseRoot, "packages/connect/dist/runtime/pi-connect-extension.mjs"), "--model", `enclavis-connect/${localModelName}`, "--no-session", "--no-builtin-tools", "--tools", tool, "--mode", "json", "--print", prompt], {
      cwd: staging,
      env: { ...process.env, ENCLAVIS_CONNECT_MODEL_ORIGIN: grant.model_origin, ENCLAVIS_CONNECT_TOKEN: grant.token, PI_CODING_AGENT_DIR: join(staging, "pi") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const finish = (action, value) => { if (!settled) { settled = true; clearTimeout(timeout); action(value); } };
    const timeout = setTimeout(() => { child.kill("SIGKILL"); finish(reject, new Error(`Pi did not finish its ${tool} artifact session within three minutes`)); }, 180_000);
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { if (output.length < 64 * 1024) output += chunk.slice(0, 64 * 1024 - output.length); }); child.stderr.on("data", (chunk) => { if (errors.length < 8 * 1024) errors += chunk.slice(0, 8 * 1024 - errors.length); });
    child.once("error", () => finish(reject, new Error(`Pi would not start its ${tool} artifact session`)));
    child.once("close", (code) => code === 0 ? finish(resolve, output) : finish(reject, new Error(`Pi ${tool} artifact session exited with code ${String(code)}: ${stableDiagnostic(errors.slice(-500))}`)));
  });
};
const piCatalogueCommand = async (tool, prompt) => {
  const grant = JSON.parse((await control("/v1/control/grants?agent=pi", "POST")).body);
  return new Promise((resolve, reject) => {
    let output = ""; let errors = ""; let settled = false;
    const child = spawn("pi", ["--extension", join(releaseRoot, "packages/connect/dist/runtime/pi-connect-extension.mjs"), "--model", `enclavis-connect/${localModelName}`, "--no-session", "--no-builtin-tools", "--tools", tool, "--mode", "json", "--print", prompt], {
      cwd: staging,
      env: { ...process.env, ENCLAVIS_CONNECT_MODEL_ORIGIN: grant.model_origin, ENCLAVIS_CONNECT_TOKEN: grant.token, PI_CODING_AGENT_DIR: join(staging, "pi") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const finish = (action, value) => { if (!settled) { settled = true; clearTimeout(timeout); action(value); } };
    const timeout = setTimeout(() => { child.kill("SIGKILL"); finish(reject, new Error(`Pi did not finish its ${tool} catalogue session within three minutes`)); }, 180_000);
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8"); child.stdout.on("data", (chunk) => { if (output.length < 64 * 1024) output += chunk.slice(0, 64 * 1024 - output.length); }); child.stderr.on("data", (chunk) => { if (errors.length < 8 * 1024) errors += chunk.slice(0, 8 * 1024 - errors.length); });
    child.once("error", () => finish(reject, new Error(`Pi would not start its ${tool} catalogue session`)));
    child.once("close", (code) => code === 0 ? finish(resolve, output) : finish(reject, new Error(`Pi ${tool} catalogue session exited with code ${String(code)}: ${stableDiagnostic(errors.slice(-500))}`)));
  });
};
const killPiDuringModelWork = async () => {
  const grant = JSON.parse((await control("/v1/control/grants?agent=pi", "POST")).body);
  return new Promise((resolve, reject) => {
    const child = spawn("pi", ["--extension", join(releaseRoot, "packages/connect/dist/runtime/pi-connect-extension.mjs"), "--model", `enclavis-connect/${localModelName}`, "--no-session", "--no-tools", "--print", "Explain the history of compilers in exhaustive detail."], {
      cwd: staging,
      env: { ...process.env, ENCLAVIS_CONNECT_MODEL_ORIGIN: grant.model_origin, ENCLAVIS_CONNECT_TOKEN: grant.token, PI_CODING_AGENT_DIR: join(staging, "pi") },
      stdio: "ignore",
    });
    const timeout = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("Pi isolation session did not finish after termination")); }, 30_000);
    child.once("error", () => { clearTimeout(timeout); reject(new Error("Pi would not start its isolation session")); });
    child.once("exit", (code, signal) => {
      clearTimeout(timeout);
      if (signal === "SIGKILL") resolve({ signal, code });
      else reject(new Error(`Pi isolation session ended before it was terminated: code=${String(code)} signal=${String(signal)}`));
    });
    setTimeout(() => { if (child.exitCode === null) child.kill("SIGKILL"); }, 750).unref();
  });
};
const openCodeHumanCommand = async () => {
  const grant = JSON.parse((await control("/v1/control/grants?agent=opencode", "POST")).body);
  const agentHome = join(staging, "opencode-human-home");
  // This helper may be called more than once in a failure-isolation journey.
  // Reusing its disposable home is safe; a second human-style OpenCode turn
  // must never turn a passed attachment into a runner crash.
  mkdirSync(agentHome, { recursive: true, mode: 0o700 });
  return new Promise((resolve, reject) => {
    let output = ""; let errors = ""; let settled = false;
    const child = spawn("opencode", ["run", "--format", "json", "--model", `enclavis-connect/${localModelName}`, "A user asks: what is 17 plus 25? Reply with only the number."], {
      cwd: staging,
      // Match the attachment canary's minimal environment. In particular,
      // unrelated desktop/plugin variables must not be able to turn a normal
      // `opencode run` into a no-op before it reads Connect's configuration.
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: agentHome, TMPDIR: tmpdir(), XDG_CONFIG_HOME: join(agentHome, ".config"), XDG_DATA_HOME: join(agentHome, ".local", "share"), OPENCODE_TEST_HOME: agentHome, OPENCODE_DISABLE_PROJECT_CONFIG: "true", ENCLAVIS_CONNECT_TOKEN: grant.token, OPENCODE_CONFIG: join(staging, "opencode.jsonc") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const finish = (action, value) => { if (!settled) { settled = true; clearTimeout(timeout); action(value); } };
    const timeout = setTimeout(() => { child.kill("SIGKILL"); finish(reject, new Error("OpenCode did not finish its human-style model session within three minutes")); }, 180_000);
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { if (output.length < 64 * 1024) output += chunk.slice(0, 64 * 1024 - output.length); });
    child.stderr.on("data", (chunk) => { if (errors.length < 8 * 1024) errors += chunk.slice(0, 8 * 1024 - errors.length); });
    child.once("error", () => finish(reject, new Error("OpenCode would not start its human-style model session")));
    child.once("close", (code) => code === 0 ? finish(resolve, { output, errors }) : finish(reject, new Error(`OpenCode human-style model session exited with code ${String(code)}: ${stableDiagnostic(errors.slice(-500))}`)));
  });
};
const hermesHumanCommand = async () => {
  const grant = JSON.parse((await control("/v1/control/grants?agent=hermes", "POST")).body);
  return new Promise((resolve, reject) => {
    let output = ""; let errors = ""; let settled = false;
    const child = spawn("hermes", ["-z", "A user asks: what is 17 plus 25? Reply with only the number.", "--provider", "enclavis-connect", "--model", localModelName, "--toolsets", "hermes-cli"], {
      cwd: staging,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "", TMPDIR: tmpdir(), HERMES_HOME: join(staging, "hermes"), ENCLAVIS_CONNECT_TOKEN: grant.token },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const finish = (action, value) => { if (!settled) { settled = true; clearTimeout(timeout); action(value); } };
    const timeout = setTimeout(() => { child.kill("SIGKILL"); finish(reject, new Error("Hermes did not finish its human-style model session within three minutes")); }, 180_000);
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { if (output.length < 64 * 1024) output += chunk.slice(0, 64 * 1024 - output.length); });
    child.stderr.on("data", (chunk) => { if (errors.length < 8 * 1024) errors += chunk.slice(0, 8 * 1024 - errors.length); });
    child.once("error", () => finish(reject, new Error("Hermes would not start its human-style model session")));
    child.once("close", (code) => code === 0 ? finish(resolve, { output, errors }) : finish(reject, new Error(`Hermes human-style model session exited with code ${String(code)}: ${stableDiagnostic(errors.slice(-500))}`)));
  });
};
const openClawHumanCommand = async () => {
  const grant = JSON.parse((await control("/v1/control/grants?agent=openclaw", "POST")).body);
  return new Promise((resolve, reject) => {
    let output = ""; let errors = ""; let settled = false;
    const child = spawn("openclaw", ["agent", "--local", "--json", "--session-key", "agent:main:enclavis-connect-human-proof", "--message", "A user asks: what is 17 plus 25? Reply with only the number.", "--model", `enclavis-connect/${localModelName}`], {
      cwd: staging,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "", TMPDIR: tmpdir(), OPENCLAW_STATE_DIR: join(staging, "openclaw"), OPENCLAW_CONFIG_PATH: join(staging, "openclaw", "openclaw.json"), ENCLAVIS_CONNECT_TOKEN: grant.token },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const finish = (action, value) => { if (!settled) { settled = true; clearTimeout(timeout); action(value); } };
    const timeout = setTimeout(() => { child.kill("SIGKILL"); finish(reject, new Error("OpenClaw did not finish its human-style model session within three minutes")); }, 180_000);
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { if (output.length < 64 * 1024) output += chunk.slice(0, 64 * 1024 - output.length); }); child.stderr.on("data", (chunk) => { if (errors.length < 8 * 1024) errors += chunk.slice(0, 8 * 1024 - errors.length); });
    child.once("error", () => finish(reject, new Error("OpenClaw would not start its human-style model session")));
    // `openclaw agent --local` can leave a short-lived helper holding its
    // inherited output descriptors after the CLI process has exited.  Waiting
    // for Node's `close` event makes an otherwise terminal agent turn hold the
    // packaged proof runner open until its outer timeout.  The CLI's `exit`
    // status is the public contract here; stdout/stderr have already been
    // captured up to that point, and the runner owns no OpenClaw child to reap.
    child.once("exit", (code) => code === 0 ? finish(resolve, { output, errors }) : finish(reject, new Error(`OpenClaw human-style model session exited with code ${String(code)}: ${stableDiagnostic(errors.slice(-500))}`)));
  });
};
const restartDaemon = async (message) => {
  liveStage = "daemon_restart";
  daemon.kill("SIGTERM");
  if (daemon.exitCode === null) await Promise.race([new Promise((resolve) => daemon.once("exit", resolve)), wait(1_000)]);
  if (daemon.exitCode === null) daemon.kill("SIGKILL");
  daemon = startDaemon();
  return eventually(async () => {
    const response = await status();
    return response.status === 200 ? JSON.parse(response.body) : undefined;
  }, message);
};
  if (releaseBinding.error !== undefined) {
    liveStage = "runtime_binding";
    throw new Error("daemon release binding failed");
  }
  liveStage = "provider_ready";
  daemon = startDaemon();
  liveStage = "daemon_startup";
  await eventually(async () => (await status()).status === 200, "packaged daemon did not start");
  liveStage = "daemon_started";
  const ticket = JSON.parse((await control("/v1/control/browser-ticket", "POST")).body);
  observer = await launchChromeObserver();
  const agentPrepareResponses = [];
  const prepareText = (value) => {
    const text = textValue(value);
    return text !== undefined && /^[A-Za-z0-9_.-]{1,96}$/.test(text) ? text : undefined;
  };
  const projectPrepareResponse = (value) => ({
    status: Number.isSafeInteger(value?.status) ? value.status : undefined,
    schema: prepareText(value?.schema),
    planStatus: prepareText(value?.planStatus),
    commandKind: prepareText(value?.commandKind),
    agentId: prepareText(value?.agentId),
    plan_observed: value?.plan_observed === true,
  });
  const rememberPrepareResponse = (value) => {
    const projected = projectPrepareResponse(value);
    latestPrepareEvidence = projected;
    if (agentPrepareResponses.length < 128) agentPrepareResponses.push(projected);
  };
  const agentPrepareRequests = new Map();
  observer.cdp.on("Network.requestWillBeSent", (event) => {
    try {
      if (typeof event.request?.url === "string" && typeof event.requestId === "string" && event.request.url.endsWith("/v1/ui/action") && agentPrepareRequests.size < 128) agentPrepareRequests.set(event.requestId, {});
    } catch {}
  });
  observer.cdp.on("Network.responseReceived", (event) => {
    try {
      const request = agentPrepareRequests.get(event.requestId);
      if (request && Number.isSafeInteger(event.response?.status)) request.status = event.response.status;
    } catch {}
  });
  observer.cdp.on("Network.loadingFinished", async (event) => {
    try {
      const request = agentPrepareRequests.get(event.requestId);
      if (!request) return;
      agentPrepareRequests.delete(event.requestId);
      const rawBody = (await observer.cdp.send("Network.getResponseBody", { requestId: event.requestId })).body;
      if (typeof rawBody !== "string" || rawBody.length > 128 * 1024) throw new Error("prepare response exceeded the observation bound");
      const body = JSON.parse(rawBody);
      rememberPrepareResponse({ status: Number.isSafeInteger(request.status) ? request.status : undefined, schema: prepareText(body.schema), planStatus: prepareText(body.status), commandKind: prepareText(body.command?.kind), agentId: prepareText(body.command?.agentId), plan_observed: true });
    } catch { rememberPrepareResponse({ plan_observed: false }); }
  });
  observer.cdp.on("Network.loadingFailed", (event) => {
    try { if (agentPrepareRequests.delete(event.requestId)) rememberPrepareResponse({ plan_observed: false }); } catch {}
  });
  liveStage = "public_ui_ready";
  await navigateAndObserve(observer, `${ticket.origin}/#ticket=${ticket.ticket}`, ["Connect a tool source"]);
  await eventually(async () => Number(await observer.cdp.evaluate("document.getElementById('tool-preset')?.options.length")) === 87, "public application did not finish initializing");
  if (exerciseModelAgents) {
    liveStage = "model_prepare";
    await observer.cdp.evaluate(`(() => {
      const set = (id, value) => { document.getElementById(id).value = value; };
      set("model-provider", ${JSON.stringify(localModelProvider)}); set("model-endpoint", ${JSON.stringify(localModelEndpoint)}); set("model-name", ${JSON.stringify(localModelName)});
      set("model-credential-kind", ${JSON.stringify(localModelKey === undefined ? "none" : "api_key")}); document.getElementById("model-credential-kind").dispatchEvent(new Event("change", { bubbles: true }));
      ${localModelKey === undefined ? "" : `set("model-key", ${JSON.stringify(localModelKey)});`}
      document.getElementById("model-review").click();
    })()`);
    await eventually(async () => await observer.cdp.evaluate("document.getElementById('model-plan')?.hidden === false") === true, "browser did not render the model review");
    liveStage = "model_apply";
    await observer.cdp.evaluate("document.getElementById('model-approve').click()");
    liveStage = "model_connection";
    await eventually(async () => {
      const message = textValue(await observer.cdp.evaluate("document.getElementById('model-message')?.textContent"));
      if (message?.includes("Connected.")) return true;
      if (message !== undefined && message.length > 0 && !message.startsWith("Saving")) throw new TerminalOutcomeError("terminal model connection outcome");
      return false;
    }, "local model did not settle through Desktop", 90_000);
  }
  liveStage = "oauth_prepare";
  await observer.cdp.evaluate(directSource !== undefined ? `(() => {
    const set = (id, value) => { document.getElementById(id).value = value; };
    set("tool-protocol", ${JSON.stringify(directSource?.protocol)}); set("tool-source", ${JSON.stringify(directSource?.source)}); set("tool-name", ${JSON.stringify(directSource?.label)});
    set("tool-credential-kind", "none"); document.getElementById("tool-credential-kind").dispatchEvent(new Event("change", { bubbles: true }));
    document.getElementById("tool-review").click();
  })()` : `(() => {
    const set = (id, value) => { document.getElementById(id).value = value; };
    set("tool-protocol", ${JSON.stringify(externalOAuth ? externalOAuthProfile.protocol : "openapi")}); set("tool-source", ${JSON.stringify(externalOAuth ? configuredExternalSource : `${origin}/openapi.json`)}); set("tool-name", ${JSON.stringify(externalOAuth ? externalOAuthProfile.provider : "Browser OAuth source")});
    set("tool-credential-kind", "oauth"); document.getElementById("tool-credential-kind").dispatchEvent(new Event("change", { bubbles: true }));
    set("tool-oauth-provider", ${JSON.stringify(externalOAuth ? externalOAuthProfile.provider : "Smoke provider")}); set("tool-oauth-authorization-endpoint", ${JSON.stringify(externalOAuth ? configuredExternalAuthorizationEndpoint : `${origin}/authorize`)}); set("tool-oauth-token-endpoint", ${JSON.stringify(externalOAuth ? configuredExternalTokenEndpoint : `${origin}/token`)}); set("tool-oauth-client-id", ${JSON.stringify(externalOAuth ? externalOAuthClientId : "browser-smoke-public-client")}); set("tool-oauth-scopes", ${JSON.stringify(externalOAuth ? (externalOAuthScopes ?? externalOAuthProfile.scopes) : "profile")}); set("tool-oauth-delivery-audience", ${JSON.stringify(externalOAuth ? externalOAuthProfile.deliveryAudience : "")});
    document.getElementById("tool-review").click();
  })()`);
  await wait(500);
  const preparedUi = JSON.parse(await observer.cdp.evaluate("JSON.stringify({ valid: document.getElementById('add-tool')?.checkValidity(), hidden: document.getElementById('tool-plan')?.hidden, message: document.getElementById('tool-message')?.textContent, source: document.getElementById('tool-source')?.value, credential: document.getElementById('tool-credential-kind')?.value })"));
  if (preparedUi.valid !== true && preparedUi.hidden !== false) throw new TerminalOutcomeError("terminal OAuth form outcome");
  await eventually(async () => {
    const state = JSON.parse(await observer.cdp.evaluate("JSON.stringify({ hidden: document.getElementById('tool-plan')?.hidden, message: document.getElementById('tool-message')?.textContent })"));
    if (state.hidden === false) return true;
    const message = textValue(state.message);
    if (message !== undefined && message !== "Preparing this change…") throw new TerminalOutcomeError("terminal OAuth review outcome");
    return false;
  }, "browser did not render the OAuth review");
  liveStage = "oauth_apply";
  await observer.cdp.evaluate("document.getElementById('tool-approve').click()");
  if (directSource !== undefined) {
    liveStage = "source_connection";
    await eventually(async () => {
      const message = textValue(await observer.cdp.evaluate("document.getElementById('tool-message')?.textContent"));
      if (message?.includes("Connected. Your agents can use these tools.")) return true;
      if (message !== undefined && message.length > 0 && !message.startsWith("Saving")) throw new TerminalOutcomeError("terminal source connection outcome");
      return false;
    }, `${directSource.label} did not settle through Desktop`, 120_000);
    evidence?.record({ leg: "protocol_inventory", source: "desktop", command: `Desktop connected ${directSource.evidenceProtocol ?? directSource.protocol} source`, stdout: { protocol: directSource.evidenceProtocol ?? directSource.protocol, label: directSource.label, source: directSource.source, expected_operation_count: directSource.expectedToolCount } });
  } else {
    liveStage = "oauth_authorization";
    await eventually(() => observer.cdp.evaluate("document.getElementById('tool-authorization')?.hidden === false"), "browser did not render the authorization handoff");
    const authorizationUrl = textValue(await observer.cdp.evaluate("document.getElementById('tool-authorization-link')?.href"));
    const expectedAuthorizationOrigin = externalOAuth ? new URL(externalOAuthProfile.authorizationEndpoint).origin : origin;
    if (authorizationUrl === undefined || !authorizationUrl.startsWith(expectedAuthorizationOrigin)) throw new Error("browser did not receive the reviewed authorization URL");
    if (externalOAuth) await openExternalAuthorization(authorizationUrl);
    else await observer.cdp.evaluate(`void window.open(${JSON.stringify(authorizationUrl)}, "enclavis-oauth-smoke")`);
    if (!externalOAuth) await eventually(() => authorizationSeen && tokenSeen, "real browser authorization did not reach callback and token exchange");
    // The provider has answered at this point; let the callback owner finish its
    // durable Keychain write and state transition before the owner resumes Apply.
    // A normal owner can press the visible completion control again while it is
    // still pending; proving that idempotent route is stronger than assuming a
    // fixed callback-to-Keychain interval on a busy machine.
    if (!externalOAuth) await wait(5_000);
    const authorizationDeadline = Date.now() + 30_000;
    let authorized = false;
    let lastAuthorizationMessage = "";
    while (Date.now() < authorizationDeadline && !authorized) {
      await observer.cdp.evaluate("document.getElementById('tool-authorization-complete').click()");
      await wait(1_000);
      lastAuthorizationMessage = textValue(await observer.cdp.evaluate("document.getElementById('tool-message')?.textContent")) ?? "";
      if (lastAuthorizationMessage.includes("Connected. Your agents can use these tools.")) { authorized = true; break; }
      if (lastAuthorizationMessage.length > 0 && lastAuthorizationMessage !== "Saving this change…" && !lastAuthorizationMessage.includes("Authorize this source")) throw new TerminalOutcomeError("terminal OAuth authorization outcome");
    }
    if (!authorized) throw new TerminalOutcomeError("terminal OAuth authorization outcome");
    if (externalOAuth) evidence?.record({ leg: "oauth_lifecycle", source: "desktop", command: "Owner completed system-browser OAuth authorization for the reviewed source", stdout: { provider: externalOAuthProfile.provider, system_browser: true, authorized: true } });
  }
  const attach = async (agentId, displayName) => {
    liveStage = agentStage(agentId, "prepare");
    await eventually(async () => await observer.cdp.evaluate("JSON.stringify([...document.querySelectorAll('#agent-list li')].map((row) => ({ id: row.querySelector('button')?.dataset.agentId, actions: [...row.querySelectorAll('button')].map((button) => button.dataset.agentAction) })))").then((value) => {
      const agents = JSON.parse(value);
      return agents.some((agent) => agent.id === agentId && agent.actions.includes("attach"));
    }), `${displayName} was not available to attach`);
    const prepareStart = agentPrepareResponses.length;
    await observer.cdp.evaluate(`document.querySelector('#agent-list button[data-agent-id=${JSON.stringify(agentId)}][data-agent-action="attach"]')?.click()`);
    await eventually(async () => {
      const state = requireJsonObject(await observer.cdp.evaluate("JSON.stringify({ planHidden: document.getElementById('agent-plan')?.hidden, message: document.getElementById('agent-message')?.textContent ?? '' })"), `${displayName} attach diagnostic`);
      if (state.planHidden === false || textValue(state.message)?.includes(`${displayName} is connected.`)) return true;
      const message = textValue(state.message);
      if (message !== undefined && message.length > 0 && !message.startsWith("Checking ") && !message.startsWith("Rechecking ") && !message.startsWith("Preparing")) throw new TerminalOutcomeError("terminal agent prepare outcome");
      return false;
    }, `browser did not reach a terminal ${displayName} attach state`, attachBudgetMs);
    liveStage = agentStage(agentId, "apply");
    await observer.cdp.evaluate("document.getElementById('agent-approve').click()");
    await eventually(async () => {
      const message = textValue(await observer.cdp.evaluate("document.getElementById('agent-message')?.textContent"));
      if (message?.includes(`${displayName} is connected.`)) return true;
      if (message !== undefined && message.length > 0 && !message.startsWith("Checking ") && !message.startsWith("Rechecking ")) throw new TerminalOutcomeError("terminal agent apply outcome");
      return false;
    }, `${displayName} did not complete its real model and tool canaries`, attachBudgetMs);
    await eventually(() => agentPrepareResponses.length > prepareStart, `${displayName} agent prepare response was not observed`, 5_000);
    const prepare = agentPrepareResponses.slice(prepareStart).at(-1);
    if (prepare?.planStatus === "rejected" || prepare?.status !== 200 || prepare?.plan_observed !== true) throw new TerminalOutcomeError("terminal agent prepare outcome");
    evidence?.record({ leg: "agent_attach", source: "desktop", command: `Desktop attached ${displayName} after bounded agent prepare`, stdout: { agent: displayName, model_canary: true, tool_canary: true, terminal: "ready", plan_observed: prepare?.plan_observed === true } });
  };
  // No tool has run yet. Restart with the grant already expired: the next
  // invocation must refresh the durable grant rather than rely on an in-memory
  // authorization response.
  const afterRestart = await restartDaemon("OAuth source did not survive the packaged daemon restart");
  const expectedToolCount = directSource?.expectedToolCount ?? 2;
  const restartedToolCount = afterRestart.product?.catalogue?.toolCount;
  if (afterRestart.product?.connections?.toolSources?.length !== 1 || (externalOAuth ? !(Number.isSafeInteger(restartedToolCount) && restartedToolCount > 0) : restartedToolCount !== expectedToolCount)) throw new Error(`${directSource?.label ?? (externalOAuth ? externalOAuthProfile.provider : "OAuth source")} was not available after restart`);
  if (externalOAuth) {
    const database = new DatabaseSync(join(data, "connect.sqlite"), { readOnly: true });
    try {
      const row = database.prepare("SELECT COUNT(*) AS count FROM oauth_operations WHERE operation_kind = 'refresh' AND lifecycle_state = 'succeeded'").get();
      const refreshOperations = Number.isSafeInteger(row?.count) ? row.count : 0;
      evidence?.record({ leg: "oauth_lifecycle", source: "upstream", command: "Connect reused the durable external OAuth grant after packaged daemon restart; refresh is observational", stdout: { provider: externalOAuthProfile.provider, refresh_operations: refreshOperations, refresh: refreshOperations > 0 ? "observed" : "not_due_within_window" } });
    } finally { database.close(); }
  }
  const restartedTicket = JSON.parse((await control("/v1/control/browser-ticket", "POST")).body);
  liveStage = "public_ui_ready";
  await navigateAndObserve(observer, `${restartedTicket.origin}/#ticket=${restartedTicket.ticket}`, ["Connect a tool source"]);
  await eventually(async () => Number(await observer.cdp.evaluate("document.getElementById('tool-preset')?.options.length")) === 87, "restarted public application did not finish initializing");
  if (exerciseCodex) await attach("codex", "Codex");
  if (exerciseClaude) await attach("claude-code", "Claude Code");
  if (exerciseOpenCode) {
    const before = protectedSourceCalls;
    await attach("opencode", "OpenCode");
    if (directSource === undefined && protectedSourceCalls <= before) throw new Error("OpenCode did not invoke the OAuth-protected OpenAPI operation with the durable grant");
    if (exerciseOpenCodeHuman) {
      await initializeOpenCodeProject();
      liveStage = "opencode_human";
      const humanSession = await openCodeHumanCommand();
      const transcript = humanSession.output;
      const answers = opencodeTextParts(transcript);
      if (!answers.some((answer) => answer.trim() === "42")) throw new Error(`OpenCode did not return the correct human-style model answer through Connect: ${stableDiagnostic(JSON.stringify(answers))}; transcript=${stableDiagnostic(transcript.slice(0, 4_096))}; stderr=${stableDiagnostic(humanSession.errors.slice(0, 4_096))}; daemon=${daemonDiagnostic(4_096)}`);
    }
  }
  if (exercisePi) {
    const before = protectedSourceCalls;
    await attach("pi", "Pi");
    if (directSource === undefined && protectedSourceCalls <= before) throw new Error("Pi did not invoke the OAuth-protected OpenAPI operation with the durable grant");
  }
  if (exerciseHermes) {
    await attach("hermes", "Hermes");
    liveStage = "hermes_human";
    const humanSession = await hermesHumanCommand();
    if (humanSession.output.trim() !== "42") throw new Error(`Hermes did not return the correct human-style model answer through Connect: ${stableDiagnostic(JSON.stringify(humanSession.output))}; stderr=${stableDiagnostic(humanSession.errors.slice(0, 4_096))}; daemon=${daemonDiagnostic(4_096)}`);
  }
  if (exerciseOpenClaw) {
    await attach("openclaw", "OpenClaw");
    liveStage = "openclaw_human";
    const humanSession = await openClawHumanCommand();
    if (!/\b42\b/.test(humanSession.output)) throw new Error(`OpenClaw did not return the correct human-style model answer through Connect: ${stableDiagnostic(JSON.stringify(humanSession.output))}; stderr=${stableDiagnostic(humanSession.errors.slice(0, 4_096))}; daemon=${daemonDiagnostic(4_096)}`);
  }
  if (exerciseGrok) await attach("grok-build", "Grok Build");
  if (exerciseKimi) await attach("kimi-code", "Kimi Code");
  if (exerciseKilo) await attach("kilo-code", "Kilo Code");
  if (exerciseDroid) await attach("droid", "Droid");
  if (exerciseCursor) await attach("cursor-cli", "Cursor CLI");
  let c3FailureIsolation;
  if (exerciseC3FailureIsolation) {
    const killed = await killPiDuringModelWork();
    const isolated = JSON.parse((await status()).body);
    const otherFive = ["codex", "claude-code", "opencode", "hermes", "openclaw"];
    if (isolated.product?.daemon?.status !== "healthy" || !otherFive.every((agentId) => isolated.product?.agentAccess?.agents?.some((agent) => agent.agentId === agentId && agent.attached === true && agent.toolsAttached === true))) throw new Error("terminating Pi made another attached agent or connectd unhealthy");
    liveStage = "opencode_human";
    const openCode = await openCodeHumanCommand();
    liveStage = "hermes_human";
    const hermes = await hermesHumanCommand();
    liveStage = "openclaw_human";
    const openClaw = await openClawHumanCommand();
    const openCodeAnswers = opencodeTextParts(openCode.output);
    if (!openCodeAnswers.some((answer) => answer.trim() === "42") || hermes.output.trim() !== "42" || !/\b42\b/.test(openClaw.output)) throw new Error("an agent other than Pi could not use Connect after Pi was terminated");
    c3FailureIsolation = { killed_agent: "Pi", termination: killed, connectd_healthy: true, other_attached_agents_healthy: otherFive, post_termination_model_exchanges: ["OpenCode", "Hermes", "OpenClaw"] };
    evidence?.record({ leg: "c3_failure_isolation", source: "agent", command: "terminate Pi during direct model work; verify connectd and other attached agents", stdout: c3FailureIsolation });
  }
  let c3RepairRollback;
  if (exerciseC3RepairRollback) {
    // This is a real owner-side change to Pi's structured configuration, not a
    // database edit or a fabricated snapshot. The unrelated field must survive
    // both rollback and the eventual normal detach.
    const piConfigPath = join(staging, "pi", "models.json");
    const attachedBytes = readFileSync(piConfigPath, "utf8");
    let owned;
    try { owned = JSON.parse(attachedBytes); } catch { throw new Error("Pi's attached configuration was not valid JSON"); }
    owned = objectValue(owned);
    if (owned === undefined) throw new Error("Pi's attached configuration was not an object");
    const ownerDrift = `c3-live-owner-drift-${randomBytes(12).toString("hex")}`;
    const driftedBytes = `${JSON.stringify({ ...owned, c3LiveOwnerDrift: ownerDrift }, null, 2)}\n`;
    writeFileSync(piConfigPath, driftedBytes, { mode: 0o600 });

    const repairPi = async (expectation) => {
      liveStage = agentStage("pi", "prepare");
      await eventually(async () => await observer.cdp.evaluate("document.querySelector('#agent-list button[data-agent-id=pi][data-agent-action=repair]') !== null") === true, "Desktop did not offer Pi repair");
      await observer.cdp.evaluate("document.querySelector('#agent-list button[data-agent-id=pi][data-agent-action=repair]')?.click()");
      await eventually(async () => await observer.cdp.evaluate("document.getElementById('agent-plan')?.hidden === false") === true, "Desktop did not show the Pi repair review");
      if (expectation === "fail") await stopProvider();
      liveStage = agentStage("pi", "apply");
      await observer.cdp.evaluate("document.getElementById('agent-approve').click()");
      if (expectation === "fail") {
        await eventually(async () => {
          const message = textValue(await observer.cdp.evaluate("document.getElementById('agent-message')?.textContent"));
          if (message?.includes("passed the model check but did not complete the tool check")) return true;
          if (message !== undefined && message.length > 0 && !message.startsWith("Rechecking")) throw new TerminalOutcomeError("terminal Pi repair outcome");
          return false;
        }, "Pi's unavailable-tool repair did not roll back", 420_000);
        if (readFileSync(piConfigPath, "utf8") !== driftedBytes) throw new Error("failed Pi repair did not restore the exact drifted owner configuration");
        const snapshot = JSON.parse((await status()).body);
        const pi = snapshot.product?.agentAccess?.agents?.find((agent) => agent.agentId === "pi");
        if (pi?.attached !== true || pi?.toolsAttached !== true) throw new Error("failed Pi repair did not reinstate the prior attached generation");
        return;
      }
      await eventually(async () => {
        const message = textValue(await observer.cdp.evaluate("document.getElementById('agent-message')?.textContent"));
        if (message?.includes("Pi is connected.")) return true;
        if (message !== undefined && message.length > 0 && !message.startsWith("Rechecking")) throw new TerminalOutcomeError("terminal Pi repair outcome");
        return false;
      }, "Pi's owner-approved repair did not complete", 420_000);
    };

    await repairPi("fail");
    await resumeProvider();
    // The intentional outage may have left the persisted source honestly
    // unavailable. A normal Connect restart is the owner-visible recovery
    // boundary: it reopens the durable source without pretending an in-memory
    // stale catalogue is healthy. Reopen the one-time Desktop ticket too.
    await restartDaemon("Pi repair source did not revalidate after recovery");
    const recoveredTicket = JSON.parse((await control("/v1/control/browser-ticket", "POST")).body);
    liveStage = "public_ui_ready";
    await navigateAndObserve(observer, `${recoveredTicket.origin}/#ticket=${recoveredTicket.ticket}`, ["Connect a tool source"]);
    await eventually(async () => Number(await observer.cdp.evaluate("document.getElementById('tool-preset')?.options.length")) === 87, "Desktop did not reopen after Pi repair source recovery");
    await repairPi("pass");
    await eventually(async () => await observer.cdp.evaluate("document.querySelector('#agent-list button[data-agent-id=pi][data-agent-action=detach]') !== null") === true, "Desktop did not offer Pi disconnect after repair");
    await observer.cdp.evaluate("document.querySelector('#agent-list button[data-agent-id=pi][data-agent-action=detach]')?.click()");
    await eventually(async () => await observer.cdp.evaluate("document.getElementById('agent-plan')?.hidden === false") === true, "Desktop did not show the Pi disconnect review");
    await observer.cdp.evaluate("document.getElementById('agent-approve').click()");
    await eventually(async () => await observer.cdp.evaluate("document.getElementById('agent-message')?.textContent?.includes('Pi is disconnected.')") === true, "Desktop did not complete the repaired Pi disconnect");
    const detached = JSON.parse(readFileSync(piConfigPath, "utf8"));
    if (detached?.c3LiveOwnerDrift !== ownerDrift || detached?.providers?.["enclavis-connect"] !== undefined) throw new Error(`Pi detach did not preserve the owner drift while removing only Connect's provider: owner_drift=${String(detached?.c3LiveOwnerDrift === ownerDrift)} connect_provider_present=${String(detached?.providers?.["enclavis-connect"] !== undefined)}`);
    c3RepairRollback = { agent: "Pi", real_owner_drift: true, failed_canary: "tool_source_unavailable", model_canary: "passed", exact_rollback: true, owner_approved_repair: true, detached: true };
    evidence?.record({ leg: "c3_repair_rollback", source: "desktop", command: "Pi owner drift -> Desktop reviewed repair -> unavailable tool canary rollback -> reviewed repair -> detach", stdout: c3RepairRollback });
  }
  if (exercisePiCatalogue) {
    if (directSource === undefined) throw new Error("C2_LIVE_PI_CATALOGUE=1 requires a direct protocol source");
    const target = catalogueTargetFor(directSource.label, directSource.agentOperationKey);
    const sessions = [
      ["enclavis_connect_search", `Use enclavis_connect_search now to search connected tools for ${JSON.stringify(directSource.label)}. Do not use another tool. After it returns, reply only with ok.`],
      ["enclavis_connect_describe", `Use enclavis_connect_describe now with exactly ${JSON.stringify(target)}. Do not use another tool. After it returns, reply only with ok.`],
      ["enclavis_connect_invoke", `Use enclavis_connect_invoke now with exactly ${JSON.stringify({ ...target, input: directToolInput })}. Do not use another tool. After it returns, reply only with ok.`],
    ];
    for (const [tool, prompt] of sessions) {
      const transcript = await piCatalogueCommand(tool, prompt);
      if (!transcript.includes(tool)) throw new Error(`Pi did not visibly call ${tool} during the catalogue journey`);
      if (tool === "enclavis_connect_invoke" && !transcript.includes("\\\"status\\\":\\\"completed\\\"")) throw new Error(`Pi reached Connect but the public source did not complete the requested harmless operation: ${stableDiagnostic(transcript.slice(-4_096))}`);
      evidence?.record({ leg: "agent_protocols", source: "agent", command: `Pi ${tool} against ${directSource.evidenceProtocol ?? directSource.protocol}`, stdout: { protocol: directSource.evidenceProtocol ?? directSource.protocol, tool, tool_called: transcript.includes(tool), status_completed: tool === "enclavis_connect_invoke" ? transcript.includes("\\\"status\\\":\\\"completed\\\"") : false } });
    }
  }
  if (exercisePiConductor) {
    if (directSource === undefined) throw new Error("C3_LIVE_PI_CODE_MODE=1 requires a direct protocol source");
    const target = catalogueTargetFor(directSource.label, directSource.agentOperationKey);
    const code = `
      const found = await catalogue.search({ resourceKind: "tool" });
      const chosen = found.items.find((item) => item.address.operationKey === ${JSON.stringify(target.address.operationKey)});
      if (!chosen) throw new Error("the public source operation disappeared from search");
      const described = await catalogue.describe({ address: chosen.address, catalogueRevision: found.authorityRevision });
      const first = await catalogue.invoke({ address: described.address, catalogueRevision: found.authorityRevision, input: ${JSON.stringify(directToolInput)} });
      const second = await catalogue.invoke({ address: described.address, catalogueRevision: found.authorityRevision, input: ${JSON.stringify(directToolInput)} });
      const third = await catalogue.invoke({ address: described.address, catalogueRevision: found.authorityRevision, input: ${JSON.stringify(directToolInput)} });
      return { search: found.status, description: described.status, reads: [first.status, second.status, third.status] };
    `;
    const transcript = await piCatalogueCommand("enclavis_conductor_run", `Use enclavis_conductor_run now with exactly this JavaScript code: ${JSON.stringify(code)}. Do not use another tool. After it returns, reply only with ok.`);
    if (!transcript.includes("enclavis_conductor_run") || !transcript.includes("\\\"status\\\":\\\"completed\\\"")) throw new Error(`Pi did not complete the bounded Conductor program: ${stableDiagnostic(transcript.slice(-8_192))}; daemon=${daemonDiagnostic(4_096)}`);
    evidence?.record({ leg: "conductor", source: "agent", command: "Pi bounded Conductor composed three Google Discovery Directory reads", stdout: { protocol: directSource.evidenceProtocol ?? directSource.protocol, tool: "enclavis_conductor_run", tool_called: true, status_completed: true } });
  }
  if (exercisePiApproval) {
    const target = catalogueTargetFor(directSource?.label ?? "Desktop approval fixture", "write");
    const beforeWrite = approvedWriteCalls;
    const transcript = await piCatalogueCommand("enclavis_connect_invoke", `Use enclavis_connect_invoke now with exactly ${JSON.stringify({ ...target, input: { body: { message: "approval-visible-write" } } })}. Do not use another tool. After it returns, reply only with ok.`);
    if (!transcript.includes("enclavis_connect_invoke") || !transcript.includes("InvocationContinuationV1")) throw new Error(`Pi did not visibly pause the protected write for Desktop approval: ${stableDiagnostic(transcript.slice(-8_192))}; daemon=${daemonDiagnostic(4_096)}`);
    if (approvedWriteCalls !== beforeWrite) throw new Error("the protected write reached its source before the Desktop owner approved it");
    await eventually(async () => await observer.cdp.evaluate("document.getElementById('approval-list')?.textContent?.includes('Allow write from Desktop approval fixture?')") === true, "Desktop did not render Pi's pending write approval");
    await observer.cdp.evaluate("document.querySelector('#approval-list button.primary')?.click()");
    await eventually(async () => approvedWriteCalls === beforeWrite + 1, "Desktop approval did not resume the exact Pi write");
    await eventually(async () => await observer.cdp.evaluate("document.getElementById('approval-message')?.textContent?.includes('The approved request completed.')") === true, "Desktop did not report the resumed invocation as completed");
    await wait(500);
    if (approvedWriteCalls !== beforeWrite + 1) throw new Error("Desktop approval repeated the external write");
    const pending = JSON.parse((await status()).body).pendingApprovals;
    if (!Array.isArray(pending) || pending.length !== 0) throw new Error("the approved Pi write remained pending after Desktop resume");
    evidence?.record({ leg: "approval_resume", source: "agent", command: "Pi write -> Desktop approval -> same durable invocation resume", stdout: { tool: "enclavis_connect_invoke", tool_called: true, status_completed: true, external_write_count_before: beforeWrite, external_write_count_after: approvedWriteCalls } });
  }
  if (exercisePiArtifacts) {
    // This is deliberately a new Pi process for every lifecycle transition.
    // A record in SQLite or bytes at the HTTP route are only accepted after a
    // real Pi session has had to select the shipped extension tool that causes
    // the transition.  The proof never trusts Pi's prose for the result.
    const label = `Pi artifact smoke ${randomBytes(12).toString("hex")}`;
    const first = randomBytes(1024);
    const second = randomBytes(1024);
    const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
    const assertPiArtifactTool = (transcript, tool) => {
      if (!transcript.includes(tool)) throw new Error(`Pi did not visibly call ${tool} during the binary artifact journey`);
    };
    const createTranscript = await piArtifactCommand("enclavis_connect_artifact_create", `Use exactly one tool now: enclavis_connect_artifact_create with contentBase64 ${JSON.stringify(first.toString("base64"))}, mediaType application/octet-stream, and label ${JSON.stringify(label)}. Do not use another tool. After it succeeds, reply only with its artifact ID.`);
    assertPiArtifactTool(createTranscript, "enclavis_connect_artifact_create");
    const created = await eventually(() => {
      const rows = rowsForLabel(label);
      return rows.length === 1 && rows[0].version === 1 && rows[0].lifecycle_state === "available" && rows[0].sha256 === digest(first) ? rows[0] : undefined;
    }, "Pi did not create a durable artifact");
    evidence?.record({ leg: "artifact_lifecycle", source: "agent", command: "Pi created an immutable binary artifact through Connect", stdout: { agent: "Pi", action: "create", sha256: created.sha256, version: created.version } });
    const updateTranscript = await piArtifactCommand("enclavis_connect_artifact_update", `Use exactly one tool now: enclavis_connect_artifact_update with artifactId ${JSON.stringify(created.artifact_id)}, contentBase64 ${JSON.stringify(second.toString("base64"))}, mediaType application/octet-stream, and label ${JSON.stringify(label)}. Do not use another tool. After it succeeds, reply only with its artifact ID.`);
    assertPiArtifactTool(updateTranscript, "enclavis_connect_artifact_update");
    const versions = await eventually(() => {
      const rows = rowsForLabel(label);
      return rows.length === 2 && rows[0].artifact_id === created.artifact_id && rows[0].version === 1 && rows[0].sha256 === digest(first) && rows[1].version === 2 && rows[1].sha256 === digest(second) && rows[1].prior_artifact_id === created.artifact_id && rows[0].lineage_id === rows[1].lineage_id ? rows : undefined;
    }, "Pi did not create the next immutable artifact version");
    const current = versions[1];
    evidence?.record({ leg: "artifact_lifecycle", source: "agent", command: "Pi created the next immutable binary artifact version through Connect", stdout: { agent: "Pi", action: "update", sha256: current.sha256, version: current.version } });
    await restartDaemon("Pi artifacts did not survive the packaged daemon restart");
    // The old localhost page belonged to the pre-restart endpoint.  A human
    // reopening Connect receives a fresh one-time ticket, so make the proof do
    // the same before it goes on to exercise the visible disconnect.
    const artifactRestartTicket = JSON.parse((await control("/v1/control/browser-ticket", "POST")).body);
    liveStage = "public_ui_ready";
    await navigateAndObserve(observer, `${artifactRestartTicket.origin}/#ticket=${artifactRestartTicket.ticket}`, ["Connect a tool source"]);
    await eventually(async () => Number(await observer.cdp.evaluate("document.getElementById('tool-preset')?.options.length")) === 87, "restarted public application did not finish initializing after Pi artifact replay");
    const showTranscript = await piArtifactCommand("enclavis_connect_artifact_show", `Use exactly one tool now: enclavis_connect_artifact_show with artifactId ${JSON.stringify(current.artifact_id)}. Do not use another tool. After it succeeds, reply only with the artifact ID.`);
    assertPiArtifactTool(showTranscript, "enclavis_connect_artifact_show");
    if (!showTranscript.includes(current.artifact_id) || !showTranscript.includes(current.sha256)) throw new Error("Pi did not receive the restarted binary artifact identity and digest");
    evidence?.record({ leg: "artifact_lifecycle", source: "agent", command: "Pi replayed the exact immutable artifact bytes after a packaged daemon restart", stdout: { agent: "Pi", action: "show", sha256: current.sha256, daemon_restarted: true } });
    const deleteTranscript = await piArtifactCommand("enclavis_connect_artifact_delete", `Use exactly one tool now: enclavis_connect_artifact_delete with artifactId ${JSON.stringify(current.artifact_id)}. Do not use another tool. After it succeeds, reply only with the word deleted.`);
    assertPiArtifactTool(deleteTranscript, "enclavis_connect_artifact_delete");
    const rows = rowsForLabel(label);
    if (rows.length !== 3 || rows[0]?.sha256 !== digest(first) || rows[1]?.sha256 !== digest(second) || rows[2]?.lifecycle_state !== "tombstoned" || rows[2]?.prior_artifact_id !== current.artifact_id || rows[2]?.sha256 !== null || rows[2]?.size !== null) throw new Error("Pi artifact tombstone did not append the exact content-free terminal version");
    evidence?.record({ leg: "artifact_lifecycle", source: "agent", command: "Pi tombstoned the immutable artifact through Connect", stdout: { agent: "Pi", action: "delete", lifecycle_state: rows[2].lifecycle_state, tombstone_version: rows[2].version } });
  }
  if (exerciseMcpApp) {
    liveStage = "mcp_app_prepare";
    // Create the data, document and bundle through Pi's ordinary MCP tools;
    // this is not a direct artifact-store test seam.
    const label = `Pi MCP App ${randomBytes(12).toString("hex")}`;
    const entryLabel = `${label} entry`;
    const digest = (value) => createHash("sha256").update(value).digest("hex");
    const html = `<!doctype html><button id="load">Load app</button><output id="result"></output><script>const proof="EnclavisMcpAppProofV1";addEventListener("message",async event=>{const value=event.data;if(value?.schema!==proof||value?.operation!=="exercise")return;const network=await fetch("https://example.com",{signal:AbortSignal.timeout(1000)}).then(()=>"allowed",()=>"blocked");let storage;try{localStorage.setItem("x","y");storage="allowed"}catch{storage="blocked"}document.getElementById("result").textContent="app interaction completed";parent.postMessage({schema:proof,event:"sandbox",network,storage},"*");parent.postMessage({schema:proof,event:"completed",message:"app interaction completed"},"*")});parent.postMessage({schema:proof,event:"ready"},"*");</script>`;
    await piArtifactCommand("enclavis_connect_artifact_create", `Use exactly one tool now: enclavis_connect_artifact_create with contentBase64 ${JSON.stringify(Buffer.from(html).toString("base64"))}, mediaType text/html, and label ${JSON.stringify(entryLabel)}. Do not use another tool. After it succeeds, reply only with the artifact ID.`);
    const entryArtifact = await eventually(() => {
      const rows = rowsForLabel(entryLabel);
      const artifactId = textValue(rows[0]?.artifact_id);
      return rows.length === 1 && rows[0].lifecycle_state === "available" && rows[0].media_type === "text/html" && rows[0].sha256 === digest(html) && artifactId !== undefined ? rows[0] : undefined;
    }, "Pi did not create the MCP App document");
    const bundleArtifact = entryArtifact;
    await observer.cdp.evaluate(`(() => { window.__enclavisMcpAppProof = {}; window.addEventListener("message", event => { const value = event.data; const eventName = Object.prototype.toString.call(value?.event) === "[object String]" ? value.event : ""; if (value?.schema === "EnclavisMcpAppProofV1" && eventName) window.__enclavisMcpAppProof[eventName] = value; }); document.getElementById("mcp-app-artifact-id").value = ${JSON.stringify(bundleArtifact.artifact_id)}; document.getElementById("open-mcp-app").requestSubmit(); })()`);
    await eventually(async () => {
      const state = requireJsonObject(await observer.cdp.evaluate("JSON.stringify({ src: document.querySelector('.mcp-app-frame')?.src, message: document.getElementById('mcp-app-message')?.textContent })"), "MCP App open state");
      const message = textValue(state.message);
      const source = textValue(state.src);
      if (message?.startsWith("Connect could not open")) throw new TerminalOutcomeError("terminal MCP App outcome");
      return source !== undefined && message?.startsWith("Opened immutable artifact") ? source : undefined;
    }, "Desktop did not open the MCP App");
    await eventually(() => observer.cdp.evaluate("window.__enclavisMcpAppProof?.ready?.event === 'ready'"), "MCP App did not start inside Desktop's sandbox");
    await observer.cdp.evaluate("document.querySelector('.mcp-app-frame')?.contentWindow?.postMessage({schema:'EnclavisMcpAppProofV1',operation:'exercise'}, '*')");
    const proof = await eventually(async () => {
      const value = requireJsonObject(await observer.cdp.evaluate("JSON.stringify(window.__enclavisMcpAppProof)"), "MCP App sandbox proof");
      return value?.sandbox?.network === "blocked" && value?.sandbox?.storage === "blocked" && value?.completed?.message === "app interaction completed" ? value : undefined;
    }, "MCP App did not complete its intended sandbox interaction");
    evidence?.record({ leg: "mcp_app", source: "desktop", command: "Pi created immutable MCP App document; packaged Desktop rendered its sandbox interaction", stdout: { entry_artifact_id: entryArtifact.artifact_id, interaction: proof.completed.message, ambient_network: proof.sandbox.network, ambient_storage: proof.sandbox.storage } });
  }
  let externalRefreshOperations = 0;
  if (externalOAuth) {
    liveStage = "oauth_graph_witness";
    const database = new DatabaseSync(join(data, "connect.sqlite"), { readOnly: true });
    try {
      const row = database.prepare("SELECT COUNT(*) AS count FROM oauth_operations WHERE operation_kind = 'refresh' AND lifecycle_state = 'succeeded'").get();
      externalRefreshOperations = Number.isSafeInteger(row?.count) ? row.count : 0;
      const candidates = database.prepare("SELECT tool_catalogue.connection_id, tool_catalogue.connection_generation, operation_key, delivery_recipe FROM tool_catalogue JOIN tool_connections ON tool_connections.connection_id = tool_catalogue.connection_id AND tool_connections.generation = tool_catalogue.connection_generation WHERE tool_connections.label = ? AND tool_connections.source = ? AND tool_connections.lifecycle_state = 'connected'").all(externalOAuthProfile.provider, configuredExternalSource);
      if (externalOAuthProfile.profile !== "microsoft-graph-v1") {
        evidence?.record({ leg: "oauth_external_witness", source: "upstream", command: "Attached agent used the configured external OAuth source", stdout: { provider: externalOAuthProfile.provider, configured_source: configuredExternalSource, invocation: "observed" } });
      } else {
        const graphGetMe = candidates.map((candidate) => { try { return { connectionId: textValue(candidate.connection_id), connectionGeneration: numberValue(candidate.connection_generation), operationKey: textValue(candidate.operation_key), recipe: JSON.parse(candidate.delivery_recipe) }; } catch { return undefined; } }).find((candidate) => candidate?.recipe?.method === "GET" && candidate.recipe.path === "/me" && candidate.recipe.server === "https://graph.microsoft.com");
        const invocation = graphGetMe?.operationKey === undefined || graphGetMe.connectionId === undefined || graphGetMe.connectionGeneration === undefined ? undefined : database.prepare("SELECT lifecycle_state FROM invocations WHERE json_extract(resource_address, '$.connectionId') = ? AND CAST(json_extract(resource_address, '$.connectionGeneration') AS INTEGER) = ? AND json_extract(resource_address, '$.operationKey') = ? AND lifecycle_state = 'succeeded' ORDER BY updated_at DESC LIMIT 1").get(graphGetMe.connectionId, graphGetMe.connectionGeneration, graphGetMe.operationKey);
        if (graphGetMe === undefined || invocation?.lifecycle_state !== "succeeded") throw new Error("external Microsoft Graph did not produce a completed harmless GET /me invocation witness");
        evidence?.record({ leg: "oauth_graph_witness", source: "upstream", command: "Attached agent invoked Microsoft Graph GET /me through the durable catalogue", stdout: { provider: externalOAuthProfile.provider, method: graphGetMe.recipe.method, path: graphGetMe.recipe.path, endpoint: graphGetMe.recipe.server, connection_generation: graphGetMe.connectionGeneration, invocation: "succeeded" } });
      }
    } finally { database.close(); }
  } else if (directSource === undefined && exerciseAgents && !refreshSeen) throw new Error("the expired OAuth grant was used without a durable refresh after restart");
  const oauthSourceLabel = directSource?.label ?? (externalOAuth ? externalOAuthProfile.provider : "Browser OAuth source");
  const oauthSourceButton = `#connection-list button[data-connection-name=${JSON.stringify(oauthSourceLabel)}]`;
  liveStage = "oauth_disconnect_prepare";
  await eventually(async () => await observer.cdp.evaluate(`document.querySelector(${JSON.stringify(oauthSourceButton)}) !== null`) === true, "Desktop did not render the persisted OAuth source for disconnect");
  await observer.cdp.evaluate(`document.querySelector(${JSON.stringify(oauthSourceButton)})?.click()`);
  await eventually(async () => {
    const state = requireJsonObject(await observer.cdp.evaluate("JSON.stringify({ hidden: document.getElementById('connection-plan')?.hidden, message: document.getElementById('connection-message')?.textContent })"), "OAuth-source disconnect review");
    if (state.hidden === false) return true;
    const message = textValue(state.message);
    if (message !== undefined && message.length > 0 && message !== "Preparing this change…") throw new TerminalOutcomeError("terminal OAuth disconnect review outcome");
    return false;
  }, "Desktop did not render the OAuth-source disconnect review");
  liveStage = "oauth_disconnect_apply";
  await observer.cdp.evaluate("document.getElementById('connection-approve').click()");
  liveStage = "oauth_disconnect";
  await eventually(async () => await observer.cdp.evaluate("document.getElementById('connection-message')?.textContent?.includes('is ended.')") === true, "Desktop did not complete the OAuth-source disconnect");
  await eventually(async () => {
    const response = await status();
    if (response.status !== 200) return undefined;
    const snapshot = JSON.parse(response.body);
    return snapshot.product?.connections?.toolSources?.length === 0 && snapshot.product?.catalogue?.toolCount === 0 ? snapshot : undefined;
  }, "OAuth source remained available after the visible disconnect");
  if (externalOAuth) evidence?.record({ leg: "oauth_lifecycle", source: "desktop", command: "Owner visibly disconnected the authorized OAuth source", stdout: { provider: externalOAuthProfile.provider, disconnected: true, agents_reauthorized: false } });
  const result = { schema: directSource?.schema ?? "OAuthBrowserLifecycleSmokeV1", status: "pass", browser: "Chrome CDP" };
  if (externalOAuth) {
    result.system_browser = true;
    result.provider_profile = externalOAuthProfile.profile;
    result.provider = externalOAuthProfile.provider;
    result.authorization_origin = new URL(externalOAuthProfile.authorizationEndpoint).origin;
    result.token_origin = new URL(externalOAuthProfile.tokenEndpoint).origin;
    result.authorized = true;
    result.daemon_restarted_before_refresh = true;
    result.refreshed = externalRefreshOperations > 0 ? "observed" : "not_due_within_window";
    result.disconnected = true;
    result.agents_reauthorized = false;
  } else if (directSource === undefined) {
    result.authorization = "real-browser-redirect";
    result.token_exchange = "passed";
    result.oauth_grant = "durably-stored";
    result.restart = "before-refresh";
    result.refresh = exerciseAgents ? "passed-after-restart" : "not-exercised-without-agent";
    result.disconnect = "visible-desktop-lifecycle";
    result.long_keychain_material = "passed";
  } else {
    result.source = directSource.label;
    result.operation_count = expectedToolCount;
    result.restart = "source-remained-connected";
    result.disconnect = "visible-desktop-lifecycle";
  }
  if (exerciseAgents) {
    const attachedAgents = [];
    if (exerciseCodex) attachedAgents.push("Codex");
    if (exerciseClaude) attachedAgents.push("Claude Code");
    if (exerciseOpenCode) attachedAgents.push("OpenCode");
    if (exercisePi) attachedAgents.push("Pi");
    if (exerciseHermes) attachedAgents.push("Hermes");
    if (exerciseOpenClaw) attachedAgents.push("OpenClaw");
    if (exerciseGrok) attachedAgents.push("Grok Build");
    if (exerciseKimi) attachedAgents.push("Kimi Code");
    if (exerciseKilo) attachedAgents.push("Kilo Code");
    if (exerciseDroid) attachedAgents.push("Droid");
    if (exerciseCursor) attachedAgents.push("Cursor CLI");
    if (exerciseModelAgents) result.local_model = localModelName;
    result.attached_agents = attachedAgents;
    if (directSource === undefined) result.oauth_tool_invocation = "passed";
    else result.agent_tool_invocation = "passed";
    if (exerciseOpenCodeHuman) result.opencode_human_model_reply = "17+25=42";
    if (exerciseHermes) result.hermes_foundation_model_reply = "17+25=42";
    if (exerciseOpenClaw) result.openclaw_foundation_model_reply = "17+25=42";
  }
  if (exercisePiConductor) result.pi_conductor = "searched-described-and-composed-three-real-reads";
  if (exercisePiApproval) result.pi_approval = "agent-write-paused-desktop-approved-resumed-once";
  if (exercisePiArtifacts) result.pi_artifact_lifecycle = "binary-created-updated-restarted-shown-tombstoned";
  if (exerciseMcpApp) result.mcp_app = "Pi-created immutable document completed an interaction in Desktop sandbox";
  if (c3RepairRollback !== undefined) result.c3_repair_rollback = c3RepairRollback;
  if (c3FailureIsolation !== undefined) result.c3_failure_isolation = c3FailureIsolation;
  const evidenceResult = finalizeEvidence({ runnerStatus: "pass", summary: result });
  const output = { ...result };
  if (evidenceResult !== undefined) output.partial_raw_evidence = evidenceResult;
  return output;
} catch {
  const diagnostics = observer === undefined ? undefined : {
    browser_exit_code: Number.isSafeInteger(observer.child.exitCode) ? observer.child.exitCode : null,
    browser_signal: typeof observer.child.signalCode === "string" ? observer.child.signalCode : null,
    detached_target_count: Array.isArray(observer.targetDetachments) ? observer.targetDetachments.length : 0,
    status_request_count: Array.isArray(observer.requestTrace) ? observer.requestTrace.length : 0,
  };
  const failure = { live_stage: liveStage, reason: "SMOKE_BOUNDARY_FAILURE", daemon_binding_verified: releaseBinding.error === undefined, ...(latestPrepareEvidence === undefined ? {} : { prepare: latestPrepareEvidence }), diagnostics };
  if (!evidenceFinalized) {
    try { evidence?.record({ leg: "runner_failure", source: "system", command: "record bounded runner failure", stdout: failure }); } catch {}
    try { finalizeEvidence({ runnerStatus: "fail", summary: failure }); } catch {}
  }
  return { schema: "OAuthBrowserLifecycleSmokeV1", status: "failed", live_stage: liveStage, reason: "SMOKE_BOUNDARY_FAILURE" };
} finally {
  try {
    if (evidence !== undefined && !evidenceFinalized) {
      evidence.finish({ runnerStatus: "fail", summary: { live_stage: liveStage, reason: "SMOKE_BOUNDARY_FAILURE" } });
      evidenceFinalized = true;
    }
  } catch {}
  try { await observer?.close().catch(() => undefined); } catch {}
  try {
    daemon?.kill("SIGTERM");
    if (daemon?.exitCode === null) await Promise.race([new Promise((resolve) => daemon.once("exit", resolve)), wait(1_000)]);
    if (daemon?.exitCode === null) daemon.kill("SIGKILL");
  } catch {}
  try { provider.closeAllConnections(); } catch {}
  try { if (providerRunning) await Promise.race([new Promise((resolve) => provider.close(resolve)), wait(1_000)]); } catch {}
  try { if (staging !== undefined) rmSync(staging, { recursive: true, force: true }); } catch {}
}
};

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const result = await main().catch(() => ({ schema: "OAuthBrowserLifecycleSmokeV1", status: "failed", live_stage: "terminal", reason: "SMOKE_TERMINAL_FAILURE" }));
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result.status === "failed") process.exitCode = 1;
}
