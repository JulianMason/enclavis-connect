#!/usr/bin/env python3
"""Resolve and validate one Autonomous Loop model-allocation profile."""

from __future__ import annotations

import argparse
import copy
import hashlib
import json
import os
import sys
from pathlib import Path
from typing import Any


SCHEMA_VERSION = "model-allocation-profiles.v1"
RESOLVED_VERSION = "model-allocation-profile.v1"
SLOTS = {"supervisor", "implementer", "package_reviewer", "major_reviewer"}
FIELDS = {
    "model",
    "reasoning_effort",
    "reasoning_mode",
    "latency_preference",
    "execution_surface",
    "context_policy",
    "on_unavailable",
}
ENUMS = {
    "reasoning_effort": {"none", "low", "medium", "high", "xhigh", "max"},
    "reasoning_mode": {"standard", "pro"},
    "latency_preference": {"fast", "balanced", "quality"},
    "execution_surface": {"native", "chatgpt_browser"},
    "context_policy": {"retained", "fresh"},
    "on_unavailable": {"dynamic", "block"},
}


class ProfileError(ValueError):
    pass


def canonical_bytes(value: Any) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


def require_object(value: Any, path: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise ProfileError(f"{path}: must be an object")
    return value


def validate_slot(slot_name: str, value: Any, *, partial: bool) -> dict[str, Any]:
    slot = require_object(value, slot_name)
    unknown = set(slot) - FIELDS
    if unknown:
        raise ProfileError(f"{slot_name}: unknown fields {sorted(unknown)}")
    if not partial and set(slot) != FIELDS:
        raise ProfileError(f"{slot_name}: fields must be exactly {sorted(FIELDS)}")
    if "model" in slot and (not isinstance(slot["model"], str) or not slot["model"].strip()):
        raise ProfileError(f"{slot_name}.model: must be a non-empty string")
    for field, allowed in ENUMS.items():
        if field not in slot:
            continue
        if not isinstance(slot[field], str) or slot[field] not in allowed:
            raise ProfileError(f"{slot_name}.{field}: must be one of {sorted(allowed)}")
    if not partial and slot.get("execution_surface") == "chatgpt_browser":
        if slot_name != "major_reviewer":
            raise ProfileError("chatgpt_browser is allowed only for major_reviewer")
        if slot["context_policy"] != "fresh":
            raise ProfileError("chatgpt_browser requires fresh context")
        if slot["reasoning_mode"] != "pro":
            raise ProfileError("chatgpt_browser requires Pro reasoning mode")
    return slot


def validate_profiles(document: Any) -> dict[str, Any]:
    root = require_object(document, "$")
    if set(root) != {"schema_version", "default_profile", "profiles"}:
        raise ProfileError("$: wrong fields")
    if root["schema_version"] != SCHEMA_VERSION:
        raise ProfileError("schema_version: unsupported")
    profiles = require_object(root["profiles"], "profiles")
    if not profiles:
        raise ProfileError("profiles: must not be empty")
    if root["default_profile"] not in profiles:
        raise ProfileError("default_profile: unknown profile")
    for profile_id, raw_profile in profiles.items():
        if not isinstance(profile_id, str) or not profile_id:
            raise ProfileError("profiles: profile id must be non-empty")
        profile = require_object(raw_profile, f"profiles.{profile_id}")
        if set(profile) != {"slots"}:
            raise ProfileError(f"profiles.{profile_id}: wrong fields")
        slots = require_object(profile["slots"], f"profiles.{profile_id}.slots")
        if set(slots) != SLOTS:
            raise ProfileError(f"profiles.{profile_id}.slots: must be exactly {sorted(SLOTS)}")
        for slot_name, slot in slots.items():
            validate_slot(slot_name, slot, partial=False)
    return root


def resolve(document: Any, profile_id: str | None, overrides: Any) -> dict[str, Any]:
    root = validate_profiles(document)
    selected_id = profile_id or root["default_profile"]
    if selected_id not in root["profiles"]:
        raise ProfileError(f"profile: unknown profile {selected_id}")
    resolved_slots = copy.deepcopy(root["profiles"][selected_id]["slots"])
    override_object = require_object(overrides, "overrides")
    unknown_slots = set(override_object) - SLOTS
    if unknown_slots:
        raise ProfileError(f"overrides: unknown slots {sorted(unknown_slots)}")
    for slot_name, raw_override in override_object.items():
        override = validate_slot(slot_name, raw_override, partial=True)
        resolved_slots[slot_name].update(override)
        validate_slot(slot_name, resolved_slots[slot_name], partial=False)
    payload = {
        "schema_version": RESOLVED_VERSION,
        "profile_id": selected_id,
        "slots": resolved_slots,
    }
    return payload | {"profile_digest": hashlib.sha256(canonical_bytes(payload)).hexdigest()}


def self_test() -> None:
    fixture = {
        "schema_version": SCHEMA_VERSION,
        "default_profile": "default",
        "profiles": {
            "default": {
                "slots": {
                    name: {
                        "model": "model",
                        "reasoning_effort": "medium",
                        "reasoning_mode": "standard",
                        "latency_preference": "balanced",
                        "execution_surface": "native",
                        "context_policy": "fresh" if "reviewer" in name else "retained",
                        "on_unavailable": "dynamic",
                    }
                    for name in sorted(SLOTS)
                }
            }
        },
    }
    first = resolve(fixture, None, {})
    second = resolve(fixture, "default", {"implementer": {"latency_preference": "fast"}})
    assert first["profile_digest"] != second["profile_digest"]
    try:
        resolve(fixture, None, {"implementer": {"execution_surface": "chatgpt_browser"}})
    except ProfileError:
        pass
    else:
        raise AssertionError("invalid browser implementer was accepted")
    try:
        resolve(fixture, None, {"major_reviewer": {"execution_surface": "chatgpt_browser"}})
    except ProfileError:
        pass
    else:
        raise AssertionError("browser review without Pro reasoning was accepted")
    try:
        resolve(fixture, None, {"implementer": {"reasoning_effort": ["medium"]}})
    except ProfileError:
        pass
    else:
        raise AssertionError("non-string enum value was accepted")
    print("model allocation self-test: 5 passed")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--profiles",
        type=Path,
        default=Path(__file__).resolve().parents[1] / "references/model-allocation-profiles.json",
    )
    parser.add_argument("--profile", default=os.environ.get("MODEL_PROFILE"))
    parser.add_argument("--overrides", default=os.environ.get("MODEL_OVERRIDES", "{}"))
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args()
    try:
        if args.self_test:
            self_test()
            return 0
        document = json.loads(args.profiles.read_text(encoding="utf-8"))
        overrides = json.loads(args.overrides)
        print(json.dumps(resolve(document, args.profile, overrides), sort_keys=True, indent=2))
        return 0
    except (OSError, json.JSONDecodeError, ProfileError, AssertionError) as exc:
        print(f"model allocation invalid: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
