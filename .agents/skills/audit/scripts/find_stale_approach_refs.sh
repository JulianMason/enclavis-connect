#!/usr/bin/env bash
set -euo pipefail

pattern="${1:-}"
search_root="${2:-.}"

if [[ -z "$pattern" ]]; then
  printf 'usage: %s <old-pattern> [path]\n' "$0" >&2
  exit 2
fi

if ! command -v rg >/dev/null 2>&1; then
  printf 'rg is required for stale approach search\n' >&2
  exit 2
fi

if ! rg -n --hidden \
  --glob '!.git/**' \
  --glob '!node_modules/**' \
  --glob '!.venv/**' \
  --glob '!frontend/web/.next/**' \
  --glob '!frontend/web/test-results/**' \
  --glob '!*.pyc' \
  "$pattern" "$search_root"; then
  printf 'no stale references found for pattern: %s\n' "$pattern"
fi
