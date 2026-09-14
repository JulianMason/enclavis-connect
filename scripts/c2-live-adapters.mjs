/**
 * Boundary adapters for existing C2 browser runners.
 *
 * An adapter is deliberately fail-closed: a runner which did not observe the
 * fact (or did not seal the identity needed by the C2 proof) returns blocked.
 * These functions never infer a live fact from a label, URL, or expected
 * operation count.
 */
import { readFileSync } from "node:fs";
import { adaptRawEvidenceRecords, c2EvidenceProducer } from "./c2-raw-evidence.mjs";

const record = (value) => Object.prototype.toString.call(value) === "[object Object]";
const string = (value) => Object.prototype.toString.call(value) === "[object String]";
const digest = (value) => string(value) && /^[0-9a-f]{64}$/.test(value);
const blocked = (reason) => ({ status: "blocked", reason });
const pass = (fact) => ({ status: "pass", fact });
const requiredProtocols = ["mcp", "openapi", "openapi31", "graphql", "discovery", "website", "custom"];
const oauthProfiles = {
  "google-oauth-v2": { provider: "Google", authorization_origin: "https://accounts.google.com", token_origin: "https://oauth2.googleapis.com" },
  "microsoft-graph-v1": { provider: "Microsoft Graph", authorization_origin: "https://login.microsoftonline.com", token_origin: "https://login.microsoftonline.com" },
};

const sourceCommit = (value) => string(value) && /^[0-9a-f]{40}$/.test(value);

export const adaptUpgradeResult = (result, context = {}) => {
  if (!record(result) || result.status !== "pass") return blocked("packaged Desktop upgrade runner did not return a passing observation");
  const journey = result.journey;
  if (result.c2_live_claim !== true || journey?.from_c1_artifact !== true || journey?.to_c2_artifact !== true || journey?.surface !== "desktop" || journey?.seeded_development_data !== false || !sourceCommit(journey.source_commit) || journey.source_commit !== context.admittedCommitSha || !digest(journey.c1_artifact_set_sha256) || journey.c1_artifact_set_sha256 !== context.admittedC1ArtifactSetSha256 || !digest(journey.c2_artifact_set_sha256) || journey.c2_artifact_set_sha256 !== context.admittedC2ArtifactSetSha256) {
    return blocked("the packaged browser runner is not a physical C1-to-C2 upgrade proof; run the explicit packaged upgrade journey");
  }
  return pass({ from_c1_artifact: true, to_c2_artifact: true, surface: "desktop", seeded_development_data: false, commit_sha: journey.source_commit, predecessor_artifact_set_sha256: journey.c1_artifact_set_sha256, artifact_set_sha256: journey.c2_artifact_set_sha256 });
};

const sourceFact = (source) => record(source) && string(source.protocol) && source.surface === "desktop" && string(source.identity) && source.identity.length > 0 && digest(source.source_sha256) && Number.isSafeInteger(source.operation_count) && source.operation_count > 0 ? {
  protocol: source.protocol,
  surface: "desktop",
  identity: source.identity,
  source_sha256: source.source_sha256,
  operation_count: source.operation_count,
} : undefined;

export const adaptProtocolInventoryResult = (result) => {
  if (!record(result) || result.status !== "pass" || !Array.isArray(result.sources)) return blocked("protocol runner did not return an observed source inventory");
  const sources = requiredProtocols.map((protocol) => sourceFact(result.sources.find((source) => source?.protocol === protocol)));
  if (sources.some((source) => source === undefined)) return blocked("protocol runner did not seal a source identity and content digest for every required protocol");
  return pass({ sources });
};

export const adaptReconciliationResult = (result) => {
  if (!record(result) || result.status !== "pass") return blocked("reconciliation runner did not return a passing observation");
  const fact = result.reconciliation;
  if (!record(fact)) return blocked("reconciliation runner did not return a sealed reconciliation fact");
  const required = ["source_operation_count", "reconciled_operation_count", "unclassified_operation_count", "silently_dropped_operation_count"];
  if (!required.every((key) => Number.isSafeInteger(fact[key]) && fact[key] >= 0) || !digest(fact.source_sha256)) return blocked("reconciliation observation lacks the bounded source counts and content digest required for C2 proof");
  return pass(Object.fromEntries([...required, "source_sha256"].map((key) => [key, fact[key]])));
};

export const adaptReconciliationEvidence = ({ rawEvidenceRoot, runId }) => {
  const observation = rawRecords({ rawEvidenceRoot, runId, leg: "reconciliation" }).find(({ witness }) => witness.source === "upstream");
  return adaptReconciliationResult(observation === undefined ? undefined : { status: "pass", reconciliation: observation.value });
};

export const adaptRevisionOutageResult = (result) => {
  if (!record(result) || result.status !== "pass") return blocked("revision/outage runner did not return a passing observation");
  const keys = ["stale_cursor_rejected", "stale_invocation_rejected", "network_interrupted", "source_unavailable", "last_complete_revision_retained"];
  if (result.real_source_revision_changed !== true && result.changed_revision === undefined) return blocked("revision/outage runner did not observe a changed source revision");
  if (!keys.every((key) => result[key] === true)) return blocked("revision/outage runner did not observe every stale-work and outage invariant");
  return pass({ real_source_revision_changed: true, ...Object.fromEntries(keys.map((key) => [key, true])) });
};

export const adaptOAuthLifecycleResult = (result, context) => {
  if (record(result) && result.status === "blocked" && string(result.reason)) return blocked(result.reason);
  const profile = oauthProfiles[result?.provider_profile];
  const refreshObserved = result?.refreshed === true || result?.refreshed === "observed";
  if (!record(result) || result.status !== "pass" || result.system_browser !== true || result.authorized !== true || result.daemon_restarted_before_refresh !== true || !refreshObserved || result.disconnected !== true || result.agents_reauthorized !== false || profile === undefined || result.provider !== profile.provider || result.authorization_origin !== profile.authorization_origin || result.token_origin !== profile.token_origin) return blocked("OAuth runner did not return a complete profile-bound external system-browser authorization, refresh, and disconnect observation");
  const observations = rawRecords({ ...context, leg: "oauth_lifecycle" });
  if (!observations.some(({ witness }) => witness.source === "desktop" && witness.leg === "oauth_lifecycle") || !observations.some(({ witness }) => witness.source === "upstream" && witness.leg === "oauth_lifecycle")) return blocked("OAuth runner did not seal both Desktop authorization/disconnect and upstream refresh observations");
  return pass({ system_browser: true, provider_profile: result.provider_profile, provider: profile.provider, authorization_origin: profile.authorization_origin, token_origin: profile.token_origin, authorized: true, daemon_restarted_before_refresh: true, refreshed: true, disconnected: true, agents_reauthorized: false });
};

const protocolAgentRecords = ({ rawEvidenceRoot, runId, leg }) => rawRecords({ rawEvidenceRoot, runId, leg })
  .filter(({ witness, value }) => witness.source === "agent" && record(value) && string(value.protocol) && string(value.tool));

export const adaptAgentProtocolRecords = (observations) => {
  const protocols = ["mcp", "openapi", "openapi31", "graphql", "discovery", "website", "custom"];
  const expectedTools = ["enclavis_connect_search", "enclavis_connect_describe", "enclavis_connect_invoke"];
  const facts = protocols.map((protocol) => {
    const entries = observations.filter(({ value }) => value.protocol === protocol);
    if (entries.length !== expectedTools.length || entries.some(({ witness, transcript }) => witness?.source !== "agent" || transcript?.exit_code !== 0) || new Set(entries.map(({ value }) => value.tool)).size !== expectedTools.length || expectedTools.some((tool) => !entries.some(({ value }) => value.tool === tool))) return undefined;
    const actions = new Map(entries.map((entry) => [entry.value.tool, entry]));
    const search = actions.get("enclavis_connect_search");
    const describe = actions.get("enclavis_connect_describe");
    const invoke = actions.get("enclavis_connect_invoke");
    if (search === undefined || describe === undefined || invoke === undefined) return undefined;
    return { protocol, search: true, describe: true, invoke: true, agent: "Pi", witness: invoke.witness.transcript_path };
  });
  if (facts.some((fact) => fact === undefined)) return blocked("agent protocol evidence does not contain completed Pi search, describe, and invoke journeys for every protocol");
  return pass({ protocols: facts });
};

export const adaptAgentProtocolsEvidence = ({ rawEvidenceRoot, runId }) => adaptAgentProtocolRecords(protocolAgentRecords({ rawEvidenceRoot, runId, leg: "agent_protocols" }));

export const adaptPiOpenCodeEvidence = (result, { rawEvidenceRoot, runId }) => {
  const observations = rawRecords({ rawEvidenceRoot, runId, leg: "pi_opencode" });
  const agents = ["Pi", "OpenCode"].map((agent) => {
    const desktop = observations.find(({ witness, transcript, value }) => witness.source === "desktop" && transcript.exit_code === 0 && value?.agent === agent && value.model_canary === true && value.tool_canary === true && digest(value.executable_sha256));
    const attached = observations.find(({ witness, transcript, value }) => witness.source === "agent" && transcript.exit_code === 0 && value?.agent === agent && value.model_exchange === true && value.tool_invocation === true && digest(value.executable_sha256));
    const identity = observations.find(({ witness, transcript, value }) => witness.source === "agent" && transcript.exit_code === 0 && value?.agent === agent && value.command_kind === "agent_identity" && value.observed === true && string(value.version) && value.version.length > 0 && digest(value.executable_sha256));
    return desktop !== undefined && attached !== undefined && identity !== undefined && desktop.value.executable_sha256 === attached.value.executable_sha256 && attached.value.executable_sha256 === identity.value.executable_sha256
      ? { name: agent.toLowerCase(), version: identity.value.version, executable_sha256: identity.value.executable_sha256, model_exchange: true, tool_invocation: true }
      : undefined;
  });
  if (agents.some((agent) => agent === undefined)) return blocked("Pi/OpenCode evidence does not contain Desktop and agent canaries with sealed executable identities for both agents");
  return pass({ agents, codex_config_rewritten: false, claude_config_rewritten: false });
};

const rawRecords = ({ rawEvidenceRoot, runId, leg }) => adaptRawEvidenceRecords({ rawEvidenceRoot, runId, leg, producer: c2EvidenceProducer });

export const adaptArtifactLifecycleRecords = (observations, { allowSourceBoundRestartProjection = false } = {}) => {
  const groups = new Map();
  for (const observation of observations) {
    const segment = observation.segment ?? observation.witness?.transcript_path?.split("/")?.[1];
    if (!string(segment)) continue;
    groups.set(segment, [...(groups.get(segment) ?? []), observation]);
  }
  const complete = [...groups.values()].find((entries) => entries.length === 4 && entries.every(({ witness, transcript, runner_status }) => witness.source === "agent" && transcript.exit_code === 0 && runner_status === "pass") && new Set(entries.map(({ value }) => value?.action)).size === 4 && ["create", "update", "show", "delete"].every((action) => entries.some(({ value }) => value?.action === action)));
  if (complete === undefined) return blocked("artifact lifecycle evidence does not contain one complete sealed lifecycle segment");
  const byAction = Object.fromEntries(complete.map((entry) => [entry.value.action, entry]));
  const create = byAction.create?.value; const update = byAction.update?.value; const show = byAction.show?.value; const remove = byAction.delete?.value;
  if (!digest(create.sha256) || !digest(update.sha256) || create.sha256 === update.sha256 || create.version !== 1 || update.version !== 2 || show.sha256 !== update.sha256 || (!allowSourceBoundRestartProjection && show.daemon_restarted !== true) || remove.lifecycle_state !== "tombstoned" || remove.tombstone_version !== 3) return blocked("artifact lifecycle observations are incomplete or do not preserve immutable bytes");
  const agent = complete.every((entry) => entry.value?.agent === "Pi") ? "Pi" : undefined;
  if (agent === undefined) return blocked("artifact lifecycle evidence does not identify the exercising agent");
  return pass({ agent, first_sha256: create.sha256, second_sha256: update.sha256, created: true, updated: true, daemon_restarted_before_replay: show.daemon_restarted === true, replayed_same_bytes: show.sha256 === update.sha256, tombstoned: true });
};

export const adaptArtifactLifecycleEvidence = ({ rawEvidenceRoot, runId, segment }) => adaptArtifactLifecycleRecords(rawRecords({ rawEvidenceRoot, runId, leg: "artifact_lifecycle" }).filter((entry) => segment === undefined || entry.segment === segment));

export const adaptC2LegResult = (leg, result, context = {}) => ({
  upgrade: (value) => adaptUpgradeResult(value, context),
  protocol_inventory: adaptProtocolInventoryResult,
  reconciliation: () => adaptReconciliationEvidence(context),
  revision_outage: adaptRevisionOutageResult,
  artifact_lifecycle: () => adaptArtifactLifecycleEvidence(context),
  agent_protocols: () => adaptAgentProtocolsEvidence(context),
  pi_opencode: (value) => adaptPiOpenCodeEvidence(value, context),
  oauth_lifecycle: (value) => adaptOAuthLifecycleResult(value, context),
}[leg]?.(result) ?? blocked(`no concrete adapter is implemented for ${leg}`));

const parseResultText = (text) => {
  const line = text.trim().split("\n").reverse().find((candidate) => candidate.trim().length > 0);
  if (line === undefined) return undefined;
  try { return JSON.parse(line); } catch { return undefined; }
};

/** Adapter CLI: consume one existing runner's stdout and emit one C2-LIVE result. */
if (process.argv[1] === new URL(import.meta.url).pathname) {
  const leg = process.argv[2];
  const input = process.argv[3] === undefined ? readFileSync(0, "utf8") : readFileSync(process.argv[3], "utf8");
  const result = leg === "artifact_lifecycle" ? undefined : parseResultText(input);
  const adapted = adaptC2LegResult(leg, result, { rawEvidenceRoot: process.env.C2_LIVE_EVIDENCE_DIR, runId: process.env.C2_LIVE_RUN_ID });
  process.stdout.write(`${JSON.stringify(adapted)}\n`);
}
