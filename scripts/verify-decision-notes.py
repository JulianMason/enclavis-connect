#!/usr/bin/env python3
"""Validate the documentation-only Enclavis Decision Note lifecycle."""

from __future__ import annotations

import argparse
import re
import sys
import tempfile
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path


STATUSES = {"proposed", "implemented", "rejected", "archived"}
CATEGORIES = {"feature", "bug-fix", "simplification", "architecture", "process", "testing"}
KEY_PATTERN = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
FILE_PATTERN = re.compile(r"^\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*\.md$")
LINK_PATTERN = re.compile(r"\[[^\]]+\]\(([^)]+)\)")
HEADING_PATTERN = re.compile(r"^(#{2,3})\s+(.+?)\s*$", re.MULTILINE)


class NoteError(ValueError):
    pass


@dataclass(frozen=True)
class NoteRecord:
    path: Path
    metadata: dict[str, str]


def parse_frontmatter(text: str, path: Path) -> tuple[dict[str, str], str]:
    lines = text.splitlines()
    if not lines or lines[0] != "---":
        raise NoteError(f"{path}: missing opening frontmatter delimiter")
    try:
        end = lines.index("---", 1)
    except ValueError as exc:
        raise NoteError(f"{path}: missing closing frontmatter delimiter") from exc
    metadata: dict[str, str] = {}
    for line_number, line in enumerate(lines[1:end], start=2):
        if ":" not in line:
            raise NoteError(f"{path}:{line_number}: metadata must be key: value")
        key, value = (part.strip() for part in line.split(":", 1))
        if not key or not value:
            raise NoteError(f"{path}:{line_number}: metadata key/value must be non-empty")
        if key in metadata:
            raise NoteError(f"{path}:{line_number}: duplicate metadata key {key}")
        metadata[key] = value
    return metadata, "\n".join(lines[end + 1 :])


def section_bodies(body: str) -> dict[str, str]:
    matches = list(HEADING_PATTERN.finditer(body))
    sections: dict[str, str] = {}
    for index, match in enumerate(matches):
        heading = f"{match.group(1)} {match.group(2)}"
        end = matches[index + 1].start() if index + 1 < len(matches) else len(body)
        sections[heading] = body[match.end() : end].strip()
    return sections


def require_sections(body: str, path: Path, status: str) -> None:
    sections = section_bodies(body)
    required = {
        "## Problem",
        "## Alternatives considered",
        "## Verification",
        "## Related plan, work packages and live journey spec",
        "## Model Experience",
        "### What the model sees",
        "### Token effect",
        "### KV-cache effect",
    }
    required.add("## Proposal" if status == "proposed" else "## Decision")
    if "## Risks" not in sections and "## Consequences" not in sections:
        required.add("## Risks or ## Consequences")
    missing = sorted(item for item in required if item not in sections and item != "## Risks or ## Consequences")
    empty = sorted(item for item in required if item in sections and not sections[item])
    if "## Risks or ## Consequences" in required:
        missing.append("## Risks or ## Consequences")
    if missing or empty:
        detail = []
        if missing:
            detail.append(f"missing: {', '.join(missing)}")
        if empty:
            detail.append(f"empty: {', '.join(empty)}")
        raise NoteError(f"{path}: invalid sections ({'; '.join(detail)})")
    if status == "implemented" and "## Proposal" in sections:
        raise NoteError(f"{path}: implemented note must describe present-tense Decision")


def resolve_repo_path(value: str, repo_root: Path, path: Path, field: str) -> Path:
    candidate = Path(value)
    if candidate.is_absolute() or ".." in candidate.parts:
        raise NoteError(f"{path}: {field} must be a repository-relative path")
    resolved = (repo_root / candidate).resolve()
    try:
        resolved.relative_to(repo_root.resolve())
    except ValueError as exc:
        raise NoteError(f"{path}: {field} escapes repository") from exc
    if not resolved.is_file():
        raise NoteError(f"{path}: {field} does not resolve: {value}")
    return resolved


def validate_links(body: str, path: Path, repo_root: Path) -> None:
    for target in LINK_PATTERN.findall(body):
        if target.startswith(("http://", "https://", "mailto:", "#")):
            continue
        target_path = target.split("#", 1)[0]
        if not target_path:
            continue
        resolved = (path.parent / target_path).resolve()
        try:
            resolved.relative_to(repo_root.resolve())
        except ValueError as exc:
            raise NoteError(f"{path}: link escapes repository: {target}") from exc
        if not resolved.exists():
            raise NoteError(f"{path}: unresolved relative link: {target}")


def require_plan_tokens(metadata: dict[str, str], plan: Path, note_path: Path) -> None:
    text = plan.read_text(encoding="utf-8")
    work_packages = metadata_work_packages(metadata, note_path)
    if not work_packages:
        raise NoteError(f"{note_path}: related_work_packages must name at least one id")
    for token in work_packages:
        if re.search(rf"(?<![A-Za-z0-9_-]){re.escape(token)}(?![A-Za-z0-9_-])", text) is None:
            raise NoteError(f"{note_path}: work package not found in related plan: {token}")
    journey = metadata["related_live_journey_spec"].strip()
    if re.search(rf"(?<![A-Za-z0-9_-]){re.escape(journey)}(?![A-Za-z0-9_-])", text) is None:
        raise NoteError(f"{note_path}: live journey id not found in related plan: {journey}")


def metadata_work_packages(metadata: dict[str, str], note_path: Path) -> tuple[str, ...]:
    work_packages = tuple(
        item.strip()
        for item in metadata["related_work_packages"].split(",")
        if item.strip()
    )
    if len(work_packages) != len(set(work_packages)):
        raise NoteError(f"{note_path}: related_work_packages contains duplicate ids")
    return work_packages


def validate_note(path: Path, notes_root: Path, repo_root: Path) -> NoteRecord:
    relative = path.relative_to(notes_root)
    if len(relative.parts) != 3:
        raise NoteError(f"{path}: expected status/category/YYYY-MM-DD-topic.md")
    status, category, filename = relative.parts
    if status not in STATUSES or category not in CATEGORIES:
        raise NoteError(f"{path}: invalid status/category directory")
    if not FILE_PATTERN.fullmatch(filename):
        raise NoteError(f"{path}: invalid filename")

    metadata, body = parse_frontmatter(path.read_text(encoding="utf-8"), path)
    required = {
        "decision_key",
        "owner_module",
        "status",
        "category",
        "related_plan",
        "related_work_packages",
        "related_live_journey_spec",
    }
    missing = required - metadata.keys()
    unknown = metadata.keys() - required - {"supersedes"}
    if missing:
        raise NoteError(f"{path}: missing metadata: {', '.join(sorted(missing))}")
    if unknown:
        raise NoteError(f"{path}: unknown metadata: {', '.join(sorted(unknown))}")
    if not KEY_PATTERN.fullmatch(metadata["decision_key"]):
        raise NoteError(f"{path}: decision_key must be lowercase kebab-case")
    if not metadata["owner_module"].strip():
        raise NoteError(f"{path}: owner_module must be non-empty")
    if metadata["status"] != status or metadata["category"] != category:
        raise NoteError(f"{path}: metadata status/category must match its path")
    if metadata.get("supersedes") == metadata["decision_key"]:
        raise NoteError(f"{path}: a Decision Note cannot supersede itself")
    if "supersedes" in metadata and not KEY_PATTERN.fullmatch(metadata["supersedes"]):
        raise NoteError(f"{path}: supersedes must be a stable decision key")

    require_sections(body, path, status)
    validate_links(body, path, repo_root)
    plan = resolve_repo_path(metadata["related_plan"], repo_root, path, "related_plan")
    require_plan_tokens(metadata, plan, path)
    return NoteRecord(path=path, metadata=metadata)


def validate_tree(notes_root: Path, repo_root: Path) -> tuple[list[NoteRecord], list[NoteError]]:
    if not notes_root.exists():
        return [], []
    records: list[NoteRecord] = []
    errors: list[NoteError] = []
    by_key: dict[str, NoteRecord] = {}
    for path in sorted(notes_root.rglob("*.md")):
        try:
            record = validate_note(path, notes_root, repo_root)
            key = record.metadata["decision_key"]
            if key in by_key:
                raise NoteError(f"{path}: duplicate decision_key {key}; first at {by_key[key].path}")
            by_key[key] = record
            records.append(record)
        except NoteError as exc:
            errors.append(exc)
    for record in records:
        supersedes = record.metadata.get("supersedes")
        if supersedes and supersedes not in by_key:
            errors.append(NoteError(f"{record.path}: supersedes unknown decision_key {supersedes}"))
    return records, errors


def validate_required_note(
    records: list[NoteRecord], repo_root: Path, required_path: Path,
    decision_key: str, owner_module: str, journey_spec_id: str,
    required_status: str, related_plan: Path, work_package_ids: list[str],
) -> None:
    resolved = (repo_root / required_path).resolve() if not required_path.is_absolute() else required_path.resolve()
    matches = [record for record in records if record.path.resolve() == resolved]
    if len(matches) != 1:
        raise NoteError(f"required Decision Note does not resolve exactly once: {required_path}")
    metadata = matches[0].metadata
    if required_status not in STATUSES:
        raise NoteError(f"required status is invalid: {required_status}")
    if related_plan.is_absolute() or ".." in related_plan.parts:
        raise NoteError("required related plan must be a repository-relative path")
    if not work_package_ids:
        raise NoteError("at least one required work-package id is required")
    if len(work_package_ids) != len(set(work_package_ids)):
        raise NoteError("required work-package ids contain duplicates")
    expected = {
        "decision_key": decision_key,
        "owner_module": owner_module,
        "related_live_journey_spec": journey_spec_id,
        "status": required_status,
        "related_plan": related_plan.as_posix(),
    }
    for field, value in expected.items():
        if metadata[field] != value:
            raise NoteError(f"{required_path}: {field} differs from WriterPacket ({metadata[field]} != {value})")
    actual_work_packages = set(metadata_work_packages(metadata, matches[0].path))
    expected_work_packages = set(work_package_ids)
    if actual_work_packages != expected_work_packages:
        missing = sorted(expected_work_packages - actual_work_packages)
        extra = sorted(actual_work_packages - expected_work_packages)
        raise NoteError(
            f"{required_path}: related_work_packages differs from WriterPacket "
            f"(missing={missing}, extra={extra})"
        )


def validate_evidence_note(
    path: Path, repo_root: Path, decision_key: str, owner_module: str,
    journey_spec_id: str, required_status: str, related_plan: Path,
    work_package_ids: list[str],
) -> None:
    if not path.is_file():
        raise NoteError(f"Decision Note evidence does not resolve: {path}")
    metadata, body = parse_frontmatter(path.read_text(encoding="utf-8"), path)
    required = {
        "decision_key", "owner_module", "status", "category", "related_plan",
        "related_work_packages", "related_live_journey_spec",
    }
    if required - metadata.keys() or metadata.keys() - required - {"supersedes"}:
        raise NoteError(f"{path}: Decision Note evidence metadata is incomplete or unknown")
    if required_status not in STATUSES or metadata["status"] != required_status:
        raise NoteError(f"{path}: status differs from required {required_status}")
    if metadata["category"] not in CATEGORIES:
        raise NoteError(f"{path}: invalid category")
    require_sections(body, path, required_status)
    plan = resolve_repo_path(metadata["related_plan"], repo_root, path, "related_plan")
    require_plan_tokens(metadata, plan, path)
    expected = {
        "decision_key": decision_key,
        "owner_module": owner_module,
        "related_live_journey_spec": journey_spec_id,
        "related_plan": related_plan.as_posix(),
    }
    for field, value in expected.items():
        if metadata[field] != value:
            raise NoteError(f"{path}: {field} differs from packet ({metadata[field]} != {value})")
    if set(metadata_work_packages(metadata, path)) != set(work_package_ids):
        raise NoteError(f"{path}: work packages differ from packet")


def valid_fixture(root: Path) -> tuple[Path, Path]:
    plan = root / "docs" / "plan.md"
    plan.parent.mkdir(parents=True, exist_ok=True)
    plan.write_text("# Plan\n\n## P0.1\n\nLive slice L0.\n", encoding="utf-8")
    note = root / "docs" / "decisions" / "proposed" / "architecture" / "2026-08-19-example.md"
    note.parent.mkdir(parents=True, exist_ok=True)
    note.write_text(
        """---
decision_key: example-decision
owner_module: Example Owner
status: proposed
category: architecture
related_plan: docs/plan.md
related_work_packages: P0.1
related_live_journey_spec: L0
---
# Example
## Problem
Problem.
## Proposal
Proposal.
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
""",
        encoding="utf-8",
    )
    return plan, note


def run_self_test() -> int:
    cases = 0

    def require_failure(label: str, action: Callable[[], None]) -> bool:
        nonlocal cases
        try:
            action()
        except NoteError:
            cases += 1
            return True
        print(f"decision note self-test: {label} passed", file=sys.stderr)
        return False

    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory) / "valid"
        _, note = valid_fixture(root)
        notes_root = root / "docs" / "decisions"
        records, errors = validate_tree(notes_root, root)
        if errors:
            print(f"decision note self-test: valid fixture failed: {errors}", file=sys.stderr)
            return 1
        validate_required_note(
            records, root, note, "example-decision", "Example Owner", "L0",
            "proposed", Path("docs/plan.md"), ["P0.1"],
        )
        cases += 1
        validate_evidence_note(
            note, root, "example-decision", "Example Owner", "L0",
            "proposed", Path("docs/plan.md"), ["P0.1"],
        )
        cases += 1

        mismatches = {
            "required status mismatch": lambda: validate_required_note(
                records, root, note, "example-decision", "Example Owner", "L0",
                "implemented", Path("docs/plan.md"), ["P0.1"],
            ),
            "required related plan mismatch": lambda: validate_required_note(
                records, root, note, "example-decision", "Example Owner", "L0",
                "proposed", Path("docs/other-plan.md"), ["P0.1"],
            ),
            "required work-package mismatch": lambda: validate_required_note(
                records, root, note, "example-decision", "Example Owner", "L0",
                "proposed", Path("docs/plan.md"), ["P0.2"],
            ),
            "required work-package extra": lambda: validate_required_note(
                records, root, note, "example-decision", "Example Owner", "L0",
                "proposed", Path("docs/plan.md"), ["P0.1", "P0.2"],
            ),
        }
        for label, action in mismatches.items():
            if not require_failure(label, action):
                return 1

        lifecycle_root = Path(directory) / "lifecycle"
        _, proposed_note = valid_fixture(lifecycle_root)
        implemented_note = (
            lifecycle_root / "docs" / "decisions" / "implemented" / "architecture"
            / proposed_note.name
        )
        implemented_note.parent.mkdir(parents=True, exist_ok=True)
        implemented_text = proposed_note.read_text(encoding="utf-8").replace(
            "status: proposed", "status: implemented"
        ).replace("## Proposal\nProposal.", "## Decision\nDecision.")
        proposed_note.unlink()
        implemented_note.write_text(implemented_text, encoding="utf-8")
        lifecycle_records, lifecycle_errors = validate_tree(
            lifecycle_root / "docs" / "decisions", lifecycle_root
        )
        if lifecycle_errors:
            print(
                f"decision note self-test: implemented transition failed: {lifecycle_errors}",
                file=sys.stderr,
            )
            return 1
        validate_required_note(
            lifecycle_records, lifecycle_root, implemented_note,
            "example-decision", "Example Owner", "L0", "implemented",
            Path("docs/plan.md"), ["P0.1"],
        )
        cases += 1

        empty_root = Path(directory) / "empty"
        _, empty_note = valid_fixture(empty_root)
        empty = empty_note.read_text(encoding="utf-8").replace("## Problem\nProblem.", "## Problem\n")
        empty_note.write_text(empty, encoding="utf-8")
        if not validate_tree(empty_root / "docs" / "decisions", empty_root)[1]:
            print("decision note self-test: empty section passed", file=sys.stderr)
            return 1
        cases += 1

        missing_root = Path(directory) / "missing-plan"
        _, missing_note = valid_fixture(missing_root)
        missing_note.write_text(missing_note.read_text(encoding="utf-8").replace("related_plan: docs/plan.md", "related_plan: docs/missing.md"), encoding="utf-8")
        if not validate_tree(missing_root / "docs" / "decisions", missing_root)[1]:
            print("decision note self-test: missing plan passed", file=sys.stderr)
            return 1
        cases += 1

        supersedes_root = Path(directory) / "self-supersedes"
        _, supersedes_note = valid_fixture(supersedes_root)
        supersedes_note.write_text(supersedes_note.read_text(encoding="utf-8").replace("category: architecture", "category: architecture\nsupersedes: example-decision"), encoding="utf-8")
        if not validate_tree(supersedes_root / "docs" / "decisions", supersedes_root)[1]:
            print("decision note self-test: self-supersedes passed", file=sys.stderr)
            return 1
        cases += 1
    print(f"decision note self-test: {cases} passed")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo-root", type=Path, default=Path.cwd())
    parser.add_argument("--notes-root", type=Path)
    parser.add_argument("--require-note", type=Path)
    parser.add_argument("--evidence-note", type=Path)
    parser.add_argument("--decision-key")
    parser.add_argument("--owner-module")
    parser.add_argument("--journey-spec-id")
    parser.add_argument("--required-status", choices=sorted(STATUSES))
    parser.add_argument("--related-plan", type=Path)
    parser.add_argument("--work-package-ids", nargs="+")
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args()
    if args.self_test:
        return run_self_test()
    required_args = [
        args.require_note or args.evidence_note,
        args.decision_key,
        args.owner_module,
        args.journey_spec_id,
        args.required_status,
        args.related_plan,
        args.work_package_ids,
    ]
    if any(required_args) and not all(required_args):
        parser.error(
            "--require-note/--evidence-note, --decision-key, --owner-module, --journey-spec-id, "
            "--required-status, --related-plan and --work-package-ids are one set"
        )
    repo_root = args.repo_root.resolve()
    notes_root = (args.notes_root or repo_root / "docs" / "decisions").resolve()
    records, errors = validate_tree(notes_root, repo_root)
    if args.require_note and args.evidence_note:
        parser.error("choose exactly one of --require-note or --evidence-note")
    if not errors and args.require_note:
        try:
            validate_required_note(
                records, repo_root, args.require_note, args.decision_key,
                args.owner_module, args.journey_spec_id, args.required_status,
                args.related_plan, args.work_package_ids,
            )
        except NoteError as exc:
            errors.append(exc)
    if not errors and args.evidence_note:
        try:
            evidence_path = (
                args.evidence_note.resolve() if args.evidence_note.is_absolute()
                else (repo_root / args.evidence_note).resolve()
            )
            validate_evidence_note(
                evidence_path, repo_root, args.decision_key, args.owner_module,
                args.journey_spec_id, args.required_status, args.related_plan,
                args.work_package_ids,
            )
        except NoteError as exc:
            errors.append(exc)
    if errors:
        for error in errors:
            print(f"FAIL {error}", file=sys.stderr)
        return 1
    print(f"decision notes: {len(records)} valid")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
