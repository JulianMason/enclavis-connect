/** Fail-closed facts required by the complete C2 production-live journey. */
export const c2Legs = ["preflight", "upgrade", "protocol_inventory", "oauth_lifecycle", "reconciliation", "agent_protocols", "revision_outage", "pi_opencode", "artifact_lifecycle"];
const digest = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const nonNegative = (value) => Number.isSafeInteger(value) && value >= 0;
const protocols = ["mcp", "openapi", "openapi31", "graphql", "discovery", "website", "custom"];
// C2-LIVE must demonstrate a real, declared OAuth provider—not merely a
// callback shaped like OAuth.  These are public origins only; Connect never
// ships a client secret or a provider token in the proof bundle.
const oauthProfiles = {
  "microsoft-graph-v1": {
    provider: "Microsoft Graph",
    authorizationOrigin: "https://login.microsoftonline.com",
    tokenOrigin: "https://login.microsoftonline.com",
  },
  "google-oauth-v2": {
    provider: "Google",
    authorizationOrigin: "https://accounts.google.com",
    tokenOrigin: "https://oauth2.googleapis.com",
  },
};
const requiredWitnesses = { preflight: 1, upgrade: 2, protocol_inventory: 7, oauth_lifecycle: 2, reconciliation: 1, agent_protocols: 7, revision_outage: 2, pi_opencode: 2, artifact_lifecycle: 4 };
const requiredWitnessSources = { preflight: ["system"], upgrade: ["desktop"], protocol_inventory: ["desktop"], oauth_lifecycle: ["desktop", "upstream"], reconciliation: ["upstream"], agent_protocols: ["agent"], revision_outage: ["desktop", "upstream"], pi_opencode: ["agent"], artifact_lifecycle: ["agent"] };
const exactly = (entries, names) => Array.isArray(entries) && entries.length === names.length && new Set(entries.map((entry) => entry?.name)).size === names.length && names.every((name) => entries.some((entry) => entry?.name === name));
const pass = (fact, test) => { try { return test(fact) === true; } catch { return false; } };
const timestamp = (value) => Number.isFinite(Date.parse(value));

export const c2LegFacts = {
  preflight: [["a clean C1 accepted baseline", (fact) => fact.clean_state === true && digest(fact.predecessor_artifact_set_sha256) && fact.c1_live_accepted === true]],
  upgrade: [["the packaged C1 artifact was upgraded through public Desktop actions", (fact) => fact.from_c1_artifact === true && fact.to_c2_artifact === true && fact.surface === "desktop" && fact.seeded_development_data === false && /^[0-9a-f]{40}$/.test(fact.commit_sha ?? "") && digest(fact.predecessor_artifact_set_sha256) && digest(fact.artifact_set_sha256)]],
  protocol_inventory: [["one Desktop-connected real source of every C2 protocol", (fact) => Array.isArray(fact.sources) && fact.sources.length === protocols.length && protocols.every((protocol) => fact.sources.some((source) => source?.protocol === protocol && source.surface === "desktop" && typeof source.identity === "string" && source.identity.length > 0 && digest(source.source_sha256) && nonNegative(source.operation_count) && source.operation_count > 0))]],
  oauth_lifecycle: [["a system-browser grant from a declared Google or Microsoft profile refreshed after restart and disconnected without agent reauthorization", (fact) => {
    const profile = oauthProfiles[fact.provider_profile];
    return profile !== undefined && fact.system_browser === true && fact.provider_profile in oauthProfiles && fact.provider === profile.provider && fact.authorization_origin === profile.authorizationOrigin && fact.token_origin === profile.tokenOrigin && fact.authorized === true && fact.daemon_restarted_before_refresh === true && fact.refreshed === true && fact.disconnected === true && fact.agents_reauthorized === false;
  }]],
  reconciliation: [["at least 3,300 real operations reconciled without loss", (fact) => nonNegative(fact.source_operation_count) && fact.source_operation_count >= 3300 && fact.reconciled_operation_count === fact.source_operation_count && fact.unclassified_operation_count === 0 && fact.silently_dropped_operation_count === 0 && digest(fact.source_sha256)]],
  agent_protocols: [["an attached agent searched, described, and harmlessly invoked each protocol", (fact) => Array.isArray(fact.protocols) && fact.protocols.length === protocols.length && protocols.every((protocol) => fact.protocols.some((item) => item?.protocol === protocol && item.search === true && item.describe === true && item.invoke === true && typeof item.agent === "string" && item.agent.length > 0 && typeof item.witness === "string" && item.witness.length > 0))]],
  revision_outage: [["a real source revision rejected stale work and an outage retained only the last complete catalogue", (fact) => fact.real_source_revision_changed === true && fact.stale_cursor_rejected === true && fact.stale_invocation_rejected === true && fact.network_interrupted === true && fact.source_unavailable === true && fact.last_complete_revision_retained === true]],
  pi_opencode: [["real Pi and OpenCode used the existing model and tool without rewriting Codex or Claude", (fact) => exactly(fact.agents, ["pi", "opencode"]) && fact.agents.every((agent) => agent.model_exchange === true && agent.tool_invocation === true) && fact.codex_config_rewritten === false && fact.claude_config_rewritten === false]],
  artifact_lifecycle: [["an attached agent created, updated, replayed after restart, and tombstoned immutable bytes", (fact) => typeof fact.agent === "string" && fact.agent.length > 0 && digest(fact.first_sha256) && digest(fact.second_sha256) && fact.first_sha256 !== fact.second_sha256 && fact.created === true && fact.updated === true && fact.daemon_restarted_before_replay === true && fact.replayed_same_bytes === true && fact.tombstoned === true]],
};

export const c2Verdict = (legs) => c2Legs.some((name) => legs[name]?.status === "failed") ? "fail" : c2Legs.some((name) => legs[name]?.status === "blocked") ? "blocked" : "pass";

const sealEvidence = ({ entries, safe, within, exists, isFile, digest: fileDigest, parse, walk, fail }) => {
  const sealed = new Set();
  if (!Array.isArray(entries) || entries.length === 0) fail("evidence_files are required");
  for (const entry of entries) {
    if (!safe(entry.path) || !digest(entry.sha256) || sealed.has(entry.path) || !within(entry.path) || !exists(entry.path) || !isFile(entry.path) || fileDigest(entry.path) !== entry.sha256) fail(`evidence mismatch ${entry.path}`);
    sealed.add(entry.path);
  }
  walk(new Set(["manifest.json", "artifact_inventory.json", ...sealed]));
  return { read: (path) => { if (!sealed.has(path)) fail(`C2 evidence path is not sealed: ${path}`); return parse(path); }, entry: (path) => { if (!sealed.has(path)) fail(`C2 evidence path is not sealed: ${path}`); return entries.find((candidate) => candidate.path === path); } };
};

const verifyRawWitnesses = ({ name, leg, manifest, evidence, fail }) => {
  const paths = leg.witness_paths;
  if (!Array.isArray(paths) || new Set(paths).size !== paths.length || paths.length < requiredWitnesses[name]) fail(`leg ${name} needs ${requiredWitnesses[name]} independent raw witnesses`);
  const transcriptPaths = new Set(); const sources = new Set(); const started = Date.parse(manifest.started_at); const finished = Date.parse(manifest.finished_at);
  for (const path of paths) {
    const witness = evidence.read(path);
    if (!witness || witness.schema !== "C2RawWitnessV1" || witness.leg !== name || witness.run_id !== manifest.run_id || !["desktop", "agent", "upstream", "system"].includes(witness.source) || !timestamp(witness.observed_at) || typeof witness.transcript_path !== "string" || !digest(witness.transcript_sha256)) fail(`leg ${name} has an invalid raw witness`);
    if (Date.parse(witness.observed_at) < started || Date.parse(witness.observed_at) > finished || transcriptPaths.has(witness.transcript_path)) fail(`leg ${name} raw witnesses are not independent journey observations`);
    transcriptPaths.add(witness.transcript_path); sources.add(witness.source);
    const entry = evidence.entry(witness.transcript_path); const transcript = evidence.read(witness.transcript_path);
    if (entry.sha256 !== witness.transcript_sha256 || !transcript || transcript.schema !== "C2RawTranscriptV1" || typeof transcript.producer !== "string" || transcript.producer.length === 0 || transcript.run_id !== manifest.run_id || !timestamp(transcript.recorded_at) || Date.parse(transcript.recorded_at) < started || Date.parse(transcript.recorded_at) > finished || typeof transcript.command !== "string" || transcript.command.length === 0 || !Number.isInteger(transcript.exit_code) || typeof transcript.stdout !== "string" || transcript.stdout.length === 0 || typeof transcript.stderr !== "string") fail(`leg ${name} raw witness is not an immutable transcript`);
  }
  if (!requiredWitnessSources[name].every((source) => sources.has(source))) fail(`leg ${name} is missing its required raw observation source`);
};

export const checkC2Proof = async ({ manifest, inventory, tierB, artifactRoot, safe, within, exists, isFile, digest: fileDigest, parse, walk, artifactExists, artifactIsFile, artifactDigest, rejectPrivateData, containsHostPath, planDigest, inventoryDigest, resourceProfileDigest, ancestry, fail }) => {
  rejectPrivateData(manifest, "manifest"); rejectPrivateData(inventory, "artifact inventory");
  if (containsHostPath(manifest) || containsHostPath(inventory)) fail("bundle contains an unredacted host path");
  const evidence = sealEvidence({ entries: manifest.evidence_files, safe, within, exists, isFile, digest: fileDigest, parse, walk, fail }); const read = evidence.read;
  if (manifest.schema !== "LiveProofC2V1" || manifest.milestone !== "C2-LIVE") fail("bundle is not a C2-LIVE proof");
  if (typeof manifest.run_id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(manifest.run_id)) fail("C2 proof is missing a valid run identity");
  for (const name of c2Legs) {
    const leg = manifest.legs?.[name];
    if (leg === undefined) fail(`leg is missing: ${name}`);
    if (leg.status !== "passed" && typeof leg.reason !== "string") fail(`leg ${name} is ${leg.status} without a reason`);
    if (leg.status === "passed") {
      const observation = read(leg.evidence_path);
      if (observation?.schema !== "C2LegObservationV1" || observation.leg !== name || observation.run_id !== manifest.run_id) fail(`leg ${name} says it passed without a run-bound observation`);
      verifyRawWitnesses({ name, leg, manifest, evidence, fail });
      if (!c2LegFacts[name].every(([, test]) => pass(observation, test))) fail(`leg ${name} says it passed, and its evidence does not show the required C2 facts`);
    }
  }
  const verdict = c2Verdict(manifest.legs ?? {});
  if (manifest.verdict !== verdict) fail(`manifest verdict is ${manifest.verdict} and its legs read ${verdict}`);
  if (verdict !== "pass") return verdict;
  if (read(manifest.legs.preflight.evidence_path).predecessor_artifact_set_sha256 !== manifest.predecessor_artifact_set_sha256) fail("C2 preflight evidence is not bound to the named accepted C1 artifact set");
  if (manifest.predecessor_artifact_set_sha256 === manifest.artifact_set_sha256) fail("C2 proof does not name a distinct accepted C1 predecessor artifact set");
  const upgradeFact = read(manifest.legs.upgrade.evidence_path);
  if (upgradeFact.commit_sha !== manifest.commit_sha || upgradeFact.predecessor_artifact_set_sha256 !== manifest.predecessor_artifact_set_sha256 || upgradeFact.artifact_set_sha256 !== manifest.artifact_set_sha256) fail("C2 upgrade evidence is not bound to the admitted source and artifact sets");
  if (!Array.isArray(manifest.agents) || !exactly(manifest.agents, ["codex", "claude-code", "pi", "opencode"])) fail("C2 proof does not seal all four attached agent identities");
  if (!Array.isArray(manifest.upstreams) || manifest.upstreams.length !== protocols.length || !protocols.every((protocol) => manifest.upstreams.some((upstream) => upstream.protocol === protocol && typeof upstream.identity === "string" && upstream.identity.length > 0))) fail("C2 proof does not seal all seven protocol sources");
  if (!tierB) return "structural";
  if (manifest.commit_sha !== inventory.source_commit || manifest.plan_sha256 !== planDigest || !(await ancestry(manifest.commit_sha))) fail("manifest is not bound to the current plan and source");
  if (!Number.isFinite(Date.parse(manifest.started_at)) || !Number.isFinite(Date.parse(manifest.finished_at)) || Date.parse(manifest.finished_at) < Date.parse(manifest.started_at) || !Number.isFinite(Date.parse(manifest.expires_at)) || Date.parse(manifest.expires_at) <= Date.now()) fail("proof timestamps are invalid or expired");
  if (inventory.schema !== "ReleaseArtifactInventoryV3" || inventory.platform !== "darwin-arm64" || inventory.resource_profile_sha256 !== resourceProfileDigest || inventory.artifact_set_sha256 !== inventoryDigest(inventory) || manifest.artifact_set_sha256 !== inventory.artifact_set_sha256) fail("inventory is not current and content-bound");
  const npm = inventory.artifacts?.find((entry) => entry.relative_path?.endsWith(".tgz")); const dmg = inventory.artifacts?.find((entry) => entry.relative_path?.endsWith(".dmg"));
  if (!npm || !dmg || manifest.artifacts?.npm_sha256 !== npm.sha256 || manifest.artifacts?.dmg_sha256 !== dmg.sha256 || manifest.artifacts.daemon_sidecar_sha256 !== inventory.daemon_sidecar_sha256 || manifest.artifacts.ui_build_sha256 !== inventory.ui_build_sha256 || manifest.artifacts.resource_profile_sha256 !== inventory.resource_profile_sha256) fail("manifest artifact digests are not inventory-bound");
  if (artifactRoot && inventory.artifacts.some((entry) => !safe(entry.relative_path) || !artifactExists(entry.relative_path) || !artifactIsFile(entry.relative_path) || artifactDigest(entry.relative_path) !== entry.sha256)) fail("C2 artifact root does not match the inventory");
  return artifactRoot ? "pass" : "structural";
};
