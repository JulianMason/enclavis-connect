import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifiedPinnedSources } from "./public-source-lib.mjs";
import { parseCLIProxyAPISourceLeaves } from "./source-admission-manifest-parser.mjs";
import { parsePresetDirectoryRecords, parseSemanticBehaviorInventory } from "./executor-manifest-parser.mjs";

const root = new URL("..", import.meta.url).pathname;
const admissionBaseline = "0d33d769d19068dda238c3191fdfd232183086e0";
const hash = (value) => createHash("sha256").update(value).digest("hex");
const compare = (left, right) => left < right ? -1 : left > right ? 1 : 0;
const sourceDigest = (checkout, path) => hash(readFileSync(join(checkout, path)));
const writeAtomically = (path, value) => { const temporary = `${path}.tmp-${process.pid}`; writeFileSync(temporary, value); renameSync(temporary, path); };
const lineLocator = (path, line, suffix = "") => `${path}#L${line}${suffix}`;
const evidenceUrl = (source, locator) => `${source.repository}/blob/${source.commit}/${locator}`;
const sourceFor = (sources, name) => {
  const source = sources.find((candidate) => candidate.name === name);
  if (source === undefined) throw new Error(`missing pinned source ${name}`);
  return source;
};
const sourceLeavesFor = (source, entry) => {
  const byPath = new Map();
  for (const locator of entry.locators) {
    const item = byPath.get(locator.path) ?? { source: source.repository, locators: [], source_digest: sourceDigest(source.checkout, locator.path) };
    item.locators.push(lineLocator(locator.path, locator.line, locator.suffix ?? ""));
    byPath.set(locator.path, item);
  }
  return [...byPath.values()];
};

const sources = verifiedPinnedSources();
const executor = sourceFor(sources, "Executor");
const cliProxyApi = sourceFor(sources, "CLIProxyAPI");
const composio = sourceFor(sources, "Composio");
if (!/^[0-9a-f]{40}$/.test(admissionBaseline)) throw new Error("invalid audited admission baseline");

const candidateRecords = parsePresetDirectoryRecords(executor.checkout).map((record) => ({
  ...record,
  attribution: {
    repository: executor.repository,
    commit: executor.commit,
    license_path: executor.license_path,
    evidence_ref: evidenceUrl(executor, record.source_locator),
  },
}));
const expectedCounts = { openapi: 19, graphql: 5, mcp: 14, google_discovery: 21, microsoft_graph: 27 };
for (const [category, expected] of Object.entries(expectedCounts)) {
  const actual = candidateRecords.filter((record) => record.category === category).length;
  if (actual !== expected) throw new Error(`unexpected Package candidate registry shape for ${category}: ${actual}`);
}
const candidateBase = {
  schema: "PackageSourceCandidateManifestV1",
  source_repository: executor.repository,
  source_commit: executor.commit,
  source_license_path: executor.license_path,
  source_license_digest: executor.license_digest,
  records: candidateRecords,
};
const candidateManifest = { ...candidateBase, directory_digest: hash(JSON.stringify(candidateBase)) };

const outcomes = new Map();
const claimedLeaves = new Set();
const addOutcome = ({ outcome_id, user_outcome, owner, phase, status, implementation_package = "P7.1", live_assertion, deletions = [], leaves, evidence }) => {
  const existing = outcomes.get(outcome_id);
  if (existing !== undefined && (existing.user_outcome !== user_outcome || existing.connect_owner !== owner || existing.implementation_package !== implementation_package || existing.delivery_phase !== phase || existing.status !== status)) throw new Error(`outcome mapping conflict: ${outcome_id}`);
  const outcome = existing ?? { outcome_id, user_outcome, source_leaves: [], status, connect_owner: owner, implementation_package, delivery_phase: phase, same_cutover_deletions: deletions, live_assertion, evidence_refs: [] };
  for (const leaf of leaves) {
    for (const locator of leaf.locators) {
      const key = `${leaf.source}|${locator}`;
      if (claimedLeaves.has(key)) throw new Error(`duplicate source leaf classification: ${key}`);
      claimedLeaves.add(key);
    }
    outcome.source_leaves.push(leaf);
  }
  outcome.evidence_refs.push(...evidence);
  outcomes.set(outcome_id, outcome);
};

const candidateLeaves = candidateRecords.map((record) => {
  const locator = record.source_locator;
  return { leaves: [{ source: executor.repository, locators: [locator], source_digest: record.source_digest }], evidence: [record.attribution.evidence_ref] };
});
for (const item of candidateLeaves) addOutcome({
  outcome_id: "executor-package-source-candidates",
  user_outcome: "Explicit Package source candidate browsing",
  owner: "Packages",
  phase: "C2",
  implementation_package: "P7.1",
  status: candidateRecords.some((record) => record.status === "unsupported") ? "partial" : "equivalent_unproven",
  live_assertion: "Fresh packaged Packages browsing shows every admitted candidate with source attribution and truthful unsupported status.",
  deletions: ["scripts/generate-executor-manifest.mjs", "scripts/generate-executor-preset-directory.mjs", "fixtures/executor/ExecutorCapabilityManifestV1.json", "fixtures/executor/ExecutorPresetDirectoryV1.json", "docs/source/executor-capability-manifest.json", "docs/source/executor-preset-directory.json", "packages/connect/src/packages/executor-descriptor-normalizer.ts", "packages/connect/src/packages/executor-directory.ts", "tests/conformance/manifest.test.ts", "tests/conformance/preset-directory.test.ts"],
  ...item,
});

const behaviorMap = {
  "behavior.discovery": { id: "executor-discovery", user: "Protocol and provider discovery", owner: "Connections", phase: "C2", implementation_package: "P7.2", status: "equivalent_unproven", assertion: "C2 packaged discovery exposes the admitted protocol and provider records through the Connect-owned connection surface." },
  "behavior.qualified_search_describe_invoke": { id: "executor-qualified-catalogue", user: "Qualified catalogue search, describe and invocation", owner: "Catalogue", phase: "C2", implementation_package: "P7.7", status: "equivalent_unproven", assertion: "C2 packaged catalogue search, describe and invoke exercises the Connect-owned qualified outcome." },
  "behavior.artifact_crud_mcp_apps": { id: "executor-artifact-mcp-apps", user: "Durable artifacts and MCP Apps", owner: "Catalogue", phase: "C2", implementation_package: "P7.7", status: "equivalent_unproven", assertion: "C2 packaged artifact and MCP App flows exercise the Connect-owned durable outcome." },
  "behavior.quickjs_code_mode_deterministic_resume": { id: "executor-confined-composition", user: "Confined composition and deterministic resume", owner: "Catalogue", phase: "C3", implementation_package: "P7.7", status: "equivalent_unproven", assertion: "C3 packaged composition and resume exercises the Connect-owned confined outcome." },
};
const largeLeafMappings = new Map([
  ["executor.cli.command.serverAdd", { id: "executor-server-profile-non-goal", user: "Upstream server profile management outside the local parity claim", owner: "HostComposition", phase: "post-beta-unsupported", implementation_package: "P7.9", status: "deliberate_non_goal", assertion: "The upstream server profile management surface remains explicitly outside the local packaged product claim." }],
  ["executor.cli.command.serverList", { id: "executor-server-profile-non-goal", user: "Upstream server profile management outside the local parity claim", owner: "HostComposition", phase: "post-beta-unsupported", implementation_package: "P7.9", status: "deliberate_non_goal", assertion: "The upstream server profile management surface remains explicitly outside the local packaged product claim." }],
  ["executor.cli.command.serverUse", { id: "executor-server-profile-non-goal", user: "Upstream server profile management outside the local parity claim", owner: "HostComposition", phase: "post-beta-unsupported", implementation_package: "P7.9", status: "deliberate_non_goal", assertion: "The upstream server profile management surface remains explicitly outside the local packaged product claim." }],
  ["executor.cli.command.serverRemove", { id: "executor-server-profile-non-goal", user: "Upstream server profile management outside the local parity claim", owner: "HostComposition", phase: "post-beta-unsupported", implementation_package: "P7.9", status: "deliberate_non_goal", assertion: "The upstream server profile management surface remains explicitly outside the local packaged product claim." }],
  ["executor.cli.command.server", { id: "executor-server-profile-non-goal", user: "Upstream server profile management outside the local parity claim", owner: "HostComposition", phase: "post-beta-unsupported", implementation_package: "P7.9", status: "deliberate_non_goal", assertion: "The upstream server profile management surface remains explicitly outside the local packaged product claim." }],
  ["executor.cli.command.web", { id: "executor-local-access-documentation", user: "Local CLI access and documentation surfaces", owner: "HostComposition", phase: "C5", implementation_package: "P7.9", status: "equivalent_unproven", assertion: "C5 packaged local access and documentation flows exercise the Connect-owned host surface." }],
  ["executor.cli.command.open", { id: "executor-local-access-documentation", user: "Local CLI access and documentation surfaces", owner: "HostComposition", phase: "C5", implementation_package: "P7.9", status: "equivalent_unproven", assertion: "C5 packaged local access and documentation flows exercise the Connect-owned host surface." }],
  ["executor.cli.command.docs", { id: "executor-local-access-documentation", user: "Local CLI access and documentation surfaces", owner: "HostComposition", phase: "C5", implementation_package: "P7.9", status: "equivalent_unproven", assertion: "C5 packaged local access and documentation flows exercise the Connect-owned host surface." }],
  ["executor.mcp.tool.execute", { id: "executor-confined-execution", user: "Confined execution and canonical invocation", owner: "Catalogue", phase: "C3", implementation_package: "P7.7", status: "equivalent_unproven", assertion: "C3 packaged confined execution exercises the Connect-owned canonical invocation outcome." }],
  ["executor.mcp.tool.skills", { id: "executor-skills-guidance", user: "Named how-to guidance for native tools", owner: "Catalogue", phase: "C3", implementation_package: "P7.7", status: "equivalent_unproven", assertion: "C3 packaged composition guidance fetches the named how-to material exposed by the native skills tool." }],
]);
const externalClientIds = new Set([
  "executor.e2e.e2e.cloud.connect-panel.connect-the-agent-connect-panel-gives-working-copy-for-both-transports",
  "executor.e2e.e2e.cloud.mcp-protocol.mcp-protocol-mcp-answers-a-cors-preflight-allowing-the-headers-an-mcp-client-sends",
  "executor.e2e.e2e.cloud.toolkit-opencode-real.toolkits-the-real-opencode-binary-connects-to-a-toolkit-over-a-large-catalog",
  "executor.e2e.e2e.scenarios.connect-handoff-session.connect-developer-session-agent-chat-handoff-link-paste-key-verified-send",
  "executor.e2e.e2e.scenarios.connect-handoff.connect-the-agentic-handoff-url-opens-this-deployment",
  "executor.e2e.e2e.scenarios.mcp-opencode-real.mcp-oauth-lifecycle-the-real-opencode-binary-stays-signed-in-across-token-expiry",
  "executor.e2e.e2e.scenarios.oauth-client-handoff.oauth-client-createhandoff-returns-a-secret-free-deep-link-and-is-not-approval-gated",
  "executor.e2e.e2e.scenarios.oauth-client-handoff.oauth-client-oauth-clients-create-still-pauses-for-human-approval-and-a-decline-writes-nothing",
  "executor.e2e.e2e.scenarios.oauth-client-handoff.oauth-client-agent-hands-off-the-human-enters-the-secret-in-the-browser-and-the-app-connects",
]);
for (const entry of parseSemanticBehaviorInventory(executor.checkout)) {
  if (entry.category === "behavior.qualified_search_describe_invoke" && entry.capability_id.startsWith("executor.e2e.e2e.cloud.mcp-client-sessions.")) externalClientIds.add(entry.capability_id);
}
const externalClientMapping = { id: "executor-external-client-suite", user: "External client session and handoff compatibility", owner: "AgentAccess", phase: "C3", implementation_package: "P7.4", status: "equivalent_unproven", assertion: "C3 packaged external client session and handoff flows exercise the Connect-owned AgentAccess outcome." };
const explicitDeploymentNonGoals = new Set([
  "executor.package.@executor-js/cloud", "executor.package.@executor-js/host-cloudflare", "executor.package.@executor-js/host-selfhost", "executor.package.@executor-js/marketing", "executor.package.@executor-js/example-all-plugins", "executor.package.@executor-js/example-docs-sdk-quickstart", "executor.package.@executor-js/example-promise-sdk", "executor.package.executor-workspace", "executor.package.@executor-js/cloudflare", "executor.packaging.docker.host-selfhost",
]);
const policyOutcome = (entry) => /(?:auth|oauth|credential|login|logout|whoami|scope|token)/i.test(`${entry.capability_id} ${entry.locators.map((locator) => locator.path).join(" ")}`)
  ? { id: "executor-auth-continuation", user: "Provider authorization and credential continuation", owner: "Connections", phase: "C2", implementation_package: "P7.3", status: "equivalent_unproven", assertion: "C2 packaged authorization continuation exercises the Connect-owned credential outcome." }
  : { id: "executor-policy-approval", user: "Policy approval and authorization continuation", owner: "Catalogue", phase: "C3", implementation_package: "P7.7", status: "equivalent_unproven", assertion: "C3 packaged policy and approval continuation exercises the Connect-owned governed outcome." };
for (const entry of parseSemanticBehaviorInventory(executor.checkout)) {
  const explicitNonGoal = explicitDeploymentNonGoals.has(entry.capability_id);
  const mapping = explicitNonGoal
    ? { id: "executor-deployment-non-goals", user: "Declared hosted, self-hosted, Docker and Cloudflare deployment surfaces outside the local claim", owner: "HostComposition", phase: "post-beta-unsupported", implementation_package: "P7.9", status: "deliberate_non_goal", assertion: "The explicitly declared deployment surface remains outside the local packaged product claim." }
    : externalClientIds.has(entry.capability_id) ? externalClientMapping
    : entry.category === "behavior.large_catalogue_real_agent" ? largeLeafMappings.get(entry.capability_id)
      : entry.category === "behavior.policy_approval_auth_continuation" ? policyOutcome(entry)
        : entry.category === "behavior.cli_desktop_cloud_selfhost_docker_cloudflare_packaging"
          ? { id: "executor-local-packaging", user: "Local CLI and Desktop packaging", owner: "HostComposition", phase: "C5", implementation_package: "P7.9", status: "equivalent_unproven", assertion: "C5 packaged local CLI and Desktop flows exercise the Connect-owned local packaging outcome." }
          : behaviorMap[entry.category];
  if (mapping === undefined) throw new Error(`unclassified Executor semantic leaf ${entry.capability_id}`);
  addOutcome({ outcome_id: mapping.id, user_outcome: mapping.user, owner: mapping.owner, phase: mapping.phase, implementation_package: mapping.implementation_package, status: mapping.status, live_assertion: mapping.assertion, leaves: sourceLeavesFor(executor, entry), evidence: entry.locators.map((locator) => evidenceUrl(executor, lineLocator(locator.path, locator.line, locator.suffix ?? ""))) });
}

const cliCategoryMap = {
  model_catalogue: { id: "cliproxyapi-model-catalogue", user: "Provider model discovery and catalogue", owner: "Connections", phase: "C1", implementation_package: "P7.3", status: "equivalent_unproven", assertion: "C1 packaged provider model discovery exercises the Connect-owned catalogue outcome." },
  provider_account_authorization: { id: "cliproxyapi-account-authorization", user: "Provider account authorization and credential lifecycle", owner: "Connections", phase: "C1", implementation_package: "P7.3", status: "equivalent_unproven", assertion: "C1 packaged provider authorization exercises the Connect-owned credential outcome." },
  provider_account_configuration: { id: "cliproxyapi-account-configuration", user: "Provider account configuration", owner: "Connections", phase: "C1", implementation_package: "P7.3", status: "equivalent_unproven", assertion: "C1 packaged provider configuration exercises the Connect-owned configuration outcome." },
  routing_policy: { id: "cliproxyapi-routing", user: "Account-labelled model routing and bounded policy", owner: "Connections", phase: "C1", implementation_package: "P7.3", status: "equivalent_unproven", assertion: "C1 packaged account-labelled routing exercises the Connect-owned routing outcome." },
  provider_request_compatibility: { id: "cliproxyapi-request-compatibility", user: "Local provider request and response compatibility", owner: "Connections", phase: "C1", implementation_package: "P7.3", status: "equivalent_unproven", assertion: "C1 packaged provider request and response compatibility exercises the Connect-owned outcome." },
  gemini_native_gap: { id: "cliproxyapi-gemini-native", user: "Native Gemini models and interactions compatibility", owner: "Connections", phase: "C2", implementation_package: "P7.3", status: "equivalent_unproven", assertion: "C2 packaged native Gemini model discovery and interaction routes exercise the Connect-owned Gemini wire profile." },
  deliberate_non_goal: { id: "cliproxyapi-declared-non-goals", user: "CLIProxyAPI declared non-goal surfaces", owner: "HostComposition", phase: "post-beta-unsupported", implementation_package: "P7.9", status: "deliberate_non_goal", assertion: "Declared CLIProxyAPI out-of-scope surfaces remain excluded from the local product claim." },
  management_non_goal: { id: "cliproxyapi-management-non-goals", user: "CLIProxyAPI broad management surfaces outside the local claim", owner: "HostComposition", phase: "post-beta-unsupported", implementation_package: "P7.9", status: "deliberate_non_goal", assertion: "Broad management surfaces remain explicitly outside the local product claim unless separately admitted." },
  local_lifecycle: { id: "cliproxyapi-local-lifecycle", user: "Local server lifecycle and keep-alive", owner: "HostComposition", phase: "C5", implementation_package: "P7.9", status: "equivalent_unproven", assertion: "C5 packaged local lifecycle and keep-alive flows exercise the Connect-owned host surface." },
};
const providerFromLeaf = (entry) => {
  if (entry.category === "gemini_native_gap") return "gemini";
  const text = entry.id.toLowerCase();
  if (text.includes("aistudio")) return "gemini";
  for (const provider of ["antigravity", "gemini", "kimi", "xai", "vertex", "claude", "codex"]) if (text.includes(provider)) return provider;
  return undefined;
};
for (const entry of parseCLIProxyAPISourceLeaves(cliProxyApi.checkout)) {
  const provider = providerFromLeaf(entry);
  const providerCoverage = provider !== undefined && ["antigravity", "gemini", "kimi", "xai", "vertex"].includes(provider) && ["model_catalogue", "provider_account_authorization", "provider_account_configuration"].includes(entry.category);
  const mapping = providerCoverage
    ? { id: `cliproxyapi-${provider}-coverage`, user: `${provider[0].toUpperCase()}${provider.slice(1)} provider model and account coverage`, owner: "Connections", phase: "C2", implementation_package: "P7.3", status: "equivalent_unproven", assertion: `C2 packaged ${provider} provider discovery and account coverage exercises the Connect-owned provider profile through the ordinary Connections lifecycle.` }
    : cliCategoryMap[entry.category];
  if (mapping === undefined) throw new Error(`unclassified CLIProxyAPI leaf ${entry.id}`);
  addOutcome({ outcome_id: mapping.id, user_outcome: mapping.user, owner: mapping.owner, phase: mapping.phase, implementation_package: mapping.implementation_package, status: mapping.status, live_assertion: mapping.assertion, leaves: [{ source: cliProxyApi.repository, locators: [entry.locator], source_digest: entry.source_digest }], evidence: [evidenceUrl(cliProxyApi, entry.locator)] });
}

const composioCandidates = [
  { id: "hubspot", name: "HubSpot", summary: "HubSpot CRM tools with provider-owned authorization.", path: "docs/kb/source/toolkits/hubspot/public.md", source: "https://mcp.hubspot.com/anthropic", reason: "oauth_connection_required" },
  { id: "attio", name: "Attio", summary: "Attio workspace tools with provider-owned authorization.", path: "docs/kb/source/toolkits/attio/public.md", source: "https://mcp.attio.com/mcp", reason: "oauth_connection_required" },
  { id: "tavily", name: "Tavily", summary: "Tavily search tools with a separately reviewed provider connection.", path: "docs/kb/source/toolkits/tavily/public.md", source: "https://mcp.tavily.com/mcp", reason: "provider_connection_required" },
];
for (const candidate of composioCandidates) if (!existsSync(join(composio.checkout, candidate.path))) throw new Error(`missing admitted Composio candidate ${candidate.path}`);
const composioRecords = composioCandidates.map((candidate) => ({ capability_id: `composio:${candidate.id}`, category: "composio", preset_id: candidate.id, protocol: "mcp", name: candidate.name, summary: candidate.summary, source: candidate.source, status: "setup_required", reason: candidate.reason, source_locator: `${candidate.path}#L1`, source_digest: sourceDigest(composio.checkout, candidate.path), attribution: { repository: composio.repository, commit: composio.commit, license_path: composio.license_path, evidence_ref: evidenceUrl(composio, `${candidate.path}#L1`) } }));
const composioBase = { schema: "PackageSourceCandidateManifestV1", source_repository: composio.repository, source_commit: composio.commit, source_license_path: composio.license_path, source_license_digest: composio.license_digest, records: composioRecords };
const composioManifest = { ...composioBase, directory_digest: hash(JSON.stringify(composioBase)) };
addOutcome({ outcome_id: "composio-source-candidates", user_outcome: "Explicit Composio source candidate metadata", owner: "Connections", phase: "C2", implementation_package: "P7.2", status: "equivalent_unproven", live_assertion: "Packaged Package-source browsing exposes the three source-pinned Composio provider records as inert setup-required MCP recipes without a Composio runtime.", leaves: composioCandidates.map((candidate) => ({ source: composio.repository, locators: [`${candidate.path}#L1`], source_digest: sourceDigest(composio.checkout, candidate.path) })), evidence: composioCandidates.map((candidate) => evidenceUrl(composio, `${candidate.path}#L1`)) });

try {
  execFileSync("git", ["cat-file", "-e", `${admissionBaseline}^{commit}`], { cwd: root, stdio: "ignore" });
  execFileSync("git", ["merge-base", "--is-ancestor", admissionBaseline, "HEAD"], { cwd: root, stdio: "ignore" });
} catch {
  throw new Error(`audited admission baseline ${admissionBaseline} is not a resolvable ancestor of the current lane`);
}
const ledgerBase = {
  schema: "ParityOutcomeLedgerV1",
  connect_commit: admissionBaseline,
  sources: sources.map((source) => ({ repository: source.repository, commit: source.commit, license_digest: source.license_digest })),
  outcomes: [...outcomes.values()].map((outcome) => ({ ...outcome, source_leaves: outcome.source_leaves.sort((left, right) => left.source.localeCompare(right.source) || left.locators.join("\n").localeCompare(right.locators.join("\n"))), evidence_refs: [...new Set(outcome.evidence_refs)].sort(compare), same_cutover_deletions: [...new Set(outcome.same_cutover_deletions)].sort(compare) })).sort((left, right) => left.outcome_id.localeCompare(right.outcome_id)),
};
const ledger = { ...ledgerBase, ledger_digest: hash(JSON.stringify(ledgerBase)) };
const candidateJson = `${JSON.stringify(candidateManifest)}\n`;
const ledgerJson = `${JSON.stringify(ledger)}\n`;
mkdirSync(join(root, "fixtures/source-admission"), { recursive: true });
writeAtomically(join(root, "fixtures/executor/PackageSourceCandidateManifestV1.json"), candidateJson);
writeAtomically(join(root, "docs/source/package-source-candidate-manifest.json"), candidateJson);
const composioJson = `${JSON.stringify(composioManifest)}\n`;
mkdirSync(join(root, "fixtures/composio"), { recursive: true });
writeAtomically(join(root, "fixtures/composio/PackageSourceCandidateManifestV1.json"), composioJson);
writeAtomically(join(root, "docs/source/composio-package-source-candidate-manifest.json"), composioJson);
writeAtomically(join(root, "fixtures/source-admission/ParityOutcomeLedgerV1.json"), ledgerJson);
writeAtomically(join(root, "docs/source/parity-outcome-ledger.json"), ledgerJson);
const pickerPath = join(root, "apps/desktop/src/desktop-source-pickers.js");
const pickers = readFileSync(pickerPath, "utf8");
const pickerStart = pickers.indexOf("const presetDirectoryJson = ");
const pickerMarker = "const loadPresetDirectory = () => JSON.parse(presetDirectoryJson);";
const pickerEnd = pickers.indexOf(pickerMarker, pickerStart);
if (pickerStart < 0 || pickerEnd < 0) throw new Error("Desktop preset directory seam is missing from desktop-source-pickers.js");
const embeddedDirectory = JSON.stringify(JSON.stringify(candidateManifest));
const updatedPickers = pickers.slice(0, pickerStart) + "const presetDirectoryJson = " + embeddedDirectory + ";\n" + pickerMarker + pickers.slice(pickerEnd + pickerMarker.length);
writeAtomically(pickerPath, updatedPickers);
console.log(`generated ${candidateRecords.length + composioRecords.length} source candidates and ${ledger.outcomes.length} parity outcomes from ${sources.length} pinned sources`);
