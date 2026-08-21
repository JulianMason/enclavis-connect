import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export const REQUIRED_BEHAVIOR_CATEGORIES = [
  "behavior.discovery",
  "behavior.qualified_search_describe_invoke",
  "behavior.policy_approval_auth_continuation",
  "behavior.quickjs_code_mode_deterministic_resume",
  "behavior.artifact_crud_mcp_apps",
  "behavior.large_catalogue_real_agent",
  "behavior.cli_desktop_cloud_selfhost_docker_cloudflare_packaging",
];

const commandCategories = new Map([
  ["callCommand", "behavior.qualified_search_describe_invoke"],
  ["resumeCommand", "behavior.policy_approval_auth_continuation"],
  ["toolsSearchCommand", "behavior.qualified_search_describe_invoke"],
  ["toolsIntegrationsCommand", "behavior.qualified_search_describe_invoke"],
  ["toolsDescribeCommand", "behavior.qualified_search_describe_invoke"],
  ["toolsCommand", "behavior.qualified_search_describe_invoke"],
  ["serviceInstallCommand", "behavior.cli_desktop_cloud_selfhost_docker_cloudflare_packaging"],
  ["serviceUninstallCommand", "behavior.cli_desktop_cloud_selfhost_docker_cloudflare_packaging"],
  ["serviceStatusCommand", "behavior.cli_desktop_cloud_selfhost_docker_cloudflare_packaging"],
  ["serviceRestartCommand", "behavior.cli_desktop_cloud_selfhost_docker_cloudflare_packaging"],
  ["serviceCommand", "behavior.cli_desktop_cloud_selfhost_docker_cloudflare_packaging"],
  ["installCommand", "behavior.cli_desktop_cloud_selfhost_docker_cloudflare_packaging"],
  ["serverAddCommand", "behavior.large_catalogue_real_agent"],
  ["serverListCommand", "behavior.large_catalogue_real_agent"],
  ["serverUseCommand", "behavior.large_catalogue_real_agent"],
  ["serverRemoveCommand", "behavior.large_catalogue_real_agent"],
  ["serverRotateTokenCommand", "behavior.policy_approval_auth_continuation"],
  ["serverCommand", "behavior.large_catalogue_real_agent"],
  ["loginCommand", "behavior.policy_approval_auth_continuation"],
  ["logoutCommand", "behavior.policy_approval_auth_continuation"],
  ["whoamiCommand", "behavior.policy_approval_auth_continuation"],
  ["webCommand", "behavior.large_catalogue_real_agent"],
  ["daemonRunCommand", "behavior.cli_desktop_cloud_selfhost_docker_cloudflare_packaging"],
  ["daemonStatusCommand", "behavior.cli_desktop_cloud_selfhost_docker_cloudflare_packaging"],
  ["daemonStopCommand", "behavior.cli_desktop_cloud_selfhost_docker_cloudflare_packaging"],
  ["daemonRestartCommand", "behavior.cli_desktop_cloud_selfhost_docker_cloudflare_packaging"],
  ["daemonCommand", "behavior.cli_desktop_cloud_selfhost_docker_cloudflare_packaging"],
  ["mcpCommand", "behavior.artifact_crud_mcp_apps"],
  ["openCommand", "behavior.large_catalogue_real_agent"],
  ["docsCommand", "behavior.large_catalogue_real_agent"],
]);

const toolCategories = new Map([
  ["execute", "behavior.large_catalogue_real_agent"],
  ["skills", "behavior.large_catalogue_real_agent"],
  ["resume", "behavior.policy_approval_auth_continuation"],
  ["list-artifacts", "behavior.artifact_crud_mcp_apps"],
  ["create-artifact", "behavior.artifact_crud_mcp_apps"],
  ["edit-artifact", "behavior.artifact_crud_mcp_apps"],
  ["show-artifact", "behavior.artifact_crud_mcp_apps"],
  ["execute-action", "behavior.artifact_crud_mcp_apps"],
  ["execute-action-resume", "behavior.artifact_crud_mcp_apps"],
]);

const expectedToolNames = [...toolCategories.keys()].sort();
const expectedCommandNames = [
  "callCommand", "resumeCommand", "toolsSearchCommand", "toolsIntegrationsCommand", "toolsDescribeCommand",
  "toolsCommand", "serverAddCommand", "serverListCommand", "serverUseCommand", "serverRemoveCommand",
  "serverRotateTokenCommand", "serverCommand", "loginCommand", "logoutCommand", "whoamiCommand", "webCommand",
  "daemonRunCommand", "daemonStatusCommand", "daemonStopCommand", "daemonRestartCommand", "daemonCommand",
  "mcpCommand", "serviceInstallCommand", "serviceUninstallCommand", "serviceStatusCommand", "serviceRestartCommand",
  "serviceCommand", "installCommand", "openCommand", "docsCommand",
].sort();

const lineOf = (content, offset) => content.slice(0, offset).split("\n").length;
const publicEvidence = (commit, path, line) =>
  `https://github.com/UsefulSoftwareCo/executor/blob/${commit}/${path}#L${line}`;

const sourceRead = (checkout, path) => readFileSync(join(checkout, path), "utf8");

export const EXECUTOR_PRESET_FILES = [
  ["openapi", "packages/plugins/openapi/src/sdk/presets.ts"],
  ["graphql", "packages/plugins/graphql/src/sdk/presets.ts"],
  ["mcp", "packages/plugins/mcp/src/sdk/presets.ts"],
  ["google_discovery", "packages/plugins/openapi/src/providers/google/presets.ts"],
  ["microsoft_graph", "packages/plugins/openapi/src/providers/microsoft/presets.ts"],
];

const sameSet = (actual, expected) =>
  actual.length === expected.length && actual.every((value) => expected.includes(value));

export const parseCommands = (checkout) => {
  const path = "apps/cli/src/main.ts";
  const content = sourceRead(checkout, path);
  const found = [];
  const pattern = /const\s+(\w+Command)\s*=\s*Command\.make\(\s*["']([^"']+)["']/g;
  let match;
  while ((match = pattern.exec(content))) found.push({ name: match[1], command: match[2], line: lineOf(content, match.index) });
  const names = found.map(({ name }) => name).sort();
  if (!sameSet(names, expectedCommandNames)) {
    throw new Error(`${path}: command registry shape changed; expected ${expectedCommandNames.join(",")}, got ${names.join(",")}`);
  }
  for (const item of found) {
    if (!commandCategories.has(item.name)) throw new Error(`${path}: unclassified command ${item.name}`);
  }
  return found;
};

export const parseMcpTools = (checkout) => {
  const path = "packages/hosts/mcp/src/tool-server.ts";
  const content = sourceRead(checkout, path);
  const found = [];
  const patterns = [
    /server\.registerTool\(\s*["']([^"']+)["']/g,
    /registerAppTool\(\s*server,\s*["']([^"']+)["']/g,
  ];
  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(content))) found.push({ name: match[1], line: lineOf(content, match.index) });
  }
  const names = [...new Set(found.map(({ name }) => name))].sort();
  if (!sameSet(names, expectedToolNames)) {
    throw new Error(`${path}: MCP registry shape changed; expected ${expectedToolNames.join(",")}, got ${names.join(",")}`);
  }
  for (const item of found) {
    if (!toolCategories.has(item.name)) throw new Error(`${path}: unclassified MCP tool ${item.name}`);
  }
  return found;
};

const parsePackage = (checkout, path) => {
  const content = sourceRead(checkout, path);
  const packageJson = JSON.parse(content);
  if (typeof packageJson.name !== "string" || !packageJson.name || typeof packageJson.scripts !== "object") {
    throw new Error(`${path}: packaging entrypoint is missing name/scripts`);
  }
  const nameOffset = content.indexOf(`"name"`);
  return { name: packageJson.name, line: lineOf(content, nameOffset) };
};

const parsePackageEntrypoints = (checkout) => {
  const paths = walk(checkout, checkout).filter((path) => /(^|\/)package\.json$/.test(path) && !path.includes("/node_modules/"));
  const entries = [];
  for (const path of paths.sort()) {
    const packageJson = JSON.parse(sourceRead(checkout, path));
    const scripts = packageJson.scripts && typeof packageJson.scripts === "object" ? Object.keys(packageJson.scripts) : [];
    if (!packageJson.name || (!scripts.some((name) => ["build", "start", "dev", "deploy"].includes(name)) && !packageJson.bin && !packageJson.exports)) continue;
    const { name, line } = parsePackage(checkout, path);
    const category = /runtime-quickjs/.test(path) ? "behavior.quickjs_code_mode_deterministic_resume" : "behavior.cli_desktop_cloud_selfhost_docker_cloudflare_packaging";
    entries.push({ category, capability_id: `executor.package.${name}`, locators: [{ path, line, suffix: `:package=${name}` }] });
  }
  if (!entries.length) throw new Error("Executor package/deployment entrypoint corpus is empty");
  return entries;
};

const parseDocker = (checkout) => {
  const path = "apps/host-selfhost/Dockerfile";
  const content = sourceRead(checkout, path);
  const match = /^FROM\s+.+$/m.exec(content);
  if (!match) throw new Error(`${path}: Docker packaging entrypoint has no FROM instruction`);
  return { name: "host-selfhost", line: lineOf(content, match.index) };
};

const walk = (directory, root, output = []) => {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) walk(path, root, output);
    else output.push(path.slice(root.length + 1));
  }
  return output;
};

const e2eCategory = (path) => {
  const relative = path.slice("e2e/".length);
  if (/^(cli|desktop|desktop-packaged|desktop-vm)\//.test(relative)) return "behavior.cli_desktop_cloud_selfhost_docker_cloudflare_packaging";
  if (/^mcp-apps\//.test(relative) || /artifact|mcp-app/i.test(relative)) return "behavior.artifact_crud_mcp_apps";
  if (/^scenarios\/support\/large-catalog/i.test(relative) || /large-catalog|real-agent/i.test(relative)) return "behavior.large_catalogue_real_agent";
  if (/google|microsoft|graphql|openapi|namespace-enumeration|discovery/i.test(relative)) return "behavior.discovery";
  if (/auth|oauth|approval|policy|resume|scope|credential|elicitation/i.test(relative)) return "behavior.policy_approval_auth_continuation";
  if (/^(cloud|cloudflare|local|selfhost)\//.test(relative) || /^scenarios\//.test(relative)) return "behavior.qualified_search_describe_invoke";
  throw new Error(`unclassified Executor E2E corpus path ${path}`);
};

const parseE2eSuites = (checkout) => {
  const e2eRoot = join(checkout, "e2e");
  if (!existsSync(e2eRoot)) throw new Error("Executor E2E corpus root is missing");
  const paths = walk(e2eRoot, checkout).filter((path) => /^e2e\/.+\.(?:test|spec)\.(?:ts|tsx|js)$/.test(path));
  const entries = [];
  for (const path of paths.sort()) {
    const content = sourceRead(checkout, path);
    const identities = [];
    const pattern = /\b(describe|suite|test|it|scenario|register[A-Z][A-Za-z0-9_]*)\s*\(\s*(?:["']([^"']+)["'])?/g;
    let match;
    while ((match = pattern.exec(content))) identities.push({ name: match[2] ?? match[1], offset: match.index });
    if (!identities.length) throw new Error(`${path}: E2E corpus file has no declared suite/test identity`);
    for (const identity of identities) {
      const identitySlug = identity.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      entries.push({ category: e2eCategory(path), capability_id: `executor.e2e.${path.replaceAll("/", ".").replace(/\.(?:test|spec)\.(?:ts|tsx|js)$/, "")}.${identitySlug}`, locators: [{ path, line: lineOf(content, identity.offset), suffix: `:suite=${identity.name}:offset=${identity.offset}` }] });
    }
  }
  if (entries.length === 0) throw new Error("Executor E2E corpus is empty");
  const grouped = new Map();
  for (const entry of entries) {
    const existing = grouped.get(entry.capability_id);
    if (existing) existing.locators.push(...entry.locators);
    else grouped.set(entry.capability_id, { ...entry, locators: [...entry.locators] });
  }
  return [...grouped.values()];
};

export const parseSemanticBehaviorInventory = (checkout) => {
  const entries = [];
  const add = (category, id, locators) => {
    entries.push({ category, capability_id: id, locators });
  };
  for (const { name, command, line } of parseCommands(checkout)) {
    const category = commandCategories.get(name);
    add(category, `executor.cli.command.${name.replace(/Command$/, "")}`, [
      { path: "apps/cli/src/main.ts", line, suffix: `:command=${command}` },
    ]);
  }
  const toolLocations = new Map();
  for (const { name, line } of parseMcpTools(checkout)) {
    const locations = toolLocations.get(name) ?? [];
    locations.push({ path: "packages/hosts/mcp/src/tool-server.ts", line, suffix: `:tool=${name}` });
    toolLocations.set(name, locations);
  }
  for (const [name, locations] of toolLocations) add(toolCategories.get(name), `executor.mcp.tool.${name}`, locations);
  for (const entry of parsePackageEntrypoints(checkout)) add(entry.category, entry.capability_id, entry.locators);
  const docker = parseDocker(checkout);
  add("behavior.cli_desktop_cloud_selfhost_docker_cloudflare_packaging", "executor.packaging.docker.host-selfhost", [{ path: "apps/host-selfhost/Dockerfile", line: docker.line, suffix: ":entrypoint=FROM" }]);
  return [...entries, ...parseE2eSuites(checkout)];
};

export const parsePresetRecords = (checkout) => {
  const entries = [];
  for (const [category, path] of EXECUTOR_PRESET_FILES) {
    const content = sourceRead(checkout, path);
    const matches = [...content.matchAll(/\bid:\s*["']([^"']+)["']/g)];
    if (matches.length === 0) throw new Error(`${path}: no stable preset record ids extracted`);
    for (const match of matches) {
      const line = lineOf(content, match.index ?? 0);
      entries.push({ category, capability_id: `${category}:${match[1]}`, locators: [{ path, line, suffix: `:preset=${match[1]}` }] });
    }
  }
  const expectedCounts = { openapi: 19, graphql: 5, mcp: 14, google_discovery: 21, microsoft_graph: 27 };
  for (const [category, expected] of Object.entries(expectedCounts)) {
    const actual = entries.filter((entry) => entry.category === category).length;
    if (actual !== expected) throw new Error(`${category}: preset registry changed; expected ${expected}, got ${actual}`);
  }
  return entries;
};

/**
 * This deliberately reads only the literal records that make up Executor's
 * public preset registries.  It is not a TypeScript evaluator: accepting an
 * arbitrary expression here would turn a pinned source change into silently
 * different Connect configuration.  A changed registry shape instead fails
 * generation, where the new source semantics can be reviewed explicitly.
 */
const objectAt = (content, offset, path) => {
  const start = content.lastIndexOf("{", offset);
  if (start < 0) throw new Error(`${path}: preset has no containing object`);
  let quote;
  let escaped = false;
  let depth = 0;
  for (let index = start; index < content.length; index += 1) {
    const character = content[index];
    if (quote !== undefined) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === quote) quote = undefined;
      continue;
    }
    if (character === "\"" || character === "'" || character === "`") { quote = character; continue; }
    if (character === "{") depth += 1;
    if (character === "}") {
      depth -= 1;
      if (depth === 0) return content.slice(start, index + 1);
    }
  }
  throw new Error(`${path}: preset object is not closed`);
};

const literal = (object, field) => {
  const match = new RegExp(`\\b${field}:\\s*["']([^"']+)["']`).exec(object);
  return match?.[1];
};

const literals = (object, field) => {
  const fieldMatch = new RegExp(`\\b${field}:\\s*\\[([\\s\\S]*?)\\]`).exec(object);
  return fieldMatch === null ? [] : [...fieldMatch[1].matchAll(/["']([^"']+)["']/g)].map((match) => match[1]);
};

const googleDiscoveryUrl = (object) => {
  const direct = literal(object, "url");
  if (direct !== undefined) return direct;
  const match = /\\burl:\\s*gd\\(\\s*["']([^"']+)["']\\s*,\\s*["']([^"']+)["']\\s*\\)/.exec(object);
  return match === null ? undefined : `https://www.googleapis.com/discovery/v1/apis/${match[1]}/${match[2]}/rest`;
};

const presetProtocol = (category) => ({
  openapi: "openapi",
  graphql: "graphql",
  mcp: "mcp",
  google_discovery: "discovery",
  microsoft_graph: "openapi",
}[category]);

const addressWithoutCredentials = (value) => {
  try {
    const url = new URL(value);
    return url.username.length === 0 && url.password.length === 0 && url.search.length === 0 && url.hash.length === 0;
  } catch { return false; }
};

/**
 * Produces a bounded, auditable directory record for every source preset.
 * The output represents a Connect mapping, never Executor runtime authority.
 */
export const parsePresetDirectoryRecords = (checkout) => {
  const indexed = new Map(parsePresetRecords(checkout).map((entry) => [entry.capability_id, entry]));
  const records = [];
  for (const [category, path] of EXECUTOR_PRESET_FILES) {
    const content = sourceRead(checkout, path);
    const identifiers = [...content.matchAll(/\bid:\s*["']([^"']+)["']/g)];
    for (const match of identifiers) {
      const id = match[1];
      const capabilityId = `${category}:${id}`;
      const locator = indexed.get(capabilityId)?.locators[0];
      if (locator === undefined) throw new Error(`${path}: ${id} is not in the fail-closed preset registry`);
      const object = objectAt(content, match.index ?? 0, path);
      const name = literal(object, "name");
      const summary = literal(object, "summary");
      if (name === undefined || summary === undefined) throw new Error(`${path}: ${id} is missing a literal name or summary`);
      const protocol = presetProtocol(category);
      if (protocol === undefined) throw new Error(`${path}: ${id} has no Connect protocol mapping`);
      const endpoint = category === "graphql" || category === "mcp"
        ? literal(object, "endpoint")
        : category === "google_discovery" ? googleDiscoveryUrl(object)
          : category === "microsoft_graph" ? "https://raw.githubusercontent.com/microsoftgraph/msgraph-metadata/master/openapi/v1.0/openapi.yaml"
            : literal(object, "url");
      const unsupportedReason = category === "microsoft_graph" || category === "google_discovery"
        ? "provider_oauth_preset_not_yet_owned"
        : literal(object, "transport") === "stdio"
          ? "local_stdio_transport_not_supported"
          : endpoint === undefined
            ? "preset_has_no_remote_address"
            : !addressWithoutCredentials(endpoint)
              ? "preset_address_requires_query_or_fragment"
              : undefined;
      records.push({
        capability_id: capabilityId,
        category,
        preset_id: id,
        protocol,
        name,
        summary,
        ...(endpoint !== undefined && unsupportedReason === undefined ? { source: endpoint } : {}),
        ...(literal(object, "icon") === undefined ? {} : { icon: literal(object, "icon") }),
        ...(category === "google_discovery" ? { oauth_audience: literal(object, "oauthAudience") ?? "unknown" } : {}),
        ...(category === "microsoft_graph" ? { scope_hints: literals(object, "scopes") } : {}),
        disposition: unsupportedReason === undefined ? "ported_with_attribution" : "unsupported_with_gap",
        ...(unsupportedReason === undefined ? {} : { gap: unsupportedReason }),
        source_locator: `${locator.path}#L${locator.line}`,
      });
    }
  }
  if (records.length !== indexed.size) throw new Error(`directory parser extracted ${records.length} records, expected ${indexed.size}`);
  const unique = new Set(records.map((record) => record.capability_id));
  if (unique.size !== records.length) throw new Error("directory parser emitted duplicate capability ids");
  return records.sort((a, b) => a.capability_id.localeCompare(b.capability_id));
};
