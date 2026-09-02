#!/usr/bin/env python3
"""Public CLI for the autonomous delivery contract."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

from delivery_graph import validate_graph
from delivery_schema import ContractError, content_digest, require_object, validate


def load_json(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ContractError(f"{path}: {exc}") from exc


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("paths", nargs="*", type=Path)
    parser.add_argument("--graph", type=Path)
    parser.add_argument("--repo-root", type=Path)
    parser.add_argument("--digest", type=Path)
    parser.add_argument("--evals", type=Path)
    args = parser.parse_args()
    if not args.paths and args.graph is None and args.digest is None and args.evals is None:
        parser.error("provide artifact paths, --graph, --digest or --evals")
    if args.graph is not None and args.repo_root is None:
        parser.error("--graph requires --repo-root; use artifact paths for shape-only validation")
    failed = False
    if args.digest is not None:
        print(content_digest(require_object(load_json(args.digest), str(args.digest))))
    for path in args.paths:
        try:
            validate(load_json(path))
            print(f"PASS {path}")
        except ContractError as exc:
            failed = True
            print(f"FAIL {exc}", file=sys.stderr)
    if args.graph is not None:
        try:
            validate_graph(load_json(args.graph), args.repo_root.resolve())
            print(f"PASS graph {args.graph}")
        except ContractError as exc:
            failed = True
            print(f"FAIL {exc}", file=sys.stderr)
    if args.evals is not None:
        from delivery_fixtures import run_evals

        if run_evals(args.evals):
            failed = True
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
