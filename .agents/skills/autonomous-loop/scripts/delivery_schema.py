#!/usr/bin/env python3
"""Validate one autonomous-delivery artifact or its complete resolved graph."""

from __future__ import annotations

import argparse
import copy
import hashlib
import json
import posixpath
import re
import subprocess
import sys
import tempfile
from datetime import datetime
from pathlib import Path
from typing import Any, Iterable
from urllib.parse import urlparse


SCHEMA_VERSION = "autonomous-delivery.v1"
KINDS = {
    "execution_graph",
    "routing_decision",
    "writer_packet",
    "owner_patch",
    "package_verdict",
    "package_candidate",
    "candidate_manifest",
    "integration_bundle",
    "runtime_binding",
    "live_evidence",
    "live_verdict",
    "merge_result",
    "delivery_outcome",
}
EVIDENCE_ROLES = {
    "candidate_snapshot", "model_allocation_profile", "external_blocker", "diagnostic",
    "qa_report", "audit_report", "clean_code_report", "anti_slop_report",
    "decision_note", "reconstruction", "inventory", "runtime_identity_spec", "preflight",
    "runtime_binding", "live_journey", "computer_use", "ual", "negative_journey",
    "observation", "review_finding", "merged_smoke", "merge_blocker",
    "canonical_product_proof", "cleanup",
}
HEX_64 = re.compile(r"^[0-9a-f]{64}$")
GIT_ID = re.compile(r"^[0-9a-f]{7,64}$")
ARTIFACT_ID = re.compile(r"^delivery:([a-z_]+):[A-Za-z0-9._-]+$")
COMMON = {
    "schema_version",
    "kind",
    "artifact_id",
    "content_digest",
    "run_id",
    "created_at",
    "trace_ref",
}


class ContractError(ValueError):
    pass


def fail(path: str, message: str) -> None:
    raise ContractError(f"{path}: {message}")


def canonical_bytes(value: Any) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


def content_digest(document: dict[str, Any]) -> str:
    payload = {key: value for key, value in document.items() if key != "content_digest"}
    return hashlib.sha256(canonical_bytes(payload)).hexdigest()


def aggregate_digest(entries: list[dict[str, Any]]) -> str:
    key = "path" if entries and "path" in entries[0] else "locator"
    return hashlib.sha256(canonical_bytes(sorted(entries, key=lambda item: item[key]))).hexdigest()


def require_object(value: Any, path: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        fail(path, "must be an object")
    return value


def require_keys(
    value: dict[str, Any], path: str, required: set[str], optional: set[str] | None = None
) -> None:
    optional = optional or set()
    missing = required - value.keys()
    unknown = value.keys() - required - optional
    if missing:
        fail(path, f"missing keys: {', '.join(sorted(missing))}")
    if unknown:
        fail(path, f"unknown keys: {', '.join(sorted(unknown))}")


def require_string(value: Any, path: str) -> str:
    if not isinstance(value, str) or not value.strip():
        fail(path, "must be a non-empty string")
    if "\x00" in value:
        fail(path, "must not contain NUL")
    return value


def require_enum(value: Any, path: str, allowed: set[str]) -> str:
    result = require_string(value, path)
    if result not in allowed:
        fail(path, f"must be one of: {', '.join(sorted(allowed))}")
    return result


def require_bool(value: Any, path: str) -> bool:
    if not isinstance(value, bool):
        fail(path, "must be a boolean")
    return value


def require_list(value: Any, path: str, *, non_empty: bool = False) -> list[Any]:
    if not isinstance(value, list):
        fail(path, "must be a list")
    if non_empty and not value:
        fail(path, "must not be empty")
    return value


def require_string_list(value: Any, path: str, *, non_empty: bool = False) -> list[str]:
    result = require_list(value, path, non_empty=non_empty)
    for index, item in enumerate(result):
        require_string(item, f"{path}[{index}]")
    if len(result) != len(set(result)):
        fail(path, "must not contain duplicates")
    return result


def require_digest(value: Any, path: str) -> str:
    result = require_string(value, path)
    if not HEX_64.fullmatch(result):
        fail(path, "must be a lowercase SHA-256 digest")
    return result


def require_git_id(value: Any, path: str) -> str:
    result = require_string(value, path)
    if not GIT_ID.fullmatch(result):
        fail(path, "must be a lowercase 7-64 character Git object id")
    return result


def require_timestamp(value: Any, path: str) -> datetime:
    result = require_string(value, path)
    if not result.endswith("Z"):
        fail(path, "must be a UTC RFC-3339 timestamp ending in Z")
    try:
        parsed = datetime.fromisoformat(result[:-1] + "+00:00")
    except ValueError as exc:
        raise ContractError(f"{path}: must be a real RFC-3339 timestamp") from exc
    return parsed


def require_safe_path(value: Any, path: str) -> str:
    result = require_string(value, path).replace("\\", "/")
    if result.startswith("/") or posixpath.normpath(result) != result or result in {".", ".."}:
        fail(path, "must be a normalized repository-relative path")
    if result.startswith("../"):
        fail(path, "must not escape the repository")
    return result.rstrip("/")


def path_prefixes_overlap(left: str, right: str) -> bool:
    return left == right or left.startswith(right + "/") or right.startswith(left + "/")


def require_ref(value: Any, path: str, expected: set[str] | None = None) -> dict[str, Any]:
    result = require_object(value, path)
    require_keys(result, path, {"artifact_id", "kind", "content_digest"})
    artifact_id = require_string(result["artifact_id"], f"{path}.artifact_id")
    match = ARTIFACT_ID.fullmatch(artifact_id)
    if not match:
        fail(f"{path}.artifact_id", "must use delivery:<kind>:<stable-id>")
    kind = require_enum(result["kind"], f"{path}.kind", KINDS)
    if match.group(1) != kind:
        fail(path, "artifact id kind must equal ref kind")
    if expected is not None and kind not in expected:
        fail(f"{path}.kind", f"must reference: {', '.join(sorted(expected))}")
    require_digest(result["content_digest"], f"{path}.content_digest")
    return result


def require_ref_list(
    value: Any, path: str, expected: set[str] | None = None, *, non_empty: bool = False
) -> list[dict[str, Any]]:
    result = require_list(value, path, non_empty=non_empty)
    refs = [require_ref(item, f"{path}[{index}]", expected) for index, item in enumerate(result)]
    ids = [item["artifact_id"] for item in refs]
    if len(ids) != len(set(ids)):
        fail(path, "must not contain duplicate artifact refs")
    return refs


def require_evidence(value: Any, path: str, expected_role: str | None = None) -> dict[str, str]:
    result = require_object(value, path)
    require_keys(result, path, {"role", "locator", "sha256"})
    role = require_enum(result["role"], f"{path}.role", EVIDENCE_ROLES)
    if expected_role is not None and role != expected_role:
        fail(f"{path}.role", f"must be {expected_role}")
    require_safe_path(result["locator"], f"{path}.locator")
    require_digest(result["sha256"], f"{path}.sha256")
    return result


def require_evidence_list(
    value: Any, path: str, *, non_empty: bool = False, expected_role: str | None = None
) -> list[dict[str, str]]:
    result = require_list(value, path, non_empty=non_empty)
    refs = [require_evidence(item, f"{path}[{index}]", expected_role) for index, item in enumerate(result)]
    locators = [item["locator"] for item in refs]
    if len(locators) != len(set(locators)):
        fail(path, "must not contain duplicate locators")
    return refs


def require_entrypoints(value: Any, path: str) -> list[dict[str, str]]:
    result = require_list(value, path, non_empty=True)
    entrypoints: list[dict[str, str]] = []
    for index, item in enumerate(result):
        item_path = f"{path}[{index}]"
        entry = require_object(item, item_path)
        require_keys(entry, item_path, {"kind", "value"})
        kind = require_enum(entry["kind"], f"{item_path}.kind", {"http", "https", "cli", "product_control"})
        value_string = require_string(entry["value"], f"{item_path}.value")
        if "\n" in value_string:
            fail(f"{item_path}.value", "must be one line")
        if kind in {"http", "https"}:
            parsed = urlparse(value_string)
            if parsed.scheme != kind or not parsed.netloc:
                fail(f"{item_path}.value", f"must be a valid {kind} URL")
        entrypoints.append(entry)
    if len({(item["kind"], item["value"]) for item in entrypoints}) != len(entrypoints):
        fail(path, "must not contain duplicates")
    return entrypoints


def entrypoints_digest(entrypoints: list[dict[str, str]]) -> str:
    return hashlib.sha256(canonical_bytes(entrypoints)).hexdigest()


def require_runtime_identity(value: Any, path: str) -> dict[str, Any]:
    result = require_object(value, path)
    require_keys(result, path, {
        "repo_path", "commit", "launch_config_digest", "public_entrypoints_digest"
    })
    require_string(result["repo_path"], f"{path}.repo_path")
    require_git_id(result["commit"], f"{path}.commit")
    require_digest(result["launch_config_digest"], f"{path}.launch_config_digest")
    require_digest(result["public_entrypoints_digest"], f"{path}.public_entrypoints_digest")
    return result


def require_process_identity(value: Any, path: str) -> dict[str, str]:
    result = require_object(value, path)
    require_keys(result, path, {"kind", "value"})
    require_enum(result["kind"], f"{path}.kind", {"pid", "deployment"})
    require_string(result["value"], f"{path}.value")
    if result["kind"] == "pid" and (not result["value"].isdigit() or int(result["value"]) <= 0):
        fail(f"{path}.value", "pid identity must be a positive decimal process id")
    return result


def require_reconstruction_evidence(value: Any, path: str) -> list[dict[str, Any]]:
    rows = require_list(value, path)
    seen: set[str] = set()
    for index, item in enumerate(rows):
        item_path = f"{path}[{index}]"
        row = require_object(item, item_path)
        require_keys(row, item_path, {"path_id", "requirements"})
        path_id = require_string(row["path_id"], f"{item_path}.path_id")
        if path_id in seen:
            fail(item_path, f"duplicate path_id {path_id}")
        seen.add(path_id)
        requirements = require_list(row["requirements"], f"{item_path}.requirements", non_empty=True)
        names: set[str] = set()
        for req_index, raw in enumerate(requirements):
            req_path = f"{item_path}.requirements[{req_index}]"
            requirement = require_object(raw, req_path)
            require_keys(requirement, req_path, {"requirement_id", "evidence"})
            name = require_string(requirement["requirement_id"], f"{req_path}.requirement_id")
            if name in names:
                fail(req_path, f"duplicate requirement_id {name}")
            names.add(name)
            require_evidence(requirement["evidence"], f"{req_path}.evidence", "reconstruction")
    return rows


def validate_common(document: dict[str, Any]) -> str:
    require_enum(document.get("schema_version"), "schema_version", {SCHEMA_VERSION})
    kind = require_enum(document.get("kind"), "kind", KINDS)
    artifact_id = require_string(document.get("artifact_id"), "artifact_id")
    match = ARTIFACT_ID.fullmatch(artifact_id)
    if not match or match.group(1) != kind:
        fail("artifact_id", "must be delivery:<matching-kind>:<stable-id>")
    require_digest(document.get("content_digest"), "content_digest")
    require_string(document.get("run_id"), "run_id")
    require_timestamp(document.get("created_at"), "created_at")
    require_string(document.get("trace_ref"), "trace_ref")
    if document["content_digest"] != content_digest(document):
        fail("content_digest", "does not match canonical artifact bytes")
    return kind


def validate_execution_graph(document: dict[str, Any]) -> None:
    require_keys(document, "$", COMMON | {
        "plan_path", "plan_digest", "nodes_digest", "nodes", "selected_work_package_ids"
    })
    require_safe_path(document["plan_path"], "plan_path")
    require_digest(document["plan_digest"], "plan_digest")
    require_digest(document["nodes_digest"], "nodes_digest")
    nodes = require_list(document["nodes"], "nodes", non_empty=True)
    require_string_list(document["selected_work_package_ids"], "selected_work_package_ids", non_empty=True)
    ids: set[str] = set()
    for index, item in enumerate(nodes):
        path = f"nodes[{index}]"
        node = require_object(item, path)
        require_keys(node, path, {"work_package_id", "dependencies"})
        package_id = require_string(node["work_package_id"], f"{path}.work_package_id")
        if package_id in ids:
            fail(path, f"duplicate work package {package_id}")
        ids.add(package_id)
        require_string_list(node["dependencies"], f"{path}.dependencies")


def validate_routing(document: dict[str, Any]) -> None:
    require_keys(document, "$", COMMON | {
        "execution_graph_ref", "work_package_id", "role", "risk", "selected_candidate", "candidate_snapshot_ref",
        "allocation_profile_ref", "requested_slot", "reasoning_effort", "reasoning_mode",
        "latency_preference", "execution_surface", "context_policy", "on_unavailable",
        "required_capabilities", "rejected_candidates", "independence", "privacy",
        "fallback", "escalation_trigger",
    })
    require_ref(document["execution_graph_ref"], "execution_graph_ref", {"execution_graph"})
    require_string(document["work_package_id"], "work_package_id")
    for key in ("role", "selected_candidate", "independence", "privacy", "fallback", "escalation_trigger"):
        require_string(document[key], key)
    require_enum(document["risk"], "risk", {"standard", "elevated", "critical"})
    require_evidence(
        document["allocation_profile_ref"],
        "allocation_profile_ref",
        "model_allocation_profile",
    )
    require_enum(document["requested_slot"], "requested_slot", {
        "supervisor", "implementer", "package_reviewer", "major_reviewer"
    })
    require_enum(document["reasoning_effort"], "reasoning_effort", {
        "none", "low", "medium", "high", "xhigh", "max"
    })
    require_enum(document["reasoning_mode"], "reasoning_mode", {"standard", "pro"})
    require_enum(document["latency_preference"], "latency_preference", {
        "fast", "balanced", "quality"
    })
    require_enum(document["execution_surface"], "execution_surface", {
        "native", "chatgpt_browser"
    })
    require_enum(document["context_policy"], "context_policy", {"retained", "fresh"})
    require_enum(document["on_unavailable"], "on_unavailable", {"dynamic", "block"})
    if document["execution_surface"] == "chatgpt_browser":
        if document["requested_slot"] != "major_reviewer":
            fail("execution_surface", "chatgpt_browser is allowed only for major_reviewer")
        if document["context_policy"] != "fresh":
            fail("context_policy", "chatgpt_browser review must use fresh context")
        if document["reasoning_mode"] != "pro":
            fail("reasoning_mode", "chatgpt_browser review must use Pro reasoning mode")
    require_evidence(document["candidate_snapshot_ref"], "candidate_snapshot_ref", "candidate_snapshot")
    require_string_list(document["required_capabilities"], "required_capabilities", non_empty=True)
    rejected = require_list(document["rejected_candidates"], "rejected_candidates")
    for index, item in enumerate(rejected):
        path = f"rejected_candidates[{index}]"
        row = require_object(item, path)
        require_keys(row, path, {"candidate", "reason"})
        require_string(row["candidate"], f"{path}.candidate")
        require_string(row["reason"], f"{path}.reason")
    rejected_names = [item["candidate"] for item in rejected]
    if len(rejected_names) != len(set(rejected_names)):
        fail("rejected_candidates", "must not contain duplicates")
    if document["selected_candidate"] in rejected_names:
        fail("selected_candidate", "cannot also be rejected")


def validate_writer(document: dict[str, Any]) -> None:
    require_keys(document, "$", COMMON | {
        "execution_graph_ref", "routing_decision_ref", "mode", "objective", "satisfied_predecessors",
        "lane", "task", "assurance"
    }, {"repair", "supersedes_writer_packet_ref"})
    require_ref(document["execution_graph_ref"], "execution_graph_ref", {"execution_graph"})
    require_ref(document["routing_decision_ref"], "routing_decision_ref", {"routing_decision"})
    mode = require_enum(document["mode"], "mode", {"build", "repair"})
    objective = require_object(document["objective"], "objective")
    require_keys(objective, "objective", {
        "plan_path", "plan_digest", "work_package_id", "live_slice_id", "success_rule"
    })
    require_safe_path(objective["plan_path"], "objective.plan_path")
    require_digest(objective["plan_digest"], "objective.plan_digest")
    require_string(objective["work_package_id"], "objective.work_package_id")
    require_string(objective["live_slice_id"], "objective.live_slice_id")
    require_string(objective["success_rule"], "objective.success_rule")
    predecessors = require_list(document["satisfied_predecessors"], "satisfied_predecessors")
    predecessor_ids: set[str] = set()
    for index, raw in enumerate(predecessors):
        path = f"satisfied_predecessors[{index}]"
        row = require_object(raw, path)
        require_keys(row, path, {"work_package_id", "proof_graph_ref"})
        predecessor_id = require_string(row["work_package_id"], f"{path}.work_package_id")
        if predecessor_id in predecessor_ids:
            fail(path, f"duplicate predecessor {predecessor_id}")
        predecessor_ids.add(predecessor_id)
        require_evidence(row["proof_graph_ref"], f"{path}.proof_graph_ref", "canonical_product_proof")
    lane = require_object(document["lane"], "lane")
    require_keys(lane, "lane", {
        "authority", "worktree", "branch", "base_sha", "owned_paths", "forbidden_paths"
    })
    for key in ("authority", "worktree", "branch"):
        require_string(lane[key], f"lane.{key}")
    require_git_id(lane["base_sha"], "lane.base_sha")
    owned = [require_safe_path(item, f"lane.owned_paths[{index}]") for index, item in enumerate(require_list(lane["owned_paths"], "lane.owned_paths", non_empty=True))]
    forbidden = [require_safe_path(item, f"lane.forbidden_paths[{index}]") for index, item in enumerate(require_list(lane["forbidden_paths"], "lane.forbidden_paths"))]
    for left in owned:
        for right in forbidden:
            if path_prefixes_overlap(left, right):
                fail("lane", f"owned and forbidden authority prefixes overlap: {left}, {right}")

    task = require_object(document["task"], "task")
    require_keys(task, "task", {
        "read", "reproduce_or_establish", "implement", "delete_or_cut_over",
        "diagnostics", "return_evidence", "stop_conditions"
    })
    require_string_list(task["read"], "task.read", non_empty=True)
    for key in ("reproduce_or_establish", "implement", "delete_or_cut_over"):
        require_string(task[key], f"task.{key}")
    for key in ("diagnostics", "return_evidence", "stop_conditions"):
        require_string_list(task[key], f"task.{key}", non_empty=True)

    assurance = require_object(document["assurance"], "assurance")
    require_keys(assurance, "assurance", {"decision_note", "reconstruction_profiles"})
    note = require_object(assurance["decision_note"], "assurance.decision_note")
    require_keys(note, "assurance.decision_note", {"required"}, {
        "proposed_path", "implemented_path", "decision_key",
        "owner_module", "journey_spec_id"
    })
    required = require_bool(note["required"], "assurance.decision_note.required")
    note_fields = {"proposed_path", "implemented_path", "decision_key", "owner_module", "journey_spec_id"}
    present = note_fields & note.keys()
    if required and present != note_fields:
        fail("assurance.decision_note", "all identity fields are required")
    if not required and present:
        fail("assurance.decision_note", "identity fields are forbidden when required=false")
    for key in present:
        if key in {"proposed_path", "implemented_path"}:
            require_safe_path(note[key], f"assurance.decision_note.{key}")
        else:
            require_string(note[key], f"assurance.decision_note.{key}")

    profiles = require_list(assurance["reconstruction_profiles"], "assurance.reconstruction_profiles")
    coverage = {"model_complete", "native_complete", "native_containment_only", "ual_effect", "native_command"}
    path_ids: set[str] = set()
    for index, item in enumerate(profiles):
        path = f"assurance.reconstruction_profiles[{index}]"
        profile = require_object(item, path)
        require_keys(profile, path, {"path_id", "coverage", "owner", "required_evidence"})
        path_id = require_string(profile["path_id"], f"{path}.path_id")
        if path_id in path_ids:
            fail(path, f"duplicate path_id: {path_id}")
        path_ids.add(path_id)
        require_enum(profile["coverage"], f"{path}.coverage", coverage)
        require_string(profile["owner"], f"{path}.owner")
        require_string_list(profile["required_evidence"], f"{path}.required_evidence", non_empty=True)

    if mode == "build" and "repair" in document:
        fail("repair", "is forbidden in build mode")
    if mode == "build" and "supersedes_writer_packet_ref" in document:
        fail("supersedes_writer_packet_ref", "is forbidden in build mode")
    if mode == "repair":
        require_ref(document.get("supersedes_writer_packet_ref"), "supersedes_writer_packet_ref", {"writer_packet"})
        repair = require_object(document.get("repair"), "repair")
        require_keys(repair, "repair", {
            "failure_artifact_ref", "failure_ref", "failure_class", "expected_outcome"
        }, {"investigation_ref"})
        require_ref(
            repair["failure_artifact_ref"], "repair.failure_artifact_ref",
            {"package_verdict", "live_evidence", "live_verdict", "merge_result"},
        )
        require_evidence(repair["failure_ref"], "repair.failure_ref", "review_finding")
        failure_class = require_enum(repair["failure_class"], "repair.failure_class", {"localized", "ambiguous", "high_risk", "effect_unknown", "repeated"})
        require_string(repair["expected_outcome"], "repair.expected_outcome")
        if failure_class != "localized" and "investigation_ref" not in repair:
            fail("repair.investigation_ref", f"is required for {failure_class}")
        if "investigation_ref" in repair:
            require_evidence(repair["investigation_ref"], "repair.investigation_ref", "diagnostic")


def validate_owner_patch(document: dict[str, Any]) -> None:
    require_keys(document, "$", COMMON | {
        "writer_packet_ref", "base_sha", "patch_digest", "changed_paths", "deleted_paths",
        "diagnostic_refs", "decision_note_refs",
        "reconstruction_evidence_refs", "residual_risks"
    })
    require_ref(document["writer_packet_ref"], "writer_packet_ref", {"writer_packet"})
    require_git_id(document["base_sha"], "base_sha")
    require_digest(document["patch_digest"], "patch_digest")
    changed = [require_safe_path(item, f"changed_paths[{index}]") for index, item in enumerate(require_list(document["changed_paths"], "changed_paths"))]
    deleted = [require_safe_path(item, f"deleted_paths[{index}]") for index, item in enumerate(require_list(document["deleted_paths"], "deleted_paths"))]
    if not changed and not deleted:
        fail("$", "owner patch must change or delete at least one path")
    require_evidence_list(document["diagnostic_refs"], "diagnostic_refs", expected_role="diagnostic")
    require_evidence_list(document["decision_note_refs"], "decision_note_refs", expected_role="decision_note")
    require_reconstruction_evidence(document["reconstruction_evidence_refs"], "reconstruction_evidence_refs")
    require_string_list(document["residual_risks"], "residual_risks")


def validate_package_verdict(document: dict[str, Any]) -> None:
    require_keys(document, "$", COMMON | {
        "owner_patch_ref", "qa_ref", "audit_ref", "clean_code_ref", "anti_slop_ref",
        "anti_slop_status", "verdict", "finding_refs", "residual_risks",
        "blocked_external_dependencies"
    }, {"anti_slop_non_applicability_reason"})
    require_ref(document["owner_patch_ref"], "owner_patch_ref", {"owner_patch"})
    require_evidence(document["qa_ref"], "qa_ref", "qa_report")
    require_evidence(document["audit_ref"], "audit_ref", "audit_report")
    require_evidence(document["clean_code_ref"], "clean_code_ref", "clean_code_report")
    require_evidence(document["anti_slop_ref"], "anti_slop_ref", "anti_slop_report")
    anti_slop_status = require_enum(
        document["anti_slop_status"], "anti_slop_status", {"configured", "not_applicable"}
    )
    reason = document.get("anti_slop_non_applicability_reason")
    if anti_slop_status == "not_applicable":
        require_string(reason, "anti_slop_non_applicability_reason")
    elif reason is not None:
        fail("anti_slop_non_applicability_reason", "is allowed only when anti_slop_status is not_applicable")
    verdict = require_enum(document["verdict"], "verdict", {"accept", "revise", "reject", "escalate", "block"})
    require_evidence_list(document["finding_refs"], "finding_refs", expected_role="review_finding")
    require_string_list(document["residual_risks"], "residual_risks")
    blocked = require_evidence_list(document["blocked_external_dependencies"], "blocked_external_dependencies", expected_role="external_blocker")
    if verdict == "block" and not blocked:
        fail("blocked_external_dependencies", "block requires immutable external blocker evidence")
    if verdict != "block" and blocked:
        fail("blocked_external_dependencies", "is allowed only for block")


def validate_package_candidate(document: dict[str, Any]) -> None:
    require_keys(document, "$", COMMON | {
        "owner_patch_ref", "package_verdict_ref", "authority", "base_sha",
        "checkpoint_commit", "tree_id", "patch_digest", "changed_paths", "deleted_paths"
    })
    require_ref(document["owner_patch_ref"], "owner_patch_ref", {"owner_patch"})
    require_ref(document["package_verdict_ref"], "package_verdict_ref", {"package_verdict"})
    require_string(document["authority"], "authority")
    require_git_id(document["base_sha"], "base_sha")
    require_git_id(document["checkpoint_commit"], "checkpoint_commit")
    require_git_id(document["tree_id"], "tree_id")
    require_digest(document["patch_digest"], "patch_digest")
    changed = require_list(document["changed_paths"], "changed_paths")
    deleted = require_list(document["deleted_paths"], "deleted_paths")
    for index, item in enumerate(changed):
        require_safe_path(item, f"changed_paths[{index}]")
    for index, item in enumerate(deleted):
        require_safe_path(item, f"deleted_paths[{index}]")
    if not changed and not deleted:
        fail("$", "package candidate must change or delete at least one path")


def validate_manifest_group(value: Any, path: str, *, evidence: bool = False) -> None:
    group = require_object(value, path)
    require_keys(group, path, {"entries", "aggregate_digest"})
    entries = require_list(group["entries"], f"{path}.entries", non_empty=True)
    if evidence:
        checked = [require_evidence(item, f"{path}.entries[{index}]") for index, item in enumerate(entries)]
        keys = [item["locator"] for item in checked]
    else:
        checked = []
        keys = []
        for index, item in enumerate(entries):
            item_path = f"{path}.entries[{index}]"
            entry = require_object(item, item_path)
            require_keys(entry, item_path, {"path", "sha256"})
            require_safe_path(entry["path"], f"{item_path}.path")
            require_digest(entry["sha256"], f"{item_path}.sha256")
            checked.append(entry)
            keys.append(entry["path"])
    if keys != sorted(keys) or len(keys) != len(set(keys)):
        fail(f"{path}.entries", "must be unique and sorted")
    digest = require_digest(group["aggregate_digest"], f"{path}.aggregate_digest")
    if digest != aggregate_digest(checked):
        fail(f"{path}.aggregate_digest", "does not match canonical entries")


def validate_candidate_manifest(document: dict[str, Any]) -> None:
    require_keys(document, "$", COMMON | {
        "target_base_commit", "integration_commit", "package_candidate_refs",
        "application_steps", "inventory_ref", "runtime_identity_spec_ref",
        "path_deltas", "executable", "acceptance_spec", "evidence", "public_entrypoints"
    })
    require_git_id(document["target_base_commit"], "target_base_commit")
    require_git_id(document["integration_commit"], "integration_commit")
    require_ref_list(document["package_candidate_refs"], "package_candidate_refs", {"package_candidate"}, non_empty=True)
    steps = require_list(document["application_steps"], "application_steps", non_empty=True)
    for index, item in enumerate(steps):
        path = f"application_steps[{index}]"
        step = require_object(item, path)
        require_keys(step, path, {"package_candidate_ref", "parent_commit", "result_commit", "result_tree_id"})
        require_ref(step["package_candidate_ref"], f"{path}.package_candidate_ref", {"package_candidate"})
        require_git_id(step["parent_commit"], f"{path}.parent_commit")
        require_git_id(step["result_commit"], f"{path}.result_commit")
        require_git_id(step["result_tree_id"], f"{path}.result_tree_id")
    require_evidence(document["inventory_ref"], "inventory_ref", "inventory")
    require_evidence(document["runtime_identity_spec_ref"], "runtime_identity_spec_ref", "runtime_identity_spec")
    deltas = require_list(document["path_deltas"], "path_deltas", non_empty=True)
    delta_paths: list[str] = []
    for index, item in enumerate(deltas):
        path = f"path_deltas[{index}]"
        row = require_object(item, path)
        require_keys(row, path, {"path", "disposition"})
        delta_paths.append(require_safe_path(row["path"], f"{path}.path"))
        require_enum(
            row["disposition"], f"{path}.disposition",
            {"executable", "acceptance_spec", "evidence", "deleted"},
        )
    if delta_paths != sorted(delta_paths) or len(delta_paths) != len(set(delta_paths)):
        fail("path_deltas", "paths must be sorted and unique")
    validate_manifest_group(document["executable"], "executable")
    validate_manifest_group(document["acceptance_spec"], "acceptance_spec")
    validate_manifest_group(document["evidence"], "evidence", evidence=True)
    require_entrypoints(document["public_entrypoints"], "public_entrypoints")


def validate_integration_bundle(document: dict[str, Any]) -> None:
    require_keys(document, "$", COMMON | {
        "candidate_manifest_ref", "package_candidate_refs", "target_branch", "target_base_commit",
        "integration_commit", "executable_digest", "acceptance_spec_digest",
        "evidence_bundle_digest", "public_entrypoints", "expected_runtime_identity",
        "runtime_identity_spec_ref", "preflight_refs", "anti_slop"
    })
    require_ref(document["candidate_manifest_ref"], "candidate_manifest_ref", {"candidate_manifest"})
    require_ref_list(document["package_candidate_refs"], "package_candidate_refs", {"package_candidate"}, non_empty=True)
    require_string(document["target_branch"], "target_branch")
    require_git_id(document["target_base_commit"], "target_base_commit")
    require_git_id(document["integration_commit"], "integration_commit")
    for key in ("executable_digest", "acceptance_spec_digest", "evidence_bundle_digest"):
        require_digest(document[key], key)
    require_entrypoints(document["public_entrypoints"], "public_entrypoints")
    require_runtime_identity(document["expected_runtime_identity"], "expected_runtime_identity")
    require_evidence(document["runtime_identity_spec_ref"], "runtime_identity_spec_ref", "runtime_identity_spec")
    require_evidence_list(document["preflight_refs"], "preflight_refs", non_empty=True, expected_role="preflight")
    require_enum(document["anti_slop"], "anti_slop", {"configured", "not_applicable"})


def validate_runtime_binding(document: dict[str, Any]) -> None:
    require_keys(document, "$", COMMON | {
        "integration_bundle_ref", "executable_digest", "repo_path", "commit",
        "launch_config_digest", "process_identity", "public_entrypoints",
        "expected_runtime_identity", "identity_probe", "binding_evidence_ref", "bound_at"
    })
    require_ref(document["integration_bundle_ref"], "integration_bundle_ref", {"integration_bundle"})
    require_digest(document["executable_digest"], "executable_digest")
    require_string(document["repo_path"], "repo_path")
    require_git_id(document["commit"], "commit")
    require_digest(document["launch_config_digest"], "launch_config_digest")
    require_process_identity(document["process_identity"], "process_identity")
    require_entrypoints(document["public_entrypoints"], "public_entrypoints")
    require_runtime_identity(document["expected_runtime_identity"], "expected_runtime_identity")
    probe = require_object(document["identity_probe"], "identity_probe")
    require_keys(probe, "identity_probe", {"kind", "value"})
    require_enum(probe["kind"], "identity_probe.kind", {"http_json", "https_json"})
    probe_value = require_string(probe["value"], "identity_probe.value")
    parsed = urlparse(probe_value)
    if parsed.scheme != probe["kind"].removesuffix("_json") or not parsed.netloc:
        fail("identity_probe.value", "must be a valid URL matching the probe kind")
    require_evidence(document["binding_evidence_ref"], "binding_evidence_ref", "runtime_binding")
    require_timestamp(document["bound_at"], "bound_at")


def validate_live_evidence(document: dict[str, Any]) -> None:
    require_keys(document, "$", COMMON | {
        "integration_bundle_ref", "runtime_binding_ref", "executable_digest",
        "acceptance_spec_digest", "result", "equivalence_result", "negative_journey_refs",
        "observation_refs", "blocked_external_dependencies"
    }, {"live_journey_proof_ref", "computer_use_proof_ref", "ual_proof_ref"})
    require_ref(document["integration_bundle_ref"], "integration_bundle_ref", {"integration_bundle"})
    require_ref(document["runtime_binding_ref"], "runtime_binding_ref", {"runtime_binding"})
    require_digest(document["executable_digest"], "executable_digest")
    require_digest(document["acceptance_spec_digest"], "acceptance_spec_digest")
    result = require_enum(document["result"], "result", {"pass", "fail", "blocked"})
    equivalence = require_enum(document["equivalence_result"], "equivalence_result", {"pass", "fail", "not_completed"})
    proof_fields = {"live_journey_proof_ref", "computer_use_proof_ref", "ual_proof_ref"}
    proof_roles = {"live_journey_proof_ref": "live_journey", "computer_use_proof_ref": "computer_use", "ual_proof_ref": "ual"}
    for key in proof_fields & document.keys():
        require_evidence(document[key], key, proof_roles[key])
    require_evidence_list(document["negative_journey_refs"], "negative_journey_refs", expected_role="negative_journey")
    require_evidence_list(document["observation_refs"], "observation_refs", non_empty=True, expected_role="observation")
    blocked = require_evidence_list(document["blocked_external_dependencies"], "blocked_external_dependencies", expected_role="external_blocker")
    if result == "pass":
        if proof_fields - document.keys() or equivalence != "pass" or blocked:
            fail("$", "pass requires all proof refs, passing equivalence and no blocker")
    if result == "blocked" and not blocked:
        fail("blocked_external_dependencies", "blocked live evidence requires exact blocker evidence")
    if result != "blocked" and blocked:
        fail("blocked_external_dependencies", "is allowed only when result=blocked")


def validate_live_verdict(document: dict[str, Any]) -> None:
    require_keys(document, "$", COMMON | {
        "live_evidence_ref", "verdict", "finding_refs", "residual_risks",
        "blocked_external_dependencies"
    })
    require_ref(document["live_evidence_ref"], "live_evidence_ref", {"live_evidence"})
    verdict = require_enum(document["verdict"], "verdict", {"accept", "revise", "reject", "escalate", "block"})
    require_evidence_list(document["finding_refs"], "finding_refs", expected_role="review_finding")
    require_string_list(document["residual_risks"], "residual_risks")
    blocked = require_evidence_list(document["blocked_external_dependencies"], "blocked_external_dependencies", expected_role="external_blocker")
    if verdict == "block" and not blocked:
        fail("blocked_external_dependencies", "block requires immutable external blocker evidence")
    if verdict != "block" and blocked:
        fail("blocked_external_dependencies", "is allowed only for block")


def validate_merge_result(document: dict[str, Any]) -> None:
    require_keys(document, "$", COMMON | {
        "integration_bundle_ref", "live_verdict_ref", "status", "accepted_integration_commit",
        "blocker_refs"
    }, {"target_commit", "merged_tree_id", "merged_smoke_ref"})
    require_ref(document["integration_bundle_ref"], "integration_bundle_ref", {"integration_bundle"})
    require_ref(document["live_verdict_ref"], "live_verdict_ref", {"live_verdict"})
    status = require_enum(document["status"], "status", {
        "not_requested", "authorized_not_merged", "merged_validated", "merge_written_validation_blocked"
    })
    require_git_id(document["accepted_integration_commit"], "accepted_integration_commit")
    blockers = require_evidence_list(document["blocker_refs"], "blocker_refs", expected_role="merge_blocker")
    merged_fields = {"target_commit", "merged_tree_id", "merged_smoke_ref"}
    if status in {"merged_validated", "merge_written_validation_blocked"}:
        if merged_fields - document.keys():
            fail("$", f"{status} requires target commit, tree and smoke evidence")
        require_git_id(document["target_commit"], "target_commit")
        require_git_id(document["merged_tree_id"], "merged_tree_id")
        require_evidence(document["merged_smoke_ref"], "merged_smoke_ref", "merged_smoke")
    elif merged_fields & document.keys():
        fail("$", "merged fields are forbidden before a merge is written")
    if status == "merge_written_validation_blocked" and not blockers:
        fail("blocker_refs", "failed post-merge validation requires blocker evidence")
    if status != "merge_written_validation_blocked" and blockers:
        fail("blocker_refs", "is allowed only for merge_written_validation_blocked")


def validate_delivery_outcome(document: dict[str, Any]) -> None:
    require_keys(document, "$", COMMON | {
        "objective", "plan_digest", "result", "reached_stage", "latest_artifact_refs",
        "canonical_product_proof_refs", "cleanup_refs", "remaining_risks",
        "blocker_evidence_refs"
    }, {"integration_bundle_ref", "runtime_binding_ref", "live_verdict_ref", "merge_result_ref"})
    require_string(document["objective"], "objective")
    require_digest(document["plan_digest"], "plan_digest")
    result = require_enum(document["result"], "result", {"ready_for_authorized_merge", "completed", "blocked"})
    require_enum(document["reached_stage"], "reached_stage", {"admission", "routing", "implementation", "package", "integration", "runtime", "live", "merge"})
    require_ref_list(document["latest_artifact_refs"], "latest_artifact_refs")
    optional = {
        "integration_bundle_ref": {"integration_bundle"},
        "runtime_binding_ref": {"runtime_binding"},
        "live_verdict_ref": {"live_verdict"},
        "merge_result_ref": {"merge_result"},
    }
    for key, expected in optional.items():
        if key in document:
            require_ref(document[key], key, expected)
    require_evidence_list(document["canonical_product_proof_refs"], "canonical_product_proof_refs", expected_role="canonical_product_proof")
    require_evidence_list(document["cleanup_refs"], "cleanup_refs", expected_role="cleanup")
    require_string_list(document["remaining_risks"], "remaining_risks")
    blockers = require_evidence_list(document["blocker_evidence_refs"], "blocker_evidence_refs", expected_role="external_blocker")
    full = set(optional)
    if result in {"ready_for_authorized_merge", "completed"} and full - document.keys():
        fail("$", f"{result} requires bundle, runtime, live verdict and merge result refs")
    if result == "blocked" and not blockers:
        fail("blocker_evidence_refs", "blocked outcome requires immutable evidence")
    if result != "blocked" and blockers:
        fail("blocker_evidence_refs", "is allowed only for blocked outcome")


VALIDATORS = {
    "execution_graph": validate_execution_graph,
    "routing_decision": validate_routing,
    "writer_packet": validate_writer,
    "owner_patch": validate_owner_patch,
    "package_verdict": validate_package_verdict,
    "package_candidate": validate_package_candidate,
    "candidate_manifest": validate_candidate_manifest,
    "integration_bundle": validate_integration_bundle,
    "runtime_binding": validate_runtime_binding,
    "live_evidence": validate_live_evidence,
    "live_verdict": validate_live_verdict,
    "merge_result": validate_merge_result,
    "delivery_outcome": validate_delivery_outcome,
}


def validate(document: Any) -> None:
    record = require_object(document, "$")
    kind = validate_common(record)
    VALIDATORS[kind](record)


def artifact_refs(document: dict[str, Any]) -> Iterable[dict[str, Any]]:
    def walk(value: Any, key: str = "") -> Iterable[dict[str, Any]]:
        if key.endswith("_ref") and isinstance(value, dict) and set(value) == {"artifact_id", "kind", "content_digest"}:
            yield value
            return
        if key.endswith("_refs") and isinstance(value, list):
            for item in value:
                if isinstance(item, dict) and set(item) == {"artifact_id", "kind", "content_digest"}:
                    yield item
            return
        if isinstance(value, dict):
            for child_key, child in value.items():
                yield from walk(child, child_key)

    yield from walk(document)
