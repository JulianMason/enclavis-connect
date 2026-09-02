#!/usr/bin/env python3
"""Compile the approved plan's work-package tables into a derived dependency DAG.

The result is a deterministic view of the Markdown plan. It is not a mutable task
ledger and it owns no delivery state.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path


WORK_PACKAGE = re.compile(r"P\d+(?:\.\d+)*(?:[A-Za-z][A-Za-z0-9_]*)?(?:\([^)]+\))?")
SEPARATOR_CELL = re.compile(r"^:?-{3,}:?$")


def _cells(line: str) -> list[str]:
    stripped = line.strip()
    if not stripped.startswith("|"):
        return []
    return [cell.strip() for cell in stripped.strip("|").split("|")]


def _normalized_heading(value: str) -> str:
    return re.sub(r"\s+", " ", value.strip()).lower()


def _is_separator(cells: list[str]) -> bool:
    return bool(cells) and all(SEPARATOR_CELL.fullmatch(cell.replace(" ", "")) for cell in cells)


def _family(value: str) -> str:
    return value.split("(", 1)[0]


def _resolve_dependency(
    dependency: str,
    node_ids: set[str],
    templates_by_family: dict[str, list[str]],
) -> str | None:
    if dependency in node_ids:
        return dependency
    templates = templates_by_family.get(_family(dependency), [])
    if len(templates) == 1:
        return templates[0]
    return None


def _assert_acyclic(nodes: list[dict[str, object]]) -> None:
    dependencies = {
        str(node["work_package_id"]): tuple(str(item) for item in node["dependencies"])
        for node in nodes
    }
    state: dict[str, int] = {}
    stack: list[str] = []

    def visit(node_id: str) -> None:
        marker = state.get(node_id, 0)
        if marker == 2:
            return
        if marker == 1:
            start = stack.index(node_id)
            cycle = stack[start:] + [node_id]
            raise ValueError(f"work-package dependency cycle: {' -> '.join(cycle)}")
        state[node_id] = 1
        stack.append(node_id)
        for dependency in dependencies[node_id]:
            visit(dependency)
        stack.pop()
        state[node_id] = 2

    for node_id in sorted(dependencies):
        visit(node_id)


def parse_plan_nodes(plan_bytes: bytes) -> list[dict[str, object]]:
    """Return the canonical work-package DAG derived from every ID/Dependency table."""

    try:
        text = plan_bytes.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ValueError("plan must be UTF-8") from exc

    raw_nodes: list[tuple[str, list[str]]] = []
    seen: set[str] = set()
    table_columns: tuple[int, int] | None = None

    for line in text.splitlines():
        if line.lstrip().startswith("#"):
            table_columns = None
            continue
        cells = _cells(line)
        if not cells:
            continue

        headings = [_normalized_heading(cell) for cell in cells]
        if "id" in headings and "dependency" in headings:
            table_columns = (headings.index("id"), headings.index("dependency"))
            continue
        if table_columns is None or _is_separator(cells):
            continue

        id_column, dependency_column = table_columns
        if max(id_column, dependency_column) >= len(cells):
            raise ValueError("malformed work-package row: missing ID or Dependency cell")
        work_package_id = cells[id_column].strip("`").strip()
        if not WORK_PACKAGE.fullmatch(work_package_id):
            continue
        if work_package_id in seen:
            raise ValueError(f"duplicate work-package row: {work_package_id}")
        seen.add(work_package_id)
        raw_dependencies = sorted(set(WORK_PACKAGE.findall(cells[dependency_column])))
        raw_nodes.append((work_package_id, raw_dependencies))

    if not raw_nodes:
        raise ValueError("no work-package '| ID | Dependency |' table found")

    node_ids = {work_package_id for work_package_id, _ in raw_nodes}
    templates_by_family: dict[str, list[str]] = {}
    for node_id in node_ids:
        if "(" in node_id:
            templates_by_family.setdefault(_family(node_id), []).append(node_id)
    for values in templates_by_family.values():
        values.sort()

    nodes: list[dict[str, object]] = []
    for work_package_id, raw_dependencies in raw_nodes:
        dependencies: list[str] = []
        for dependency in raw_dependencies:
            resolved = _resolve_dependency(dependency, node_ids, templates_by_family)
            if resolved is None:
                raise ValueError(
                    f"{work_package_id} references unknown work package: {dependency}"
                )
            dependencies.append(resolved)
        canonical_dependencies = sorted(set(dependencies))
        if work_package_id in canonical_dependencies:
            raise ValueError(f"work-package dependency cycle: {work_package_id} -> {work_package_id}")
        nodes.append(
            {
                "work_package_id": work_package_id,
                "dependencies": canonical_dependencies,
            }
        )

    nodes.sort(key=lambda node: str(node["work_package_id"]))
    _assert_acyclic(nodes)
    return nodes


def nodes_digest(nodes: list[dict[str, object]]) -> str:
    payload = json.dumps(nodes, sort_keys=True, separators=(",", ":")).encode()
    return hashlib.sha256(payload).hexdigest()


def compile_plan(path: Path) -> tuple[str, list[dict[str, object]], str]:
    plan_bytes = path.read_bytes()
    nodes = parse_plan_nodes(plan_bytes)
    return hashlib.sha256(plan_bytes).hexdigest(), nodes, nodes_digest(nodes)


def _plan(rows: str) -> bytes:
    return (
        "# Test plan\n\n"
        "| ID | Dependency | Work |\n"
        "| --- | --- | --- |\n"
        f"{rows}\n"
    ).encode()


def run_self_test() -> int:
    cases = 0
    valid = _plan(
        "| P0.1 | None | foundation |\n"
        "| `P0.2(scope_id)` | P0.1 | template |\n"
        "\nText between authoritative tables.\n\n"
        "| ID | Dependency | Work |\n"
        "| --- | --- | --- |\n"
        "| P1.1 | `P0.2(core)` | consumer |"
    )
    nodes = parse_plan_nodes(valid)
    if nodes != [
        {"work_package_id": "P0.1", "dependencies": []},
        {"work_package_id": "P0.2(scope_id)", "dependencies": ["P0.1"]},
        {"work_package_id": "P1.1", "dependencies": ["P0.2(scope_id)"]},
    ]:
        print(f"plan graph self-test: canonical graph differs: {nodes}", file=sys.stderr)
        return 1
    cases += 1

    invalid = {
        "duplicate": _plan("| P0.1 | None | a |\n| P0.1 | None | b |"),
        "unknown": _plan("| P0.1 | P9.9 | a |"),
        "cycle": _plan("| P0.1 | P0.2 | a |\n| P0.2 | P0.1 | b |"),
    }
    for label, fixture in invalid.items():
        try:
            parse_plan_nodes(fixture)
        except ValueError:
            cases += 1
        else:
            print(f"plan graph self-test: {label} fixture passed", file=sys.stderr)
            return 1

    print(f"plan graph self-test: {cases} passed")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("plan", nargs="?", type=Path)
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args()
    if args.self_test:
        return run_self_test()
    if args.plan is None:
        parser.error("plan is required unless --self-test is used")
    plan_digest, nodes, graph_digest = compile_plan(args.plan)
    print(
        json.dumps(
            {"plan_digest": plan_digest, "nodes": nodes, "nodes_digest": graph_digest},
            sort_keys=True,
            separators=(",", ":"),
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
