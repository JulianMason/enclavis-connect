# AutonomousDeliveryArtifactV1

This is the process contract for repository delivery. It is deliberately namespaced: it does not
replace or duplicate Enclavis runtime `AgentAssignment`, `CompletionProof` or `ReviewReport`.
When the implemented product emits those canonical records, delivery evidence cites them by
content-addressed reference.

Use one resolved artifact graph for a delivery run. Store it under the active trace as a JSON
array, validate each artifact when it is formed, and validate the complete graph before package
admission, launch, live review, merge, or closeout:

```bash
python .agents/skills/autonomous-loop/scripts/validate_delivery_artifact.py artifact.json
python .agents/skills/autonomous-loop/scripts/validate_delivery_artifact.py --graph graph.json --repo-root .
```

Shape validation is never acceptance. Graph validation proves lineage and identity; Browser QA
collects live evidence; Acceptance Review adjudicates it.

## Delivery-baseline precondition

No artifact graph exists until the supervisor has proved one Git-resolvable Delivery baseline.
The approved plan, repository `AGENTS.md`, the complete `autonomous-loop` directory, every named
child-skill directory and `scripts/verify-decision-notes.py` must be tracked and byte-clean at one
commit. That commit must descend from, or contain an explicitly accepted equivalent of, every
predecessor selected by the plan. Record the commit, target branch, plan digest and a sorted
`{path, sha256}` inventory of those process-critical files in the active trace.

Every WriterPacket `lane.base_sha` must descend from that baseline. A plan or skill that exists only
as an untracked/modified working-tree file is not implementation authority. A dirty unrelated user
checkout may remain untouched; create the delivery worktrees from the committed baseline. If the
baseline changes, invalidate unopened packets and every later candidate/runtime/live artifact whose
inputs changed. This is an admission rule, not another delivery artifact or product state store.

## Common envelope

Every artifact contains exactly:

```text
schema_version = autonomous-delivery.v1
kind = execution_graph | routing_decision | writer_packet | owner_patch | package_verdict |
       package_candidate | candidate_manifest | integration_bundle |
       runtime_binding | live_evidence | live_verdict | merge_result |
       delivery_outcome
artifact_id = delivery:<kind>:<stable-id>
content_digest = SHA-256(canonical JSON excluding content_digest)
run_id = one delivery-run id
created_at = real UTC RFC-3339 timestamp
trace_ref = active trace locator
```

An artifact reference is `{artifact_id, kind, content_digest}`. A graph reference must resolve to
exactly one artifact with the same kind and recomputed digest. Predecessors cannot be newer than
their consumers. Unknown fields, dangling refs, duplicate ids, digest mismatch and cross-run refs
fail closed.

An evidence reference is `{role, locator, sha256}` and resolves to one typed
`autonomous-evidence.v1` JSON envelope containing the same role, producer, subject, result,
observation time and attachment refs. `role` is a closed semantic class, not a filename
convention. The same bytes cannot be relabelled to satisfy several roles. External blocks must
carry a `true_external` dependency result; prose such as “tests passed” is not evidence. Every
attachment is a repository-relative `{locator, sha256}` whose bytes are resolved and checked;
an unbound screenshot, trace or report cannot inherit the envelope's result.

## Execution graph

The supervisor compiles, but never mutates, the authoritative plan's work-package table:

```text
plan_path, plan_digest, nodes_digest, selected_work_package_ids[]
nodes[] {work_package_id, dependencies[]}
```

This is a content-addressed derived view, not another task ledger. Validation recompiles the exact
plan bytes and rejects duplicate, unknown or cyclic nodes. The plan digest must equal the tracked
bytes recorded by the Delivery-baseline precondition. Routing and writer packets bind one node.
Historical predecessor graphs resolve plan bytes from Git history by that recorded digest; current
graphs remain validated against the authoritative checkout path.
Historical plan lookup is anchored to the completed predecessor's CandidateManifest
`target_base_commit`, addressed directly as a Git commit object rather than ambient refs.

## Routing decision

Model Router emits one deterministic routing record:

```text
execution_graph_ref, work_package_id
role, risk, selected_candidate
allocation_profile_ref {role = model_allocation_profile, locator, sha256}
requested_slot = supervisor | implementer | package_reviewer | major_reviewer
reasoning_effort = none | low | medium | high | xhigh | max
reasoning_mode = standard | pro
latency_preference = fast | balanced | quality
execution_surface = native | chatgpt_browser
context_policy = retained | fresh
on_unavailable = dynamic | block
candidate_snapshot_ref {role = candidate_snapshot, locator, sha256}
required_capabilities[]
rejected_candidates[] {candidate, reason}
independence, privacy, fallback, escalation_trigger
```

The snapshot evidence covers the eligible candidates and decisive facts observed at routing time.
The supervisor references this record from the WriterPacket; it does not copy a lossy summary.

## Writer packet

The supervisor forms one owner-local packet:

```text
execution_graph_ref, routing_decision_ref
mode = build | repair
objective {plan_path, plan_digest, work_package_id, live_slice_id, success_rule}
satisfied_predecessors[] {work_package_id, proof_graph_ref}
lane {authority, worktree, branch, base_sha, owned_paths[], forbidden_paths[]}
task {
  read[], reproduce_or_establish, implement, delete_or_cut_over,
  diagnostics[], return_evidence[], stop_conditions[]
}
assurance {
  decision_note {
    required,
    proposed_path?, implemented_path?,
    decision_key?, owner_module?, journey_spec_id?
  }
  reconstruction_profiles[] {
    path_id,
    coverage = model_complete | native_complete | native_containment_only |
               ual_effect | native_command,
    owner,
    required_evidence[]
  }
}
repair? {
  failure_artifact_ref,
  failure_ref,
  failure_class = localized | ambiguous | high_risk | effect_unknown | repeated,
  expected_outcome,
  investigation_ref?
}
```

For each satisfied predecessor, `proof_graph_ref` is a `canonical_product_proof`
evidence reference. Its validated `autonomous-evidence.v1` envelope must contain
exactly one repository-relative attachment; that attachment is the JSON array
delivery graph used for recursive historical validation.
Historical graph attachments are bounded to 8 MiB and 1024 artifacts; historical plan bytes to
2 MiB and plan nodes to 1024; predecessor depth is 32, with at most 64 distinct graphs and
64 MiB cumulative bytes across distinct attachment digests.

Owned and forbidden paths are repository-relative authority prefixes. Prefix overlap fails, so
`backend` conflicts with `backend/kernel`; exact-string comparison is insufficient.

An unmet predecessor may be satisfied only by a content-addressed prior delivery graph whose one
completed outcome delivered that exact work package and whose validated merge is in the current
writer base ancestry. Arbitrary certificates or prose do not satisfy the DAG.

Only the named effect owner may decide that its dispatch was terminal `not_dispatched`. Positive
dispatch without a terminal result remains the same attempt; ambiguity is `effect_unknown`.

For a required Decision Note, the owner lane's first bounded action creates `proposed_path` without
changing product code. The supervisor validates its exact status, plan, work package, owner, key
and journey, stores those bytes as role-typed trace evidence, and only then unlocks implementation.
The owner later moves the same decision to `implemented_path`, removes the proposal source and
stores the implemented bytes. OwnerPatch carries both immutable proofs. This is one note lifecycle,
not a second decision store.

## Owner patch

Build or Repair returns immutable evidence for the exact working-tree diff, before checkpoint:

```text
writer_packet_ref
base_sha
patch_digest = SHA-256(git diff --binary --full-index <base>)
changed_paths[], deleted_paths[]
diagnostic_refs[]
decision_note_refs[], reconstruction_evidence_refs[]
residual_risks[]
```

`changed_paths ∪ deleted_paths` must be non-empty. Required Decision Note and reconstruction
assurance from the WriterPacket must be present here and content-bound; it cannot disappear at a
handoff. Exactly one proposal proof and one implemented proof must pass the Decision Note validator
with the same stable identity, exact plan and work package. The proposed source path must be gone
and the implemented source path present; both historical byte copies remain candidate evidence.

## Package verdict and candidate

Acceptance Review emits a read-only `package_verdict` referencing the OwnerPatch and the parallel
package diagnostics:

```text
owner_patch_ref
qa_ref, audit_ref, clean_code_ref, anti_slop_ref
anti_slop_status = configured | not_applicable
anti_slop_non_applicability_reason? (required only for not_applicable)
verdict = accept | revise | reject | escalate | block
finding_refs[], residual_risks[], blocked_external_dependencies[]
```

`clean_code_ref` is a read-only type-lineage, shallow-code and deletion/test-disposition report.
`anti_slop_ref` is the result of the admitted configured command. Neither report modifies the
immutable OwnerPatch or accepts behaviour. An `accept` verdict requires `clean_code_ref.result =
pass` and either `anti_slop_status = configured` with `anti_slop_ref.result = pass`, or
`anti_slop_status = not_applicable` with a non-empty exact reason and
`anti_slop_ref.result = not_applicable`.

Package `accept` means only eligible for integration. Worktree then creates one owner-local
checkpoint commit from the reviewed bytes. Patch Harvest content-compares the commit diff with
the OwnerPatch and emits:

```text
owner_patch_ref, package_verdict_ref
authority, base_sha, checkpoint_commit, tree_id, patch_digest
changed_paths[], deleted_paths[]
```

The implementer does not commit, merge, or push. Worktree owns the checkpoint mechanic after the
verdict; Patch Harvest owns package identity. Deletion-only packages are valid.

## Candidate manifest and integration bundle

Patch Harvest is the sole deterministic candidate-identity compiler. It emits one
`candidate_manifest` for the integration commit:

```text
target_base_commit, integration_commit
package_candidate_refs[]
application_steps[] {package_candidate_ref, parent_commit, result_commit, result_tree_id}
inventory_ref {role = inventory, locator, sha256}
runtime_identity_spec_ref {role = runtime_identity_spec, locator, sha256}
path_deltas[] {path, disposition = executable | acceptance_spec | evidence | deleted}
executable {entries[] {path, sha256}, aggregate_digest}
acceptance_spec {entries[] {path, sha256}, aggregate_digest}
evidence {entries[] {role, locator, sha256}, aggregate_digest}
public_entrypoints[] {kind = http | https | cli | product_control, value}
```

Entries are sorted by locator/path. Each aggregate is SHA-256 over canonical JSON for its entries.
Validation proves that the ordered application chain begins at the named target base, applies
each exact accepted package patch once, and ends at the integration commit. Every changed path is
classified exactly once and every deleted path has an explicit tombstone. The evidence inventory
is the exact union of package diagnostics, QA, Audit,
implemented Decision Notes, reconstruction evidence, inventory/runtime specs and preflight
evidence. Git and evidence bytes are read from the exact candidate/repository, not caller prose.

The resulting `integration_bundle` contains:

```text
candidate_manifest_ref, package_candidate_refs[]
target_branch, target_base_commit, integration_commit
executable_digest, acceptance_spec_digest, evidence_bundle_digest
public_entrypoints[]
expected_runtime_identity {repo_path, commit, launch_config_digest, public_entrypoints_digest}
runtime_identity_spec_ref
preflight_refs[]
anti_slop = configured | not_applicable
```

The copied commit, package set, entrypoints and all three digests must equal the referenced
manifest. Executable changes require a new manifest, preflight, launch and live proof.
Acceptance-spec changes require new live proof. Evidence-only changes require new evidence
validation and outcome, not a false product-behaviour claim.

## Runtime binding

Environment Bootstrap or the production-shaped launcher emits:

```text
integration_bundle_ref
executable_digest
repo_path, commit, launch_config_digest
process_identity {kind = pid | deployment, value}
public_entrypoints[]
expected_runtime_identity, identity_probe {kind = http_json | https_json, value}
binding_evidence_ref
bound_at
```

The graph requires exact structured identity equality, a live local PID when applicable, exact
repository/commit and entrypoint digest, immutable launch/binding evidence and a live public
identity probe whose response content-equals that candidate identity.
Stale ports, another worktree, fixtures, proxies and replacement servers fail.

## Live evidence and verdict

Browser QA alone drives the Computer Use and ProductControl/UAL twins and emits:

```text
integration_bundle_ref, runtime_binding_ref
executable_digest, acceptance_spec_digest
result = pass | fail | blocked
live_journey_proof_ref?, computer_use_proof_ref?, ual_proof_ref?
equivalence_result = pass | fail | not_completed
negative_journey_refs[], observation_refs[], blocked_external_dependencies[]
```

Partial proof refs are preserved on failure or block and are never presented as accepted. A pass
requires both drivers, the journey proof and passing equivalence.

A fresh Acceptance Review reads that artifact and emits `live_verdict`:

```text
live_evidence_ref
verdict = accept | revise | reject | escalate | block
finding_refs[], residual_risks[], blocked_external_dependencies[]
```

Only `accept` over passing LiveEvidence accepts product behaviour.

## Merge result and delivery outcome

Worktree returns merge mechanics as:

```text
integration_bundle_ref, live_verdict_ref
status = not_requested | authorized_not_merged | merged_validated |
         merge_written_validation_blocked
accepted_integration_commit
target_commit?, merged_tree_id?, merged_smoke_ref?, blocker_refs[]
```

Every merge result requires an accepted live verdict. `merged_validated` also resolves the real
target commit/tree, proves the accepted integration commit is its ancestor, and binds merged-target
smoke evidence.
`merge_written_validation_blocked` truthfully records a merge whose post-merge validation failed;
it can never support completion.

The supervisor finally emits a process-scoped `delivery_outcome`, never another Enclavis
CompletionProof:

```text
objective, plan_digest
result = ready_for_authorized_merge | completed | blocked
reached_stage = admission | routing | implementation | package | integration |
                runtime | live | merge
latest_artifact_refs[]
integration_bundle_ref?, runtime_binding_ref?, live_verdict_ref?, merge_result_ref?
canonical_product_proof_refs[]
cleanup_refs[], remaining_risks[], blocker_evidence_refs[]
```

`completed` requires one exact accepted lineage ending in Git-verified `merged_validated`.
`ready_for_authorized_merge` requires accepted live proof and a non-merged merge result because
merge authority is absent. `blocked` is stage-aware: it requires exact blocker evidence but only
the artifacts actually reached, including partial live evidence. It cannot disguise
`revise | reject | escalate` or failed live evidence as an external block. `reached_stage` is
derived from the complete reachable lineage, never trusted from latest refs alone.
Failed package/live artifacts remain append-only. A repair packet references the exact failure
artifact and supersedes only the same work package; terminal outcomes reject any internal failure
that is not connected to such a repair chain.
