"""Resolved lineage, repository, runtime, and terminal-state validation."""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Iterable
from urllib.parse import urlparse

from delivery_schema import (
    ContractError,
    artifact_refs,
    canonical_bytes,
    fail,
    path_prefixes_overlap,
    require_digest,
    require_git_id,
    require_list,
    require_safe_path,
    require_timestamp,
    validate,
)
from plan_graph import compile_plan, parse_plan_nodes, nodes_digest


MAX_GRAPH_ATTACHMENT_BYTES = 8 * 1024 * 1024
MAX_PLAN_BYTES = 2 * 1024 * 1024
MAX_ARTIFACTS = 1024
MAX_PLAN_NODES = 1024
MAX_PREDECESSOR_DEPTH = 32
MAX_HISTORICAL_GRAPHS = 64
MAX_HISTORICAL_BYTES = 64 * 1024 * 1024


def resolve_ref(
    ref: dict[str, Any], index: dict[str, dict[str, Any]], consumer: dict[str, Any]
) -> dict[str, Any]:
    target = index.get(ref["artifact_id"])
    if target is None:
        fail(consumer["artifact_id"], f"dangling ref {ref['artifact_id']}")
    if target["kind"] != ref["kind"] or target["content_digest"] != ref["content_digest"]:
        fail(consumer["artifact_id"], f"identity mismatch for {ref['artifact_id']}")
    if target["run_id"] != consumer["run_id"]:
        fail(consumer["artifact_id"], f"cross-run ref {ref['artifact_id']}")
    if require_timestamp(target["created_at"], target["artifact_id"]) > require_timestamp(
        consumer["created_at"], consumer["artifact_id"]
    ):
        fail(consumer["artifact_id"], f"predecessor {ref['artifact_id']} is newer")
    return target


def refs_equal(left: list[dict[str, Any]], right: list[dict[str, Any]]) -> bool:
    key = lambda item: (item["artifact_id"], item["content_digest"])
    return {key(item) for item in left} == {key(item) for item in right}


def iter_evidence(value: Any) -> Iterable[dict[str, str]]:
    if isinstance(value, dict):
        if set(value) == {"role", "locator", "sha256"}:
            yield value
            return
        for child in value.values():
            yield from iter_evidence(child)
    elif isinstance(value, list):
        for child in value:
            yield from iter_evidence(child)


def verify_evidence(
    repo_root: Path, documents: Iterable[dict[str, Any]]
) -> dict[tuple[str, str, str], dict[str, Any]]:
    seen: dict[str, str] = {}
    envelopes: dict[tuple[str, str, str], dict[str, Any]] = {}
    root = repo_root.resolve()
    for document in documents:
        for evidence in iter_evidence(document):
            identity = evidence["sha256"]
            prior_role = seen.get(identity)
            if prior_role is not None and prior_role != evidence["role"]:
                fail(evidence["locator"], "the same bytes cannot satisfy different evidence roles")
            seen[identity] = evidence["role"]
            path = (root / evidence["locator"]).resolve()
            try:
                path.relative_to(root)
            except ValueError as exc:
                raise ContractError(f"{evidence['locator']}: evidence escapes repository") from exc
            if not path.is_file():
                fail(evidence["locator"], "evidence bytes are missing")
            if hashlib.sha256(path.read_bytes()).hexdigest() != evidence["sha256"]:
                fail(evidence["locator"], "evidence bytes do not match digest")
            try:
                envelope = json.loads(path.read_text(encoding="utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                raise ContractError(f"{evidence['locator']}: evidence must be a typed JSON envelope") from exc
            expected = {
                "schema_version", "role", "producer", "subject", "result", "observed_at",
                "attachments",
            }
            if not isinstance(envelope, dict) or set(envelope) != expected:
                fail(evidence["locator"], "evidence envelope has wrong fields")
            if envelope["schema_version"] != "autonomous-evidence.v1" or envelope["role"] != evidence["role"]:
                fail(evidence["locator"], "evidence envelope role/schema differs from its reference")
            for field in ("producer", "subject", "result"):
                if not isinstance(envelope[field], str) or not envelope[field].strip():
                    fail(evidence["locator"], f"evidence {field} must be non-empty")
            require_timestamp(envelope["observed_at"], f"{evidence['locator']}.observed_at")
            if not isinstance(envelope["attachments"], list):
                fail(evidence["locator"], "evidence attachments must be a list")
            if envelope["role"] == "decision_note" and len(envelope["attachments"]) != 1:
                fail(evidence["locator"], "Decision Note evidence requires exactly one attachment")
            for position, attachment in enumerate(envelope["attachments"]):
                label = f"{evidence['locator']}.attachments[{position}]"
                if not isinstance(attachment, dict) or set(attachment) != {"locator", "sha256"}:
                    fail(label, "attachment must contain exactly locator and sha256")
                locator = require_safe_path(attachment["locator"], f"{label}.locator")
                digest = require_digest(attachment["sha256"], f"{label}.sha256")
                attachment_path = (root / locator).resolve()
                try:
                    attachment_path.relative_to(root)
                except ValueError as exc:
                    raise ContractError(f"{label}: attachment escapes repository") from exc
                if not attachment_path.is_file():
                    fail(label, "attachment bytes are missing")
                if hashlib.sha256(attachment_path.read_bytes()).hexdigest() != digest:
                    fail(label, "attachment bytes do not match digest")
            envelopes[evidence_identity(evidence)] = envelope
    return envelopes


def git(repo_root: Path, *args: str, binary: bool = False) -> bytes | str:
    result = subprocess.run(
        ["git", "-C", str(repo_root), *args], check=False,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=not binary,
    )
    if result.returncode:
        detail = result.stderr.decode(errors="replace") if binary else result.stderr
        raise ContractError(f"git {' '.join(args)} failed: {detail.strip()}")
    return result.stdout


def verify_git_group(repo_root: Path, commit: str, group: dict[str, Any], label: str) -> None:
    for entry in group["entries"]:
        try:
            data = git(repo_root, "show", f"{commit}:{entry['path']}", binary=True)
        except ContractError as exc:
            raise ContractError(f"{label}: {exc}") from exc
        if hashlib.sha256(data).hexdigest() != entry["sha256"]:
            fail(label, f"Git bytes do not match {entry['path']}")


def verify_package_git(repo_root: Path, document: dict[str, Any]) -> None:
    commit = document["checkpoint_commit"]
    if str(git(repo_root, "rev-parse", f"{commit}^{{tree}}")).strip() != document["tree_id"]:
        fail(document["artifact_id"], "checkpoint tree does not match Git")
    diff = git(repo_root, "diff", "--binary", "--full-index", document["base_sha"], commit, binary=True)
    if hashlib.sha256(diff).hexdigest() != document["patch_digest"]:
        fail(document["artifact_id"], "checkpoint patch digest does not match Git")
    changed: set[str] = set()
    deleted: set[str] = set()
    for line in str(git(repo_root, "diff", "--name-status", "--no-renames", document["base_sha"], commit)).splitlines():
        status, path = line.split("\t", 1)
        (deleted if status == "D" else changed).add(path)
    if changed != set(document["changed_paths"]) or deleted != set(document["deleted_paths"]):
        fail(document["artifact_id"], "changed/deleted paths do not match Git")


def verify_application_steps(
    repo_root: Path, manifest: dict[str, Any], index: dict[str, dict[str, Any]]
) -> None:
    expected_parent = manifest["target_base_commit"]
    expected_refs = manifest["package_candidate_refs"]
    actual_refs = [step["package_candidate_ref"] for step in manifest["application_steps"]]
    if actual_refs != expected_refs:
        fail(manifest["artifact_id"], "application order must equal the candidate package order")
    for step in manifest["application_steps"]:
        package = resolve_ref(step["package_candidate_ref"], index, manifest)
        if step["parent_commit"] != expected_parent:
            fail(manifest["artifact_id"], "application steps do not form one commit chain")
        tree = str(git(repo_root, "rev-parse", f"{step['result_commit']}^{{tree}}")).strip()
        if tree != step["result_tree_id"]:
            fail(manifest["artifact_id"], "application result tree does not match Git")
        diff = git(repo_root, "diff", "--binary", "--full-index", step["parent_commit"], step["result_commit"], binary=True)
        if hashlib.sha256(diff).hexdigest() != package["patch_digest"]:
            fail(manifest["artifact_id"], f"package was not applied exactly: {package['artifact_id']}")
        expected_parent = step["result_commit"]
    if expected_parent != manifest["integration_commit"]:
        fail(manifest["artifact_id"], "integration commit is not the final application result")


def evidence_identity(ref: dict[str, str]) -> tuple[str, str, str]:
    return ref["role"], ref["locator"], ref["sha256"]


def verify_package_hygiene(
    verdict: dict[str, Any], envelopes: dict[tuple[str, str, str], dict[str, Any]]
) -> None:
    clean_code = envelopes[evidence_identity(verdict["clean_code_ref"])]
    if clean_code["result"] != "pass":
        fail(verdict["artifact_id"], "accept requires a passing Clean Code report")
    anti_slop = envelopes[evidence_identity(verdict["anti_slop_ref"])]
    expected = "pass" if verdict["anti_slop_status"] == "configured" else "not_applicable"
    if anti_slop["result"] != expected:
        fail(verdict["artifact_id"], f"anti-slop report must be {expected} for its declared status")


def required_manifest_evidence(
    manifest: dict[str, Any], index: dict[str, dict[str, Any]], preflight: list[dict[str, str]]
) -> set[tuple[str, str, str]]:
    required = {
        evidence_identity(manifest["inventory_ref"]),
        evidence_identity(manifest["runtime_identity_spec_ref"]),
    }
    for ref in manifest["package_candidate_refs"]:
        candidate = resolve_ref(ref, index, manifest)
        patch = resolve_ref(candidate["owner_patch_ref"], index, candidate)
        packet = resolve_ref(patch["writer_packet_ref"], index, patch)
        required.update(evidence_identity(item) for item in patch["diagnostic_refs"])
        verdict = resolve_ref(candidate["package_verdict_ref"], index, candidate)
        required.add(evidence_identity(verdict["qa_ref"]))
        required.add(evidence_identity(verdict["audit_ref"]))
        required.add(evidence_identity(verdict["clean_code_ref"]))
        required.add(evidence_identity(verdict["anti_slop_ref"]))
        required.update(evidence_identity(item) for item in patch["decision_note_refs"])
        for path in patch["reconstruction_evidence_refs"]:
            required.update(evidence_identity(item["evidence"]) for item in path["requirements"])
    required.update(evidence_identity(item) for item in preflight)
    return required


def verify_external_blockers(repo_root: Path, documents: Iterable[dict[str, Any]]) -> None:
    for document in documents:
        for evidence in iter_evidence(document):
            if evidence["role"] != "external_blocker":
                continue
            path = repo_root / evidence["locator"]
            try:
                body = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
                raise ContractError(f"{evidence['locator']}: external blocker must be typed JSON") from exc
            try:
                result = json.loads(body["result"])
            except (TypeError, json.JSONDecodeError) as exc:
                raise ContractError(f"{evidence['locator']}: blocker result must be typed JSON") from exc
            if not isinstance(result, dict) or set(result) != {"dependency_class", "dependency", "observation"}:
                fail(evidence["locator"], "external blocker result has wrong fields")
            if result["dependency_class"] != "true_external":
                fail(evidence["locator"], "blocker must identify a true external dependency")
            if not all(isinstance(result[key], str) and result[key].strip() for key in ("dependency", "observation")):
                fail(evidence["locator"], "blocker dependency and observation must be non-empty")


def verify_decision_note_copy(
    repo_root: Path, evidence: dict[str, str], packet: dict[str, Any], status: str
) -> bool:
    note = packet["assurance"]["decision_note"]
    evidence_root = repo_root.resolve()
    envelope_path = (evidence_root / evidence["locator"]).resolve()
    try:
        envelope = json.loads(envelope_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return False
    if (
        not isinstance(envelope, dict)
        or envelope.get("schema_version") != "autonomous-evidence.v1"
        or envelope.get("role") != "decision_note"
        or not isinstance(envelope.get("attachments"), list)
        or len(envelope["attachments"]) != 1
    ):
        return False
    attachment = envelope["attachments"][0]
    if not isinstance(attachment, dict) or set(attachment) != {"locator", "sha256"}:
        return False
    try:
        attachment_locator = require_safe_path(attachment["locator"], "decision_note.attachment.locator")
        attachment_digest = require_digest(attachment["sha256"], "decision_note.attachment.sha256")
    except ContractError:
        return False
    attachment_path = (evidence_root / attachment_locator).resolve()
    try:
        attachment_path.relative_to(evidence_root)
    except ValueError:
        return False
    try:
        if hashlib.sha256(attachment_path.read_bytes()).hexdigest() != attachment_digest:
            return False
    except OSError:
        return False
    lane_root = Path(packet["lane"]["worktree"]).resolve()
    if not lane_root.is_dir() or lane_root == evidence_root:
        return False
    command = [
        sys.executable, str(repo_root / "scripts/verify-decision-notes.py"),
        "--repo-root", str(lane_root), "--evidence-note", str(attachment_path),
        "--decision-key", note["decision_key"], "--owner-module", note["owner_module"],
        "--journey-spec-id", note["journey_spec_id"], "--required-status", status,
        "--related-plan", packet["objective"]["plan_path"],
        "--work-package-ids", packet["objective"]["work_package_id"],
    ]
    result = subprocess.run(command, cwd=repo_root, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    return result.returncode == 0


def verify_runtime_probe(document: dict[str, Any]) -> None:
    probe_url = urlparse(document["identity_probe"]["value"])
    public_origins = {
        (urlparse(item["value"]).scheme, urlparse(item["value"]).netloc)
        for item in document["public_entrypoints"] if item["kind"] in {"http", "https"}
    }
    if (probe_url.scheme, probe_url.netloc) not in public_origins:
        fail(document["artifact_id"], "runtime identity probe must use a declared public origin")
    expected = {
        "schema_version": "enclavis-runtime-identity.v1",
        **document["expected_runtime_identity"],
        "executable_digest": document["executable_digest"],
        "process_identity": document["process_identity"],
    }
    request = urllib.request.Request(document["identity_probe"]["value"], headers={"Accept": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=3) as response:
            body = json.loads(response.read())
    except (OSError, urllib.error.URLError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ContractError(f"{document['artifact_id']}: runtime identity probe failed") from exc
    if body != expected:
        fail(document["artifact_id"], "runtime identity probe did not return the exact candidate identity")


def verify_predecessor_graph(
    repo_root: Path, proof: dict[str, str], envelope: dict[str, Any], work_package_id: str,
    target_base: str,
    history_stack: set[Path] | None = None, history_digests: set[str] | None = None,
    history_context: dict[str, Any] | None = None, depth: int = 0,
) -> None:
    if depth >= MAX_PREDECESSOR_DEPTH:
        fail(proof["locator"], "predecessor proof depth limit exceeded")
    if len(envelope["attachments"]) != 1:
        fail(proof["locator"], "predecessor proof requires exactly one attachment")
    attachment = envelope["attachments"][0]
    locator = require_safe_path(attachment["locator"], f"{proof['locator']}.attachments[0].locator")
    digest = require_digest(attachment["sha256"], f"{proof['locator']}.attachments[0].sha256")
    path = (repo_root / locator).resolve()
    try:
        path.relative_to(repo_root.resolve())
    except ValueError as exc:
        raise ContractError(f"{proof['locator']}: predecessor graph escapes repository") from exc
    try:
        graph_size = path.stat().st_size
    except OSError as exc:
        raise ContractError(f"{proof['locator']}: predecessor graph attachment is missing") from exc
    if graph_size > MAX_GRAPH_ATTACHMENT_BYTES:
        fail(proof["locator"], "predecessor graph attachment is oversized")
    try:
        graph_bytes = path.read_bytes()
    except OSError as exc:
        raise ContractError(f"{proof['locator']}: predecessor graph attachment is missing") from exc
    if len(graph_bytes) > MAX_GRAPH_ATTACHMENT_BYTES:
        fail(proof["locator"], "predecessor graph attachment is oversized")
    if hashlib.sha256(graph_bytes).hexdigest() != digest:
        fail(proof["locator"], "predecessor graph attachment digest does not match")
    if history_context is None:
        history_context = {"graphs": 0, "bytes": 0, "seen_digests": set(), "plan_cache": {}}
    context = history_context
    context.setdefault("graphs", 0)
    context.setdefault("bytes", 0)
    context.setdefault("seen_digests", set())
    context.setdefault("plan_cache", {})
    ancestor_paths = history_stack or set()
    ancestor_digests = history_digests or set()
    if path in ancestor_paths or digest in ancestor_digests:
        fail(proof["locator"], "predecessor proof graph cycle")
    if digest not in context["seen_digests"]:
        context["seen_digests"].add(digest)
        context["graphs"] += 1
        context["bytes"] += len(graph_bytes)
        if context["graphs"] > MAX_HISTORICAL_GRAPHS:
            fail(proof["locator"], "historical graph limit exceeded")
        if context["bytes"] > MAX_HISTORICAL_BYTES:
            fail(proof["locator"], "historical graph byte limit exceeded")
    try:
        prior = json.loads(graph_bytes)
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ContractError(f"{proof['locator']}: predecessor proof must be a delivery graph") from exc
    if not isinstance(prior, list):
        fail(proof["locator"], "predecessor proof attachment must contain a delivery graph list")
    validate_graph(
        prior, repo_root, historical=True,
        history_stack=ancestor_paths | {path}, history_digests=ancestor_digests | {digest},
        history_context=context, predecessor_depth=depth + 1,
    )
    outcomes = [item for item in prior if item.get("kind") == "delivery_outcome"]
    graphs = [item for item in prior if item.get("kind") == "execution_graph"]
    if len(outcomes) != 1 or outcomes[0]["result"] != "completed" or len(graphs) != 1:
        fail(proof["locator"], "predecessor graph must have one completed outcome")
    if work_package_id not in graphs[0]["selected_work_package_ids"]:
        fail(proof["locator"], f"predecessor graph did not deliver {work_package_id}")
    merge_ref = outcomes[0].get("merge_result_ref")
    merge = next((item for item in prior if merge_ref and item["artifact_id"] == merge_ref["artifact_id"]), None)
    if merge is None or merge["status"] != "merged_validated":
        fail(proof["locator"], "predecessor graph lacks a validated merge")
    result = subprocess.run(
        ["git", "-C", str(repo_root), "merge-base", "--is-ancestor", merge["target_commit"], target_base]
    )
    if result.returncode:
        fail(proof["locator"], "predecessor merge is not in the writer base ancestry")


def historical_plan_graph(
    repo_root: Path, document: dict[str, Any], index: dict[str, dict[str, Any]],
    cache: dict[tuple[str, str, str], bytes],
) -> tuple[str, list[dict[str, object]], str]:
    outcomes = [item for item in index.values() if item["kind"] == "delivery_outcome"]
    if len(outcomes) != 1 or outcomes[0]["result"] != "completed":
        fail(document["artifact_id"], "historical plan requires one completed outcome")
    outcome = outcomes[0]
    merge = resolve_ref(outcome["merge_result_ref"], index, outcome)
    if merge["status"] != "merged_validated":
        fail(document["artifact_id"], "historical plan requires a validated merge")
    bundle = resolve_ref(merge["integration_bundle_ref"], index, merge)
    manifest = resolve_ref(bundle["candidate_manifest_ref"], index, bundle)
    anchor = require_git_id(manifest["target_base_commit"], f"{manifest['artifact_id']}.target_base_commit")
    try:
        anchor_oid = str(git(repo_root, "rev-parse", "--verify", f"{anchor}^{{object}}")).strip()
    except ContractError as exc:
        raise ContractError(f"{document['artifact_id']}: historical plan anchor is not addressable") from exc
    if len(anchor_oid) != 40:
        fail(document["artifact_id"], "historical plan anchor did not resolve to one commit")
    try:
        anchor_type = str(git(repo_root, "cat-file", "-t", anchor_oid)).strip()
    except ContractError as exc:
        raise ContractError(f"{document['artifact_id']}: historical plan anchor is not a commit") from exc
    if anchor_type != "commit":
        fail(document["artifact_id"], "historical plan anchor is not a commit")
    integration = require_git_id(
        manifest["integration_commit"], f"{manifest['artifact_id']}.integration_commit"
    )
    try:
        integration_oid = str(git(repo_root, "rev-parse", "--verify", f"{integration}^{{commit}}")).strip()
    except ContractError as exc:
        raise ContractError(f"{document['artifact_id']}: historical integration is not a commit") from exc
    ancestry = subprocess.run(
        ["git", "-C", str(repo_root), "merge-base", "--is-ancestor", anchor_oid, integration_oid],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
    if ancestry.returncode:
        fail(document["artifact_id"], "historical plan anchor is outside the accepted lineage")
    plan_path = document["plan_path"]
    try:
        tree = git(repo_root, "ls-tree", "-z", "--full-tree", anchor_oid, "--", plan_path, binary=True)
    except ContractError as exc:
        raise ContractError(f"{document['artifact_id']}: historical plan lookup failed") from exc
    entries = tree.rstrip(b"\0").split(b"\0") if tree else []
    if len(entries) != 1:
        fail(document["artifact_id"], "historical plan path must resolve to exactly one Git entry")
    fields, separator, entry_path = entries[0].partition(b"\t")
    try:
        _mode, object_type, blob_oid = fields.split()
    except ValueError as exc:
        raise ContractError(f"{document['artifact_id']}: historical plan Git entry is malformed") from exc
    if separator != b"\t" or entry_path != plan_path.encode() or object_type != b"blob":
        fail(document["artifact_id"], "historical plan path is not one Git blob")
    try:
        plan_size = int(str(git(repo_root, "cat-file", "-s", blob_oid.decode())).strip())
    except (ContractError, ValueError) as exc:
        raise ContractError(f"{document['artifact_id']}: historical plan size lookup failed") from exc
    if plan_size > MAX_PLAN_BYTES:
        fail(document["artifact_id"], "historical plan is oversized")
    cache_key = (anchor_oid, plan_path, blob_oid.decode())
    if cache_key not in cache:
        plan_bytes = git(repo_root, "cat-file", "blob", blob_oid.decode(), binary=True)
        if len(plan_bytes) > MAX_PLAN_BYTES:
            fail(document["artifact_id"], "historical plan is oversized")
        cache[cache_key] = plan_bytes
    plan_bytes = cache[cache_key]
    if hashlib.sha256(plan_bytes).hexdigest() != document["plan_digest"]:
        fail(document["artifact_id"], "historical plan digest differs from the anchored Git bytes")
    try:
        nodes = parse_plan_nodes(plan_bytes)
    except ValueError as exc:
        raise ContractError(f"{document['artifact_id']}: historical plan is malformed") from exc
    if len(nodes) > MAX_PLAN_NODES:
        fail(document["artifact_id"], "historical plan node limit exceeded")
    return document["plan_digest"], nodes, nodes_digest(nodes)


def preflight_predecessor_attachments(
    repo_root: Path, documents: Iterable[dict[str, Any]]
) -> None:
    root = repo_root.resolve()
    for document in documents:
        if document["kind"] != "writer_packet":
            continue
        for predecessor in document["satisfied_predecessors"]:
            proof = predecessor["proof_graph_ref"]
            try:
                envelope_path = (root / proof["locator"]).resolve()
                envelope_path.relative_to(root)
                envelope = json.loads(envelope_path.read_text(encoding="utf-8"))
            except (OSError, UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
                raise ContractError(f"{proof['locator']}: predecessor proof envelope is unreadable") from exc
            if not isinstance(envelope, dict):
                fail(proof["locator"], "predecessor proof envelope must be an object")
            attachments = envelope.get("attachments")
            if not isinstance(attachments, list):
                fail(proof["locator"], "predecessor proof attachments must be a list")
            for position, attachment in enumerate(attachments):
                label = f"{proof['locator']}.attachments[{position}]"
                if not isinstance(attachment, dict) or set(attachment) != {"locator", "sha256"}:
                    fail(label, "attachment must contain exactly locator and sha256")
                try:
                    locator = require_safe_path(attachment["locator"], f"{label}.locator")
                    path = (root / locator).resolve()
                    path.relative_to(root)
                except (ContractError, ValueError) as exc:
                    raise ContractError(f"{label}: attachment path is invalid") from exc
                try:
                    oversized = path.stat().st_size > MAX_GRAPH_ATTACHMENT_BYTES
                except OSError:
                    continue
                if oversized:
                    fail(label, "predecessor graph attachment is oversized")
            if len(attachments) != 1:
                fail(proof["locator"], "predecessor proof requires exactly one attachment")


def validate_execution_graph(
    document: dict[str, Any], repo_root: Path | None, *, historical: bool = False,
    index: dict[str, dict[str, Any]] | None = None,
    history_context: dict[str, Any] | None = None,
) -> None:
    nodes = document["nodes"]
    ids = {item["work_package_id"] for item in nodes}
    selected = set(document["selected_work_package_ids"])
    if not selected.issubset(ids):
        fail(document["artifact_id"], "selected work packages must exist in the plan graph")
    for node in nodes:
        if not set(node["dependencies"]).issubset(ids):
            fail(document["artifact_id"], "execution graph has an unknown dependency")
    visiting: set[str] = set()
    visited: set[str] = set()
    dependencies = {item["work_package_id"]: item["dependencies"] for item in nodes}

    def visit(node: str) -> None:
        if node in visiting:
            fail(document["artifact_id"], "execution graph contains a cycle")
        if node in visited:
            return
        visiting.add(node)
        for dependency in dependencies[node]:
            visit(dependency)
        visiting.remove(node)
        visited.add(node)

    if historical and len(nodes) > MAX_PLAN_NODES:
        fail(document["artifact_id"], "plan node limit exceeded")
    for node in dependencies:
        visit(node)
    if repo_root is not None:
        if historical:
            if index is None:
                fail(document["artifact_id"], "historical plan requires delivery lineage")
            if history_context is None:
                fail(document["artifact_id"], "historical plan requires validation context")
            plan_digest, compiled_nodes, compiled_nodes_digest = historical_plan_graph(
                repo_root, document, index, history_context.setdefault("plan_cache", {})
            )
        else:
            plan_path = (repo_root / document["plan_path"]).resolve()
            plan_digest, compiled_nodes, compiled_nodes_digest = compile_plan(plan_path)
        if document["plan_digest"] != plan_digest or document["nodes"] != compiled_nodes:
            fail(document["artifact_id"], "execution graph differs from authoritative plan bytes")
        if document["nodes_digest"] != compiled_nodes_digest:
            fail(document["artifact_id"], "nodes digest differs from authoritative plan")
    elif hashlib.sha256(canonical_bytes(nodes)).hexdigest() != document["nodes_digest"]:
        fail(document["artifact_id"], "nodes digest does not match nodes")


def validate_writer_lanes(index: dict[str, dict[str, Any]]) -> None:
    packets = [item for item in index.values() if item["kind"] == "writer_packet"]
    build_roots: dict[tuple[str, str], str] = {}
    for packet in packets:
        if packet["mode"] != "build":
            continue
        key = (packet["execution_graph_ref"]["artifact_id"], packet["objective"]["work_package_id"])
        if key in build_roots:
            fail("$graph", f"duplicate build WriterPacket for {key[1]}")
        build_roots[key] = packet["artifact_id"]
    superseded = {item["supersedes_writer_packet_ref"]["artifact_id"] for item in packets if "supersedes_writer_packet_ref" in item}
    completed: set[str] = set()
    for candidate in index.values():
        if candidate["kind"] != "package_candidate":
            continue
        patch = resolve_ref(candidate["owner_patch_ref"], index, candidate)
        completed.add(patch["writer_packet_ref"]["artifact_id"])
    active = [
        item for item in packets
        if item["artifact_id"] not in superseded and item["artifact_id"] not in completed
    ]
    packages: dict[str, dict[str, Any]] = {}
    for packet in active:
        package_id = packet["objective"]["work_package_id"]
        if package_id in packages:
            fail("$graph", f"multiple active WriterPackets for {package_id}")
        packages[package_id] = packet
    for position, left in enumerate(active):
        for right in active[position + 1:]:
            for left_path in left["lane"]["owned_paths"]:
                for right_path in right["lane"]["owned_paths"]:
                    if path_prefixes_overlap(left_path, right_path):
                        fail("$graph", f"unordered active writer authority overlaps: {left_path}, {right_path}")


STAGE = {
    "execution_graph": 0, "routing_decision": 1, "writer_packet": 2, "owner_patch": 2,
    "package_verdict": 3, "package_candidate": 3, "candidate_manifest": 4,
    "integration_bundle": 4, "runtime_binding": 5, "live_evidence": 6,
    "live_verdict": 6, "merge_result": 7,
}
STAGE_NAME = {0: "admission", 1: "routing", 2: "implementation", 3: "package", 4: "integration", 5: "runtime", 6: "live", 7: "merge"}


def validate_graph(
    documents: Any, repo_root: Path | None = None, *, historical: bool = False,
    history_stack: set[Path] | None = None,
    history_digests: set[str] | None = None,
    history_context: dict[str, Any] | None = None,
    predecessor_depth: int = 0,
) -> None:
    rows = require_list(documents, "$graph", non_empty=True)
    if historical and len(rows) > MAX_ARTIFACTS:
        fail("$graph", "artifact limit exceeded")
    if repo_root is not None and history_context is None:
        history_context = {"graphs": 0, "bytes": 0, "seen_digests": set(), "plan_cache": {}}
    index: dict[str, dict[str, Any]] = {}
    for position, raw in enumerate(rows):
        validate(raw)
        if raw["artifact_id"] in index:
            fail("$graph", f"duplicate artifact id {raw['artifact_id']}")
        index[raw["artifact_id"]] = raw
    if len({item["run_id"] for item in index.values()}) != 1:
        fail("$graph", "must contain exactly one delivery run")
    for document in index.values():
        for ref in artifact_refs(document):
            resolve_ref(ref, index, document)
    evidence_envelopes: dict[tuple[str, str, str], dict[str, Any]] | None = None
    if repo_root is not None:
        preflight_predecessor_attachments(repo_root, index.values())
        evidence_envelopes = verify_evidence(repo_root, index.values())
        verify_external_blockers(repo_root, index.values())
    validate_writer_lanes(index)

    for document in index.values():
        kind = document["kind"]
        if kind == "execution_graph":
            validate_execution_graph(
                document, repo_root, historical=historical, index=index,
                history_context=history_context,
            )
        elif kind == "routing_decision":
            graph = resolve_ref(document["execution_graph_ref"], index, document)
            if document["work_package_id"] not in graph["selected_work_package_ids"]:
                fail(document["artifact_id"], "routing targets a work package outside run scope")
        elif kind == "writer_packet":
            graph = resolve_ref(document["execution_graph_ref"], index, document)
            route = resolve_ref(document["routing_decision_ref"], index, document)
            package_id = document["objective"]["work_package_id"]
            if package_id not in graph["selected_work_package_ids"]:
                fail(document["artifact_id"], "writer targets a work package outside run scope")
            if route["execution_graph_ref"] != document["execution_graph_ref"] or route["work_package_id"] != package_id:
                fail(document["artifact_id"], "route, graph and work package identity differ")
            if document["objective"]["plan_digest"] != graph["plan_digest"] or document["objective"]["plan_path"] != graph["plan_path"]:
                fail(document["artifact_id"], "packet plan identity differs from execution graph")
            node = next(item for item in graph["nodes"] if item["work_package_id"] == package_id)
            proof_rows = {item["work_package_id"]: item["proof_graph_ref"] for item in document["satisfied_predecessors"]}
            accepted = set()
            for candidate in index.values():
                if candidate["kind"] != "package_candidate":
                    continue
                patch = resolve_ref(candidate["owner_patch_ref"], index, candidate)
                predecessor = resolve_ref(patch["writer_packet_ref"], index, patch)
                if (
                    predecessor["execution_graph_ref"] == document["execution_graph_ref"]
                    and require_timestamp(candidate["created_at"], candidate["artifact_id"])
                    <= require_timestamp(document["created_at"], document["artifact_id"])
                ):
                    accepted.add(predecessor["objective"]["work_package_id"])
            missing = set(node["dependencies"]) - accepted
            if missing != set(proof_rows):
                fail(document["artifact_id"], "predecessor proof set must exactly match unmet dependencies")
            if repo_root is not None:
                for dependency, proof in proof_rows.items():
                    envelope = evidence_envelopes.get(evidence_identity(proof)) if evidence_envelopes else None
                    if envelope is None:
                        fail(proof["locator"], "predecessor proof envelope was not validated")
                    verify_predecessor_graph(
                        repo_root, proof, envelope, dependency, document["lane"]["base_sha"],
                        history_stack, history_digests, history_context, predecessor_depth,
                    )
            if document["mode"] == "repair":
                prior = resolve_ref(document["supersedes_writer_packet_ref"], index, document)
                if prior["objective"]["work_package_id"] != package_id or prior["execution_graph_ref"] != document["execution_graph_ref"]:
                    fail(document["artifact_id"], "repair may supersede only the same graph node")
                failure = resolve_ref(document["repair"]["failure_artifact_ref"], index, document)
                if failure["kind"] == "package_verdict" and failure["verdict"] == "accept":
                    fail(document["artifact_id"], "repair cannot cite an accepted package verdict")
                if failure["kind"] == "live_evidence" and failure["result"] == "pass":
                    fail(document["artifact_id"], "repair cannot cite passing live evidence")
                if failure["kind"] == "live_verdict" and failure["verdict"] == "accept":
                    fail(document["artifact_id"], "repair cannot cite an accepted live verdict")
        elif kind == "owner_patch":
            packet = resolve_ref(document["writer_packet_ref"], index, document)
            if document["base_sha"] != packet["lane"]["base_sha"]:
                fail(document["artifact_id"], "base SHA differs from WriterPacket")
            for changed in document["changed_paths"] + document["deleted_paths"]:
                if not any(changed == owned or changed.startswith(owned + "/") for owned in packet["lane"]["owned_paths"]):
                    fail(document["artifact_id"], f"path outside authority: {changed}")
            note = packet["assurance"]["decision_note"]
            if note["required"]:
                if len(document["decision_note_refs"]) != 2:
                    fail(document["artifact_id"], "Decision Note requires proposal and implemented evidence")
                if repo_root is not None:
                    for status in ("proposed", "implemented"):
                        matches = [
                            item for item in document["decision_note_refs"]
                            if verify_decision_note_copy(repo_root, item, packet, status)
                        ]
                        if len(matches) != 1:
                            fail(document["artifact_id"], f"exactly one {status} Decision Note proof is required")
                    lane_root = Path(packet["lane"]["worktree"]).resolve()
                    if (lane_root / note["proposed_path"]).exists():
                        fail(document["artifact_id"], "proposed Decision Note source must be removed after transition")
                    if not (lane_root / note["implemented_path"]).is_file():
                        fail(document["artifact_id"], "implemented Decision Note source is missing")
            supplied = {item["path_id"]: {req["requirement_id"] for req in item["requirements"]} for item in document["reconstruction_evidence_refs"]}
            for profile in packet["assurance"]["reconstruction_profiles"]:
                if set(profile["required_evidence"]) != supplied.get(profile["path_id"], set()):
                    fail(document["artifact_id"], f"reconstruction assurance incomplete for {profile['path_id']}")
        elif kind == "package_verdict" and document["verdict"] == "accept" and evidence_envelopes is not None:
            verify_package_hygiene(document, evidence_envelopes)
        elif kind == "package_candidate":
            patch = resolve_ref(document["owner_patch_ref"], index, document)
            verdict = resolve_ref(document["package_verdict_ref"], index, document)
            if verdict["owner_patch_ref"] != document["owner_patch_ref"] or verdict["verdict"] != "accept":
                fail(document["artifact_id"], "candidate requires matching accepted OwnerPatch")
            for key in ("base_sha", "patch_digest", "changed_paths", "deleted_paths"):
                if document[key] != patch[key]:
                    fail(document["artifact_id"], f"{key} differs from reviewed OwnerPatch")
            packet = resolve_ref(patch["writer_packet_ref"], index, patch)
            if document["authority"] != packet["lane"]["authority"]:
                fail(document["artifact_id"], "authority differs from WriterPacket")
            if repo_root is not None:
                verify_package_git(repo_root, document)
        elif kind == "candidate_manifest":
            for ref in document["package_candidate_refs"]:
                resolve_ref(ref, index, document)
            classified = {item["path"]: "executable" for item in document["executable"]["entries"]}
            for item in document["acceptance_spec"]["entries"]:
                if item["path"] in classified:
                    fail(document["artifact_id"], f"path classified twice: {item['path']}")
                classified[item["path"]] = "acceptance_spec"
            for item in document["evidence"]["entries"]:
                if item["locator"] in classified:
                    fail(document["artifact_id"], f"path classified twice: {item['locator']}")
                classified[item["locator"]] = "evidence"
            changed: set[str] = set()
            deleted: set[str] = set()
            for ref in document["package_candidate_refs"]:
                candidate = resolve_ref(ref, index, document)
                changed.update(candidate["changed_paths"])
                deleted.update(candidate["deleted_paths"])
            declared = {item["path"]: item["disposition"] for item in document["path_deltas"]}
            expected_paths = changed | deleted
            if set(declared) != expected_paths:
                fail(document["artifact_id"], "path-delta inventory must exactly cover all changed and deleted paths")
            for path, disposition in declared.items():
                if path in deleted:
                    if disposition != "deleted":
                        fail(document["artifact_id"], f"deleted path lacks tombstone disposition: {path}")
                elif disposition == "deleted" or classified.get(path) != disposition:
                    fail(document["artifact_id"], f"path disposition differs from manifest group: {path}")
            if repo_root is not None:
                verify_application_steps(repo_root, document, index)
                verify_git_group(repo_root, document["integration_commit"], document["executable"], "executable")
                verify_git_group(repo_root, document["integration_commit"], document["acceptance_spec"], "acceptance_spec")
        elif kind == "integration_bundle":
            manifest = resolve_ref(document["candidate_manifest_ref"], index, document)
            if not refs_equal(document["package_candidate_refs"], manifest["package_candidate_refs"]):
                fail(document["artifact_id"], "package set differs from CandidateManifest")
            expected = {
                "target_base_commit": manifest["target_base_commit"],
                "integration_commit": manifest["integration_commit"],
                "executable_digest": manifest["executable"]["aggregate_digest"],
                "acceptance_spec_digest": manifest["acceptance_spec"]["aggregate_digest"],
                "evidence_bundle_digest": manifest["evidence"]["aggregate_digest"],
                "public_entrypoints": manifest["public_entrypoints"],
                "runtime_identity_spec_ref": manifest["runtime_identity_spec_ref"],
            }
            for key, value in expected.items():
                if document[key] != value:
                    fail(document["artifact_id"], f"{key} differs from CandidateManifest")
            present = {evidence_identity(item) for item in manifest["evidence"]["entries"]}
            required = required_manifest_evidence(manifest, index, document["preflight_refs"])
            if present != required:
                fail(document["artifact_id"], "manifest evidence inventory is not exact and complete")
        elif kind == "runtime_binding":
            bundle = resolve_ref(document["integration_bundle_ref"], index, document)
            if require_timestamp(document["bound_at"], "bound_at") < require_timestamp(document["created_at"], "created_at"):
                fail(document["artifact_id"], "bound_at precedes RuntimeBinding creation")
            expected = bundle["expected_runtime_identity"]
            if document["expected_runtime_identity"] != expected:
                fail(document["artifact_id"], "runtime identity differs from IntegrationBundle")
            if document["repo_path"] != expected["repo_path"] or document["commit"] != expected["commit"] or document["launch_config_digest"] != expected["launch_config_digest"]:
                fail(document["artifact_id"], "bound runtime does not realize expected identity")
            if document["public_entrypoints"] != bundle["public_entrypoints"] or expected["public_entrypoints_digest"] != hashlib.sha256(canonical_bytes(document["public_entrypoints"])).hexdigest():
                fail(document["artifact_id"], "bound entrypoints differ from expected identity")
            if document["executable_digest"] != bundle["executable_digest"]:
                fail(document["artifact_id"], "runtime executable differs from IntegrationBundle")
            if repo_root is not None:
                if Path(document["repo_path"]).resolve() != repo_root.resolve():
                    fail(document["artifact_id"], "runtime repository differs from validated repository")
                if str(git(repo_root, "rev-parse", document["commit"])).strip() != document["commit"]:
                    fail(document["artifact_id"], "runtime commit is not the exact validated Git object")
                process = document["process_identity"]
                if process["kind"] == "pid" and not historical:
                    try:
                        os.kill(int(process["value"]), 0)
                    except (OSError, ValueError) as exc:
                        raise ContractError(f"{document['artifact_id']}: bound process is not alive") from exc
                if not historical:
                    verify_runtime_probe(document)
        elif kind == "live_evidence":
            bundle = resolve_ref(document["integration_bundle_ref"], index, document)
            runtime = resolve_ref(document["runtime_binding_ref"], index, document)
            if runtime["integration_bundle_ref"] != document["integration_bundle_ref"]:
                fail(document["artifact_id"], "runtime belongs to another bundle")
            if document["executable_digest"] != bundle["executable_digest"] or document["acceptance_spec_digest"] != bundle["acceptance_spec_digest"]:
                fail(document["artifact_id"], "live identity differs from IntegrationBundle")
        elif kind == "live_verdict":
            evidence = resolve_ref(document["live_evidence_ref"], index, document)
            if document["verdict"] == "accept" and evidence["result"] != "pass":
                fail(document["artifact_id"], "accept requires passing LiveEvidence")
            if document["verdict"] == "block" and evidence["result"] != "blocked":
                fail(document["artifact_id"], "block requires blocked LiveEvidence")
        elif kind == "merge_result":
            bundle = resolve_ref(document["integration_bundle_ref"], index, document)
            verdict = resolve_ref(document["live_verdict_ref"], index, document)
            if verdict["verdict"] != "accept":
                fail(document["artifact_id"], "every MergeResult requires accepted live behaviour")
            if document["accepted_integration_commit"] != bundle["integration_commit"]:
                fail(document["artifact_id"], "accepted commit differs from IntegrationBundle")
            if repo_root is not None and document["status"] in {"merged_validated", "merge_written_validation_blocked"}:
                target = document["target_commit"]
                if not historical:
                    resolved_target = str(git(repo_root, "rev-parse", bundle["target_branch"])).strip()
                    if resolved_target != target:
                        fail(document["artifact_id"], "target commit differs from the declared target branch HEAD")
                if str(git(repo_root, "rev-parse", f"{target}^{{tree}}")).strip() != document["merged_tree_id"]:
                    fail(document["artifact_id"], "merged target tree differs from Git")
                ancestry = subprocess.run(["git", "-C", str(repo_root), "merge-base", "--is-ancestor", bundle["integration_commit"], target])
                if ancestry.returncode:
                    fail(document["artifact_id"], "accepted integration commit is not in merged target ancestry")

    outcomes = [item for item in index.values() if item["kind"] == "delivery_outcome"]
    if not outcomes:
        return
    if len(outcomes) != 1:
        fail("$graph", "must contain exactly one DeliveryOutcome")
    outcome = outcomes[0]
    reachable: set[str] = set()
    stack = list(artifact_refs(outcome))
    while stack:
        ref = stack.pop()
        if ref["artifact_id"] in reachable:
            continue
        predecessor = resolve_ref(ref, index, outcome)
        reachable.add(predecessor["artifact_id"])
        stack.extend(artifact_refs(predecessor))
    expected_ids = set(index) - {outcome["artifact_id"]}
    if reachable != expected_ids:
        fail(outcome["artifact_id"], f"outcome does not close complete lineage: {sorted(expected_ids - reachable)}")
    reached_rank = max((STAGE[index[item]["kind"]] for item in reachable), default=0)
    if outcome["reached_stage"] != STAGE_NAME[reached_rank]:
        fail(outcome["artifact_id"], "reached_stage differs from complete reachable frontier")
    execution_graphs = [item for item in index.values() if item["kind"] == "execution_graph"]
    if len(execution_graphs) != 1:
        fail(outcome["artifact_id"], "outcome requires exactly one execution graph")
    graph_digests = {item["plan_digest"] for item in execution_graphs}
    if graph_digests != {outcome["plan_digest"]}:
        fail(outcome["artifact_id"], "outcome plan differs from execution graph")
    delivered: set[str] = set()
    for candidate in index.values():
        if candidate["kind"] != "package_candidate":
            continue
        patch = resolve_ref(candidate["owner_patch_ref"], index, candidate)
        packet = resolve_ref(patch["writer_packet_ref"], index, patch)
        delivered.add(packet["objective"]["work_package_id"])
    selected = set(execution_graphs[0]["selected_work_package_ids"])
    if outcome["result"] != "blocked" and delivered != selected:
        fail(outcome["artifact_id"], f"terminal delivery does not exactly cover selected work packages: {sorted(selected - delivered)}")
    merge_rows = [item for item in index.values() if item["kind"] == "merge_result"]
    review_failures = [
        item for item in index.values()
        if item["kind"] in {"package_verdict", "live_verdict"}
        and item["verdict"] in {"revise", "reject", "escalate"}
    ]
    live_failures = [item for item in index.values() if item["kind"] == "live_evidence" and item["result"] == "fail"]
    resolved_failures: set[str] = set()
    for packet in index.values():
        if packet["kind"] != "writer_packet" or packet["mode"] != "repair":
            continue
        failure = resolve_ref(packet["repair"]["failure_artifact_ref"], index, packet)
        resolved_failures.add(failure["artifact_id"])
        if failure["kind"] == "live_verdict":
            resolved_failures.add(failure["live_evidence_ref"]["artifact_id"])
    unresolved_internal = [
        item for item in review_failures + live_failures
        if item["artifact_id"] not in resolved_failures
    ]
    if unresolved_internal:
        fail(outcome["artifact_id"], "internal failure must be connected to a repair packet")
    if outcome["result"] == "blocked":
        if any(item["status"] == "merged_validated" for item in merge_rows):
            fail(outcome["artifact_id"], "blocked outcome contains a validated merge")
    else:
        bundle = resolve_ref(outcome["integration_bundle_ref"], index, outcome)
        runtime = resolve_ref(outcome["runtime_binding_ref"], index, outcome)
        verdict = resolve_ref(outcome["live_verdict_ref"], index, outcome)
        merge = resolve_ref(outcome["merge_result_ref"], index, outcome)
        if runtime["integration_bundle_ref"] != outcome["integration_bundle_ref"] or merge["integration_bundle_ref"] != outcome["integration_bundle_ref"] or merge["live_verdict_ref"] != outcome["live_verdict_ref"] or verdict["verdict"] != "accept":
            fail(outcome["artifact_id"], "outcome refs do not share one accepted candidate")
        statuses = {"ready_for_authorized_merge": {"not_requested", "authorized_not_merged"}, "completed": {"merged_validated"}}
        if merge["status"] not in statuses[outcome["result"]] or merge["accepted_integration_commit"] != bundle["integration_commit"]:
            fail(outcome["artifact_id"], f"merge state cannot support {outcome['result']}")
