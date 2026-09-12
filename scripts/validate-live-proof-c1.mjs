/**
 * What a C1-LIVE bundle has to say before it counts.
 *
 * C0 proved the shipped bytes install and run. C1 proves the first useful
 * thing: a real model and a real tool source reached through two real agent
 * binaries, and every way that can come apart put back together again. The two
 * milestones share a bundle shape and share nothing else, so the C0 arm of the
 * validator is left alone and this one is read instead.
 *
 * Every check here reads a recorded fact, never a typed conclusion. A leg says
 * `passed` and the evidence file under it must independently show the thing
 * that leg is named for. A manifest that only says `passed` proves nothing and
 * is refused.
 */

/** The ten legs the plan names for C1, in the order the journey runs them. */
export const c1Legs = ["preflight", "install", "model_connection", "tool_source", "agent_attachment", "native_exchange", "second_source", "restart", "mid_attach_recovery", "detach"];

const sha256 = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const nonNegativeInteger = (value) => Number.isInteger(value) && value >= 0;
const generationIdentifier = (value) => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);

/**
 * What each leg's evidence file has to show, beyond saying it passed.
 *
 * The value is a list of questions asked of the parsed evidence. Every one has
 * to answer true. They are deliberately the facts a runner cannot produce
 * without doing the work: a version string read off a real binary, a digest of
 * the file before and after, a catalogue count that moved.
 */
export const c1LegFacts = {
  preflight: [
    ["no Connect state existed before the run", (fact) => fact.existing_state === false],
    ["no source checkout was reachable from the disposable run", (fact) => fact.source_checkout_present === false],
    ["Connect data and both agent homes were disposable", (fact) => fact.disposable_data_and_agent_homes === true],
  ],
  install: [
    ["the exact npm tarball was installed", (fact) => /^[0-9a-f]{64}$/.test(fact.npm_sha256 ?? "")],
    ["the exact disk image was installed", (fact) => /^[0-9a-f]{64}$/.test(fact.dmg_sha256 ?? "")],
    ["the installed daemon answered", (fact) => fact.daemon_status === "healthy"],
  ],
  model_connection: [
    ["a real model upstream was named", (fact) => typeof fact.upstream === "string" && fact.upstream.length > 0],
    ["the catalogue held no model before", (fact) => nonNegativeInteger(fact.models_before) && fact.models_before === 0],
    ["the catalogue held one after", (fact) => nonNegativeInteger(fact.models_after) && fact.models_after >= 1],
    ["the window was the surface that did it", (fact) => fact.surface === "desktop"],
  ],
  tool_source: [
    ["a real tool source was named", (fact) => typeof fact.upstream === "string" && fact.upstream.length > 0],
    ["the catalogue gained tools", (fact) => nonNegativeInteger(fact.tools_before) && nonNegativeInteger(fact.tools_after) && fact.tools_after > fact.tools_before],
    ["the window was the surface that did it", (fact) => fact.surface === "desktop"],
  ],
  agent_attachment: [
    ["both agents were real binaries with read versions", (fact) => Array.isArray(fact.agents) && fact.agents.length === 2 && fact.agents.every((agent) => typeof agent.version === "string" && agent.version.length > 0)],
    ["each agent's file was recorded before and after", (fact) => fact.agents.every((agent) => /^[0-9a-f]{64}$/.test(agent.before_digest ?? "") && /^[0-9a-f]{64}$/.test(agent.after_digest ?? ""))],
    ["attaching changed each agent's file", (fact) => fact.agents.every((agent) => agent.before_digest !== agent.after_digest)],
    ["one shared transition attached both", (fact) => fact.shared_transition === true],
  ],
  native_exchange: [
    ["each agent held a model exchange of its own", (fact) => Array.isArray(fact.agents) && fact.agents.length === 2 && fact.agents.every((agent) => typeof agent.model_reply === "string" && agent.model_reply.length > 0)],
    ["each agent called a tool, and the tool saw the call", (fact) => fact.agents.every((agent) => typeof agent.tool_witness === "string" && agent.tool_witness.length > 0)],
    ["no two agents read the same witness word", (fact) => new Set(fact.agents.map((agent) => agent.tool_witness)).size === fact.agents.length],
  ],
  second_source: [
    ["a second real tool source was added", (fact) => typeof fact.upstream === "string" && fact.upstream.length > 0],
    ["both agents used its tool in their own model exchange", (fact) => Array.isArray(fact.agents) && fact.agents.length === 2 && fact.agents.every((agent) => agent.saw_new_tool === true && typeof agent.model_reply === "string" && agent.model_reply.length > 0 && typeof agent.tool_witness === "string" && agent.tool_witness.length > 0) && new Set(fact.agents.map((agent) => agent.tool_witness)).size === fact.agents.length],
    ["neither agent's file was rewritten", (fact) => fact.agents.every((agent) => sha256(agent.digest_before) && sha256(agent.digest_after) && agent.digest_before === agent.digest_after)],
  ],
  restart: [
    ["the window was closed and opened again", (fact) => fact.desktop_reopened === true],
    ["the daemon was restarted", (fact) => fact.daemon_restarted === true],
    ["the installed GUI service was booted out and bootstrapped again", (fact) => fact.installed_service_rebooted === true && Number.isInteger(fact.prior_daemon_pid) && Number.isInteger(fact.restarted_daemon_pid) && fact.prior_daemon_pid !== fact.restarted_daemon_pid],
    ["the window, the command line and both agents agreed after", (fact) => fact.surfaces_agree === true],
  ],
  mid_attach_recovery: [
    ["the daemon was killed after the fragment was written and before its canaries", (fact) => fact.killed_after_fragment === true && fact.killed_before_canaries === true],
    ["the outcome was one of the two the plan allows", (fact) => fact.outcome === "activated" || fact.outcome === "rolled_back"],
    ["no second generation was issued", (fact) => generationIdentifier(fact.generation_before) && generationIdentifier(fact.generation_after) && fact.generation_after === fact.generation_before],
    ["no other agent's file moved", (fact) => sha256(fact.other_agent_digest_before) && sha256(fact.other_agent_digest_after) && fact.other_agent_digest_before === fact.other_agent_digest_after],
  ],
  detach: [
    ["one agent was detached through the window", (fact) => fact.surface === "desktop"],
    ["its Connect lines were taken out", (fact) => fact.settings_restored === true],
    ["its Connect grant could no longer be issued", (fact) => fact.grant_revoked === true],
    ["the other agent was left alone", (fact) => sha256(fact.other_agent_digest_before) && sha256(fact.other_agent_digest_after) && fact.other_agent_digest_before === fact.other_agent_digest_after],
  ],
};

/**
 * The verdict, read off the legs.
 *
 * A blocked leg blocks the whole bundle: the journey is one journey, and a
 * milestone with a leg it could not run is not complete. It is also not a
 * failure, and saying so is the point of having three words instead of two.
 */
export const c1Verdict = (legs) => {
  if (c1Legs.some((name) => legs[name]?.status === "failed")) return "fail";
  if (c1Legs.some((name) => legs[name]?.status === "blocked")) return "blocked";
  return "pass";
};

/**
 * Seal every evidence file before a C1 leg can read it.
 *
 * The caller owns filesystem access. This keeps the C1 contract testable while
 * making a path in a manifest insufficient on its own to support a claim.
 */
export const sealC1Evidence = ({ dir, entries, safe, within, exists, isFile, digest, parse, validate, walk, fail }) => {
  const evidence = new Map();
  if (!Array.isArray(entries) || entries.length === 0) fail("evidence_files are required");
  for (const entry of entries) {
    if (!safe(entry.path) || !/^[0-9a-f]{64}$/.test(entry.sha256) || evidence.has(entry.path) || !within(dir, entry.path) || !exists(entry.path) || !isFile(entry.path) || digest(entry.path) !== entry.sha256) fail(`evidence mismatch ${entry.path}`);
    evidence.set(entry.path, entry);
  }
  walk(new Set(["manifest.json", "artifact_inventory.json", ...evidence.keys()]));
  for (const entry of evidence.values()) validate(entry.path, parse(entry.path));
  return (path) => { if (!evidence.has(path)) fail(`C1 evidence path is not sealed: ${path}`); return parse(path); };
};

export const checkC1Proof = async ({ manifest, inventory, tierB, artifactRoot, safe, within, exists, isFile, digest, parse, walk, artifactExists, artifactIsFile, artifactDigest, rejectPrivateData, containsHostPath, planDigest, inventoryDigest, resourceProfileDigests, ancestry, fail }) => {
  rejectPrivateData(manifest, "manifest"); rejectPrivateData(inventory, "artifact inventory");
  if (containsHostPath(manifest) || containsHostPath(inventory)) fail("bundle contains an unredacted host path");
  const read = sealC1Evidence({ dir: ".", entries: manifest.evidence_files, safe, within: (_dir, path) => within(path), exists, isFile, digest, parse, validate: (path, value) => { rejectPrivateData(value, path); if (containsHostPath(value)) fail(`${path} contains an unredacted host path`); }, walk, fail });
  if (!tierB) return checkC1Bundle({ manifest, read, fail, tierB, artifactRoot });
  if (manifest.commit_sha !== inventory.source_commit || manifest.plan_sha256 !== planDigest || !(await ancestry(manifest.commit_sha))) fail("manifest is not bound to the current plan and source");
  if (!Number.isFinite(Date.parse(manifest.started_at)) || !Number.isFinite(Date.parse(manifest.finished_at)) || Date.parse(manifest.finished_at) < Date.parse(manifest.started_at)) fail("proof timestamps are invalid");
  if (!Number.isFinite(Date.parse(manifest.expires_at)) || Date.parse(manifest.expires_at) <= Date.now()) fail("proof is expired");
  if (inventory.schema !== "ReleaseArtifactInventoryV3" || inventory.platform !== "darwin-arm64" || inventory.release_status !== "Developer Preview — not notarized" || inventory.signing !== "ad-hoc" || inventory.notarization !== "not_run" || !resourceProfileDigests.has(inventory.resource_profile_sha256) || inventory.artifact_set_sha256 !== inventoryDigest(inventory) || manifest.artifact_set_sha256 !== inventory.artifact_set_sha256) fail("inventory release metadata or artifact-set digest is not current and content-bound");
  const artifacts = inventory.artifacts; const release = manifest.artifacts;
  if (!Array.isArray(artifacts) || artifacts.length !== 2 || !release || release.dmg_sha256 !== artifacts.find((entry) => entry.relative_path?.endsWith(".dmg"))?.sha256 || release.npm_sha256 !== artifacts.find((entry) => entry.relative_path?.endsWith(".tgz"))?.sha256 || release.daemon_sidecar_sha256 !== inventory.daemon_sidecar_sha256 || release.ui_build_sha256 !== inventory.ui_build_sha256 || release.resource_profile_sha256 !== inventory.resource_profile_sha256) fail("manifest artifact digests are not inventory-bound");
  if (artifactRoot && artifacts.some((entry) => !safe(entry.relative_path) || !artifactExists(entry.relative_path) || !artifactIsFile(entry.relative_path) || artifactDigest(entry.relative_path) !== entry.sha256)) fail("C1 artifact root does not match the inventory");
  return checkC1Bundle({ manifest, read, fail, tierB, artifactRoot });
};

/**
 * Check one C1 bundle.
 *
 * `read` hands back the parsed evidence file at a bundle-relative path, and
 * raises if it is not a listed, digest-matched evidence file. `fail` raises
 * with the reason. Both come from the caller so this arm never touches the
 * filesystem itself, and so the tests can drive it without one.
 */
export const checkC1Bundle = ({ manifest, read, fail, tierB, artifactRoot }) => {
  if (manifest.schema !== "LiveProofC1V1" || manifest.milestone !== "C1-LIVE") fail("bundle is not a C1-LIVE proof");
  const legs = manifest.legs ?? {};
  for (const name of c1Legs) {
    const leg = legs[name];
    if (leg === undefined) fail(`leg is missing: ${name}`);
    if (leg.status !== "passed" && typeof leg.reason !== "string") fail(`leg ${name} is ${leg.status} without a reason`);
    // A leg that did not pass has nothing to read back. Only a claimed pass is
    // held to its evidence, because only a claimed pass is a claim.
    if (leg.status !== "passed") continue;
    const fact = read(leg.evidence_path);
    for (const [question, answered] of c1LegFacts[name]) {
      let held = false;
      try { held = answered(fact) === true; } catch { held = false; }
      if (!held) fail(`leg ${name} says it passed, and its evidence does not show that ${question}`);
    }
  }
  const verdict = c1Verdict(legs);
  if (manifest.verdict !== verdict) fail(`manifest verdict is ${manifest.verdict} and its legs read ${verdict}`);
  if (verdict !== "pass") return verdict;
  const install = read(legs.install.evidence_path); const attachment = read(legs.agent_attachment.evidence_path); const native = read(legs.native_exchange.evidence_path); const second = read(legs.second_source.evidence_path); const detached = read(legs.detach.evidence_path);
  if (install.npm_sha256 !== manifest.artifacts.npm_sha256 || install.dmg_sha256 !== manifest.artifacts.dmg_sha256) fail("install evidence is not bound to the manifest artifacts");
  const sameAgents = (observed) => Array.isArray(observed) && observed.length === 2 && new Set(observed.map((agent) => agent.name)).size === 2 && manifest.agents.every((agent) => observed.some((entry) => entry.name === agent.name && entry.version === agent.version && entry.executable_sha256 === agent.executable_sha256));
  if (!Array.isArray(manifest.agents) || manifest.agents.length !== 2 || new Set(manifest.agents.map((agent) => agent.name)).size !== 2 || !sameAgents(attachment.agents) || !sameAgents(native.agents) || !sameAgents(second.agents)) fail("manifest agent identities are not sealed agent evidence");
  const attachedBefore = attachment.agents.find((agent) => agent.name === detached.detached_agent);
  const otherAttached = attachment.agents.find((agent) => agent.name === detached.other_agent);
  if (typeof detached.detached_agent !== "string" || typeof detached.other_agent !== "string" || detached.detached_agent === detached.other_agent || attachedBefore?.before_digest !== detached.restored_config_digest || otherAttached?.after_digest !== detached.other_agent_digest_before) fail("detach evidence is not bound to the attached agent configurations");
  const observedUpstreams = [read(legs.model_connection.evidence_path).upstream, read(legs.tool_source.evidence_path).upstream, second.upstream];
  if (observedUpstreams[1] === observedUpstreams[2] || !Array.isArray(manifest.upstreams) || !manifest.upstreams.some((upstream) => upstream.kind === "model" && upstream.identity === observedUpstreams[0]) || !observedUpstreams.slice(1).every((identity) => manifest.upstreams.some((upstream) => upstream.kind === "mcp" && upstream.identity === identity))) fail("manifest upstream identities are not sealed distinct leg evidence");
  // A pass is only a pass against the real artifacts. Without them the bundle
  // is readable and is not acceptance.
  return tierB && artifactRoot ? "pass" : "structural";
};
