import { readFileSync } from "node:fs";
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

const exportSpecs = [
  ["behavior.discovery", "packages/plugins/mcp/src/sdk/discover.ts", ["discoverTools"]],
  [
    "behavior.discovery",
    "packages/plugins/mcp/src/sdk/manifest.ts",
    ["decodeListToolsPage", "joinToolPath", "extractManifestFromListToolsResult", "deriveMcpNamespace"],
  ],
  [
    "behavior.discovery",
    "packages/plugins/graphql/src/sdk/introspect.ts",
    ["introspect", "parseIntrospectionJson"],
  ],
  [
    "behavior.qualified_search_describe_invoke",
    "apps/cli/src/tooling.ts",
    [
      "sanitizeCliOutputText", "inspectToolPath", "buildToolPath", "parseJsonObjectInput",
      "resolveToolInvocation", "extractExecutionResult", "extractExecutionId", "normalizeCliErrorText",
      "extractPausedInteraction", "buildResumeContentTemplate", "shellQuoteArg", "filterToolPathChildren",
      "buildSearchToolsCode", "buildListIntegrationsCode", "buildDescribeToolCode", "buildInvokeToolCode",
    ],
  ],
  [
    "behavior.qualified_search_describe_invoke",
    "packages/plugins/mcp/src/sdk/invoke.ts",
    ["isUnknownToolMessage", "invokeMcpTool"],
  ],
  [
    "behavior.qualified_search_describe_invoke",
    "packages/plugins/graphql/src/sdk/invoke.ts",
    ["endpointForTelemetry", "GRAPHQL_INVOCATION_TIMEOUT_MS", "effectiveOperationString", "invoke", "invokeWithLayer"],
  ],
  [
    "behavior.policy_approval_auth_continuation",
    "packages/hosts/mcp/src/browser-approval.ts",
    [
      "readElicitationMode", "readArtifactsEnabled", "buildResumeApprovalUrl", "approvalUrlForRequest",
      "ResumeResponsePayload", "decodeResumeResponse", "formatResumeAcknowledgement",
    ],
  ],
  [
    "behavior.quickjs_code_mode_deterministic_resume",
    "packages/kernel/runtime-quickjs/src/index.ts",
    ["setQuickJSModule", "executeSealedBundle", "makeQuickJsExecutor"],
  ],
  [
    "behavior.quickjs_code_mode_deterministic_resume",
    "packages/kernel/runtime-dynamic-worker/src/executor.ts",
    [
      "DynamicWorkerExecutionError", "classifySandboxFailure", "serializeWorkerCause", "renderWorkerError",
      "ToolDispatcher", "runEvaluateWithHostTimeout", "makeDynamicWorkerExecutor",
    ],
  ],
  [
    "behavior.artifact_crud_mcp_apps",
    "packages/hosts/mcp/src/create-artifact.ts",
    ["MCP_APPS_SHELL_RESOURCE_URI", "artifactUrlFor", "applyArtifactEdits", "smokeRenderRejection", "validateArtifactCode"],
  ],
  [
    "behavior.artifact_crud_mcp_apps",
    "packages/hosts/mcp/src/artifact-action.ts",
    ["resolveArtifactAction"],
  ],
  [
    "behavior.artifact_crud_mcp_apps",
    "packages/hosts/mcp/src/artifact-bindings.ts",
    ["RESERVED_TOOL_ROOTS", "oldStyleAddressRejection", "extractArtifactRoles", "resolveArtifactBindings", "resolveCallAddress"],
  ],
  [
    "behavior.artifact_crud_mcp_apps",
    "packages/hosts/mcp/src/tool-call-code.ts",
    ["TOOL_CALL_CONTRACT_MESSAGE", "parseToolCallCode", "formatToolCallCode"],
  ],
  [
    "behavior.cli_desktop_cloud_selfhost_docker_cloudflare_packaging",
    "apps/cli/src/service.ts",
    [
      "SERVICE_LABEL", "DEFAULT_SERVICE_PORT", "generateLaunchdPlist", "generateSystemdUnit", "WINDOWS_TASK_NAME",
      "cmdSetValue", "generateWindowsDaemonWrapper", "generateWindowsTaskXml", "generateWindowsHiddenLauncherVbs",
      "parseSchtasksRunning", "parseNetstatListenerPids", "stopWindowsExecutorListenersOnPort", "getServiceBackend",
    ],
  ],
];

const packageSpecs = [
  "apps/cli/package.json",
  "apps/desktop/package.json",
  "apps/cloud/package.json",
  "apps/local/package.json",
  "apps/host-selfhost/package.json",
  "apps/host-cloudflare/package.json",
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

const sameSet = (actual, expected) =>
  actual.length === expected.length && actual.every((value) => expected.includes(value));

export const parseNamedExports = ({ checkout, path, expected }) => {
  const content = sourceRead(checkout, path);
  const found = [];
  const pattern = /\bexport\s+(?:const|function|class)\s+([A-Za-z_$][\w$]*)/g;
  let match;
  while ((match = pattern.exec(content))) found.push({ name: match[1], line: lineOf(content, match.index) });
  const names = found.map(({ name }) => name);
  if (!sameSet(names, expected)) {
    throw new Error(`${path}: exported behavior shape changed; expected ${expected.join(",")}, got ${names.join(",")}`);
  }
  return found;
};

const parseCommands = (checkout) => {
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

const parseMcpTools = (checkout) => {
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

const parseDocker = (checkout) => {
  const path = "apps/host-selfhost/Dockerfile";
  const content = sourceRead(checkout, path);
  const match = /^FROM\s+.+$/m.exec(content);
  if (!match) throw new Error(`${path}: Docker packaging entrypoint has no FROM instruction`);
  return { name: "host-selfhost", line: lineOf(content, match.index) };
};

export const parseSemanticBehaviorInventory = (checkout, commit) => {
  const entries = [];
  const add = (category, id, locators) => {
    entries.push({ category, capability_id: id, locators });
  };
  for (const [category, path, expected] of exportSpecs) {
    for (const { name, line } of parseNamedExports({ checkout, path, expected })) {
      add(category, `executor.export.${name}`, [{ path, line, suffix: `:export=${name}` }]);
    }
  }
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
  for (const path of packageSpecs) {
    const { name, line } = parsePackage(checkout, path);
    add("behavior.cli_desktop_cloud_selfhost_docker_cloudflare_packaging", `executor.package.${name}`, [{ path, line, suffix: `:package=${name}` }]);
  }
  const docker = parseDocker(checkout);
  add("behavior.cli_desktop_cloud_selfhost_docker_cloudflare_packaging", "executor.packaging.docker.host-selfhost", [{ path: "apps/host-selfhost/Dockerfile", line: docker.line, suffix: ":entrypoint=FROM" }]);
  return entries;
};

export const parsePresetRecords = (checkout) => {
  const presetFiles = [
    ["openapi", "packages/plugins/openapi/src/sdk/presets.ts"],
    ["graphql", "packages/plugins/graphql/src/sdk/presets.ts"],
    ["mcp", "packages/plugins/mcp/src/sdk/presets.ts"],
    ["google_discovery", "packages/plugins/openapi/src/providers/google/presets.ts"],
    ["microsoft_graph", "packages/plugins/openapi/src/providers/microsoft/presets.ts"],
  ];
  const entries = [];
  for (const [category, path] of presetFiles) {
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
