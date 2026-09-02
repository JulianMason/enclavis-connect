#!/usr/bin/env python3
from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


SECRET_PATTERNS = (
    re.compile(r"(?i)\b(api[_-]?key|token|secret|password)\s*[:=]\s*([^\s\"']+)"),
    re.compile(r"\bsk-[A-Za-z0-9][A-Za-z0-9_-]{10,}\b"),
    re.compile(r"\b[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\b"),
    re.compile(r"(?i)\bbearer\s+[A-Za-z0-9._~+/=-]{12,}\b"),
)

VALID_TYPES = {
    "prompt",
    "plan",
    "context",
    "command",
    "edit",
    "decision",
    "test",
    "gate",
    "review",
    "cleanup",
    "blocker",
    "merge",
}


def utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def slugify(value: str) -> str:
    slug = re.sub(r"[^A-Za-z0-9_.-]+", "-", value.strip().lower()).strip("-")
    return slug or "trace"


def redact_text(value: str) -> str:
    redacted = value
    redacted = SECRET_PATTERNS[0].sub(lambda match: f"{match.group(1)}=<redacted>", redacted)
    for pattern in SECRET_PATTERNS[1:]:
        redacted = pattern.sub("<redacted>", redacted)
    return redacted


def redact(value: Any) -> Any:
    if isinstance(value, str):
        return redact_text(value)
    if isinstance(value, list):
        return [redact(item) for item in value]
    if isinstance(value, dict):
        return {str(key): redact(item) for key, item in value.items()}
    return value


def write_event(trace_dir: Path, event: dict[str, Any]) -> None:
    trace_dir.mkdir(parents=True, exist_ok=True)
    event_path = trace_dir / "trace.jsonl"
    normalized = {
        "timestamp": utc_now(),
        **{key: redact(value) for key, value in event.items() if value is not None},
    }
    with event_path.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(normalized, sort_keys=True) + "\n")


def append_summary(trace_dir: Path, line: str) -> None:
    summary_path = trace_dir / "summary.md"
    with summary_path.open("a", encoding="utf-8") as handle:
        handle.write(redact_text(line.rstrip()) + "\n")


def parse_metadata(items: list[str] | None) -> dict[str, str]:
    metadata: dict[str, str] = {}
    for item in items or []:
        if "=" not in item:
            raise SystemExit(f"metadata must be key=value: {item}")
        key, value = item.split("=", 1)
        metadata[key] = value
    return metadata


def read_events(trace_dir: Path) -> list[dict[str, Any]]:
    event_path = trace_dir / "trace.jsonl"
    if not event_path.is_file():
        raise SystemExit(f"trace event stream does not exist: {event_path}")
    events: list[dict[str, Any]] = []
    for line_number, line in enumerate(event_path.read_text(encoding="utf-8").splitlines(), start=1):
        if not line.strip():
            continue
        try:
            value = json.loads(line)
        except json.JSONDecodeError as exc:
            raise SystemExit(f"invalid trace event at {event_path}:{line_number}: {exc}") from exc
        if not isinstance(value, dict):
            raise SystemExit(f"trace event must be an object at {event_path}:{line_number}")
        events.append(value)
    return events


def trace_mode(events: list[dict[str, Any]]) -> str:
    if not events:
        raise SystemExit("cannot close an empty trace")
    metadata = events[0].get("metadata")
    if isinstance(metadata, dict) and metadata.get("trace_mode") in {"manual", "autonomous"}:
        return str(metadata["trace_mode"])
    # Traces created before modes existed are non-autonomous. They must never gain autonomous
    # delivery authority merely because an old event stream is being closed.
    return "manual"


def ensure_open(events: list[dict[str, Any]]) -> None:
    if any(event.get("type") == "final" for event in events):
        raise SystemExit("trace is already closed")


def load_delivery_outcome(graph_bytes: bytes, graph_path: Path) -> dict[str, Any]:
    try:
        graph = json.loads(graph_bytes)
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise SystemExit(f"cannot read delivery graph {graph_path}: {exc}") from exc
    documents = graph.get("artifacts") if isinstance(graph, dict) else graph
    if not isinstance(documents, list):
        raise SystemExit("delivery graph must be a list or an object with an artifacts list")
    outcomes = [item for item in documents if isinstance(item, dict) and item.get("kind") == "delivery_outcome"]
    if len(outcomes) != 1:
        raise SystemExit(f"validated delivery graph must contain exactly one DeliveryOutcome; found {len(outcomes)}")
    outcome = outcomes[0]
    if outcome.get("result") not in {"completed", "ready_for_authorized_merge", "blocked"}:
        raise SystemExit("DeliveryOutcome has an unsupported result")
    for field in ("artifact_id", "content_digest"):
        if not isinstance(outcome.get(field), str) or not outcome[field]:
            raise SystemExit(f"DeliveryOutcome is missing {field}")
    return outcome


def validate_delivery_graph(graph_path: Path, repo_root: Path) -> bytes:
    if not repo_root.is_dir():
        raise SystemExit(f"repo root does not exist: {repo_root}")
    if not graph_path.is_file():
        raise SystemExit(f"delivery graph does not exist: {graph_path}")
    validator_path = repo_root / ".agents/skills/autonomous-loop/scripts/validate_delivery_artifact.py"
    if not validator_path.is_file():
        raise SystemExit(f"autonomous delivery validator does not exist: {validator_path}")
    graph_bytes = graph_path.read_bytes()
    completed = subprocess.run(
        [
            sys.executable,
            str(validator_path),
            "--graph",
            str(graph_path),
            "--repo-root",
            str(repo_root),
        ],
        cwd=repo_root,
        text=True,
        capture_output=True,
        check=False,
    )
    if completed.returncode:
        detail = completed.stderr.strip() or completed.stdout.strip() or "validator returned no detail"
        raise SystemExit(f"delivery graph validation failed: {redact_text(detail)}")
    if graph_path.read_bytes() != graph_bytes:
        raise SystemExit("delivery graph changed while it was being validated")
    return graph_bytes


def init_trace(args: argparse.Namespace) -> int:
    trace_id = args.trace_id or f"{datetime.now(timezone.utc):%Y%m%d-%H%M%S}-{slugify(args.scope)}"
    trace_dir = Path(args.base_dir) / trace_id
    trace_dir.mkdir(parents=True, exist_ok=True)
    (trace_dir / "summary.md").write_text(
        "\n".join(
            [
                f"# Trace: {redact_text(args.scope)}",
                "",
                f"- Started: {utc_now()}",
                f"- Scope: {redact_text(args.scope)}",
                f"- Mode: {args.mode}",
                "- Rule: record observable facts only; redact secrets.",
                "",
                "## Events",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    write_event(
        trace_dir,
        {
            "type": "prompt",
            "summary": f"Trace started for {args.scope}",
            "status": "info",
            "metadata": {**parse_metadata(args.metadata), "trace_mode": args.mode},
        },
    )
    print(trace_dir)
    return 0


def event(args: argparse.Namespace) -> int:
    if args.event_type not in VALID_TYPES:
        if args.event_type == "final":
            raise SystemExit("final events are emitted only by close or close-manual")
        raise SystemExit(f"invalid event type: {args.event_type}")
    trace_dir = Path(args.trace_dir)
    ensure_open(read_events(trace_dir))
    stdin_detail = sys.stdin.read().strip() if args.stdin_detail else ""
    detail = "\n".join(part for part in (args.detail, stdin_detail) if part)
    write_event(
        trace_dir,
        {
            "type": args.event_type,
            "summary": args.summary,
            "status": args.status,
            "detail": detail or None,
            "command": args.command,
            "paths": args.paths or None,
            "metadata": parse_metadata(args.metadata),
        },
    )
    append_summary(trace_dir, f"- `{args.event_type}`: {args.summary}")
    return 0


def close_autonomous(args: argparse.Namespace) -> int:
    trace_dir = Path(args.trace_dir)
    events = read_events(trace_dir)
    ensure_open(events)
    if trace_mode(events) != "autonomous":
        raise SystemExit("autonomous close requires a trace initialized with --mode autonomous")
    repo_root = Path(args.repo_root).resolve()
    graph_path = Path(args.delivery_graph).resolve()
    graph_bytes = validate_delivery_graph(graph_path, repo_root)
    outcome = load_delivery_outcome(graph_bytes, graph_path)
    result = str(outcome["result"])
    summary = f"Autonomous delivery outcome: {result}"
    write_event(
        trace_dir,
        {
            "type": "final",
            "summary": summary,
            "status": result,
            "metadata": {
                **parse_metadata(args.metadata),
                "closeout_source": "validated_delivery_outcome",
                "delivery_outcome_artifact_id": outcome["artifact_id"],
                "delivery_outcome_content_digest": outcome["content_digest"],
                "delivery_graph": str(graph_path),
                "delivery_graph_digest": hashlib.sha256(graph_bytes).hexdigest(),
            },
        },
    )
    append_summary(trace_dir, "")
    append_summary(trace_dir, "## Closeout")
    append_summary(trace_dir, f"- Delivery outcome: {result}")
    append_summary(trace_dir, f"- Outcome artifact: {outcome['artifact_id']}@{outcome['content_digest']}")
    append_summary(trace_dir, f"- Summary: {summary}")
    return 0


def close_manual(args: argparse.Namespace) -> int:
    trace_dir = Path(args.trace_dir)
    events = read_events(trace_dir)
    ensure_open(events)
    if trace_mode(events) == "autonomous":
        raise SystemExit("an autonomous trace cannot be closed through the manual path")
    write_event(
        trace_dir,
        {
            "type": "final",
            "summary": args.summary,
            "status": args.verdict,
            "metadata": {**parse_metadata(args.metadata), "closeout_source": "manual_non_autonomous"},
        },
    )
    append_summary(trace_dir, "")
    append_summary(trace_dir, "## Closeout")
    append_summary(trace_dir, f"- Manual verdict: {args.verdict}")
    append_summary(trace_dir, f"- Summary: {args.summary}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Write Enclavis trace events.")
    subparsers = parser.add_subparsers(dest="command_name", required=True)

    init = subparsers.add_parser("init", help="create a trace directory")
    init.add_argument("--scope", required=True)
    init.add_argument("--base-dir", default="tasks/traces")
    init.add_argument("--trace-id")
    init.add_argument("--mode", choices=("manual", "autonomous"), default="manual")
    init.add_argument("--metadata", action="append")
    init.set_defaults(func=init_trace)

    event_parser = subparsers.add_parser("event", help="append a trace event")
    event_parser.add_argument("--trace-dir", required=True)
    event_parser.add_argument("--type", dest="event_type", required=True)
    event_parser.add_argument("--summary", required=True)
    event_parser.add_argument("--status")
    event_parser.add_argument("--detail")
    event_parser.add_argument("--command")
    event_parser.add_argument("--path", dest="paths", action="append")
    event_parser.add_argument("--metadata", action="append")
    event_parser.add_argument("--stdin-detail", action="store_true")
    event_parser.set_defaults(func=event)

    close_parser = subparsers.add_parser(
        "close", help="close an autonomous trace from its validated DeliveryOutcome"
    )
    close_parser.add_argument("--trace-dir", required=True)
    close_parser.add_argument("--delivery-graph", required=True)
    close_parser.add_argument("--repo-root", required=True)
    close_parser.add_argument("--metadata", action="append")
    close_parser.set_defaults(func=close_autonomous)

    manual_close = subparsers.add_parser(
        "close-manual", help="close a non-autonomous trace with an explicitly human-supplied verdict"
    )
    manual_close.add_argument("--trace-dir", required=True)
    manual_close.add_argument("--verdict", choices=("pass", "fail", "blocked"), required=True)
    manual_close.add_argument("--summary", required=True)
    manual_close.add_argument("--metadata", action="append")
    manual_close.set_defaults(func=close_manual)
    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
