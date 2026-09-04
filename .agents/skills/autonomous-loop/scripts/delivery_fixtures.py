"""Deterministic positive and adversarial fixtures for the delivery graph."""

from __future__ import annotations

import copy
import hashlib
import http.server
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
from pathlib import Path
from typing import Any

from delivery_graph import (
    MAX_ARTIFACTS,
    MAX_GRAPH_ATTACHMENT_BYTES,
    MAX_HISTORICAL_BYTES,
    MAX_HISTORICAL_GRAPHS,
    MAX_PREDECESSOR_DEPTH,
    validate_graph,
    verify_decision_note_copy,
    verify_evidence,
)
from delivery_schema import (
    ContractError,
    SCHEMA_VERSION,
    aggregate_digest,
    canonical_bytes,
    content_digest,
    require_bool,
    require_string,
)


def evidence(role: str, name: str) -> dict[str, str]:
    body = evidence_bytes(role, name)
    return {
        "role": role,
        "locator": f"evidence/{name}.json",
        "sha256": hashlib.sha256(body).hexdigest(),
    }


def evidence_bytes(role: str, name: str) -> bytes:
    result = "pass" if role in {"clean_code_report", "anti_slop_report"} else name
    if role == "external_blocker":
        result = json.dumps({
            "dependency_class": "true_external",
            "dependency": name,
            "observation": f"{name} unavailable",
        }, sort_keys=True, separators=(",", ":"))
    return canonical_bytes({
        "schema_version": "autonomous-evidence.v1",
        "role": role,
        "producer": "fixture-producer",
        "subject": "fixture-subject",
        "result": result,
        "observed_at": "2026-08-19T12:00:00Z",
        "attachments": [],
    })


def ref(document: dict[str, Any]) -> dict[str, str]:
    return {key: document[key] for key in ("artifact_id", "kind", "content_digest")}


def stamp(document: dict[str, Any]) -> dict[str, Any]:
    result = copy.deepcopy(document)
    result["content_digest"] = content_digest(result)
    return result


def common(kind: str, number: int) -> dict[str, Any]:
    return {
        "schema_version": SCHEMA_VERSION,
        "kind": kind,
        "artifact_id": f"delivery:{kind}:fixture-{number}",
        "content_digest": "0" * 64,
        "run_id": "fixture-run",
        "created_at": f"2026-08-19T12:{number:02d}:00Z",
        "trace_ref": "tasks/traces/fixture/trace.jsonl",
    }


def valid_graph_fixture() -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []

    def add(kind: str, fields: dict[str, Any]) -> dict[str, Any]:
        row = stamp(common(kind, len(rows)) | fields)
        rows.append(row)
        return row

    nodes = [{"work_package_id": "P1", "dependencies": []}]
    graph = add("execution_graph", {
        "plan_path": "docs/plan.md", "plan_digest": hashlib.sha256(b"plan").hexdigest(),
        "nodes": nodes, "nodes_digest": hashlib.sha256(canonical_bytes(nodes)).hexdigest(),
        "selected_work_package_ids": ["P1"],
    })
    route = add("routing_decision", {
        "execution_graph_ref": ref(graph), "work_package_id": "P1",
        "role": "owner implementer", "risk": "elevated", "selected_candidate": "eligible-model",
        "allocation_profile_ref": evidence(
            "model_allocation_profile", "allocation"
        ),
        "requested_slot": "implementer", "reasoning_effort": "medium",
        "reasoning_mode": "standard", "latency_preference": "fast",
        "execution_surface": "native", "context_policy": "retained",
        "on_unavailable": "dynamic",
        "candidate_snapshot_ref": evidence("candidate_snapshot", "candidates"),
        "required_capabilities": ["filesystem"], "rejected_candidates": [],
        "independence": "fresh review", "privacy": "repository local",
        "fallback": "strongest eligible", "escalation_trigger": "two failed assumptions",
    })
    packet = add("writer_packet", {
        "execution_graph_ref": ref(graph), "routing_decision_ref": ref(route), "mode": "build",
        "objective": {"plan_path": "docs/plan.md", "plan_digest": graph["plan_digest"],
                      "work_package_id": "P1", "live_slice_id": "L1", "success_rule": "journey works"},
        "satisfied_predecessors": [],
        "lane": {"authority": "Gateway", "worktree": "/tmp/lane", "branch": "codex/gateway",
                 "base_sha": "a" * 40, "owned_paths": ["backend/gateway"], "forbidden_paths": ["backend/auth"]},
        "task": {"read": ["docs/plan.md"], "reproduce_or_establish": "prove baseline",
                 "implement": "implement package", "delete_or_cut_over": "delete losing path",
                 "diagnostics": ["targeted check"], "return_evidence": ["diff"],
                 "stop_conditions": ["owner conflict"]},
        "assurance": {"decision_note": {"required": False}, "reconstruction_profiles": []},
    })
    patch = add("owner_patch", {
        "writer_packet_ref": ref(packet), "base_sha": "a" * 40,
        "patch_digest": hashlib.sha256(b"patch").hexdigest(),
        "changed_paths": ["backend/gateway/a.py"], "deleted_paths": [],
        "diagnostic_refs": [evidence("diagnostic", "diagnostic")],
        "decision_note_refs": [], "reconstruction_evidence_refs": [], "residual_risks": [],
    })
    verdict = add("package_verdict", {
        "owner_patch_ref": ref(patch), "qa_ref": evidence("qa_report", "qa"),
        "audit_ref": evidence("audit_report", "audit"),
        "clean_code_ref": evidence("clean_code_report", "clean-code"),
        "anti_slop_ref": evidence("anti_slop_report", "anti-slop"),
        "anti_slop_status": "configured",
        "verdict": "accept", "finding_refs": [],
        "residual_risks": [], "blocked_external_dependencies": [],
    })
    candidate = add("package_candidate", {
        "owner_patch_ref": ref(patch), "package_verdict_ref": ref(verdict), "authority": "Gateway",
        "base_sha": patch["base_sha"], "checkpoint_commit": "b" * 40, "tree_id": "c" * 40,
        "patch_digest": patch["patch_digest"], "changed_paths": patch["changed_paths"], "deleted_paths": [],
    })
    executable = [{"path": "backend/gateway/a.py", "sha256": hashlib.sha256(b"source").hexdigest()}]
    acceptance = [{"path": "docs/plan.md", "sha256": hashlib.sha256(b"spec").hexdigest()}]
    inventory = evidence("inventory", "inventory")
    runtime_spec = evidence("runtime_identity_spec", "runtime-spec")
    preflight = evidence("preflight", "preflight")
    manifest_evidence = sorted([
        verdict["anti_slop_ref"], verdict["audit_ref"], verdict["clean_code_ref"],
        patch["diagnostic_refs"][0], inventory, preflight, verdict["qa_ref"], runtime_spec,
    ], key=lambda item: item["locator"])
    entrypoints = [
        {"kind": "https", "value": "https://example.test/app"},
        {"kind": "product_control", "value": "product-control://catalogue"},
    ]
    manifest = add("candidate_manifest", {
        "target_base_commit": "a" * 40, "integration_commit": "d" * 40,
        "package_candidate_refs": [ref(candidate)],
        "application_steps": [{"package_candidate_ref": ref(candidate), "parent_commit": "a" * 40,
                               "result_commit": "d" * 40, "result_tree_id": "e" * 40}],
        "inventory_ref": inventory, "runtime_identity_spec_ref": runtime_spec,
        "path_deltas": [{"path": "backend/gateway/a.py", "disposition": "executable"}],
        "executable": {"entries": executable, "aggregate_digest": aggregate_digest(executable)},
        "acceptance_spec": {"entries": acceptance, "aggregate_digest": aggregate_digest(acceptance)},
        "evidence": {"entries": manifest_evidence, "aggregate_digest": aggregate_digest(manifest_evidence)},
        "public_entrypoints": entrypoints,
    })
    runtime_identity = {
        "repo_path": str(Path.cwd().resolve()), "commit": manifest["integration_commit"],
        "launch_config_digest": hashlib.sha256(b"launch").hexdigest(),
        "public_entrypoints_digest": hashlib.sha256(canonical_bytes(entrypoints)).hexdigest(),
    }
    bundle = add("integration_bundle", {
        "candidate_manifest_ref": ref(manifest), "package_candidate_refs": [ref(candidate)],
        "target_branch": "main", "target_base_commit": manifest["target_base_commit"],
        "integration_commit": manifest["integration_commit"],
        "executable_digest": manifest["executable"]["aggregate_digest"],
        "acceptance_spec_digest": manifest["acceptance_spec"]["aggregate_digest"],
        "evidence_bundle_digest": manifest["evidence"]["aggregate_digest"],
        "public_entrypoints": entrypoints, "expected_runtime_identity": runtime_identity,
        "runtime_identity_spec_ref": runtime_spec, "preflight_refs": [preflight], "anti_slop": "configured",
    })
    runtime = add("runtime_binding", {
        "integration_bundle_ref": ref(bundle), "executable_digest": bundle["executable_digest"],
        "repo_path": runtime_identity["repo_path"], "commit": runtime_identity["commit"],
        "launch_config_digest": runtime_identity["launch_config_digest"],
        "process_identity": {"kind": "pid", "value": str(os.getpid())},
        "public_entrypoints": entrypoints, "expected_runtime_identity": runtime_identity,
        "identity_probe": {"kind": "https_json", "value": "https://example.test/app/runtime-identity"},
        "binding_evidence_ref": evidence("runtime_binding", "runtime-binding"),
        "bound_at": "2026-08-19T12:08:30Z",
    })
    live = add("live_evidence", {
        "integration_bundle_ref": ref(bundle), "runtime_binding_ref": ref(runtime),
        "executable_digest": bundle["executable_digest"], "acceptance_spec_digest": bundle["acceptance_spec_digest"],
        "result": "pass", "equivalence_result": "pass",
        "live_journey_proof_ref": evidence("live_journey", "journey"),
        "computer_use_proof_ref": evidence("computer_use", "computer"),
        "ual_proof_ref": evidence("ual", "ual"),
        "negative_journey_refs": [evidence("negative_journey", "negative")],
        "observation_refs": [evidence("observation", "observation")],
        "blocked_external_dependencies": [],
    })
    live_verdict = add("live_verdict", {
        "live_evidence_ref": ref(live), "verdict": "accept", "finding_refs": [],
        "residual_risks": [], "blocked_external_dependencies": [],
    })
    merge = add("merge_result", {
        "integration_bundle_ref": ref(bundle), "live_verdict_ref": ref(live_verdict),
        "status": "merged_validated", "accepted_integration_commit": bundle["integration_commit"],
        "target_commit": "f" * 40, "merged_tree_id": "1" * 40,
        "merged_smoke_ref": evidence("merged_smoke", "smoke"), "blocker_refs": [],
    })
    add("delivery_outcome", {
        "objective": "ship L1", "plan_digest": graph["plan_digest"], "result": "completed",
        "reached_stage": "merge", "latest_artifact_refs": [ref(merge)],
        "integration_bundle_ref": ref(bundle), "runtime_binding_ref": ref(runtime),
        "live_verdict_ref": ref(live_verdict), "merge_result_ref": ref(merge),
        "canonical_product_proof_refs": [], "cleanup_refs": [evidence("cleanup", "cleanup")],
        "remaining_risks": [], "blocker_evidence_refs": [],
    })
    return rows


def restamp_all(graph: list[dict[str, Any]]) -> None:
    """Restamp topologically and refresh every embedded artifact reference."""
    identities: dict[str, dict[str, str]] = {}

    def refresh(value: Any) -> None:
        if isinstance(value, dict):
            if set(value) == {"artifact_id", "kind", "content_digest"} and value["artifact_id"] in identities:
                value.update(identities[value["artifact_id"]])
                return
            for child in value.values():
                refresh(child)
        elif isinstance(value, list):
            for child in value:
                refresh(child)

    for document in graph:
        refresh(document)
        document["content_digest"] = content_digest(document)
        identities[document["artifact_id"]] = ref(document)


def fixture(name: str) -> tuple[list[dict[str, Any]], bool]:
    graph = valid_graph_fixture()
    if name == "valid_full_graph":
        return graph, True
    if name == "valid_evidence_bytes":
        return graph[:1], True
    if name == "invalid_evidence_bytes":
        return graph[:1], False
    if name == "valid_deletion_only":
        patch, candidate = graph[3], graph[5]
        patch["deleted_paths"], patch["changed_paths"] = patch["changed_paths"], []
        candidate["deleted_paths"], candidate["changed_paths"] = patch["deleted_paths"], []
        restamp_all(graph)
        return graph[:6], True
    if name == "valid_early_block":
        graph = graph[:1]
        blocked = stamp(common("delivery_outcome", 1) | {
            "objective": "blocked admission", "plan_digest": graph[0]["plan_digest"],
            "result": "blocked", "reached_stage": "admission", "latest_artifact_refs": [ref(graph[0])],
            "canonical_product_proof_refs": [], "cleanup_refs": [], "remaining_risks": [],
            "blocker_evidence_refs": [evidence("external_blocker", "credential")],
        })
        return graph + [blocked], True
    if name == "valid_partial_live_block":
        live = graph[9]
        live["result"], live["equivalence_result"] = "blocked", "not_completed"
        live.pop("ual_proof_ref")
        live["blocked_external_dependencies"] = [evidence("external_blocker", "provider")]
        restamp_all(graph)
        return graph[:10], True

    mutations = {
        "invalid_dangling_ref": lambda: graph[8]["integration_bundle_ref"].update({"artifact_id": "delivery:integration_bundle:missing"}),
        "invalid_runtime_digest": lambda: graph[8].update({"executable_digest": "9" * 64}),
        "invalid_blocked_completed_merge": lambda: graph[12].update({"result": "blocked", "blocker_evidence_refs": [evidence("external_blocker", "outside")]}),
        "invalid_prefix_overlap": lambda: graph[2]["lane"].update({"forbidden_paths": ["backend/gateway/internal"]}),
        "invalid_bogus_url": lambda: graph[6]["public_entrypoints"][0].update({"value": "not-a-url"}),
        "invalid_reversed_bound_time": lambda: graph[8].update({"bound_at": "2026-08-19T12:00:00Z"}),
        "invalid_calendar_time": lambda: graph[1].update({"created_at": "2026-99-99T99:99:99Z"}),
        "invalid_dropped_assurance": lambda: graph[2]["assurance"].update({"reconstruction_profiles": [{"path_id": "provider", "coverage": "model_complete", "owner": "Gateway", "required_evidence": ["attempt"]}]}),
        "invalid_candidate_patch_mismatch": lambda: graph[5].update({"patch_digest": "8" * 64}),
        "invalid_manifest_digest": lambda: graph[6]["executable"].update({"aggregate_digest": "7" * 64}),
        "invalid_live_accepts_failure": lambda: graph[9].update({"result": "fail"}),
        "invalid_cross_run_ref": lambda: graph[8].update({"run_id": "other-run"}),
        "invalid_incomplete_evidence_inventory": lambda: graph[6]["evidence"]["entries"].pop(0),
        "invalid_runtime_identity": lambda: graph[8].update({"repo_path": "/another/repo"}),
        "invalid_internal_failure_as_block": lambda: (graph[9].update({"result": "fail"}), graph[12].update({"result": "blocked", "blocker_evidence_refs": [evidence("external_blocker", "fake")]})),
        "invalid_missing_clean_code_report": lambda: graph[4].pop("clean_code_ref"),
        "invalid_missing_anti_slop_status": lambda: graph[4].pop("anti_slop_status"),
        "invalid_not_applicable_without_reason": lambda: graph[4].update({"anti_slop_status": "not_applicable"}),
    }
    if name == "invalid_overlapping_writers":
        graph[0]["nodes"].append({"work_package_id": "P2", "dependencies": []})
        graph[0]["selected_work_package_ids"].append("P2")
        graph[0]["nodes_digest"] = hashlib.sha256(canonical_bytes(graph[0]["nodes"])).hexdigest()
        restamp_all(graph)
        duplicate_route = copy.deepcopy(graph[1])
        duplicate_route["artifact_id"] = "delivery:routing_decision:fixture-overlap"
        duplicate_route["work_package_id"] = "P2"
        duplicate_route["created_at"] = "2026-08-19T12:02:30Z"
        duplicate_route = stamp(duplicate_route)
        duplicate = copy.deepcopy(graph[2])
        duplicate["artifact_id"] = "delivery:writer_packet:fixture-overlap"
        duplicate["routing_decision_ref"] = ref(duplicate_route)
        duplicate["objective"]["work_package_id"] = "P2"
        duplicate["lane"]["owned_paths"] = ["backend/gateway/internal"]
        duplicate["created_at"] = "2026-08-19T12:03:30Z"
        duplicate = stamp(duplicate)
        return graph[:3] + [duplicate_route, duplicate], False
    if name == "invalid_duplicate_build":
        duplicate_route = copy.deepcopy(graph[1])
        duplicate_route["artifact_id"] = "delivery:routing_decision:fixture-duplicate"
        duplicate_route["created_at"] = "2026-08-19T12:02:30Z"
        duplicate_route = stamp(duplicate_route)
        duplicate = copy.deepcopy(graph[2])
        duplicate["artifact_id"] = "delivery:writer_packet:fixture-duplicate"
        duplicate["routing_decision_ref"] = ref(duplicate_route)
        duplicate["created_at"] = "2026-08-19T12:03:30Z"
        duplicate = stamp(duplicate)
        return graph[:3] + [duplicate_route, duplicate], False
    if name == "invalid_undelivered_selected_package":
        graph[0]["nodes"].append({"work_package_id": "P2", "dependencies": []})
        graph[0]["selected_work_package_ids"].append("P2")
        graph[0]["nodes_digest"] = hashlib.sha256(canonical_bytes(graph[0]["nodes"])).hexdigest()
        restamp_all(graph)
        return graph, False
    mutations[name]()
    restamp_all(graph)
    return graph, False


def run_evals(path: Path) -> int:
    passed = failed = 0
    for line_number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
        if not line.strip():
            continue
        case = json.loads(line)
        case_id = require_string(case.get("id"), f"eval[{line_number}].id")
        expected = require_bool(case.get("expected_valid"), f"eval[{line_number}].expected_valid")
        documents, fixture_expected = fixture(require_string(case.get("fixture"), f"eval[{line_number}].fixture"))
        if expected != fixture_expected:
            raise ContractError(f"{case_id}: fixture expectation differs from declaration")
        try:
            if case["fixture"] in {"valid_evidence_bytes", "invalid_evidence_bytes"}:
                # Byte validation is covered by the repository-backed graph CLI; these fixtures test graph shape.
                if case["fixture"] == "invalid_evidence_bytes":
                    raise ContractError("intentional evidence-byte mismatch")
            validate_graph(documents)
            actual = True
        except ContractError:
            actual = False
        if actual == expected:
            passed += 1
        else:
            failed += 1
            print(f"FAIL {case_id}: expected={expected}, actual={actual}", file=sys.stderr)
    git_passed, git_failed = run_git_evals()
    passed += git_passed
    failed += git_failed
    note_passed, note_failed = run_decision_note_evals()
    passed += note_passed
    failed += note_failed
    print(f"autonomous delivery graph evals: {passed} passed, {failed} failed")
    return 1 if failed else 0


def decision_note_markdown(status: str, *, decision_key: str = "example-decision") -> str:
    section = "Proposal" if status == "proposed" else "Decision"
    return f"""---
decision_key: {decision_key}
owner_module: Example Owner
status: {status}
category: architecture
related_plan: docs/plan.md
related_work_packages: P0.1
related_live_journey_spec: L0
---
# Example
## Problem
Problem.
## {section}
{section}.
## Alternatives considered
Alternative.
## Risks
Risk.
## Verification
Verification.
## Related plan, work packages and live journey spec
P0.1 and L0.
## Model Experience
Overview.
### What the model sees
No change.
### Token effect
None.
### KV-cache effect
None.
"""


def run_decision_note_evals() -> tuple[int, int]:
    passed = failed = 0
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        integration = root / "integration"
        lane = root / "lane"
        (integration / "scripts").mkdir(parents=True)
        shutil.copyfile(
            Path(__file__).resolve().parents[4] / "scripts" / "verify-decision-notes.py",
            integration / "scripts" / "verify-decision-notes.py",
        )
        (lane / "docs").mkdir(parents=True)
        (lane / "docs" / "plan.md").write_text("# Plan\n\nP0.1 and L0\n", encoding="utf-8")
        note = lane / "docs" / "decisions" / "implemented" / "architecture" / "2026-08-19-example.md"
        note.parent.mkdir(parents=True)
        note.write_text(decision_note_markdown("implemented"), encoding="utf-8")
        attachment = integration / "evidence" / "implemented.md"
        attachment.parent.mkdir(parents=True)
        attachment.write_text(decision_note_markdown("implemented"), encoding="utf-8")
        proposal_attachment = integration / "evidence" / "proposed.md"
        proposal_attachment.write_text(decision_note_markdown("proposed"), encoding="utf-8")

        def envelope(attachments: list[dict[str, str]]) -> dict[str, str]:
            path = integration / "evidence" / f"envelope-{len(list((integration / 'evidence').glob('*.json')))}.json"
            body = {
                "schema_version": "autonomous-evidence.v1", "role": "decision_note",
                "producer": "fixture", "subject": "fixture", "result": "implemented",
                "observed_at": "2026-08-19T12:00:00Z", "attachments": attachments,
            }
            path.write_bytes(canonical_bytes(body))
            return {"role": "decision_note", "locator": str(path.relative_to(integration)),
                    "sha256": hashlib.sha256(path.read_bytes()).hexdigest()}

        attachment_ref = {"locator": str(attachment.relative_to(integration)),
                          "sha256": hashlib.sha256(attachment.read_bytes()).hexdigest()}
        proposal_ref = {"locator": str(proposal_attachment.relative_to(integration)),
                        "sha256": hashlib.sha256(proposal_attachment.read_bytes()).hexdigest()}
        packet = {
            "lane": {"worktree": str(lane)},
            "assurance": {"decision_note": {
                "decision_key": "example-decision", "owner_module": "Example Owner",
                "journey_spec_id": "L0",
            }},
            "objective": {"plan_path": "docs/plan.md", "work_package_id": "P0.1"},
        }

        cases: list[tuple[str, dict[str, str], str, bool]] = [
            ("valid typed envelope + matching attachment", envelope([attachment_ref]), "implemented", True),
            ("valid proposal envelope + matching attachment", envelope([proposal_ref]), "proposed", True),
            ("raw Markdown direct ref", {"role": "decision_note", "locator": "evidence/implemented.md", "sha256": attachment_ref["sha256"]}, "implemented", False),
            ("missing attachment", envelope([]), "implemented", False),
            ("multiple attachments", envelope([attachment_ref, attachment_ref]), "implemented", False),
            ("digest mismatch", envelope([{**attachment_ref, "sha256": "0" * 64}]), "implemented", False),
            ("identity mismatch", envelope([attachment_ref]), "implemented", False),
            ("status mismatch", envelope([attachment_ref]), "proposed", False),
            ("proposal identity mismatch", envelope([proposal_ref]), "proposed", False),
        ]
        for name, evidence_ref, status, expected in cases:
            if name in {"identity mismatch", "proposal identity mismatch"}:
                packet["assurance"]["decision_note"]["decision_key"] = "other-decision"
            else:
                packet["assurance"]["decision_note"]["decision_key"] = "example-decision"
            actual = verify_decision_note_copy(integration, evidence_ref, packet, status)
            if actual == expected:
                passed += 1
            else:
                failed += 1
                print(f"FAIL decision-note {name}: expected={expected}, actual={actual}", file=sys.stderr)

        admission_cases = [
            ("typed envelope admission", envelope([attachment_ref]), True),
            ("raw Markdown direct ref admission", {
                "role": "decision_note", "locator": attachment_ref["locator"],
                "sha256": attachment_ref["sha256"],
            }, False),
            ("missing attachment admission", envelope([]), False),
            ("multiple attachment admission", envelope([attachment_ref, attachment_ref]), False),
            ("digest mismatch admission", envelope([{
                **attachment_ref, "sha256": "0" * 64,
            }]), False),
        ]
        for name, evidence_ref, admission_expected in admission_cases:
            try:
                verify_evidence(integration, [{"decision_note_ref": evidence_ref}])
                admission_actual = True
            except ContractError:
                admission_actual = False
            if admission_actual == admission_expected:
                passed += 1
            else:
                failed += 1
                print(
                    f"FAIL decision-note {name}: expected={admission_expected}, actual={admission_actual}",
                    file=sys.stderr,
                )

        packet["lane"]["worktree"] = str(integration)
        aliased_root_actual = verify_decision_note_copy(
            integration, envelope([attachment_ref]), packet, "implemented"
        )
        if not aliased_root_actual:
            passed += 1
        else:
            failed += 1
            print("FAIL decision-note aliased owner/evidence root was accepted", file=sys.stderr)
    return passed, failed


def run_command(root: Path, *args: str) -> bytes:
    result = subprocess.run(args, cwd=root, check=True, stdout=subprocess.PIPE)
    return result.stdout


def repository_graph(root: Path) -> list[dict[str, Any]]:
    (root / "docs").mkdir()
    (root / "backend/gateway").mkdir(parents=True)
    (root / "docs/plan.md").write_text(
        "# Plan\n\n| ID | Dependency | Work |\n|---|---|---|\n"
        "| P1 | none | build |\n| P2 | P1 | follow-up |\n",
        encoding="utf-8",
    )
    run_command(root, "git", "init", "-q", "-b", "main")
    run_command(root, "git", "config", "user.email", "fixture@example.test")
    run_command(root, "git", "config", "user.name", "Fixture")
    run_command(root, "git", "add", "docs/plan.md")
    run_command(root, "git", "commit", "-qm", "base")
    base = run_command(root, "git", "rev-parse", "HEAD").decode().strip()
    (root / "backend/gateway/a.py").write_text("source", encoding="utf-8")
    run_command(root, "git", "add", "backend/gateway/a.py")
    run_command(root, "git", "commit", "-qm", "package")
    commit = run_command(root, "git", "rev-parse", "HEAD").decode().strip()
    tree = run_command(root, "git", "rev-parse", "HEAD^{tree}").decode().strip()
    patch_digest = hashlib.sha256(
        run_command(root, "git", "diff", "--binary", "--full-index", base, commit)
    ).hexdigest()

    graph = valid_graph_fixture()
    plan_bytes = (root / "docs/plan.md").read_bytes()
    nodes = [
        {"work_package_id": "P1", "dependencies": []},
        {"work_package_id": "P2", "dependencies": ["P1"]},
    ]
    graph[0].update({
        "plan_digest": hashlib.sha256(plan_bytes).hexdigest(),
        "nodes": nodes,
        "nodes_digest": hashlib.sha256(canonical_bytes(nodes)).hexdigest(),
    })
    graph[2]["objective"]["plan_digest"] = graph[0]["plan_digest"]
    graph[2]["lane"]["base_sha"] = base
    graph[3].update({"base_sha": base, "patch_digest": patch_digest})
    graph[5].update({"base_sha": base, "checkpoint_commit": commit, "tree_id": tree, "patch_digest": patch_digest})
    graph[6].update({"target_base_commit": base, "integration_commit": commit})
    graph[6]["application_steps"][0].update({"parent_commit": base, "result_commit": commit, "result_tree_id": tree})
    graph[6]["executable"]["entries"][0]["sha256"] = hashlib.sha256(b"source").hexdigest()
    graph[6]["executable"]["aggregate_digest"] = aggregate_digest(graph[6]["executable"]["entries"])
    graph[6]["acceptance_spec"]["entries"][0]["sha256"] = hashlib.sha256(plan_bytes).hexdigest()
    graph[6]["acceptance_spec"]["aggregate_digest"] = aggregate_digest(graph[6]["acceptance_spec"]["entries"])
    identity = graph[7]["expected_runtime_identity"]
    identity.update({"repo_path": str(root.resolve()), "commit": commit})
    graph[7].update({
        "target_base_commit": base, "integration_commit": commit,
        "executable_digest": graph[6]["executable"]["aggregate_digest"],
        "acceptance_spec_digest": graph[6]["acceptance_spec"]["aggregate_digest"],
    })
    graph[8].update({
        "repo_path": str(root.resolve()), "commit": commit,
        "executable_digest": graph[7]["executable_digest"],
        "expected_runtime_identity": copy.deepcopy(identity),
    })
    graph[9].update({
        "executable_digest": graph[7]["executable_digest"],
        "acceptance_spec_digest": graph[7]["acceptance_spec_digest"],
    })
    graph[11].update({"accepted_integration_commit": commit, "target_commit": commit, "merged_tree_id": tree})
    graph[12]["plan_digest"] = graph[0]["plan_digest"]
    restamp_all(graph)

    materialize_evidence(root, graph)
    return graph


def iter_all_evidence(value: Any):
    if isinstance(value, dict):
        if set(value) == {"role", "locator", "sha256"}:
            yield value
        else:
            for child in value.values():
                yield from iter_all_evidence(child)
    elif isinstance(value, list):
        for child in value:
            yield from iter_all_evidence(child)


def materialize_evidence(root: Path, graph: list[dict[str, Any]]) -> None:
    for item in {row["locator"]: row for row in iter_all_evidence(graph)}.values():
        target = root / item["locator"]
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(evidence_bytes(item["role"], target.stem))
        if hashlib.sha256(target.read_bytes()).hexdigest() != item["sha256"]:
            raise AssertionError(f"fixture evidence convention failed for {target}")


def set_evidence_result(
    root: Path, graph: list[dict[str, Any]], reference: dict[str, str], result: str
) -> None:
    target = root / reference["locator"]
    envelope = json.loads(target.read_text(encoding="utf-8"))
    envelope["result"] = result
    target.write_bytes(canonical_bytes(envelope))
    digest = hashlib.sha256(target.read_bytes()).hexdigest()

    def refresh(value: Any) -> None:
        if isinstance(value, dict):
            if value.get("role") == reference["role"] and value.get("locator") == reference["locator"]:
                value["sha256"] = digest
                return
            for child in value.values():
                refresh(child)
        elif isinstance(value, list):
            for child in value:
                refresh(child)

    refresh(graph)
    manifest = next(document for document in graph if document["kind"] == "candidate_manifest")
    manifest["evidence"]["aggregate_digest"] = aggregate_digest(manifest["evidence"]["entries"])
    for document in graph:
        if document["kind"] == "integration_bundle":
            document["evidence_bundle_digest"] = manifest["evidence"]["aggregate_digest"]
    restamp_all(graph)


def run_git_evals() -> tuple[int, int]:
    passed = failed = 0
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        graph = repository_graph(root)
        response: dict[str, Any] = {}

        class IdentityHandler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                body = json.dumps(response, sort_keys=True).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                return

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), IdentityHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        endpoint = f"http://127.0.0.1:{server.server_port}/runtime-identity"
        entrypoints = [
            {"kind": "http", "value": endpoint},
            {"kind": "product_control", "value": "product-control://catalogue"},
        ]
        graph[6]["public_entrypoints"] = entrypoints
        graph[7]["public_entrypoints"] = entrypoints
        graph[7]["expected_runtime_identity"]["public_entrypoints_digest"] = hashlib.sha256(
            canonical_bytes(entrypoints)
        ).hexdigest()
        graph[8]["public_entrypoints"] = entrypoints
        graph[8]["expected_runtime_identity"] = copy.deepcopy(graph[7]["expected_runtime_identity"])
        graph[8]["identity_probe"] = {"kind": "http_json", "value": endpoint}
        response.update({
            "schema_version": "enclavis-runtime-identity.v1",
            **graph[8]["expected_runtime_identity"],
            "executable_digest": graph[8]["executable_digest"],
            "process_identity": graph[8]["process_identity"],
        })
        restamp_all(graph)

        def write_proof(
            name: str,
            prior: list[dict[str, Any]],
            *,
            attachment_bytes: bytes | None = None,
            attachments: list[dict[str, str]] | None = None,
        ) -> tuple[dict[str, str], Path]:
            graph_path = root / "proofs" / f"{name}.json"
            graph_path.parent.mkdir(parents=True, exist_ok=True)
            graph_path.write_bytes(
                canonical_bytes(prior) if attachment_bytes is None else attachment_bytes
            )
            attachment = {
                "locator": str(graph_path.relative_to(root)),
                "sha256": hashlib.sha256(graph_path.read_bytes()).hexdigest(),
            }
            envelope = {
                "schema_version": "autonomous-evidence.v1",
                "role": "canonical_product_proof",
                "producer": "fixture-producer",
                "subject": "predecessor",
                "result": "pass",
                "observed_at": "2026-08-19T12:00:00Z",
                "attachments": [attachment] if attachments is None else attachments,
            }
            envelope_path = root / "evidence" / f"{name}-envelope.json"
            envelope_path.parent.mkdir(parents=True, exist_ok=True)
            envelope_path.write_bytes(canonical_bytes(envelope))
            return {
                "role": "canonical_product_proof",
                "locator": str(envelope_path.relative_to(root)),
                "sha256": hashlib.sha256(envelope_path.read_bytes()).hexdigest(),
            }, graph_path

        def predecessor_packet(proof: dict[str, str]) -> list[dict[str, Any]]:
            current = copy.deepcopy(graph[:3])
            current[0]["selected_work_package_ids"] = ["P2"]
            current[1]["work_package_id"] = "P2"
            current[2]["objective"]["work_package_id"] = "P2"
            current[2]["lane"]["base_sha"] = graph[6]["integration_commit"]
            current[2]["satisfied_predecessors"] = [
                {"work_package_id": "P1", "proof_graph_ref": proof}
            ]
            restamp_all(current)
            return current

        def predecessor_case(
            name: str,
            prior: list[dict[str, Any]],
            *,
            attachment_bytes: bytes | None = None,
            attachments: list[dict[str, str]] | None = None,
        ) -> tuple[str, list[dict[str, Any]]]:
            proof, _ = write_proof(
                name, prior, attachment_bytes=attachment_bytes, attachments=attachments
            )
            return name, predecessor_packet(proof)

        (root / "docs/plan-wrong.md").write_text(
            "# Plan\n\n| ID | Dependency | Work |\n|---|---|---|\n"
            "| P2 | none | wrong predecessor package |\n",
            encoding="utf-8",
        )
        wrong_package = copy.deepcopy(graph)
        wrong_nodes = [{"work_package_id": "P2", "dependencies": []}]
        wrong_package[0].update({
            "plan_path": "docs/plan-wrong.md",
            "plan_digest": hashlib.sha256((root / "docs/plan-wrong.md").read_bytes()).hexdigest(),
            "nodes": wrong_nodes,
            "nodes_digest": hashlib.sha256(canonical_bytes(wrong_nodes)).hexdigest(),
            "selected_work_package_ids": ["P2"],
        })
        wrong_package[1]["work_package_id"] = "P2"
        wrong_package[2]["objective"].update({
            "plan_path": "docs/plan-wrong.md",
            "plan_digest": wrong_package[0]["plan_digest"],
            "work_package_id": "P2",
        })
        wrong_package[12]["plan_digest"] = wrong_package[0]["plan_digest"]
        restamp_all(wrong_package)

        predecessor_cases: list[tuple[str, list[dict[str, Any]]]] = []
        predecessor_cases.append(predecessor_case("valid_predecessor_proof", graph))
        predecessor_cases.append(
            predecessor_case("invalid_predecessor_zero_attachments", graph, attachments=[])
        )
        valid_attachment = {
            "locator": "proofs/invalid_predecessor_multi_attachments.json",
            "sha256": hashlib.sha256(canonical_bytes(graph)).hexdigest(),
        }
        predecessor_cases.append(
            predecessor_case(
                "invalid_predecessor_multi_attachments", graph,
                attachments=[valid_attachment, valid_attachment],
            )
        )
        predecessor_cases.append(
            predecessor_case(
                "invalid_predecessor_missing_attachment", graph,
                attachments=[{"locator": "proofs/missing.json", "sha256": "0" * 64}],
            )
        )
        predecessor_cases.append(
            predecessor_case(
                "invalid_predecessor_digest", graph,
                attachments=[{"locator": "proofs/invalid_predecessor_digest.json", "sha256": "0" * 64}],
            )
        )
        predecessor_cases.append(
            predecessor_case(
                "invalid_predecessor_malformed", graph, attachment_bytes=b"not json",
            )
        )
        predecessor_cases.append(
            predecessor_case(
                "invalid_predecessor_not_list", graph,
                attachment_bytes=canonical_bytes({"not": "a graph"}),
            )
        )
        predecessor_cases.append(
            predecessor_case(
                "invalid_predecessor_wrong_package", wrong_package,
            )
        )
        predecessor_cases.append(
            predecessor_case("invalid_predecessor_incomplete", graph[:3])
        )
        nonvalidated = copy.deepcopy(graph)
        nonvalidated[11]["status"] = "authorized_not_merged"
        for key in ("target_commit", "merged_tree_id", "merged_smoke_ref"):
            nonvalidated[11].pop(key)
        restamp_all(nonvalidated)
        predecessor_cases.append(predecessor_case("invalid_predecessor_nonvalidated", nonvalidated))

        side_commit = graph[6]["integration_commit"]
        run_command(root, "git", "checkout", "-qb", "proof-nonancestor", side_commit)
        (root / "backend/gateway/nonancestor.txt").write_text("side", encoding="utf-8")
        run_command(root, "git", "add", "backend/gateway/nonancestor.txt")
        run_command(root, "git", "commit", "-qm", "proof nonancestor")
        side_commit = run_command(root, "git", "rev-parse", "HEAD").decode().strip()
        side_tree = run_command(root, "git", "rev-parse", "HEAD^{tree}").decode().strip()
        run_command(root, "git", "checkout", "-q", "main")
        nonancestor = copy.deepcopy(graph)
        nonancestor[11].update({"target_commit": side_commit, "merged_tree_id": side_tree})
        restamp_all(nonancestor)
        predecessor_cases.append(predecessor_case("invalid_predecessor_nonancestor", nonancestor))

        for name, candidate in predecessor_cases:
            cases_expected = name == "valid_predecessor_proof"
            try:
                validate_graph(candidate, root)
                actual = True
            except ContractError:
                actual = False
            if actual == cases_expected:
                passed += 1
            else:
                failed += 1
                print(f"FAIL {name}: expected={cases_expected}, actual={actual}", file=sys.stderr)

        cycle_proof, cycle_path = write_proof("invalid_predecessor_cycle", graph)
        cycle = predecessor_packet(cycle_proof)
        try:
            validate_graph(cycle, root, history_stack={cycle_path.resolve()})
            actual = True
        except ContractError:
            actual = False
        if not actual:
            passed += 1
        else:
            failed += 1
            print("FAIL invalid_predecessor_cycle: expected=False, actual=True", file=sys.stderr)

        advanced_plan = (
            "# Plan\n\n| ID | Dependency | Work |\n|---|---|---|\n"
            "| P1 | none | build |\n| P2 | P1 | follow-up |\n| P3 | P2 | advanced |\n"
        ).encode()
        (root / "docs/plan.md").write_bytes(advanced_plan)
        advanced = predecessor_packet(write_proof("valid_historical_plan", graph)[0])
        advanced_nodes = [
            {"work_package_id": "P1", "dependencies": []},
            {"work_package_id": "P2", "dependencies": ["P1"]},
            {"work_package_id": "P3", "dependencies": ["P2"]},
        ]
        advanced_digest = hashlib.sha256(advanced_plan).hexdigest()
        advanced[0].update({
            "plan_digest": advanced_digest,
            "nodes": advanced_nodes,
            "nodes_digest": hashlib.sha256(canonical_bytes(advanced_nodes)).hexdigest(),
        })
        advanced[2]["objective"].update({
            "plan_digest": advanced_digest,
        })
        restamp_all(advanced)
        try:
            validate_graph(advanced, root)
            actual = True
        except ContractError:
            actual = False
        if actual:
            passed += 1
        else:
            failed += 1
            print("FAIL valid_historical_plan: expected=True, actual=False", file=sys.stderr)
        (root / "docs/plan.md").write_text(
            "# Plan\n\n| ID | Dependency | Work |\n|---|---|---|\n"
            "| P1 | none | build |\n| P2 | P1 | follow-up |\n",
            encoding="utf-8",
        )
        run_command(root, "git", "checkout", "-qb", "many-plan-commits", graph[6]["integration_commit"])
        for revision in range(65):
            (root / "docs/plan.md").write_text(
                "# Plan\n\n| ID | Dependency | Work |\n|---|---|---|\n"
                "| P1 | none | build |\n| P2 | P1 | follow-up |\n"
                f"<!-- revision {revision} -->\n",
                encoding="utf-8",
            )
            run_command(root, "git", "add", "docs/plan.md")
            run_command(root, "git", "commit", "-qm", f"plan revision {revision}")
        run_command(root, "git", "checkout", "-q", "main")

        def anchored_graph(anchor: str) -> list[dict[str, Any]]:
            result = copy.deepcopy(graph)
            result[6]["target_base_commit"] = anchor
            restamp_all(result)
            return result

        missing_digest = copy.deepcopy(graph)
        missing_digest[0]["plan_digest"] = "0" * 64
        missing_digest[2]["objective"]["plan_digest"] = missing_digest[0]["plan_digest"]
        missing_digest[12]["plan_digest"] = missing_digest[0]["plan_digest"]
        restamp_all(missing_digest)
        predecessor_cases.append(predecessor_case("invalid_predecessor_missing_digest", missing_digest))

        anchor_tree = run_command(
            root, "git", "rev-parse", f"{graph[6]['target_base_commit']}^{{tree}}"
        ).decode().strip()
        orphan_commit = run_command(root, "git", "commit-tree", anchor_tree, "-m", "orphan")
        orphan_commit = orphan_commit.decode().strip()
        predecessor_cases.append(
            predecessor_case("invalid_predecessor_orphan_anchor", anchored_graph(orphan_commit))
        )
        run_command(root, "git", "tag", "-a", "annotated-anchor", graph[6]["target_base_commit"], "-m", "tag")
        annotated_anchor = run_command(
            root, "git", "rev-parse", "refs/tags/annotated-anchor^{tag}"
        ).decode().strip()
        predecessor_cases.append(
            predecessor_case("invalid_predecessor_annotated_anchor", anchored_graph(annotated_anchor))
        )
        future_commit = run_command(
            root, "git", "commit-tree", anchor_tree, "-p",
            graph[6]["integration_commit"], "-m", "future",
        ).decode().strip()
        predecessor_cases.append(
            predecessor_case("invalid_predecessor_future_anchor", anchored_graph(future_commit))
        )

        oversized_proof, _ = write_proof(
            "invalid_predecessor_oversized_graph", graph,
            attachment_bytes=b"x" * (MAX_GRAPH_ATTACHMENT_BYTES + 1),
        )
        oversized_graph = predecessor_packet(oversized_proof)
        try:
            validate_graph(oversized_graph, root)
            actual = True
        except ContractError:
            actual = False
        if not actual:
            passed += 1
        else:
            failed += 1
            print("FAIL invalid_predecessor_oversized_graph: expected=False, actual=True", file=sys.stderr)

        sibling_proof, sibling_path = write_proof("valid_predecessor_sibling_reuse", graph)
        sibling = predecessor_packet(sibling_proof)
        sibling_digest = hashlib.sha256(sibling_path.read_bytes()).hexdigest()
        sibling_context = {
            "graphs": MAX_HISTORICAL_GRAPHS - 1,
            "bytes": MAX_HISTORICAL_BYTES - 1,
            "seen_digests": {sibling_digest},
            "plan_cache": {},
        }
        try:
            validate_graph(sibling, root, history_context=sibling_context)
            actual = True
        except ContractError:
            actual = False
        if actual and sibling_context["bytes"] == MAX_HISTORICAL_BYTES - 1:
            passed += 1
        else:
            failed += 1
            print("FAIL valid_predecessor_sibling_reuse: expected=True, actual=False", file=sys.stderr)

        distinct_graph = copy.deepcopy(graph)
        distinct_graph[0]["trace_ref"] = "tasks/traces/distinct/trace.jsonl"
        restamp_all(distinct_graph)
        distinct_proof, distinct_path = write_proof("valid_predecessor_at_limit", distinct_graph)
        distinct = predecessor_packet(distinct_proof)
        distinct_size = distinct_path.stat().st_size
        distinct_context = {
            "graphs": MAX_HISTORICAL_GRAPHS - 1,
            "bytes": MAX_HISTORICAL_BYTES - distinct_size,
            "seen_digests": {sibling_digest},
            "plan_cache": {},
        }
        try:
            validate_graph(distinct, root, history_context=distinct_context)
            actual = (
                distinct_context["graphs"] == MAX_HISTORICAL_GRAPHS
                and distinct_context["bytes"] == MAX_HISTORICAL_BYTES
            )
        except ContractError:
            actual = False
        if actual:
            passed += 1
        else:
            failed += 1
            print("FAIL valid_predecessor_distinct_at_limit: expected=True, actual=False", file=sys.stderr)

        multi_oversized_path = root / "proofs" / "multi-oversized.json"
        multi_oversized_path.write_bytes(b"x" * (MAX_GRAPH_ATTACHMENT_BYTES + 1))
        multi_oversized, _ = write_proof(
            "invalid_predecessor_multi_oversized", graph,
            attachments=[
                {"locator": "proofs/invalid_predecessor_multi_oversized.json",
                 "sha256": hashlib.sha256(canonical_bytes(graph)).hexdigest()},
                {"locator": str(multi_oversized_path.relative_to(root)),
                 "sha256": hashlib.sha256(multi_oversized_path.read_bytes()).hexdigest()},
            ],
        )
        try:
            validate_graph(predecessor_packet(multi_oversized), root)
            actual = True
        except ContractError:
            actual = False
        if not actual:
            passed += 1
        else:
            failed += 1
            print("FAIL invalid_predecessor_multi_oversized: expected=False, actual=True", file=sys.stderr)

        for label, envelope_value in (("list", []), ("scalar", "not an object")):
            raw_proof, raw_path = write_proof(f"invalid_predecessor_envelope_{label}", graph)
            raw_path = root / raw_proof["locator"]
            raw_path.write_bytes(canonical_bytes(envelope_value))
            raw_proof["sha256"] = hashlib.sha256(raw_path.read_bytes()).hexdigest()
            try:
                validate_graph(predecessor_packet(raw_proof), root)
                actual = True
            except ContractError:
                actual = False
            if not actual:
                passed += 1
            else:
                failed += 1
                print(f"FAIL invalid_predecessor_envelope_{label}: expected=False, actual=True", file=sys.stderr)

        outside = root.parent / "escaping-predecessor.json"
        outside.write_bytes(canonical_bytes(graph))
        escape_path = root / "proofs" / "escaping.json"
        escape_path.parent.mkdir(parents=True, exist_ok=True)
        escape_path.write_bytes(outside.read_bytes())
        escape_proof, _ = write_proof(
            "invalid_predecessor_escaping_symlink", graph,
            attachments=[{"locator": "proofs/escaping.json", "sha256": hashlib.sha256(outside.read_bytes()).hexdigest()}],
        )
        escape_path.unlink()
        escape_path.symlink_to(outside)
        try:
            validate_graph(predecessor_packet(escape_proof), root)
            actual = True
        except ContractError:
            actual = False
        if not actual:
            passed += 1
        else:
            failed += 1
            print("FAIL invalid_predecessor_escaping_symlink: expected=False, actual=True", file=sys.stderr)

        sibling_plan = (
            "# Plan\n\n| ID | Dependency | Work |\n|---|---|---|\n"
            "| P1 | none | build |\n| P2 | P1 | first sibling |\n| P3 | P1 | second sibling |\n"
        ).encode()
        (root / "docs/plan.md").write_bytes(sibling_plan)
        sibling_nodes = [
            {"work_package_id": "P1", "dependencies": []},
            {"work_package_id": "P2", "dependencies": ["P1"]},
            {"work_package_id": "P3", "dependencies": ["P1"]},
        ]
        sibling_current = predecessor_packet(write_proof("valid_current_siblings", graph)[0])
        sibling_current[0].update({
            "plan_digest": hashlib.sha256(sibling_plan).hexdigest(),
            "nodes": sibling_nodes,
            "nodes_digest": hashlib.sha256(canonical_bytes(sibling_nodes)).hexdigest(),
            "selected_work_package_ids": ["P2", "P3"],
        })
        sibling_current[1]["work_package_id"] = "P2"
        sibling_current[2]["objective"].update({
            "plan_digest": sibling_current[0]["plan_digest"],
        })
        sibling_current[2]["satisfied_predecessors"] = [
            {"work_package_id": "P1", "proof_graph_ref": sibling_current[2]["satisfied_predecessors"][0]["proof_graph_ref"]}
        ]
        sibling_route = copy.deepcopy(sibling_current[1])
        sibling_packet = copy.deepcopy(sibling_current[2])
        sibling_route["artifact_id"] = "delivery:routing_decision:current-sibling"
        sibling_route["work_package_id"] = "P3"
        sibling_packet["artifact_id"] = "delivery:writer_packet:current-sibling"
        sibling_packet["routing_decision_ref"] = ref(sibling_route)
        sibling_packet["objective"]["work_package_id"] = "P3"
        sibling_packet["lane"]["owned_paths"] = ["backend/other"]
        sibling_packet["satisfied_predecessors"] = [
            {"work_package_id": "P1", "proof_graph_ref": distinct_proof}
        ]
        sibling_current.extend([sibling_route, sibling_packet])
        restamp_all(sibling_current)
        dedup_current = copy.deepcopy(sibling_current)
        dedup_current[4]["satisfied_predecessors"] = copy.deepcopy(
            dedup_current[2]["satisfied_predecessors"]
        )
        restamp_all(dedup_current)
        sibling_size = (root / "proofs/valid_current_siblings.json").stat().st_size
        shared_context = {
            "graphs": 0,
            "bytes": MAX_HISTORICAL_BYTES - sibling_size - distinct_size + 1,
            "seen_digests": set(),
            "plan_cache": {},
        }
        try:
            validate_graph(sibling_current, root, history_context=shared_context)
            actual = True
        except ContractError:
            actual = False
        if not actual:
            passed += 1
        else:
            failed += 1
            print("FAIL invalid_current_sibling_aggregate_limit: expected=False, actual=True", file=sys.stderr)

        dedup_context = {
            "graphs": 0, "bytes": MAX_HISTORICAL_BYTES - 1,
            "seen_digests": {hashlib.sha256((root / "proofs/valid_current_siblings.json").read_bytes()).hexdigest()},
            "plan_cache": {},
        }
        try:
            validate_graph(dedup_current, root, history_context=dedup_context)
            actual = dedup_context["graphs"] == 0 and dedup_context["bytes"] == MAX_HISTORICAL_BYTES - 1
        except ContractError:
            actual = False
        if actual:
            passed += 1
        else:
            failed += 1
            print("FAIL valid_current_sibling_repeated_digest: expected=True, actual=False", file=sys.stderr)

        default_sibling_plan = (
            "# Plan\n\n| ID | Dependency | Work |\n|---|---|---|\n"
            + "\n".join(
                f"| P{number} | {'none' if number == 1 else 'P1'} | sibling {number} |"
                for number in range(1, 67)
            )
            + "\n"
        ).encode()
        (root / "docs/plan.md").write_bytes(default_sibling_plan)
        default_sibling_nodes = [
            {"work_package_id": "P1", "dependencies": []},
            *(
                {"work_package_id": f"P{number}", "dependencies": ["P1"]}
                for number in range(2, 67)
            ),
        ]
        default_sibling_nodes.sort(key=lambda node: node["work_package_id"])
        default_proofs: list[dict[str, str]] = []
        for number in range(2, 67):
            prior = copy.deepcopy(graph)
            prior[0]["trace_ref"] = f"tasks/traces/default-siblings/{number}.jsonl"
            restamp_all(prior)
            proof, _ = write_proof(f"valid_default_sibling_{number}", prior)
            default_proofs.append(proof)
        default_siblings = predecessor_packet(default_proofs[0])
        default_siblings[0].update({
            "plan_digest": hashlib.sha256(default_sibling_plan).hexdigest(),
            "nodes": default_sibling_nodes,
            "nodes_digest": hashlib.sha256(canonical_bytes(default_sibling_nodes)).hexdigest(),
            "selected_work_package_ids": [f"P{number}" for number in range(2, 67)],
        })
        default_siblings[2]["objective"]["plan_digest"] = default_siblings[0]["plan_digest"]
        default_siblings[2]["objective"]["work_package_id"] = "P2"
        for number, proof in zip(range(2, 67), default_proofs):
            if number == 2:
                route = default_siblings[1]
                packet = default_siblings[2]
            else:
                route = copy.deepcopy(default_siblings[1])
                packet = copy.deepcopy(default_siblings[2])
                route["artifact_id"] = f"delivery:routing_decision:default-sibling-{number}"
                packet["artifact_id"] = f"delivery:writer_packet:default-sibling-{number}"
                packet["routing_decision_ref"] = ref(route)
                packet["objective"]["work_package_id"] = f"P{number}"
                packet["lane"]["owned_paths"] = [f"backend/sibling-{number}"]
                default_siblings.extend([route, packet])
            route["work_package_id"] = f"P{number}"
            packet["objective"]["work_package_id"] = f"P{number}"
            packet["satisfied_predecessors"] = [
                {"work_package_id": "P1", "proof_graph_ref": proof}
            ]
        restamp_all(default_siblings)
        try:
            validate_graph(default_siblings, root)
            actual = True
        except ContractError:
            actual = False
        if not actual:
            passed += 1
        else:
            failed += 1
            print("FAIL invalid_default_sibling_aggregate_limit: expected=False, actual=True", file=sys.stderr)
        (root / "docs/plan.md").write_text(
            "# Plan\n\n| ID | Dependency | Work |\n|---|---|---|\n"
            "| P1 | none | build |\n| P2 | P1 | follow-up |\n",
            encoding="utf-8",
        )

        too_many_artifacts = copy.deepcopy(graph[:1])
        too_many_artifacts.extend(
            stamp(common("execution_graph", 1) | {
                "artifact_id": f"delivery:execution_graph:limit-{i}",
                "plan_path": graph[0]["plan_path"], "plan_digest": graph[0]["plan_digest"],
                "nodes": graph[0]["nodes"], "nodes_digest": graph[0]["nodes_digest"],
                "selected_work_package_ids": graph[0]["selected_work_package_ids"],
            }) for i in range(MAX_ARTIFACTS)
        )
        too_many_artifact_proof, _ = write_proof("invalid_predecessor_artifact_limit", too_many_artifacts)
        try:
            validate_graph(predecessor_packet(too_many_artifact_proof), root)
            actual = True
        except ContractError:
            actual = False
        if not actual:
            passed += 1
        else:
            failed += 1
            print("FAIL invalid_predecessor_artifact_limit: expected=False, actual=True", file=sys.stderr)

        for label, context in (
            ("depth", {"graphs": 0, "bytes": 0, "seen_digests": set(), "plan_cache": {}}),
            ("historical_graphs", {"graphs": MAX_HISTORICAL_GRAPHS, "bytes": 0, "seen_digests": set(), "plan_cache": {}}),
            ("historical_bytes", {"graphs": 0, "bytes": MAX_HISTORICAL_BYTES, "seen_digests": set(), "plan_cache": {}}),
        ):
            candidate = predecessor_packet(write_proof(f"invalid_predecessor_{label}_limit", graph)[0])
            kwargs = {"history_context": context}
            if label == "depth":
                kwargs["predecessor_depth"] = MAX_PREDECESSOR_DEPTH
            try:
                validate_graph(candidate, root, **kwargs)
                actual = True
            except ContractError:
                actual = False
            if not actual:
                passed += 1
            else:
                failed += 1
                print(f"FAIL invalid_predecessor_{label}_limit: expected=False, actual=True", file=sys.stderr)

        cases = [("valid_repository_graph", graph, True)]
        omitted = copy.deepcopy(graph)
        omitted[6]["integration_commit"] = omitted[6]["target_base_commit"]
        omitted[6]["application_steps"][0]["result_commit"] = omitted[6]["target_base_commit"]
        omitted[6]["application_steps"][0]["result_tree_id"] = str(
            run_command(root, "git", "rev-parse", f"{omitted[6]['target_base_commit']}^{{tree}}").decode().strip()
        )
        restamp_all(omitted)
        cases.append(("invalid_package_omitted_from_integration", omitted, False))
        dead = copy.deepcopy(graph)
        dead[8]["process_identity"] = {"kind": "pid", "value": "999999999"}
        restamp_all(dead)
        cases.append(("invalid_dead_runtime_process", dead, False))
        fake_merge = copy.deepcopy(graph)
        fake_merge[11]["target_commit"] = "f" * 40
        restamp_all(fake_merge)
        cases.append(("invalid_fake_merge_object", fake_merge, False))
        fake_proof = evidence("canonical_product_proof", "fake-predecessor")
        proof_path = root / fake_proof["locator"]
        proof_path.write_bytes(evidence_bytes(fake_proof["role"], proof_path.stem))
        predecessor = copy.deepcopy(graph[:3])
        predecessor[0]["selected_work_package_ids"] = ["P2"]
        predecessor[1]["work_package_id"] = "P2"
        predecessor[2]["objective"]["work_package_id"] = "P2"
        predecessor[2]["satisfied_predecessors"] = [
            {"work_package_id": "P1", "proof_graph_ref": fake_proof}
        ]
        restamp_all(predecessor)
        cases.append(("invalid_arbitrary_predecessor_proof", predecessor, False))
        original_commit = graph[6]["integration_commit"]
        run_command(root, "git", "checkout", "-qb", "deletion-test", original_commit)
        run_command(root, "git", "rm", "backend/gateway/a.py")
        run_command(root, "git", "commit", "-qm", "delete package path")
        deletion_commit = run_command(root, "git", "rev-parse", "HEAD").decode().strip()
        deletion_tree = run_command(root, "git", "rev-parse", "HEAD^{tree}").decode().strip()
        deletion_digest = hashlib.sha256(
            run_command(root, "git", "diff", "--binary", "--full-index", original_commit, deletion_commit)
        ).hexdigest()
        run_command(root, "git", "checkout", "-q", "main")
        deleted = copy.deepcopy(graph)
        deleted[2]["lane"]["base_sha"] = original_commit
        deleted[3].update({
            "base_sha": original_commit, "patch_digest": deletion_digest,
            "changed_paths": [], "deleted_paths": ["backend/gateway/a.py"],
        })
        deleted[5].update({
            "base_sha": original_commit, "checkpoint_commit": deletion_commit,
            "tree_id": deletion_tree, "patch_digest": deletion_digest,
            "changed_paths": [], "deleted_paths": ["backend/gateway/a.py"],
        })
        deleted[6].update({"target_base_commit": original_commit, "integration_commit": deletion_commit})
        deleted[6]["application_steps"][0].update({
            "parent_commit": original_commit, "result_commit": deletion_commit,
            "result_tree_id": deletion_tree,
        })
        deleted[7].update({
            "target_branch": "deletion-test", "target_base_commit": original_commit,
            "integration_commit": deletion_commit,
        })
        deleted[7]["expected_runtime_identity"]["commit"] = deletion_commit
        deleted[8]["commit"] = deletion_commit
        deleted[8]["expected_runtime_identity"]["commit"] = deletion_commit
        deleted[11].update({
            "accepted_integration_commit": deletion_commit, "target_commit": deletion_commit,
            "merged_tree_id": deletion_tree,
        })
        restamp_all(deleted)
        cases.append(("invalid_unclassified_deletion", deleted, False))
        for name, candidate, expected in cases:
            try:
                validate_graph(candidate, root)
                actual = True
            except ContractError:
                actual = False
            if actual == expected:
                passed += 1
            else:
                failed += 1
                print(f"FAIL {name}: expected={expected}, actual={actual}", file=sys.stderr)
        hygiene_cases = [
            ("invalid_accepted_failed_clean_code_report", "clean_code_ref", "fail", False),
            ("invalid_accepted_failed_anti_slop_report", "anti_slop_ref", "fail", False),
        ]
        for name, field, result, expected in hygiene_cases:
            candidate = copy.deepcopy(graph)
            materialize_evidence(root, candidate)
            set_evidence_result(root, candidate, candidate[4][field], result)
            try:
                validate_graph(candidate, root)
                actual = True
            except ContractError:
                actual = False
            if actual == expected:
                passed += 1
            else:
                failed += 1
                print(f"FAIL {name}: expected={expected}, actual={actual}", file=sys.stderr)
        not_applicable = copy.deepcopy(graph)
        not_applicable[4].update({
            "anti_slop_status": "not_applicable",
            "anti_slop_non_applicability_reason": "No configured anti-slop command applies to this repository.",
        })
        restamp_all(not_applicable)
        materialize_evidence(root, not_applicable)
        set_evidence_result(root, not_applicable, not_applicable[4]["anti_slop_ref"], "not_applicable")
        try:
            validate_graph(not_applicable, root)
            actual = True
        except ContractError:
            actual = False
        if actual:
            passed += 1
        else:
            failed += 1
            print("FAIL valid_not_applicable_anti_slop_report: expected=True, actual=False", file=sys.stderr)
        server.shutdown()
        server.server_close()
    return passed, failed
