import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const digest = (checkout, path) => createHash("sha256").update(readFileSync(join(checkout, path))).digest("hex");
const lineOf = (content, offset) => content.slice(0, offset).split("\n").length;
const leaf = (checkout, path, line, id, category, details = {}) => {
  const { locator_suffix = "", ...metadata } = details;
  return { id, category, path, locator: path + "#L" + line + locator_suffix, source_digest: digest(checkout, path), ...metadata };
};
export const parseCLIProxyAPISourceLeaves = (checkout) => {
  const entries = [];
  const modelContent = readFileSync(join(checkout, "internal/registry/model_definitions.go"), "utf8");
  const expectedChannels = ["claude", "gemini", "vertex", "aistudio", "codex", "kimi", "antigravity", "xai"];
  const expectedChannelTokens = [...expectedChannels, "x-ai", "grok"];
  const channelCases = [...modelContent.matchAll(/case\s+((?:"[a-z0-9-]+"\s*,?\s*)+)\s*:/g)].flatMap((match) => [...match[1].matchAll(/"([a-z0-9-]+)"/g)].map((item) => item[1]));
  if (JSON.stringify([...new Set(channelCases)].sort()) !== JSON.stringify(expectedChannelTokens.slice().sort())) throw new Error("CLIProxyAPI model channel registry changed: " + [...new Set(channelCases)].sort().join(","));
  for (const channel of expectedChannels) {
    const match = new RegExp(`case\\s+[^\\n]*\\"${channel}\\"[^\\n]*:`).exec(modelContent);
    entries.push(leaf(checkout, "internal/registry/model_definitions.go", lineOf(modelContent, match.index ?? 0), "models." + channel, "model_catalogue"));
  }

  const modelJsonPath = "internal/registry/models/models.json";
  const modelJsonContent = readFileSync(join(checkout, modelJsonPath), "utf8");
  const modelJson = JSON.parse(modelJsonContent);
  const modelKeys = Object.keys(modelJson).sort();
  const expectedModelKeys = ["aistudio", "antigravity", "claude", "codex-free", "codex-plus", "codex-pro", "codex-team", "gemini", "gemini-cli", "kimi", "vertex", "xai"];
  if (JSON.stringify(modelKeys) !== JSON.stringify(expectedModelKeys)) throw new Error("CLIProxyAPI static model registry shape changed: " + modelKeys.join(","));
  for (const channel of modelKeys) {
    const offset = modelJsonContent.indexOf('"' + channel + '"');
    if (offset < 0) throw new Error("CLIProxyAPI static model leaf is unclassified: " + channel);
    entries.push(leaf(checkout, modelJsonPath, lineOf(modelJsonContent, offset), "models.static." + channel, "model_catalogue"));
  }

  const flagPath = "cmd/server/main.go";
  const flagContent = readFileSync(join(checkout, flagPath), "utf8");
  const expectedFlags = new Map([
    ["codex-login", "provider_account_authorization"], ["codex-device-login", "provider_account_authorization"], ["claude-login", "provider_account_authorization"], ["antigravity-login", "provider_account_authorization"], ["kimi-login", "provider_account_authorization"], ["xai-login", "provider_account_authorization"], ["vertex-import", "provider_account_authorization"], ["vertex-import-prefix", "provider_account_authorization"], ["no-browser", "provider_account_authorization"], ["oauth-callback-port", "provider_account_authorization"],
    ["config", "provider_account_configuration"], ["password", "management_non_goal"], ["home-jwt", "management_non_goal"], ["home-disable-cluster-discovery", "management_non_goal"], ["tui", "management_non_goal"], ["standalone", "provider_account_configuration"], ["local-model", "provider_account_configuration"],
  ]);
  const seenFlags = new Set();
  for (const match of flagContent.matchAll(/flag\.(?:BoolVar|StringVar|IntVar)\([^\n]+/g)) {
    const name = match[0].match(/"([a-z][a-z0-9-]*)"/)?.[1];
    if (name === undefined || !expectedFlags.has(name) || seenFlags.has(name)) throw new Error("CLIProxyAPI command flag is unclassified or duplicated: " + match[0]);
    seenFlags.add(name);
    entries.push(leaf(checkout, flagPath, lineOf(flagContent, match.index ?? 0), "cli.flag." + name, expectedFlags.get(name)));
  }
  if (seenFlags.size !== expectedFlags.size) throw new Error("CLIProxyAPI command flag registry is incomplete: " + [...expectedFlags.keys()].filter((name) => !seenFlags.has(name)).join(","));

  const routeFiles = ["internal/api/server_routes.go", "internal/api/server_management.go", "internal/api/server_keepalive.go"];
  const routePattern = /\b(s\.engine|v1|openaiV1|codexDirect|v1beta|mgmt)\.(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|Any)\(\s*(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))/g;
  const registrationPattern = /\b([A-Za-z_][A-Za-z0-9_]*)\.(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|Any)\(/g;
  const knownGroups = new Set(["engine", "v1", "openaiV1", "codexDirect", "v1beta", "mgmt"]);
  const nonGoalRoutes = new Set([
    "v1|POST|/completions", "v1|POST|/images/generations", "v1|POST|/images/edits",
    "v1|POST|/videos", "v1|POST|/videos/generations", "v1|POST|/videos/edits", "v1|POST|/videos/extensions", "v1|GET|/videos/:request_id",
    "v1|GET|/responses", "v1|POST|/live", "v1|GET|/live/:call_id", "openaiV1|POST|/videos", "openaiV1|GET|/videos/:video_id/content", "openaiV1|GET|/videos/:video_id",
    "codexDirect|GET|/responses", "v1beta|POST|/interactions",
    "engine|GET|/v1/realtime", "engine|POST|/v1/realtime", "engine|POST|/v1/realtime/calls", "engine|GET|/v1/realtime/calls/:call_id",
    "engine|POST|/v1/realtime/client_secrets", "engine|POST|/v1/realtime/sessions", "engine|POST|/v1/realtime/transcription_sessions",
    "engine|GET|/v1/realtime/translations", "engine|POST|/v1/realtime/translations", "engine|POST|/v1/realtime/translations/client_secrets",
    "engine|POST|/v1/realtime/calls/:call_id/hangup", "engine|POST|/v1/realtime/calls/:call_id/accept", "engine|POST|/v1/realtime/calls/:call_id/reject", "engine|POST|/v1/realtime/calls/:call_id/refer",
    "engine|GET|/", "engine|GET|/management.html", "engine|GET|<dynamic:trimmed>",
  ]);
  const authorizationRoutes = new Set([
    "/v0/management/oauth-callback", "/api-keys", "/api-key-usage", "/gemini-api-key", "/interactions-api-key", "/ws-auth", "/claude-api-key", "/codex-api-key", "/xai-api-key", "/vertex-api-key", "/oauth-excluded-models", "/oauth-model-alias", "/auth-files", "/auth-files/models", "/model-definitions/:channel", "/auth-files/download", "/auth-files/status", "/auth-files/fields", "/vertex/import", "/anthropic-auth-url", "/codex-auth-url", "/antigravity-auth-url", "/kimi-auth-url", "/xai-auth-url", "/get-auth-status", "/oauth-session",
  ]);
  const routingRoutes = new Set(["/quota-exceeded/switch-project", "/quota-exceeded/switch-preview-model", "/reset-quota", "/request-retry", "/max-retry-interval", "/routing/strategy"]);
  const callbackRoutes = new Set(["/anthropic/callback", "/codex/callback", "/antigravity/callback"]);
  const providerRequestRoutes = new Set([
    "v1|GET|/models", "v1|POST|/chat/completions", "v1|POST|/messages", "v1|POST|/messages/count_tokens",
    "v1|POST|/responses", "v1|POST|/responses/compact", "v1|POST|/alpha/search",
    "codexDirect|POST|/responses", "codexDirect|POST|/responses/compact", "codexDirect|POST|/alpha/search",
  ]);
  const classifyRoute = ({ group, method, route, path }) => {
    const key = `${group}|${method}|${route}`;
    if (nonGoalRoutes.has(key)) return "deliberate_non_goal";
    if (group === "v1beta") return "gemini_native_gap";
    if (callbackRoutes.has(route)) return "provider_account_authorization";
    if (path.includes("server_keepalive")) return "local_lifecycle";
    if (path.includes("server_management")) {
      if (authorizationRoutes.has(route)) return "provider_account_authorization";
      if (routingRoutes.has(route)) return "routing_policy";
      return "management_non_goal";
    }
    if (group === "engine" && route === "/healthz") return "local_lifecycle";
    if (providerRequestRoutes.has(key)) return "provider_request_compatibility";
    throw new Error(`CLIProxyAPI route declaration is unclassified: ${key}`);
  };
  const routeDeclarations = [];
  for (const path of routeFiles) {
    const content = readFileSync(join(checkout, path), "utf8");
    const parsedLines = new Set();
    for (const match of content.matchAll(routePattern)) {
      parsedLines.add(lineOf(content, match.index ?? 0));
      const group = match[1] === "s.engine" ? "engine" : match[1];
      const method = match[2];
      const route = match[3] ?? `<dynamic:${match[4]}>`;
      const category = classifyRoute({ group, method, route, path });
      routeDeclarations.push(`${path}|${group}|${method}|${route}`);
      const fileId = path.split("/").at(-1).replace(/\.go$/, "");
      const line = lineOf(content, match.index ?? 0);
      const idRoute = route.replaceAll("/", ".").replaceAll(":", "param").replaceAll("*", "wildcard").replace(/^\.+|\.+$/g, "");
      const id = fileId + "." + group + "." + method.toLowerCase() + "." + idRoute + ".L" + line;
      entries.push(leaf(checkout, path, line, "api." + id, category, { group, http_method: method, route, locator_suffix: `:route=${group}:${method}:${route}` }));
    }
    for (const match of content.matchAll(registrationPattern)) {
      const group = match[1];
      if (!knownGroups.has(group)) throw new Error(`CLIProxyAPI route receiver is unclassified: ${group}.${match[2]}`);
      if (!parsedLines.has(lineOf(content, match.index ?? 0))) throw new Error(`CLIProxyAPI route registration was not parsed: ${path}#L${lineOf(content, match.index ?? 0)}`);
    }
  }
  const routeDeclarationsDigest = createHash("sha256").update(routeDeclarations.join("\n")).digest("hex");
  if (routeDeclarationsDigest !== "2e902d9060d244d40263d2e39470cd4223b2055c56e8b4273dbd2a073c21a825") throw new Error(`CLIProxyAPI route registry changed: ${routeDeclarationsDigest}`);
  const ids = new Set();
  for (const entry of entries) {
    if (ids.has(entry.id)) throw new Error("CLIProxyAPI duplicate source leaf " + entry.id);
    ids.add(entry.id);
  }
  if (entries.length === 0) throw new Error("CLIProxyAPI source corpus is empty");
  return entries;
};
