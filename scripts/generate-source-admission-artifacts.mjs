import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifiedPinnedSources } from "./public-source-lib.mjs";
import { parseCLIProxyAPISourceLeaves } from "./source-admission-manifest-parser.mjs";
import { parsePresetDirectoryRecords } from "./executor-manifest-parser.mjs";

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
const executorV1 = sourceFor(sources, "Executor v1");
const cliProxyApi = sourceFor(sources, "CLIProxyAPI");
const composio = sourceFor(sources, "Composio");
if (!/^[0-9a-f]{40}$/.test(admissionBaseline)) throw new Error("invalid audited admission baseline");

const candidateRecords = parsePresetDirectoryRecords(executorV1.checkout).map((record) => ({
  ...record,
  attribution: {
    repository: executorV1.repository,
    commit: executorV1.commit,
    license_path: executorV1.license_path,
    evidence_ref: evidenceUrl(executorV1, record.source_locator),
  },
}));
const expectedCounts = { openapi: 19, graphql: 5, mcp: 14, google_discovery: 21, microsoft_graph: 27 };
for (const [category, expected] of Object.entries(expectedCounts)) {
  const actual = candidateRecords.filter((record) => record.category === category).length;
  if (actual !== expected) throw new Error(`unexpected Package candidate registry shape for ${category}: ${actual}`);
}
const candidateBase = {
  schema: "PackageSourceCandidateManifestV1",
  source_repository: executorV1.repository,
  source_commit: executorV1.commit,
  source_license_path: executorV1.license_path,
  source_license_digest: executorV1.license_digest,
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
  return { leaves: [{ source: executorV1.repository, locators: [locator], source_digest: record.source_digest }], evidence: [record.attribution.evidence_ref] };
});
for (const item of candidateLeaves) addOutcome({
  outcome_id: "executor-package-source-candidates",
  user_outcome: "Explicit Package source candidate browsing",
  owner: "Packages",
  phase: "C2",
  implementation_package: "P7.1",
  status: candidateRecords.some((record) => record.status === "unsupported") ? "partial" : "equivalent_unproven",
  live_assertion: "Packages lists every admitted candidate with where it came from. A ready one installs, Use as tool connects the service it brings, and an agent calls its tool by invoke and by a code mode program. One Connect cannot add shows a plain reason and cannot be installed.",
  deletions: ["scripts/generate-executor-manifest.mjs", "scripts/generate-executor-preset-directory.mjs", "fixtures/executor/ExecutorCapabilityManifestV1.json", "fixtures/executor/ExecutorPresetDirectoryV1.json", "docs/source/executor-capability-manifest.json", "docs/source/executor-preset-directory.json", "packages/connect/src/packages/executor-descriptor-normalizer.ts", "packages/connect/src/packages/executor-directory.ts", "tests/conformance/manifest.test.ts", "tests/conformance/preset-directory.test.ts"],
  ...item,
});

// Executor v2 has no static inventory to parse, so each row of its gap table is settled by hand
// in sources/executor-v2-parity.json and admitted here against the pinned v2 checkout.
const rowStatuses = new Set(["done", "ahead", "deliberate_non_goal", "later"]);
const v2Rows = JSON.parse(readFileSync(join(root, "sources/executor-v2-parity.json"), "utf8")).rows;
for (const row of v2Rows) {
  const [path, line] = row.executor_locator.split("#L");
  if (!rowStatuses.has(row.status) || !existsSync(join(executor.checkout, path)) || readFileSync(join(executor.checkout, path), "utf8").split("\n").length < Number(line)) throw new Error(`unsettled or unlocated Executor v2 row ${row.row}`);
  if (row.status === "later" && !row.batch.startsWith("Later: ")) throw new Error(`Executor v2 row ${row.row} is later without a batch name`);
  addOutcome({ outcome_id: `executor-v2-row-${String(row.row).padStart(3, "0")}`, user_outcome: row.capability, owner: row.owner, phase: row.batch, implementation_package: "Executor v2 parity", status: row.status, live_assertion: row.note, leaves: [{ source: executor.repository, locators: [row.executor_locator], source_digest: sourceDigest(executor.checkout, path) }], evidence: [evidenceUrl(executor, row.executor_locator)] });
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
const liveEvidencePath = "docs/source/parity-live-evidence.json";
const liveVerdicts = JSON.parse(readFileSync(join(root, liveEvidencePath), "utf8")).outcomes;
for (const [outcomeId, verdict] of Object.entries(liveVerdicts)) {
  const outcome = outcomes.get(outcomeId);
  if (outcome === undefined || outcome.status === "deliberate_non_goal") throw new Error(`live verdict has no admitted outcome: ${outcomeId}`);
  outcome.status = verdict.status;
  outcome.evidence_refs.push(`${liveEvidencePath}#${outcomeId}`);
}
// Every row ends settled: a proven outcome is done; one not yet proven names the later batch that owns it.
const laterBatch = (outcome) => outcome.outcome_id.startsWith("cliproxyapi-") ? "Later: model provider coverage" : "Later: sources and catalogue breadth";
for (const outcome of outcomes.values()) {
  if (outcome.status === "equivalent_proven") outcome.status = "done";
  else if (!rowStatuses.has(outcome.status)) { outcome.status = "later"; outcome.delivery_phase = laterBatch(outcome); }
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
// ProductControl reads this canonical manifest through
// packages/connect/src/packages/source-candidate-directory.ts. The retired
// desktop renderer no longer receives a copied preset directory.
console.log(`generated ${candidateRecords.length + composioRecords.length} source candidates and ${ledger.outcomes.length} parity outcomes from ${sources.length} pinned sources`);
