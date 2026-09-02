#!/usr/bin/env bash
set -euo pipefail

repo="${1:-.}"

git -C "$repo" worktree list --porcelain | awk '
  /^worktree / { path=$2 }
  /^branch / { branch=$2; sub("refs/heads/", "", branch); print path "\t" branch }
' | while IFS=$'\t' read -r path branch; do
  [[ -z "$path" ]] && continue
  status="$(git -C "$path" status --short | wc -l | tr -d ' ')"
  upstream="main"
  ahead_behind="$(git -C "$path" rev-list --left-right --count "$upstream...HEAD" 2>/dev/null || printf 'unknown unknown')"
  printf '%s\n' "$path"
  printf '  branch: %s\n' "${branch:-detached}"
  printf '  main...HEAD behind/ahead: %s\n' "$ahead_behind"
  printf '  dirty entries: %s\n' "$status"
done
